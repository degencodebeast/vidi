import {
  REFUSAL_HTTP_STATUS,
  type RefusalCode,
  type RequestState as ContractRequestState,
} from './contract.ts'

/**
 * The request states the reducer can hold. `voided` is a transient record on the old version, not a
 * request state: an approved request amended in place returns to `pending`.
 */
export type RequestState = Exclude<ContractRequestState, 'voided'>

export type GrantState = {
  grantId: string
  version: number
  termsHash: string
  decidedBy: string
  decidedAt: string
  consumedAt: string | null
  receiptRef: string | null
  revokedAt: string | null
  voidedAt: string | null
}

export type ApproveAttemptState = {
  attemptId: string
  version: number
  termsHash: string
  actor: string
  startedAt: string
}

export type VoidRecord = {
  fromVersion: number
  toVersion: number
  oldTermsHash: string
  newTermsHash: string
  at: string
}

/**
 * The pure decision state for one request. It is the whole mutable surface the store persists:
 * state, the current terms version, the one live approve attempt and every grant ever issued.
 */
export type Gate = {
  exists: boolean
  requestId: number
  state: RequestState
  version: number
  termsHash: string
  liveAttempt: ApproveAttemptState | null
  grants: GrantState[]
  lastVoid: VoidRecord | null
  whyAsked: boolean
}

export type OutcomeState =
  | RequestState
  | 'granted'
  | 'voided_after_edit'
  | 'stale_terms'
  | 'held_after_approval'
  | 'already_consumed'
  | 'already_decided'
  | 'unknown'
  | 'bad_request'
  | 'no_live_attempt'
  /** Intake only: an already-seen `update_id`, so the create wrote nothing (S7-06). */
  | 'duplicate'

export type Outcome = {
  status: number
  state: OutcomeState
  code: RefusalCode | null
  applied: boolean
  grantId?: string
  currentTermsHash?: string
}

export type DecisionSource = 'lens' | 'voice' | 'telegram' | 'telegram_button' | 'telegram_edit'

export type CreateEvent = {
  type: 'create'
  requestId: number
  termsHash: string
  at: string
  valid: boolean
  refusal?: 'OVER_CAP' | 'BAD_FORMAT' | 'NOT_REQUESTER'
}

export type ApproveEvent = {
  type: 'approve'
  attemptId: string
  termsHash: string
  version?: number
  paired: boolean
  approver: boolean
  actor: string
  at: string
}

export type CancelEvent = {
  type: 'cancel'
  termsHash: string
  version?: number
  paired: boolean
  approver: boolean
}

export type HoldEvent = {
  type: 'hold'
  termsHash?: string
  version?: number
  approver: boolean
  actor: string
  source: DecisionSource
  at: string
}

export type WhyEvent = {
  type: 'why'
  termsHash?: string
  version?: number
  approver: boolean
  source: DecisionSource
  at: string
}

export type AmendEvent = {
  type: 'amend'
  termsHash: string
  overCap: boolean
  originalRequester: boolean
  actor: string
  source: DecisionSource
  at: string
}

export type TimerEvent = {
  type: 'timer'
  attemptId: string
  grantId: string
  at: string
}

export type CheckGrantEvent = {
  type: 'check_grant'
  termsHash: string
}

export type ConsumeEvent = {
  type: 'consume'
  grantId: string
  termsHash: string
  receiptRef: string
  at: string
}

export type DecisionEvent =
  | CreateEvent
  | ApproveEvent
  | CancelEvent
  | HoldEvent
  | WhyEvent
  | AmendEvent
  | TimerEvent
  | CheckGrantEvent
  | ConsumeEvent

type DecisionAction = ApproveEvent | CancelEvent | HoldEvent | WhyEvent | AmendEvent | TimerEvent

export function emptyGate(): Gate {
  return {
    exists: false,
    requestId: 0,
    state: 'pending',
    version: 0,
    termsHash: '',
    liveAttempt: null,
    grants: [],
    lastVoid: null,
    whyAsked: false,
  }
}

function stateOutcome(status: number, state: OutcomeState, grantId?: string): Outcome {
  return grantId === undefined
    ? { status, state, code: null, applied: false }
    : { status, state, code: null, applied: false, grantId }
}

