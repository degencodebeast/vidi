import { createHmac, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { CardService } from './card.ts'
import { json } from './httpShared.ts'
import { log } from './log.ts'
import { CURRENCIES, parseAmount, type Currency } from './money.ts'
import { plainOneLine } from './plainText.ts'
import type { DecisionStore } from './store.ts'
import { termsId, type Terms } from './terms.ts'

export const HOOK_PATH = '/hook/request'

/** §6: a timestamp more than 5 minutes from server time is refused (freeze Q4). */
export const HOOK_WINDOW_SECONDS = 300

/** The largest body read. Six short fields fit many times over; a larger body is BAD_FORMAT before any signature check. */
const MAX_HOOK_BODY = 4_096
/** After a refusal at the size limit, a client still sending gets this long before the socket closes. */
export const OVERSIZE_CLOSE_MS = 1_000

/** The agent picks it; it is kept for good, so it must be a short, plain token. */
const REQUEST_KEY = /^[A-Za-z0-9._:-]{1,128}$/
/** §6: `amount` is a decimal string ("0.10"), no separators. */
const AMOUNT = /^\d+(?:\.\d+)?$/
const TIMESTAMP = /^\d{1,12}$/
const SIGNATURE = /^sha256=([0-9a-f]{64})$/
/** §6 body: exactly these fields. Any other field (an `action`, a `state`) is BAD_FORMAT: no approve path. */
const BODY_FIELDS = ['request_key', 'requester', 'amount', 'currency', 'payee', 'reason'] as const

export type HookOptions = {
  /** The shared secret, from config by name (`AOH_HOOK_SECRET`). Never logged. */
  secret: string
  /** The allowlisted agent names (§3). */
  requesters: readonly string[]
  /** The per-request caps from backend config (§1), the same ones `/request` uses. */
  capMinor: Record<Currency, number>
  /** The group the card goes to: the chat intake is using now. */
  chatId: () => number
  /** Posts the card through the outbox, in the create's own transaction. */
  cards?: CardService
}

export type HookContext = { store: DecisionStore; hook: HookOptions | undefined; now: () => Date }

function hmac(secret: string, timestamp: string, chunks: readonly Buffer[]): Buffer {
  const mac = createHmac('sha256', secret).update(`${timestamp}.`, 'utf8')
  for (const chunk of chunks) mac.update(chunk)
  return mac.digest()
}

/** `sha256=<hex HMAC-SHA256 of "<timestamp>.<raw body>">` (§6). The stand-in and the agent sign with it. */
export function signHook({ secret, timestamp, body }: { secret: string; timestamp: string; body: string | Buffer }): string {
  const bytes = typeof body === 'string' ? Buffer.from(body, 'utf8') : body
  return `sha256=${hmac(secret, timestamp, [bytes]).toString('hex')}`
}

/** §6: a timestamp of digits, at most 5 minutes from `now`, and a `sha256=<64 lower hex>` header. */
function headersValid(timestamp: string | undefined, signature: string | undefined, now: Date): boolean {
  if (timestamp === undefined || signature === undefined || !TIMESTAMP.test(timestamp)) return false
  if (Math.abs(Math.floor(now.getTime() / 1000) - Number(timestamp)) > HOOK_WINDOW_SECONDS) return false
  return SIGNATURE.test(signature)
}

/** Constant-time compare of the header's digest with the digest of the bytes received. */
function digestMatches(signature: string, digest: Buffer): boolean {
  const hex = SIGNATURE.exec(signature)?.[1]
  return hex !== undefined && timingSafeEqual(Buffer.from(hex, 'hex'), digest)
}

/**
 * §6: true only for a well-formed signature that matches the raw body bytes, with a timestamp at
 * most 5 minutes from `now`. The digest compare is constant-time.
 */
export function verifyHookSignature({
  secret,
  timestamp,
  signature,
  rawBody,
  now,
}: {
  secret: string
  timestamp: string | undefined
  signature: string | undefined
  rawBody: Buffer
  now: Date
}): boolean {
  if (!headersValid(timestamp, signature, now)) return false
  return digestMatches(signature as string, hmac(secret, timestamp as string, [rawBody]))
}

export type HookBody =
  | { kind: 'request'; requestKey: string; requester: string; terms: Terms }
  /** `requester` is kept only when the body named a string there, for the refusal's actor. */
  | { kind: 'bad_format'; requester: string | null }

/** §6 body with the §7 text rules: the same `plainOneLine` check as `/request`. */
export function parseHookBody(raw: string): HookBody {
  let body: unknown
  try {
    body = JSON.parse(raw)
  } catch {
    return { kind: 'bad_format', requester: null }
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return { kind: 'bad_format', requester: null }
  const fields = body as Record<string, unknown>
  const requester = typeof fields.requester === 'string' ? fields.requester : null
  const bad = { kind: 'bad_format', requester } as const
  const keys = Object.keys(fields)
  if (keys.length !== BODY_FIELDS.length || !BODY_FIELDS.every((name) => typeof fields[name] === 'string')) return bad
  const { request_key: requestKey, amount, currency, payee, reason } = fields as Record<(typeof BODY_FIELDS)[number], string>
  if (requester === null || !REQUEST_KEY.test(requestKey) || !AMOUNT.test(amount)) return bad
  const currencyCode = CURRENCIES.find((code) => code === currency)
  if (currencyCode === undefined) return bad
  const minor = parseAmount({ text: amount, currency: currencyCode })
  if (!minor.ok) return bad
  const payeeText = plainOneLine(payee, 'payee')
  const reasonText = plainOneLine(reason, 'reason')
  if (payeeText === null || reasonText === null) return bad
  return {
    kind: 'request',
    requestKey,
    requester,
    terms: { amountMinor: minor.minor, currency: currencyCode, payee: payeeText, reason: reasonText },
  }
}

/**
 * Reads at most MAX_HOOK_BODY bytes. At the first byte past the limit it stops reading: the
 * request is paused, nothing more is kept or hashed, and it resolves `null` at once so the refusal
 * goes out. The handler closes the socket a second after its answer. A `Connection: close` answer,
 * or a close at once, loses the answer on a client that is still sending.
 */
export function readBounded(req: IncomingMessage): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const kept: Buffer[] = []
    let size = 0
    const onData = (chunk: Buffer): void => {
      size += chunk.length
      if (size <= MAX_HOOK_BODY) {
        kept.push(chunk)
        return
      }
      // The listener stays, so Node never drains the rest; the pause stops the socket read.
      req.off('data', onData)
      req.on('data', () => undefined)
      req.pause()
      kept.length = 0
      resolve(null)
    }
    req.on('data', onData)
    req.on('end', () => resolve(Buffer.concat(kept)))
    req.on('error', reject)
  })
}

