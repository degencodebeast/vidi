import type { IncomingMessage, ServerResponse } from 'node:http'
import { authenticate } from './auth.ts'
import type { CardService } from './card.ts'
import type { LensHeardAction } from './contract.ts'
import { json, rawPath, requestIdOf } from './httpShared.ts'
import { decisionAnswer, FULL_HASH } from './lensRoutes.ts'
import { log } from './log.ts'
import type { Pairing } from './pairing.ts'
import { matchCommand, type SpeechResult, type SpeechToText } from './speech.ts'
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
  speech: SpeechToText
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
 * Voice is hold-only (TC29): an exact "approve" sets `heard` with `action: none` and decides
 * nothing, because the approve window is cut. The replay calls this with recognised text only.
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
  const decision = store.runQueued(now, () => {
    store.setHeard({ heard: { text: speech.text, delay_ms: speech.delay_ms, action }, now })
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
  return { text: speech.text, confidence: speech.confidence, delay_ms: speech.delay_ms, action, decision }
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
 * Nothing reaches the speech engine before these checks pass. A speech or store error answers `503`.
 */
async function serveVoice(context: VoiceRouteContext, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const { store, pairing, approvers, approverName, cards, now, speech } = context
  let clip: Clip
  try {
    clip = await readClip(req, MAX_VOICE_BYTES)
  } catch {
    clip = { pcm: new Uint8Array(0), tooLong: false }
  }
  try {
    const auth = authenticate({ req, pairing, approvers })
    if (!auth.paired) {
      store.recordNotPaired({ at: now(), actor: 'unknown', source: 'voice' })
      return json(res, 401, { state: 'refused', code: 'NOT_PAIRED' })
    }
    const query = new URL(req.url ?? '/', 'http://localhost').searchParams
    const requestId = requestIdOf(query.get('request_id') ?? '')
    const termsHash = query.get('terms_hash') ?? ''
    if (requestId === null || !FULL_HASH.test(termsHash)) return json(res, 400, { state: 'bad_request' })
    if (clip.tooLong) return json(res, 413, { state: 'too_long' })
    // An empty clip or half a sample is not 16-bit PCM.
    if (clip.pcm.byteLength === 0 || clip.pcm.byteLength % 2 !== 0) return json(res, 400, { state: 'bad_request' })

    const heard = await speech(clip.pcm)
    const answer = applyVoiceCommand({
      store,
      ...(cards === undefined ? {} : { cards }),
      caller: { approver: auth.approver, actor: auth.device.approver, actorName: auth.device.approverName ?? approverName },
      requestId,
      termsHash,
      speech: heard,
      now: now(),
    })
    return json(res, 200, answer)
  } catch (error) {
    log('warn', 'voice.unavailable', { message: error instanceof Error ? error.message : 'unknown' })
    return json(res, 503, { state: 'unavailable' })
  }
}