function refusal(code: RefusalCode, applied = false, currentTermsHash?: string): Outcome {
  return currentTermsHash === undefined
    ? { status: REFUSAL_HTTP_STATUS[code], state: 'refused', code, applied }
    : { status: REFUSAL_HTTP_STATUS[code], state: 'refused', code, applied, currentTermsHash }
}

function stale(gate: Gate): { gate: Gate; outcome: Outcome } {
  return { gate, outcome: refusal('STALE_TERMS', false, gate.termsHash) }
}

/** The first event that ended a grant names the answer, so a later end never overwrites an earlier one. */
function endActiveGrant(gate: Gate, kind: 'revoked' | 'voided', at: string): GrantState[] {
  return gate.grants.map((grant) => {
    if (grant.version !== gate.version || grant.termsHash !== gate.termsHash) return grant
    if (grant.consumedAt !== null || grant.revokedAt !== null || grant.voidedAt !== null) return grant
    return kind === 'revoked' ? { ...grant, revokedAt: at } : { ...grant, voidedAt: at }
  })
}

function staleHash(gate: Gate, termsHash: string, version?: number): boolean {
  return termsHash !== gate.termsHash || (version !== undefined && version !== gate.version)
}

function staleOptional(gate: Gate, termsHash?: string, version?: number): boolean {
  return (
    (termsHash !== undefined && termsHash !== gate.termsHash) ||
    (version !== undefined && version !== gate.version)
  )
}

function create(gate: Gate, event: CreateEvent): { gate: Gate; outcome: Outcome } {
  if (gate.exists) return { gate, outcome: refusal('ALREADY_DECIDED') }
  if (!event.valid) {
    const code = event.refusal ?? 'BAD_FORMAT'
    return {
      gate: { ...emptyGate(), exists: true, requestId: event.requestId, state: 'refused' },
      outcome: refusal(code, true),
    }
  }
  return {
    gate: {
      exists: true,
      requestId: event.requestId,
      state: 'pending',
      version: 1,
      termsHash: event.termsHash,
      liveAttempt: null,
      grants: [],
      lastVoid: null,
      whyAsked: false,
    },
    outcome: { status: 201, state: 'pending', code: null, applied: true },
  }
}

function approveRow(gate: Gate, event: ApproveEvent): { gate: Gate; outcome: Outcome } {
  if (gate.state !== 'pending') return { gate, outcome: refusal('ALREADY_DECIDED') }
  const liveAttempt: ApproveAttemptState = {
    attemptId: event.attemptId,
    version: gate.version,
    termsHash: gate.termsHash,
    actor: event.actor,
    startedAt: event.at,
  }
  return {
    gate: { ...gate, state: 'approving', liveAttempt, whyAsked: false },
    outcome: { status: 200, state: 'approving', code: null, applied: true },
  }
}

function cancelRow(gate: Gate): { gate: Gate; outcome: Outcome } {
  if (gate.state !== 'approving') {
    return { gate, outcome: { status: 200, state: gate.state, code: null, applied: false } }
  }
  return {
    gate: { ...gate, state: 'pending', liveAttempt: null },
    outcome: { status: 200, state: 'pending', code: null, applied: true },
  }
}

function holdRow(gate: Gate, event: HoldEvent): { gate: Gate; outcome: Outcome } {
  switch (gate.state) {
    case 'pending':
      return {
        gate: { ...gate, state: 'held', whyAsked: false },
        outcome: { status: 200, state: 'held', code: null, applied: true },
      }
    case 'approving':
      return {
        gate: { ...gate, state: 'held', liveAttempt: null, whyAsked: false },
        outcome: { status: 200, state: 'held', code: null, applied: true },
      }
    case 'approved':
      return {
        gate: { ...gate, state: 'held', grants: endActiveGrant(gate, 'revoked', event.at), whyAsked: false },
        outcome: { status: 200, state: 'held', code: null, applied: true },
      }
    case 'held':
      return { gate, outcome: refusal('ALREADY_DECIDED') }
    default:
      return { gate, outcome: refusal('ALREADY_DECIDED') }
  }
}

function whyRow(gate: Gate): { gate: Gate; outcome: Outcome } {
  return {
    gate: { ...gate, whyAsked: true },
    outcome: { status: 200, state: gate.state, code: null, applied: true },
  }
}

