import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { CardService } from './card.ts'
import { handleGrantRequest } from './grantRoutes.ts'
import { handleHookRequest, type HookOptions } from './hook.ts'
import { CORS, hasUnsafePathSegment, json, rawPath, readBody } from './httpShared.ts'
import { handleLensRequest, LENS_HOLD_MS } from './lensRoutes.ts'
import type { ListenHost } from './config.ts'
import { log } from './log.ts'
import type { Pairing } from './pairing.ts'
import type { DecisionStore } from './store.ts'
import { handleTransferNote, type SpenderNoteOptions, type TransferChecks } from './transferNote.ts'
import { createSpeechToText, type SpeechOptions } from './stt.ts'
import { SPEECH_LIMIT_MS } from './speech.ts'
import { createVoiceEngine, handleVoiceRequest, warmUpVoiceEngine } from './voiceRoute.ts'

const MAX_PAIR_BODY = 4_096

/**
 * The time to receive one whole request, headers and body. 30 s covers the largest voice clip
 * (96,000 bytes) at about 3.2 KB/s. A slower request gets 408 and its socket closes, so a slow
 * body cannot hold a stop open. Node checks the limit on an interval, so it is set to 1 s here.
 */
export const REQUEST_TIMEOUT_MS = 30_000
const REQUEST_CHECK_MS = 1_000

function pairCodeFromBody(raw: string): string {
  try {
    const body: unknown = JSON.parse(raw)
    return typeof body === 'object' && body !== null && typeof (body as { code?: unknown }).code === 'string'
      ? (body as { code: string }).code
      : ''
  } catch {
    return ''
  }
}

/** `POST /api/pair {code}` (§8): no token; the first paired device locks every later attempt. */
function servePair({ pairing, req, res }: { pairing: Pairing; req: IncomingMessage; res: ServerResponse }): void {
  readBody(req, MAX_PAIR_BODY)
    .then((raw) => {
      const result = pairing.pair({ code: pairCodeFromBody(raw), actor: 'unknown' })
      if (result.status === 200) return json(res, 200, { device_token: result.deviceToken })
      return json(res, result.status, { state: 'refused', code: result.code })
    })
    .catch(() => json(res, 401, { state: 'refused', code: 'BAD_PAIR_CODE' }))
}

function parseTarget(target: string | undefined): URL | null {
  try {
    return new URL(target ?? '/', 'http://localhost')
  } catch {
    return null
  }
}

type Handler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>

/**
 * §12 W5: one try/catch around the whole request handler, sync throws and async rejections alike.
 * An uncaught error answers 500 and is logged; the process stays up. If the headers already left,
 * the response ends with no body.
 */
export function guarded(handler: Handler): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    void (async () => {
      try {
        await handler(req, res)
      } catch (error) {
        try {
          log('error', 'http.uncaught', { message: error instanceof Error ? error.message : 'unknown' })
          if (res.headersSent) res.end()
          else json(res, 500, { state: 'error' })
        } catch {
          res.destroy()
        }
      }
    })()
  }
}

