import type { IncomingMessage, ServerResponse } from 'node:http'
import type { GrantRecord } from './contract.ts'
import type { OutcomeState } from './decision.ts'
import type { OutboxEnqueue } from './outbox.ts'
import type { DecisionResult, DecisionStore, RequestSnapshot, SpendRefusalFollowUp } from './store.ts'
import { hasUnsafePathSegment, json, rawPath, readBody, requestIdOf } from './httpShared.ts'

/** Matched on the raw path, before `new URL` can normalise dot segments away (§12 W5). */
const ROUTE = /^\/api\/requests\/([^/]*)\/(grant|consume)$/
const GATE_PREFIX = /^\/api\/requests\//
const GATE_SUFFIX = /\/(grant|consume)$/
const HEX = /^[0-9a-f]+$/
const MAX_CONSUME_BODY = 4_096

/** §5 TC21: only the four answers that map to a §9 code write a `grant` refusal line. */
function grantRefusalCode(
  state: OutcomeState,
): 'ALREADY_CONSUMED' | 'STALE_TERMS' | 'VOIDED_AFTER_EDIT' | 'HELD_AFTER_APPROVAL' | null {
  switch (state) {
    case 'already_consumed':
      return 'ALREADY_CONSUMED'
    case 'stale_terms':
      return 'STALE_TERMS'
    case 'voided_after_edit':
      return 'VOIDED_AFTER_EDIT'
    case 'held_after_approval':
      return 'HELD_AFTER_APPROVAL'
    default:
      return null
  }
}

/** The latest grant issued for a hash, the one the runner saw last (§5 answer order step 4). */
function latestGrantForHash(grants: readonly GrantRecord[], termsHash: string): GrantRecord | undefined {
  return grants.filter((grant) => grant.terms_hash === termsHash).at(-1)
}

function activeGrantFor(grants: readonly GrantRecord[], snapshot: RequestSnapshot | null, grantId?: string): GrantRecord | undefined {
  if (grantId !== undefined) {
    const byId = grants.find((grant) => grant.grant_id === grantId)
    if (byId !== undefined) return byId
  }
  if (snapshot === null) return undefined
  return grants.find(
    (grant) =>
      grant.version === snapshot.version &&
      grant.terms_hash === snapshot.termsHash &&
      grant.consumed_at === null &&
      grant.revoked_at === null &&
      grant.voided_at === null,
  )
}

/** `grantId` names the grant a 409 answer is about, for the refusal-line key (TC33); never sent. */
type Reply = { status: number; body: Record<string, unknown>; grantId?: string }

/**
 * `GET /api/requests/:id/grant` (§5). The status and state always come from the decision module's
 * own `checkGrant`; this handler only fills the contract's detail fields from the same store.
 * Every read happens before the refusal record (TC21), so a read error answers 503 with no line.
 */
function serveGrant({
  decisionStore,
  res,
  requestId,
  termsHash,
  afterSpendRefusal,
}: {
  decisionStore: DecisionStore
  res: ServerResponse
  requestId: number
  termsHash: string
  afterSpendRefusal?: SpendRefusalFollowUp
}): void {
  const outcome = decisionStore.checkGrant({ requestId, termsHash })
  const reply = grantReply(decisionStore, outcome, requestId, termsHash)

  // §5 TC21, TC33: one `grant` line per (request_id, grant_id, code) for an answer about a grant,
  // and per (request_id, terms_hash, code) for STALE_TERMS; a repeat poll writes nothing. The line
  // goes through the outbox in the same transaction as its row.
  const refusalCode = grantRefusalCode(outcome.state)
  if (refusalCode !== null) {
    decisionStore.recordGrantRefusal({
      requestId,
      termsHash,
      grantId: refusalCode === 'STALE_TERMS' ? null : (reply.grantId ?? null),
      code: refusalCode,
      at: new Date(),
      actor: 'spender',
      ...(afterSpendRefusal === undefined ? {} : { afterSpendRefusal }),
    })
  }
  json(res, reply.status, reply.body)
}