function amendRow(gate: Gate, event: AmendEvent): { gate: Gate; outcome: Outcome } {
  const toVersion = gate.version + 1
  if (event.overCap) {
    return {
      gate: {
        ...gate,
        state: 'refused',
        version: toVersion,
        termsHash: event.termsHash,
        liveAttempt: null,
        grants: endActiveGrant(gate, 'voided', event.at),
        whyAsked: false,
      },
      outcome: refusal('OVER_CAP', true),
    }
  }
  const voiding = gate.state === 'approved'
  return {
    gate: {
      ...gate,
      state: 'pending',
      version: toVersion,
      termsHash: event.termsHash,
      liveAttempt: null,
      grants: voiding ? endActiveGrant(gate, 'voided', event.at) : gate.grants,
      lastVoid: voiding
        ? {
            fromVersion: gate.version,
            toVersion,
            oldTermsHash: gate.termsHash,
            newTermsHash: event.termsHash,
            at: event.at,
          }
        : gate.lastVoid,
      whyAsked: false,
    },
    outcome: { status: 200, state: 'pending', code: null, applied: true },
  }
}

function timerRow(gate: Gate, event: TimerEvent): { gate: Gate; outcome: Outcome } {
  if (gate.state !== 'approving' || gate.liveAttempt?.attemptId !== event.attemptId) {
    return { gate, outcome: stateOutcome(200, 'no_live_attempt') }
  }
  const attempt = gate.liveAttempt
  const grant: GrantState = {
    grantId: event.grantId,
    version: gate.version,
    termsHash: gate.termsHash,
    decidedBy: attempt.actor,
    decidedAt: event.at,
    consumedAt: null,
    receiptRef: null,
    revokedAt: null,
    voidedAt: null,
  }
  return {
    gate: { ...gate, state: 'approved', liveAttempt: null, grants: [...gate.grants, grant] },
    outcome: { status: 200, state: 'approved', code: null, applied: true, grantId: event.grantId },
  }
}

function decide(gate: Gate, event: DecisionAction): { gate: Gate; outcome: Outcome } {
  // Evaluation order, step 1, before any row.
  if (!gate.exists) return { gate, outcome: stateOutcome(404, 'unknown') }
  // Step 2: a timer whose attempt is not live does nothing and writes nothing, in every state.
  if (event.type === 'timer') {
    if (gate.state !== 'approving' || gate.liveAttempt?.attemptId !== event.attemptId) {
      return { gate, outcome: stateOutcome(200, 'no_live_attempt') }
    }
    return timerRow(gate, event)
  }
  // Step 2: a cancel from the allowlisted approver skips steps 3 to 5 for any hash.
  if (event.type === 'cancel' && event.approver) {
    return cancelRow(gate)
  }
  // Step 3: the request is final.
  if (gate.state === 'consumed') return { gate, outcome: refusal('ALREADY_CONSUMED') }
  if (gate.state === 'refused') return { gate, outcome: refusal('ALREADY_DECIDED') }

  switch (event.type) {
    case 'approve': {
      // Step 3: the caller is allowed.
      if (!event.paired) return { gate, outcome: refusal('NOT_PAIRED') }
      if (!event.approver) return { gate, outcome: refusal('NOT_APPROVER') }
      // Step 4: the hash or button version is current.
      if (staleHash(gate, event.termsHash, event.version)) return stale(gate)
      return approveRow(gate, event)
    }
    case 'cancel': {
      // Step 3: the caller is allowed. A cancel never checks the hash (step 2 skips it).
      if (!event.approver) return { gate, outcome: refusal('NOT_APPROVER') }
      return cancelRow(gate)
    }
    case 'hold': {
      if (!event.approver) return { gate, outcome: refusal('NOT_APPROVER') }
      if (staleOptional(gate, event.termsHash, event.version)) return stale(gate)
      return holdRow(gate, event)
    }
    case 'why': {
      if (!event.approver) return { gate, outcome: refusal('NOT_APPROVER') }
      if (staleOptional(gate, event.termsHash, event.version)) return stale(gate)
      return whyRow(gate)
    }
    case 'amend': {
      if (!event.originalRequester) return { gate, outcome: refusal('NOT_ORIGINAL_REQUESTER') }
      return amendRow(gate, event)
    }
  }
}