export function startHttp({
  store,
  pairing,
  approvers = [],
  approverName = 'the approver',
  cards,
  port,
  host = '127.0.0.1',
  requestTimeoutMs = REQUEST_TIMEOUT_MS,
  now = () => new Date(),
  lensHoldMs = LENS_HOLD_MS,
  speech = {},
  speechLimitMs = SPEECH_LIMIT_MS,
  warmUp = false,
  hook,
  spender,
  transferChecks,
}: {
  /** The decision module: the lens, decision, grant and consume routes all use it (§12 W1). */
  store: DecisionStore
  /** Without it every lens caller is unpaired and `POST /api/pair` answers 503. */
  pairing?: Pairing
  /** Telegram user ids on the approver allowlist; a paired token outside it gets `403 NOT_APPROVER`. */
  approvers?: readonly string[]
  /** The name for a lens decision when the paired device has no display name (§10). */
  approverName?: string
  /** The Telegram card service: a lens hold or approve edits the card, and an approve or consume posts its audit line, through the outbox. */
  cards?: CardService
  port: number
  /** The listen address: loopback by default; only a container passes 0.0.0.0 (`AOH_HOST`). */
  host?: ListenHost
  /** The time to receive one whole request (`REQUEST_TIMEOUT_MS`); tests inject a short one. */
  requestTimeoutMs?: number
  now?: () => Date
  lensHoldMs?: number
  /** The speech-to-text engine for `POST /api/voice`: Parakeet unless `engine` says otherwise (TC36). */
  speech?: SpeechOptions
  /** The time limit for one speech-to-text call; tests inject a short one (TC18). */
  speechLimitMs?: number
  /** Runs one silent speech call at start, without waiting for it (TC18). The backend sets it. */
  warmUp?: boolean
  /** §6 `POST /hook/request`. Without it the hook answers 503 (no shared secret configured). */
  hook?: HookOptions
  /** §9 TC72 `POST /api/requests/:id/transfer-note`. Without it the note route answers 503. */
  spender?: SpenderNoteOptions
  /** §9 TC83: the chain check of a transfer note, run after the answer. Without it, no check. */
  transferChecks?: TransferChecks
}): Server {
  const lens = { store, pairing, approvers, approverName, ...(cards === undefined ? {} : { cards }), now, holdMs: lensHoldMs }
  const engine = createVoiceEngine({ speech: createSpeechToText(speech), limitMs: speechLimitMs })
  const voice = { ...lens, engine }
  const limits = {
    requestTimeout: requestTimeoutMs,
    // The headers limit is never longer than the whole-request limit (Node's default is 60 s).
    headersTimeout: Math.min(60_000, requestTimeoutMs),
    connectionsCheckingInterval: Math.min(REQUEST_CHECK_MS, requestTimeoutMs),
  }
  const server = createServer(limits, guarded((req, res) => {
    const url = parseTarget(req.url)
    // §12 W5: a target `new URL` cannot parse (`//`, `http://[`) is a bad request, not a crash.
    if (url === null) return json(res, 400, { state: 'bad_request' })
    // §8: every preflight answers 204 with no auth.
    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS)
      res.end()
      return
    }
    // §12 W5: a `.` or `..` segment (also `%2e`) or a backslash is a bad request before any route
    // matches, so `/api/requests/1/../../lens` and `/api/x\\..\\pair` never reach a handler.
    if (hasUnsafePathSegment(rawPath(req))) return json(res, 400, { state: 'bad_request' })
    if (req.method === 'GET' && url.pathname === '/api/health') return json(res, 200, { ok: true })
    if (handleLensRequest(lens, req, res)) return
    if (handleVoiceRequest(voice, req, res)) return
    if (handleHookRequest({ store, hook, now }, req, res)) return
    // Before the grant routes, so its path is never taken for a malformed gate path.
    if (handleTransferNote({ store, spender, cards, now, transferChecks }, req, res)) return
    if (
      handleGrantRequest({
        decisionStore: store,
        req,
        res,
        ...(cards === undefined
          ? {}
          : {
              afterConsume: (result, enqueue) => cards.afterConsume(result, enqueue),
              afterSpendRefusal: (refusal, enqueue) => cards.afterSpendRefusal(refusal, enqueue),
            }),
      })
    )
      return
    if (req.method === 'POST' && url.pathname === '/api/pair') {
      if (pairing === undefined) return json(res, 503, { state: 'unavailable' })
      return servePair({ pairing, req, res })
    }
    json(res, 404, { state: 'unknown' })
  }))
  // The bound port: with port 0 the system picks one, and the start tests read it from this line.
  server.listen(port, host, () => log('info', 'http.listening', { host, port: (server.address() as AddressInfo).port }))
  if (warmUp) warmUpVoiceEngine(engine)
  return server
}