/** Reads only: shapes the §5 answer for one `checkGrant` outcome. */
function grantReply(
  decisionStore: DecisionStore,
  outcome: ReturnType<DecisionStore['checkGrant']>,
  requestId: number,
  termsHash: string,
): Reply {
  if (outcome.status === 400) return { status: 400, body: { state: 'bad_request' } }
  if (outcome.status === 404) return { status: 404, body: { state: 'unknown' } }
  if (outcome.status === 202) return { status: 202, body: { state: 'pending', request_id: requestId } }

  const snapshot = decisionStore.get(requestId)
  if (outcome.status === 403) {
    return {
      status: 403,
      body: { state: 'held', decided_by: snapshot?.heldBy ?? null, decided_at: snapshot?.heldAt ?? null },
    }
  }
  const grants = decisionStore.grants(requestId)
  if (outcome.status === 200) {
    const grant = activeGrantFor(grants, snapshot, outcome.grantId)
    return {
      status: 200,
      body: {
        state: 'granted',
        request_id: requestId,
        grant_id: grant?.grant_id ?? outcome.grantId ?? null,
        decided_by: grant?.decided_by ?? null,
        decided_at: grant?.decided_at ?? null,
      },
    }
  }

  switch (outcome.state) {
    case 'already_consumed': {
      const grant = grants.find((row) => row.terms_hash === termsHash && row.consumed_at !== null)
      return {
        status: 409,
        body: { state: 'already_consumed', consumed_at: grant?.consumed_at ?? null },
        ...(grant === undefined ? {} : { grantId: grant.grant_id }),
      }
    }
    case 'voided_after_edit': {
      const grant = latestGrantForHash(grants, termsHash)
      return {
        status: 409,
        body: { state: 'voided_after_edit', voided_at: grant?.voided_at ?? null, current_state: snapshot?.state ?? null },
        ...(grant === undefined ? {} : { grantId: grant.grant_id }),
      }
    }
    case 'held_after_approval': {
      const grant = latestGrantForHash(grants, termsHash)
      return {
        status: 409,
        body: {
          state: 'held_after_approval',
          revoked_at: grant?.revoked_at ?? null,
          current_state: snapshot?.state ?? null,
        },
        ...(grant === undefined ? {} : { grantId: grant.grant_id }),
      }
    }
    case 'stale_terms':
      return { status: 409, body: { state: 'stale_terms', current_state: snapshot?.state ?? null } }
    case 'refused':
      return { status: 409, body: { state: 'refused' } }
    default:
      return { status: outcome.status, body: { state: outcome.state } }
  }
}

function parseConsumeBody(raw: string): { grantId: string; termsHash: string; receiptRef: string } | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  const { grant_id: grantId, terms_hash: termsHash, receipt_ref: receiptRef } = parsed as Record<string, unknown>
  if (typeof grantId !== 'string' || typeof termsHash !== 'string' || typeof receiptRef !== 'string') return null
  if (grantId === '' || termsHash === '' || receiptRef === '') return null
  return { grantId, termsHash, receiptRef }
}

/**
 * `POST /api/requests/:id/consume` (§5a). The one transaction, the grant-row-first answer order
 * and every refusal row live in the decision module; this handler only validates the route and
 * body and shapes the answer.
 */