function checkGrant(gate: Gate, event: CheckGrantEvent): Outcome {
  // Section 5 answer order, first match wins.
  if (!event.termsHash) return stateOutcome(400, 'bad_request')
  if (!gate.exists) return stateOutcome(404, 'unknown')

  // Step 3: the given hash is the hash of a consumed grant.
  const consumed = gate.grants.some((row) => row.termsHash === event.termsHash && row.consumedAt !== null)
  if (consumed) return stateOutcome(409, 'already_consumed')

  // Step 4: the given hash is not current and its version had a grant.
  if (event.termsHash !== gate.termsHash) {
    // When amends bring back an earlier hash, several grants share it; the latest grant issued
    // for that hash decides, because it is the one the runner saw last.
    const grant = gate.grants.findLast((row) => row.termsHash === event.termsHash)
    if (grant !== undefined) {
      // The first event that ended this grant names the answer.
      if (grant.revokedAt !== null) return stateOutcome(409, 'held_after_approval')
      if (grant.voidedAt !== null) return stateOutcome(409, 'voided_after_edit')
    }
  }

  // Step 5: the request is refused.
  if (gate.state === 'refused') return stateOutcome(409, 'refused')

  // Step 6: the given hash is current.
  if (event.termsHash === gate.termsHash) {
    if (gate.state === 'pending' || gate.state === 'approving') return stateOutcome(202, 'pending')
    if (gate.state === 'approved') {
      const grant = gate.grants.find(
        (row) =>
          row.version === gate.version &&
          row.termsHash === gate.termsHash &&
          row.consumedAt === null &&
          row.revokedAt === null &&
          row.voidedAt === null,
      )
      return stateOutcome(200, 'granted', grant?.grantId)
    }
    if (gate.state === 'held') return stateOutcome(403, 'held')
  }

  // Step 7: anything else.
  return stateOutcome(409, 'stale_terms')
}

function consume(gate: Gate, event: ConsumeEvent): { gate: Gate; outcome: Outcome } {
  if (!event.grantId || !event.termsHash || !event.receiptRef) {
    return { gate, outcome: stateOutcome(400, 'bad_request') }
  }
  // Section 5a answer order, first match wins.
  if (!gate.exists) return { gate, outcome: stateOutcome(404, 'unknown') }

  const grant = gate.grants.find((row) => row.grantId === event.grantId)
  if (grant !== undefined) {
    // Step 2: the grant row's own end and hash decide before the request state.
    if (grant.consumedAt !== null) return { gate, outcome: stateOutcome(409, 'already_consumed') }
    if (grant.revokedAt !== null) return { gate, outcome: stateOutcome(409, 'held_after_approval') }
    if (grant.voidedAt !== null) return { gate, outcome: stateOutcome(409, 'voided_after_edit') }
    if (grant.termsHash !== event.termsHash) return { gate, outcome: stateOutcome(409, 'stale_terms') }

    if (gate.state === 'approved' && gate.termsHash === event.termsHash) {
      const grants = gate.grants.map((row) =>
        row.grantId === grant.grantId ? { ...row, consumedAt: event.at, receiptRef: event.receiptRef } : row,
      )
      return {
        gate: { ...gate, state: 'consumed', grants },
        outcome: { status: 200, state: 'consumed', code: null, applied: true, grantId: grant.grantId },
      }
    }
    // The invariants make this branch unreachable; it still answers stale_terms, never 404.
    return { gate, outcome: stateOutcome(409, 'stale_terms') }
  }

  // Step 3: no grant row for this grant id.
  if (gate.state === 'refused') return { gate, outcome: stateOutcome(409, 'refused') }
  if (event.termsHash !== gate.termsHash) return { gate, outcome: stateOutcome(409, 'stale_terms') }
  if (gate.state === 'approving') return { gate, outcome: stateOutcome(409, 'approving') }
  if (gate.state === 'held') return { gate, outcome: stateOutcome(403, 'held') }
  return { gate, outcome: stateOutcome(404, 'unknown') }
}

export function reduce(gate: Gate, event: DecisionEvent): { gate: Gate; outcome: Outcome } {
  switch (event.type) {
    case 'create':
      return create(gate, event)
    case 'check_grant':
      return { gate, outcome: checkGrant(gate, event) }
    case 'consume':
      return consume(gate, event)
    default:
      return decide(gate, event)
  }
}
