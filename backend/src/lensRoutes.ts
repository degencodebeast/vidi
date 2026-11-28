import type { IncomingMessage, ServerResponse } from 'node:http'
import { authenticate } from './auth.ts'
import type { CardService } from './card.ts'
import { isPathSafeParam } from './contract.ts'
import { json, rawPath, readBody, requestIdOf } from './httpShared.ts'
import { log } from './log.ts'
import { buildLensView, nextLensExpiry } from './lensView.ts'
import type { Pairing } from './pairing.ts'
import type { DecisionResult, DecisionStore, LensDecisionInput } from './store.ts'

/** How long `GET /api/lens?after=<version>` holds an unchanged view before it answers anyway (§8). */
export const LENS_HOLD_MS = 20_000
/** How often a held poll looks for a change made by another writer of the same database. */
const CHECK_MS = 250
/** `{action, terms_hash}` is well under this; a larger body is drained and answered `400`. */
const MAX_DECISION_BODY = 4_096

const DECISION_PATH = /^\/api\/requests\/([^/]*)\/decision$/
export const FULL_HASH = /^[0-9a-f]{64}$/
const ACTIONS: readonly LensDecisionInput['action'][] = ['approve', 'hold', 'why', 'cancel']

export type LensRoutesContext = {
  store: DecisionStore
  pairing: Pairing | undefined
  /** Telegram user ids on the approver allowlist, as the pairing stores them. */
  approvers: readonly string[]
  /** The name for a device whose pairing has no display name (paired before names were kept). */
  approverName: string
  /** Queues the card's thread reply and edit for a lens decision; absent with no Telegram wired. */
  cards?: CardService
  now: () => Date
  holdMs: number
}

/**
 * The lens routes (§8): `GET /api/lens` and `POST /api/requests/:id/decision`. Returns false when
 * the request is for another route, so `http.ts` can go on.
 */
export function handleLensRequest(context: LensRoutesContext, req: IncomingMessage, res: ServerResponse): boolean {
  // Matched on the raw path, so a dot segment is never normalised into a lens route (§12 W5).
  const path = rawPath(req)
  if (req.method === 'GET' && path === '/api/lens') {
    serveLens(context, req, res)
    return true
  }
  const decision = DECISION_PATH.exec(path)
  if (req.method === 'POST' && decision !== null) {
    void serveDecision(context, req, res, decision[1] ?? '')
    return true
  }
  return false
}

/**
 * Long poll for the lens. The Even Hub SDK replaces window timers in the WebView with shadow
 * timers that the simulator never ticks, so the lens loops on this request: the answer comes at
 * once when the view differs from `after`, else on a change, when a shown `last_event` or `heard`
 * expires (TC29), or after the hold.
 */
function serveLens(context: LensRoutesContext, req: IncomingMessage, res: ServerResponse): void {
  const { store, pairing, approvers, now, holdMs } = context
  // The lens starts with no version and sends `?after=` empty: that is the same as no `after`.
  const rawAfter = new URL(req.url ?? '/', 'http://localhost').searchParams.get('after')
  const after = rawAfter === '' ? null : rawAfter
  if (after !== null && !isPathSafeParam('hex', after)) return json(res, 400, { state: 'bad_request' })

  let paired: boolean
  let first: ReturnType<typeof buildLensView>
  try {
    paired = authenticate({ req, pairing, approvers }).paired
    first = buildLensView({ store, paired, now: now() })
  } catch (error) {
    log('warn', 'lens.unavailable', { message: error instanceof Error ? error.message : 'unknown' })
    return json(res, 503, { state: 'unavailable' })
  }
  if (after === null || after !== first.version) return json(res, 200, first)

  const deadline = now().getTime() + holdMs
  let timer: ReturnType<typeof setTimeout> | undefined
  let open = true
  res.on('close', () => {
    open = false
    clearTimeout(timer)
  })

  const tick = (): void => {
    if (!open) return
    try {
      const at = now()
      const next = buildLensView({ store, paired, now: at })
      if (next.version !== after || at.getTime() >= deadline) return json(res, 200, next)
      let wait = Math.min(CHECK_MS, deadline - at.getTime())
      const expiry = paired ? nextLensExpiry({ store, now: at }) : null
      if (expiry !== null) wait = Math.min(wait, expiry.getTime() - at.getTime())
      timer = setTimeout(tick, Math.max(1, wait))
    } catch (error) {
      log('warn', 'lens.unavailable', { message: error instanceof Error ? error.message : 'unknown' })
      json(res, 503, { state: 'unavailable' })
    }
  }
  tick()
}

type DecisionBody = { action: LensDecisionInput['action']; termsHash: string }

function parseDecisionBody(raw: string): DecisionBody | null {
  let body: unknown
  try {
    body = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null
  const { action, terms_hash: hash } = body as { action?: unknown; terms_hash?: unknown }
  if (typeof action !== 'string' || !(ACTIONS as readonly string[]).includes(action)) return null
  if (typeof hash !== 'string' || !FULL_HASH.test(hash)) return null
  return { action: action as DecisionBody['action'], termsHash: hash }
}

export function decisionAnswer(result: DecisionResult, action: DecisionBody['action']): unknown {
  if (result.code !== null) return { state: 'refused', code: result.code }
  if (result.status === 404) return { state: 'unknown' }
  // S4-32: a cancel answers `200 {state}` and nothing else.
  if (action === 'cancel') return { state: result.state }
  if (action === 'approve' && result.grantId !== undefined) {
    return { state: result.state, request_id: result.requestId, grant_id: result.grantId }
  }
  return { state: result.state, request_id: result.requestId }
}

/**
 * `POST /api/requests/:id/decision {action, terms_hash}`. The answer order is §4 EO step 0: the
 * token first (`401 NOT_PAIRED`, one refusal line), then the route parameter and the body
 * (`400 bad_request`), then the decision module. A store error answers `503`, never a spend.
 */
async function serveDecision(context: LensRoutesContext, req: IncomingMessage, res: ServerResponse, param: string): Promise<void> {
  const { store, pairing, approvers, approverName, cards, now } = context
  let raw: string
  try {
    // Read the whole body before any answer, so an oversize body is never cut off by a reset.
    raw = await readBody(req, MAX_DECISION_BODY)
  } catch {
    raw = ''
  }
  try {
    const auth = authenticate({ req, pairing, approvers })
    if (!auth.paired) {
      store.recordNotPaired({ at: now(), actor: 'unknown', source: 'lens' })
      return json(res, 401, { state: 'refused', code: 'NOT_PAIRED' })
    }
    const requestId = requestIdOf(param)
    const body = parseDecisionBody(raw)
    if (requestId === null || body === null) return json(res, 400, { state: 'bad_request' })
    // S4-34: an all-digit id too long to be a stored request is unknown, like the grant routes.
    if (requestId === 'unknown') return json(res, 404, { state: 'unknown' })
    const result = store.lensDecision(
      {
        requestId,
        action: body.action,
        termsHash: body.termsHash,
        approver: auth.approver,
        actor: auth.device.approver,
        // §10: the display name the approver paired with; the configured fallback only when unknown.
        actorName: auth.device.approverName ?? approverName,
        now: now(),
      },
      cards === undefined ? undefined : (decided, enqueue) => cards.afterLensDecision({ action: body.action, result: decided }, enqueue),
    )
    return json(res, result.status, decisionAnswer(result, body.action))
  } catch (error) {
    log('warn', 'decision.unavailable', { message: error instanceof Error ? error.message : 'unknown' })
    return json(res, 503, { state: 'unavailable' })
  }
}
