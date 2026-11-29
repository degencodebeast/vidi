import type { IncomingMessage, ServerResponse } from 'node:http'
import { authenticate } from './auth.ts'
import type { CardService } from './card.ts'
import type { LensHeardAction } from './contract.ts'
import { json, rawPath, requestIdOf } from './httpShared.ts'
import { decisionAnswer, FULL_HASH } from './lensRoutes.ts'
import { log } from './log.ts'
import type { Pairing } from './pairing.ts'
import { matchCommand, SAMPLE_RATE, SpeechError, type SpeechResult, type SpeechToText } from './speech.ts'
import type { DecisionStore } from './store.ts'

/** §8: at most 3 seconds of 16 kHz s16le mono PCM. */
export const MAX_VOICE_BYTES = 96_000

export type VoiceRouteContext = {
  store: DecisionStore
  pairing: Pairing | undefined
  approvers: readonly string[]
  approverName: string
  cards?: CardService
  now: () => Date
  engine: VoiceEngine
}

/**
 * The speech engine as the voice route uses it (TC18): one call at a time, each under a time limit.
 * A call while another runs rejects at once with `busy`; a call past the limit is aborted, and the
 * engine stops its own work (the Parakeet process group is killed, the Whisper HTTP call aborted).
 */
export type VoiceEngine = { run(pcm: Uint8Array): Promise<SpeechResult> }

export function createVoiceEngine({ speech, limitMs }: { speech: SpeechToText; limitMs: number }): VoiceEngine {
  let running = false
  return {
    async run(pcm) {
      if (running) throw new SpeechError('speech engine busy')
      running = true
      try {
        return await speech(pcm, { signal: AbortSignal.timeout(limitMs) })
      } finally {
        running = false
      }
    },
  }
}

/** One second of silence: the warm-up clip, so the first real command does not pay the cold start. */
const WARM_UP_CLIP_BYTES = SAMPLE_RATE * 2

/**
 * Runs one silent call through the engine and returns at once: start-up never waits for it. A
 * failure logs one line and nothing else. It takes the engine like any call, so a voice command
 * during the warm-up answers 503.
 */
export function warmUpVoiceEngine(engine: VoiceEngine): void {
  engine.run(new Uint8Array(WARM_UP_CLIP_BYTES)).then(
    (result) => log('info', 'voice.warm_up', { delay_ms: result.delay_ms }),
    (error: unknown) => log('warn', 'voice.warm_up_failed', { message: error instanceof Error ? error.message : 'unknown' }),
  )
}

/** The paired caller, as the token check found it. */
export type VoiceCaller = {
  /** The token's approver is on the allowlist now; else a hold is refused `NOT_APPROVER`. */
  approver: boolean
  actor: string
  actorName: string
}

export type VoiceAnswer = {
  text: string
  confidence: number
  delay_ms: number
  action: LensHeardAction
  /** The decision route's own answer when a command ran, else `null`. */
  decision: unknown
}

/**
 * The voice command (§8), after speech-to-text: sets `heard` and, on an exact "hold", makes the
 * same decision module call as the lens decision route, with source `voice`, in one transaction.
 * Empty or whitespace-only text sets no `heard` slot (room noise).
 * Voice is hold-only (TC29): an exact "approve" sets `heard` with `action: none` and decides
 * nothing, because the approve window is cut. The replay calls this with recognised text only.
 * Only a hold keeps its words: any other speech (an "approve", a bystander) is stored and answered
 * with empty text, so the server keeps no words that were not a command.
 */