/** A Content-Length over the limit: refused before any body byte is read. */
export function declaredTooLarge(req: IncomingMessage): boolean {
  const value = header(req, 'content-length')
  return value !== undefined && /^\d+$/.test(value) && Number(value) > MAX_HOOK_BODY
}

function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name]
  return typeof value === 'string' ? value : undefined
}

type HookAnswer = { status: number; body: Record<string, unknown> }

function refused(status: number, code: string): HookAnswer {
  return { status, body: { state: 'refused', code } }
}

/**
 * §6 after the signature check: the same order and rules as `/request` (format, allowlist, cap),
 * plus the request key. Every write goes through the decision module (§12 W1).
 */
function decide({ store, hook, now }: { store: DecisionStore; hook: HookOptions; now: Date }, raw: string): HookAnswer {
  const parsed = parseHookBody(raw)
  const allowlisted = parsed.requester !== null && hook.requesters.includes(parsed.requester)
  // The actor is a name from the allowlist, never free text from an unknown caller.
  const actor = allowlisted && parsed.requester !== null ? parsed.requester : 'unknown'
  const refuse = (code: 'BAD_FORMAT' | 'NOT_REQUESTER', status: number): HookAnswer => {
    store.create({
      chatId: hook.chatId(),
      requester: actor,
      requesterKind: 'agent',
      terms: null,
      now,
      valid: false,
      refusal: code,
      actor,
      source: 'hook',
    })
    log('info', 'hook.refused', { code })
    return refused(status, code)
  }
  if (parsed.kind === 'bad_format') return refuse('BAD_FORMAT', 422)
  if (!allowlisted) return refuse('NOT_REQUESTER', 403)
  const { terms, requester, requestKey } = parsed
  // The duplicate check comes before the cap: a retry of a sent request names that request.
  const result = store.runQueued(now, (enqueue) => {
    const outcome = store.createAgentRequest({
      chatId: hook.chatId(),
      requester,
      requesterName: requester,
      requestKey,
      terms,
      now,
      actor: requester,
      overCap: terms.amountMinor > hook.capMinor[terms.currency],
    })
    if (outcome.kind === 'created') hook.cards?.postCard({ requestId: outcome.requestId }, enqueue)
    return outcome
  })
  if (result.kind === 'over_cap') {
    log('info', 'hook.refused', { code: 'OVER_CAP' })
    return refused(422, 'OVER_CAP')
  }
  if (result.kind === 'duplicate') {
    log('info', 'hook.refused', { code: 'DUPLICATE_REQUEST_KEY', request_id: result.requestId })
    return { status: 409, body: { state: 'refused', code: 'DUPLICATE_REQUEST_KEY', request_id: result.requestId } }
  }
  const created = store.get(result.requestId)
  if (created === null) throw new Error(`no request ${result.requestId}`)
  log('info', 'hook.created', { request_id: created.id })
  return {
    status: 201,
    body: { state: 'pending', request_id: created.id, terms_hash: created.termsHash, terms_id: termsId(created.termsHash) },
  }
}