async function serveConsume({
  decisionStore,
  req,
  res,
  requestId,
  afterConsume,
  afterSpendRefusal,
}: {
  decisionStore: DecisionStore
  req: IncomingMessage
  res: ServerResponse
  requestId: number | 'unknown'
  afterConsume?: ConsumeFollowUp
  afterSpendRefusal?: SpendRefusalFollowUp
}): Promise<void> {
  const raw = await readBody(req, MAX_CONSUME_BODY)
  const body = parseConsumeBody(raw)
  if (body === null || !HEX.test(body.termsHash)) return json(res, 400, { state: 'bad_request' })
  // S5-10: a 16-digit or longer id is unknown; the store is never asked and writes no record.
  if (requestId === 'unknown') return json(res, 404, { state: 'unknown' })

  let result: DecisionResult
  try {
    result = decisionStore.consume({
      requestId,
      grantId: body.grantId,
      termsHash: body.termsHash,
      receiptRef: body.receiptRef,
      now: new Date(),
      actor: 'spender',
      source: 'consume',
    }, afterConsume, afterSpendRefusal)
  } catch {
    // §5a TC21: `503` only when the consume transaction rolled back. Nothing was consumed.
    return json(res, 503, { state: 'unavailable' })
  }

  // §5a TC21: after a committed consume, a later store error never answers 503; the committed
  // result stands and only the detail fields it could not read come back empty.
  let grant: GrantRecord | undefined
  try {
    grant = decisionStore.grants(requestId).find((row) => row.grant_id === body.grantId)
  } catch {
    grant = undefined
  }

  switch (result.state) {
    case 'consumed':
      return json(res, 200, {
        state: 'consumed',
        request_id: requestId,
        grant_id: result.grantId ?? body.grantId,
        consumed_at: grant?.consumed_at ?? null,
      })
    case 'already_consumed':
      return json(res, 409, { state: 'already_consumed', consumed_at: grant?.consumed_at ?? null })
    case 'voided_after_edit':
      return json(res, 409, { state: 'voided_after_edit', voided_at: grant?.voided_at ?? null })
    case 'held_after_approval':
      return json(res, 409, { state: 'held_after_approval', revoked_at: grant?.revoked_at ?? null })
    case 'stale_terms':
      return json(res, 409, { state: 'stale_terms' })
    case 'held':
      return json(res, 403, { state: 'held' })
    case 'approving':
      return json(res, 409, { state: 'approving' })
    case 'refused':
      return json(res, 409, { state: 'refused' })
    case 'bad_request':
      return json(res, 400, { state: 'bad_request' })
    default:
      return json(res, 404, { state: 'unknown' })
  }
}

/** Handles both grant-gate routes; returns false for anything else so the server answers 404. */
/** Work queued in the consume's own transaction, such as the SPENT audit line (§11). */
export type ConsumeFollowUp = (result: DecisionResult, enqueue: (item: OutboxEnqueue) => number) => void

export function handleGrantRequest({
  decisionStore,
  req,
  res,
  afterConsume,
  afterSpendRefusal,
}: {
  decisionStore: DecisionStore
  req: IncomingMessage
  res: ServerResponse
  afterConsume?: ConsumeFollowUp
  /** The card-thread line of a first refused spend (§12 TC77), from consume or a grant poll. */
  afterSpendRefusal?: SpendRefusalFollowUp
}): boolean {
  const path = rawPath(req)
  // §12 W5: a dot segment anywhere under /api/ is a bad request, never a normalised match.
  if (path.startsWith('/api/') && hasUnsafePathSegment(path)) {
    json(res, 400, { state: 'bad_request' })
    return true
  }
  const match = ROUTE.exec(path)
  if (match === null) {
    // §12 W5: a malformed grant-gate path (dot segments, extra segments) is a bad request, not a
    // 404 and never a normalised match. Matched on the raw path before any URL normalising.
    if (GATE_PREFIX.test(path) && GATE_SUFFIX.test(path)) {
      json(res, 400, { state: 'bad_request' })
      return true
    }
    return false
  }

  const rawId = match[1] ?? ''
  const kind = match[2]
  try {
    if (kind === 'grant' && req.method === 'GET') {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const requestId = requestIdOf(rawId)
      const termsHash = url.searchParams.get('terms_hash')
      if (requestId === null || termsHash === null || !HEX.test(termsHash)) {
        json(res, 400, { state: 'bad_request' })
        return true
      }
      if (requestId === 'unknown') {
        json(res, 404, { state: 'unknown' })
        return true
      }
      serveGrant({ decisionStore, res, requestId, termsHash, ...(afterSpendRefusal === undefined ? {} : { afterSpendRefusal }) })
      return true
    }
    if (kind === 'consume' && req.method === 'POST') {
      const requestId = requestIdOf(rawId)
      if (requestId === null) {
        json(res, 400, { state: 'bad_request' })
        return true
      }
      void serveConsume({
        decisionStore,
        req,
        res,
        requestId,
        ...(afterConsume === undefined ? {} : { afterConsume }),
        ...(afterSpendRefusal === undefined ? {} : { afterSpendRefusal }),
      }).catch(() => {
        // A body-stream error is not a store error, but the route still never crashes the process.
        if (!res.writableEnded) json(res, 503, { state: 'unavailable' })
      })
      return true
    }
  } catch {
    // §5, §5a TC21: a store error answers 503 and writes no line; the process stays up.
    if (!res.writableEnded) json(res, 503, { state: 'unavailable' })
    return true
  }
  return false
}