export function applyVoiceCommand({
  store,
  cards,
  caller,
  requestId,
  termsHash,
  speech,
  now,
}: {
  store: DecisionStore
  cards?: CardService
  caller: VoiceCaller
  requestId: number | 'unknown'
  termsHash: string
  speech: SpeechResult
  now: Date
}): VoiceAnswer {
  const action: LensHeardAction = matchCommand(speech.text) === 'hold' ? 'hold' : 'none'
  const text = action === 'hold' ? speech.text : ''
  const decision = store.runQueued(now, () => {
    // Room noise gives an empty result: no slot, so the lens draws nothing new.
    if (speech.text.trim() !== '') store.setHeard({ heard: { text, delay_ms: speech.delay_ms, action }, now })
    if (action !== 'hold') return null
    // S4-34: an all-digit id too long to be a stored request is unknown, like the decision route.
    if (requestId === 'unknown') return { state: 'unknown' }
    const result = store.lensDecision(
      {
        requestId,
        action: 'hold',
        termsHash,
        approver: caller.approver,
        actor: caller.actor,
        actorName: caller.actorName,
        source: 'voice',
        now,
      },
      cards === undefined ? undefined : (decided, enqueue) => cards.afterLensDecision({ action: 'hold', result: decided }, enqueue),
    )
    return decisionAnswer(result, 'hold')
  })
  return { text, confidence: speech.confidence, delay_ms: speech.delay_ms, action, decision }
}

/** `POST /api/voice?request_id=&terms_hash=`; returns false when the request is for another route. */
export function handleVoiceRequest(context: VoiceRouteContext, req: IncomingMessage, res: ServerResponse): boolean {
  if (req.method !== 'POST' || rawPath(req) !== '/api/voice') return false
  void serveVoice(context, req, res)
  return true
}

type Clip = { pcm: Uint8Array; tooLong: boolean }

/** Reads the raw clip up to `limit` bytes; a longer body is drained, never reset, and marked too long. */
function readClip(req: IncomingMessage, limit: number): Promise<Clip> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size <= limit) chunks.push(chunk)
      else chunks.length = 0
    })
    req.on('end', () => resolve({ pcm: new Uint8Array(Buffer.concat(chunks)), tooLong: size > limit }))
    req.on('error', reject)
  })
}

/**
 * The answer order is §4 EO step 0: the token (`401 NOT_PAIRED`, one refusal line), then the
 * query and the clip (`400 bad_request`, `413 too_long`), then speech-to-text and the command.
 * The token is in the headers, so an unpaired call is answered before its body is read (the rest
 * of the body is drained). Nothing reaches the speech engine before these checks pass. A speech
 * error, a busy engine, a time-out or a store error answers `503`.
 */
async function serveVoice(context: VoiceRouteContext, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const { store, pairing, approvers, approverName, cards, now, engine } = context
  let auth: ReturnType<typeof authenticate>
  try {
    auth = authenticate({ req, pairing, approvers })
    if (!auth.paired) {
      req.resume()
      store.recordNotPaired({ at: now(), actor: 'unknown', source: 'voice' })
      return json(res, 401, { state: 'refused', code: 'NOT_PAIRED' })
    }
  } catch (error) {
    req.resume()
    log('warn', 'voice.unavailable', { message: error instanceof Error ? error.message : 'unknown' })
    return json(res, 503, { state: 'unavailable' })
  }
  let clip: Clip
  try {
    clip = await readClip(req, MAX_VOICE_BYTES)
  } catch {
    clip = { pcm: new Uint8Array(0), tooLong: false }
  }
  try {
    const query = new URL(req.url ?? '/', 'http://localhost').searchParams
    const requestId = requestIdOf(query.get('request_id') ?? '')
    const termsHash = query.get('terms_hash') ?? ''
    if (requestId === null || !FULL_HASH.test(termsHash)) return json(res, 400, { state: 'bad_request' })
    if (clip.tooLong) return json(res, 413, { state: 'too_long' })
    // An empty clip or half a sample is not 16-bit PCM.
    if (clip.pcm.byteLength === 0 || clip.pcm.byteLength % 2 !== 0) return json(res, 400, { state: 'bad_request' })

    const heard = await engine.run(clip.pcm)
    const answer = applyVoiceCommand({
      store,
      ...(cards === undefined ? {} : { cards }),
      caller: { approver: auth.approver, actor: auth.device.approver, actorName: auth.device.approverName ?? approverName },
      requestId,
      termsHash,
      speech: heard,
      now: now(),
    })
    // Counts only: the speech itself never reaches the log.
    log('info', 'voice.heard', { chars: [...heard.text].length, action: answer.action, delay_ms: answer.delay_ms })
    return json(res, 200, answer)
  } catch (error) {
    log('warn', 'voice.unavailable', { message: error instanceof Error ? error.message : 'unknown' })
    return json(res, 503, { state: 'unavailable' })
  }
}