/** `POST /hook/request` (§6). Returns false for any other route. The hook has no approve path (§4). */
export function handleHookRequest(context: HookContext, req: IncomingMessage, res: ServerResponse): boolean {
  if (req.method !== 'POST' || (req.url ?? '').split('?')[0] !== HOOK_PATH) return false
  const { hook, store } = context
  if (hook === undefined) {
    req.resume()
    json(res, 503, { state: 'unavailable' })
    return true
  }
  const tooLarge = declaredTooLarge(req)
  // A paused body with a data listener stops the socket read. With no listener, Node reads and
  // drops the rest of the body after the answer, which a 1 MB Content-Length would then cost.
  if (tooLarge) {
    req.on('data', () => undefined)
    req.pause()
  }
  const reading = tooLarge ? Promise.resolve(null) : readBounded(req)
  reading
    .then((raw) => {
      const now = context.now()
      // A body over the limit is BAD_FORMAT before any signature check: at once when Content-Length
      // says so, else at the first byte past it. One refusal row, no request, and the socket closes
      // a second after the answer.
      if (raw === null) {
        store.create({
          chatId: hook.chatId(),
          requester: 'unknown',
          requesterKind: 'agent',
          terms: null,
          now,
          valid: false,
          refusal: 'BAD_FORMAT',
          actor: 'unknown',
          source: 'hook',
        })
        log('info', 'hook.refused', { code: 'BAD_FORMAT', why: 'too_large' })
        const answer = refused(422, 'BAD_FORMAT')
        json(res, answer.status, answer.body)
        setTimeout(() => req.destroy(), OVERSIZE_CLOSE_MS).unref()
        return
      }
      const signed =
        verifyHookSignature({
          secret: hook.secret,
          timestamp: header(req, 'x-aoh-timestamp'),
          signature: header(req, 'x-aoh-signature'),
          rawBody: raw,
          now,
        })
      if (!signed) {
        store.recordBadSignature({ at: now })
        log('info', 'hook.refused', { code: 'BAD_SIGNATURE' })
        const answer = refused(401, 'BAD_SIGNATURE')
        return json(res, answer.status, answer.body)
      }
      const answer = decide({ store, hook, now }, raw.toString('utf8'))
      json(res, answer.status, answer.body)
    })
    .catch((error: unknown) => {
      log('error', 'hook.failed', { message: error instanceof Error ? error.message : 'unknown' })
      if (!res.headersSent) json(res, 500, { state: 'error' })
    })
  return true
}
