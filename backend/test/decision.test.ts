import { test } from 'node:test'
import assert from 'node:assert/strict'
import { emptyGate, reduce, type Gate } from '../src/decision.ts'

const H1 = 'a'.repeat(64)
const H2 = 'b'.repeat(64)
const AT = '2026-11-27T10:00:00.000Z'

function pendingGate(overrides: Partial<Gate> = {}): Gate {
  return {
    exists: true,
    requestId: 12,
    state: 'pending',
    version: 1,
    termsHash: H1,
    liveAttempt: null,
    grants: [],
    lastVoid: null,
    whyAsked: false,
    ...overrides,
  }
}

type ApproveOptions = {
  attemptId?: string
  termsHash?: string
  version?: number
  paired?: boolean
  approver?: boolean
  actor?: string
  at?: string
}

function runApprove(gate: Gate, options: ApproveOptions = {}) {
  return reduce(gate, {
    type: 'approve',
    attemptId: options.attemptId ?? 'attempt-1',
    termsHash: options.termsHash ?? gate.termsHash,
    version: options.version ?? gate.version,
    paired: options.paired ?? true,
    approver: options.approver ?? true,
    actor: options.actor ?? 'approver',
    at: options.at ?? AT,
  })
}

function runTimer(gate: Gate, options: { attemptId?: string; grantId?: string; at?: string } = {}) {
  return reduce(gate, {
    type: 'timer',
    attemptId: options.attemptId ?? 'attempt-1',
    grantId: options.grantId ?? 'grant-1',
    at: options.at ?? AT,
  })
}

function cancel(
  gate: Gate,
  options: { termsHash?: string; version?: number; paired?: boolean; approver?: boolean } = {},
) {
  return reduce(gate, {
    type: 'cancel',
    termsHash: options.termsHash ?? gate.termsHash,
    version: options.version ?? gate.version,
    paired: options.paired ?? true,
    approver: options.approver ?? true,
  })
}

function approvingGate(overrides: Partial<Gate> = {}): Gate {
  const result = runApprove(pendingGate(overrides))
  assert.equal(result.outcome.state, 'approving')
  return result.gate
}

function approvedGate(overrides: Partial<Gate> = {}, grantId = 'grant-1'): Gate {
  const result = runTimer(approvingGate(overrides), { grantId })
  assert.equal(result.outcome.state, 'approved')
  return result.gate
}

function heldGate(overrides: Partial<Gate> = {}): Gate {
  return reduce(pendingGate(overrides), {
    type: 'hold',
    approver: true,
    actor: 'approver',
    source: 'telegram',
    at: AT,
  }).gate
}

function consumedGate(overrides: Partial<Gate> = {}): Gate {
  const approved = approvedGate(overrides)
  const result = reduce(approved, {
    type: 'consume',
    grantId: 'grant-1',
    termsHash: approved.termsHash,
    receiptRef: 'receipt-1',
    at: AT,
  })
  assert.equal(result.outcome.state, 'consumed')
  return result.gate
}

function refusedGate(): Gate {
  return pendingGate({ state: 'refused', version: 0 })
}

function hold(gate: Gate, options: { approver?: boolean; version?: number; termsHash?: string; source?: 'telegram' | 'telegram_button' } = {}) {
  return reduce(gate, {
    type: 'hold',
    approver: options.approver ?? true,
    actor: 'approver',
    source: options.source ?? 'telegram',
    ...(options.version === undefined ? {} : { version: options.version }),
    ...(options.termsHash === undefined ? {} : { termsHash: options.termsHash }),
    at: AT,
  })
}

function why(gate: Gate, options: { approver?: boolean; version?: number } = {}) {
  return reduce(gate, {
    type: 'why',
    approver: options.approver ?? true,
    source: options.version === undefined ? 'telegram' : 'telegram_button',
    ...(options.version === undefined ? {} : { version: options.version }),
    at: AT,
  })
}

function amend(gate: Gate, options: { termsHash?: string; overCap?: boolean; originalRequester?: boolean; source?: 'telegram' | 'telegram_edit' } = {}) {
  return reduce(gate, {
    type: 'amend',
    termsHash: options.termsHash ?? H2,
    overCap: options.overCap ?? false,
    originalRequester: options.originalRequester ?? true,
    actor: 'requester',
    source: options.source ?? 'telegram',
    at: AT,
  })
}

function consume(gate: Gate, options: { grantId?: string; termsHash?: string; receiptRef?: string } = {}) {
  return reduce(gate, {
    type: 'consume',
    grantId: options.grantId ?? 'grant-1',
    termsHash: options.termsHash ?? gate.termsHash,
    receiptRef: options.receiptRef ?? 'receipt-1',
    at: AT,
  })
}

function checkGrant(gate: Gate, termsHash?: string) {
  return reduce(gate, { type: 'check_grant', termsHash: termsHash ?? gate.termsHash })
}

// Section 4 rows.

test('S4-01 a valid under-cap allowlisted create makes a pending request at version 1', () => {
  const { gate, outcome } = reduce(emptyGate(), {
    type: 'create',
    requestId: 12,
    termsHash: H1,
    at: AT,
    valid: true,
  })
  assert.equal(outcome.status, 201)
  assert.equal(outcome.state, 'pending')
  assert.equal(outcome.applied, true)
  assert.equal(gate.exists, true)
  assert.equal(gate.state, 'pending')
  assert.equal(gate.version, 1)
  assert.equal(gate.termsHash, H1)
  assert.deepEqual(gate.grants, [])
})

test('S4-02 an over-cap, bad-format or non-allowlisted create refuses with no card', () => {
  const cases = [
    { refusal: 'OVER_CAP', status: 422 },
    { refusal: 'BAD_FORMAT', status: 422 },
    { refusal: 'NOT_REQUESTER', status: 403 },
  ] as const
  for (const { refusal: code, status } of cases) {
    const { gate, outcome } = reduce(emptyGate(), {
      type: 'create',
      requestId: 12,
      termsHash: '',
      at: AT,
      valid: false,
      refusal: code,
    })
    assert.equal(gate.state, 'refused', `${code} must not leave a card`)
    assert.equal(outcome.code, code)
    assert.equal(outcome.status, status)
    assert.equal(outcome.applied, true)
    assert.deepEqual(gate.grants, [], `${code} must create no grant`)
  }
})

test('S4-03 a paired approver approves the current hash into a 2-second window', () => {
  const { gate, outcome } = runApprove(pendingGate())
  assert.equal(outcome.status, 200)
  assert.equal(outcome.state, 'approving')
  assert.equal(gate.state, 'approving')
  assert.equal(gate.liveAttempt?.attemptId, 'attempt-1')
  assert.equal(gate.liveAttempt?.version, 1)
  assert.equal(gate.liveAttempt?.termsHash, H1)
  assert.deepEqual(gate.grants, [])

  const pending = checkGrant(gate, H1)
  assert.equal(pending.outcome.status, 202)
  assert.equal(pending.outcome.state, 'pending')
})

test('S4-04 the live attempt timer commits to approved and issues a grant', () => {
  const { gate, outcome } = runTimer(approvingGate())
  assert.equal(outcome.state, 'approved')
  assert.equal(gate.state, 'approved')
  assert.equal(gate.liveAttempt, null)
  const grant = gate.grants.find((row) => row.grantId === 'grant-1')
  assert.ok(grant)
  assert.equal(grant?.version, 1)
  assert.equal(grant?.termsHash, H1)
  assert.equal(grant?.decidedBy, 'approver')
  assert.equal(grant?.consumedAt, null)
  assert.equal(grant?.revokedAt, null)
  assert.equal(grant?.voidedAt, null)
})

test('S4-05 a cancel inside the window ends the attempt and writes nothing', () => {
  const { gate, outcome } = cancel(approvingGate())
  assert.equal(outcome.status, 200)
  assert.equal(outcome.state, 'pending')
  assert.equal(outcome.applied, true)
  assert.equal(gate.state, 'pending')
  assert.equal(gate.liveAttempt, null)
  assert.deepEqual(gate.grants, [])
})

test('S4-05 a cancel with a hash that is not current while approving still ends the live attempt', () => {
  const amended = amend(pendingGate(), { termsHash: H2 }).gate
  const approving = runApprove(amended).gate
  assert.equal(approving.state, 'approving')
  assert.equal(approving.version, 2)
  assert.equal(approving.termsHash, H2)

  const result = cancel(approving, { termsHash: H1, version: 1 })
  assert.equal(result.outcome.status, 200)
  assert.equal(result.outcome.state, 'pending')
  assert.equal(result.outcome.code, null)
  assert.equal(result.outcome.applied, true)
  assert.equal(result.gate.state, 'pending')
  assert.equal(result.gate.liveAttempt, null)
  assert.deepEqual(result.gate.grants, [])
})

test('S4-06 a timer from an attempt that is not live does not commit', () => {
  const cancelled = cancel(approvingGate()).gate
  const second = runApprove(cancelled, { attemptId: 'attempt-2' }).gate

  const staleTimer = runTimer(second, { attemptId: 'attempt-1', grantId: 'grant-1' })
  assert.equal(staleTimer.outcome.state, 'no_live_attempt')
  assert.equal(staleTimer.outcome.applied, false)
  assert.equal(staleTimer.gate.state, 'approving')
  assert.equal(staleTimer.gate.liveAttempt?.attemptId, 'attempt-2')
  assert.deepEqual(staleTimer.gate.grants, [])

  const liveTimer = runTimer(staleTimer.gate, { attemptId: 'attempt-2', grantId: 'grant-2' })
  assert.equal(liveTimer.outcome.state, 'approved')
  assert.equal(liveTimer.gate.state, 'approved')
})

test('S4-06 a non-live timer on a consumed or refused request writes nothing and is no refusal', () => {
  for (const gate of [consumedGate(), refusedGate()]) {
    const result = runTimer(gate)
    assert.equal(result.outcome.status, 200)
    assert.equal(result.outcome.state, 'no_live_attempt')
    assert.equal(result.outcome.code, null)
    assert.equal(result.outcome.applied, false)
    assert.deepEqual(result.gate, gate)
  }
})

test('S4-07 a hold during the window ends the attempt and never commits the approve', () => {
  const { gate, outcome } = hold(approvingGate())
  assert.equal(outcome.state, 'held')
  assert.equal(gate.state, 'held')
  assert.equal(gate.liveAttempt, null)
  assert.deepEqual(gate.grants, [])

  const timer = runTimer(gate)
  assert.equal(timer.outcome.state, 'no_live_attempt')
  assert.equal(timer.gate.state, 'held')
  assert.deepEqual(timer.gate.grants, [])
})

test('S4-08 an amend during the window ends the attempt and opens the new terms', () => {
  const { gate, outcome } = amend(approvingGate(), { termsHash: H2 })
  assert.equal(outcome.state, 'pending')
  assert.equal(gate.state, 'pending')
  assert.equal(gate.version, 2)
  assert.equal(gate.termsHash, H2)
  assert.equal(gate.liveAttempt, null)

  const timer = runTimer(gate)
  assert.equal(timer.outcome.state, 'no_live_attempt')
  assert.equal(timer.gate.state, 'pending')
})

test('S4-09 consume during the window answers approving and writes nothing', () => {
  const approving = approvingGate()
  const result = consume(approving, { grantId: 'grant-1', termsHash: H1 })
  assert.equal(result.outcome.status, 409)
  assert.equal(result.outcome.state, 'approving')
  assert.equal(result.outcome.applied, false)
  assert.deepEqual(result.gate, approving)
})

test('S4-10 an over-cap amend refuses from pending, approving and held and ends the attempt', () => {
  const starts = [pendingGate(), approvingGate(), heldGate()]
  for (const start of starts) {
    const { gate, outcome } = amend(start, { termsHash: H2, overCap: true })
    assert.equal(outcome.status, 422)
    assert.equal(outcome.code, 'OVER_CAP')
    assert.equal(outcome.applied, true)
    assert.equal(gate.state, 'refused')
    assert.equal(gate.version, 2)
    assert.equal(gate.liveAttempt, null)
  }
})

test('S4-11 a hold on a refused request is already decided and writes nothing', () => {
  const refused = refusedGate()
  const result = hold(refused)
  assert.equal(result.outcome.status, 409)
  assert.equal(result.outcome.code, 'ALREADY_DECIDED')
  assert.equal(result.outcome.applied, false)
  assert.deepEqual(result.gate, refused)
})

test('S4-12 a second approve during the window is already decided and keeps the live attempt', () => {
  const approving = approvingGate()
  const result = runApprove(approving, { attemptId: 'attempt-2' })
  assert.equal(result.outcome.code, 'ALREADY_DECIDED')
  assert.equal(result.outcome.applied, false)
  assert.equal(result.gate.state, 'approving')
  assert.equal(result.gate.liveAttempt?.attemptId, 'attempt-1')
})

test('S4-13 a hold on a pending request holds it', () => {
  const { gate, outcome } = hold(pendingGate())
  assert.equal(outcome.status, 200)
  assert.equal(outcome.state, 'held')
  assert.equal(outcome.applied, true)
  assert.equal(gate.state, 'held')
})

test('S4-14 a consume with the matching grant and hash consumes once', () => {
  const approved = approvedGate()
  const { gate, outcome } = consume(approved, { grantId: 'grant-1', termsHash: H1 })
  assert.equal(outcome.status, 200)
  assert.equal(outcome.state, 'consumed')
  assert.equal(outcome.applied, true)
  assert.equal(gate.state, 'consumed')
  const grant = gate.grants.find((row) => row.grantId === 'grant-1')
  assert.equal(grant?.consumedAt, AT)
  assert.equal(grant?.receiptRef, 'receipt-1')
})

test('S4-15 an amend on a consumed request is already consumed', () => {
  const consumed = consumedGate()
  const result = amend(consumed, { termsHash: H2 })
  assert.equal(result.outcome.status, 409)
  assert.equal(result.outcome.code, 'ALREADY_CONSUMED')
  assert.equal(result.outcome.applied, false)
  assert.equal(result.gate.state, 'consumed')
  assert.equal(result.gate.termsHash, H1)
})

test('S4-16 a pending amend opens a new version and voids nothing', () => {
  const { gate, outcome } = amend(pendingGate(), { termsHash: H2 })
  assert.equal(outcome.state, 'pending')
  assert.equal(gate.state, 'pending')
  assert.equal(gate.version, 2)
  assert.equal(gate.termsHash, H2)
  assert.equal(gate.lastVoid, null)
  assert.deepEqual(gate.grants, [])
})

test('S4-17 an approved amend voids the approval and returns to pending', () => {
  const approved = approvedGate()
  const { gate, outcome } = amend(approved, { termsHash: H2 })
  assert.equal(outcome.state, 'pending')
  assert.equal(gate.state, 'pending')
  assert.equal(gate.version, 2)
  assert.equal(gate.termsHash, H2)
  const grant = gate.grants.find((row) => row.grantId === 'grant-1')
  assert.equal(grant?.voidedAt, AT)
  assert.equal(gate.lastVoid?.oldTermsHash, H1)
  assert.equal(gate.lastVoid?.newTermsHash, H2)

  const oldGrant = checkGrant(gate, H1)
  assert.equal(oldGrant.outcome.status, 409)
  assert.equal(oldGrant.outcome.state, 'voided_after_edit')
})

test('S4-18 an approved over-cap amend voids the approval and refuses the new terms', () => {
  const approved = approvedGate()
  const { gate, outcome } = amend(approved, { termsHash: H2, overCap: true })
  assert.equal(outcome.status, 422)
  assert.equal(outcome.code, 'OVER_CAP')
  assert.equal(gate.state, 'refused')
  const grant = gate.grants.find((row) => row.grantId === 'grant-1')
  assert.equal(grant?.voidedAt, AT)
})

test('S4-19 a held amend reopens the request as pending', () => {
  const { gate, outcome } = amend(heldGate(), { termsHash: H2 })
  assert.equal(outcome.state, 'pending')
  assert.equal(gate.state, 'pending')
  assert.equal(gate.version, 2)
  assert.equal(gate.termsHash, H2)
})

test('S4-20 a hold after approval revokes the grant and consume answers held_after_approval', () => {
  const approved = approvedGate()
  const { gate, outcome } = hold(approved)
  assert.equal(outcome.state, 'held')
  assert.equal(gate.state, 'held')
  const grant = gate.grants.find((row) => row.grantId === 'grant-1')
  assert.equal(grant?.revokedAt, AT)
  assert.equal(grant?.consumedAt, null)

  const blocked = consume(gate, { grantId: 'grant-1', termsHash: H1 })
  assert.equal(blocked.outcome.status, 409)
  assert.equal(blocked.outcome.state, 'held_after_approval')
  assert.equal(blocked.gate.grants.find((row) => row.grantId === 'grant-1')?.consumedAt, null)
})

test('S4-21 an approve on a held request is already decided', () => {
  const held = heldGate()
  const result = runApprove(held)
  assert.equal(result.outcome.code, 'ALREADY_DECIDED')
  assert.equal(result.gate.state, 'held')
})

test('S4-22 an approve on an approved request is already decided', () => {
  const approved = approvedGate()
  const result = runApprove(approved, { attemptId: 'attempt-2' })
  assert.equal(result.outcome.code, 'ALREADY_DECIDED')
  assert.equal(result.gate.state, 'approved')
})

test('S4-23 a hold on a held request is already decided', () => {
  const held = heldGate()
  const result = hold(held)
  assert.equal(result.outcome.code, 'ALREADY_DECIDED')
  assert.equal(result.gate.state, 'held')
})

test('S4-24 an approve or hold on a consumed request is already consumed', () => {
  const consumed = consumedGate()
  const approveResult = runApprove(consumed)
  assert.equal(approveResult.outcome.code, 'ALREADY_CONSUMED')
  const holdResult = hold(consumed)
  assert.equal(holdResult.outcome.code, 'ALREADY_CONSUMED')
  assert.equal(approveResult.gate.state, 'consumed')
})

test('S4-25 an amend by anyone else is not the original requester', () => {
  for (const gate of [pendingGate(), approvedGate()]) {
    const result = amend(gate, { termsHash: H2, originalRequester: false })
    assert.equal(result.outcome.status, 403)
    assert.equal(result.outcome.code, 'NOT_ORIGINAL_REQUESTER')
    assert.equal(result.outcome.applied, false)
    assert.deepEqual(result.gate, gate)
  }
})

test('S4-26 a hold or why from someone who is not the approver is not the approver', () => {
  const gate = pendingGate()
  const holdResult = hold(gate, { approver: false })
  assert.equal(holdResult.outcome.status, 403)
  assert.equal(holdResult.outcome.code, 'NOT_APPROVER')
  assert.deepEqual(holdResult.gate, gate)

  const whyResult = why(gate, { approver: false })
  assert.equal(whyResult.outcome.status, 403)
  assert.equal(whyResult.outcome.code, 'NOT_APPROVER')
  assert.deepEqual(whyResult.gate, gate)
})

test('S4-27 a Telegram edit of the request message is handled as an amend', () => {
  const pending = amend(pendingGate(), { termsHash: H2, source: 'telegram_edit' })
  assert.equal(pending.outcome.state, 'pending')
  assert.equal(pending.gate.version, 2)
  assert.equal(pending.gate.termsHash, H2)

  const approved = amend(approvedGate(), { termsHash: H2, source: 'telegram_edit' })
  assert.equal(approved.outcome.state, 'pending')
  assert.equal(approved.gate.grants[0]?.voidedAt, AT)
})

test('S4-28 an approve with a hash that is not current is stale terms', () => {
  const gate = pendingGate({ version: 2, termsHash: H2 })
  const result = runApprove(gate, { termsHash: H1 })
  assert.equal(result.outcome.status, 409)
  assert.equal(result.outcome.code, 'STALE_TERMS')
  assert.equal(result.outcome.currentTermsHash, H2)
  assert.equal(result.outcome.applied, false)
  assert.equal(result.gate.state, 'pending')
  assert.equal(result.gate.liveAttempt, null)
})

test('S4-29 a Telegram hold or why button with an old version is stale terms', () => {
  const gate = pendingGate({ version: 2, termsHash: H2 })
  const holdResult = hold(gate, { version: 1, source: 'telegram_button' })
  assert.equal(holdResult.outcome.status, 409)
  assert.equal(holdResult.outcome.code, 'STALE_TERMS')
  assert.equal(holdResult.outcome.currentTermsHash, H2)
  assert.deepEqual(holdResult.gate, gate)

  const whyResult = why(gate, { version: 1 })
  assert.equal(whyResult.outcome.code, 'STALE_TERMS')
  assert.deepEqual(whyResult.gate, gate)
})

test('S4-30 why leaves the request unchanged and keeps a running approve window', () => {
  const starts = [pendingGate(), approvingGate(), approvedGate(), heldGate()]
  for (const start of starts) {
    const result = why(start)
    assert.equal(result.outcome.status, 200)
    assert.equal(result.outcome.state, start.state)
    assert.equal(result.outcome.applied, true)
    assert.equal(result.gate.state, start.state)
    assert.equal(result.gate.whyAsked, true)
  }
  const approving = why(approvingGate())
  assert.equal(approving.gate.liveAttempt?.attemptId, 'attempt-1')
})

test('S4-31 why on a consumed request is already consumed', () => {
  const consumed = consumedGate()
  const result = why(consumed)
  assert.equal(result.outcome.status, 409)
  assert.equal(result.outcome.code, 'ALREADY_CONSUMED')
  assert.equal(result.outcome.applied, false)
})

test('S4-32 a cancel outside the window is a no-op', () => {
  for (const gate of [pendingGate(), approvedGate(), heldGate()]) {
    const result = cancel(gate)
    assert.equal(result.outcome.status, 200)
    assert.equal(result.outcome.state, gate.state)
    assert.equal(result.outcome.applied, false)
    assert.deepEqual(result.gate, gate)
  }
})

test('S4-32 a cancel with a hash that is not current outside the window is a no-op', () => {
  const gate = pendingGate({ version: 2, termsHash: H2 })
  const result = cancel(gate, { termsHash: H1, version: 1 })
  assert.equal(result.outcome.status, 200)
  assert.equal(result.outcome.state, 'pending')
  assert.equal(result.outcome.code, null)
  assert.equal(result.outcome.applied, false)
  assert.deepEqual(result.gate, gate)
})

test('S4-32 a cancel on a consumed or refused request answers 200 and writes nothing', () => {
  for (const gate of [consumedGate(), refusedGate()]) {
    const result = cancel(gate)
    assert.equal(result.outcome.status, 200)
    assert.equal(result.outcome.state, gate.state)
    assert.equal(result.outcome.code, null)
    assert.equal(result.outcome.applied, false)
    assert.deepEqual(result.gate, gate)
  }
})

test('S4-33 approve, amend, over-cap amend or why on a refused request is already decided', () => {
  const refused = refusedGate()
  const results = [runApprove(refused), amend(refused), amend(refused, { overCap: true }), why(refused)]
  for (const result of results) {
    assert.equal(result.outcome.status, 409)
    assert.equal(result.outcome.code, 'ALREADY_DECIDED')
    assert.equal(result.outcome.applied, false)
    assert.equal(result.gate.state, 'refused')
  }
})

test('S4-34 amend, approve, hold, why, cancel, check grant or consume on no request is unknown', () => {
  const events = [
    amend(emptyGate()),
    runApprove(emptyGate()),
    hold(emptyGate()),
    why(emptyGate()),
    reduce(emptyGate(), { type: 'cancel', termsHash: '', paired: true, approver: true }),
    checkGrant(emptyGate(), H1),
    consume(emptyGate(), { termsHash: H1 }),
  ]
  for (const result of events) {
    assert.equal(result.outcome.status, 404)
    assert.equal(result.outcome.state, 'unknown')
    assert.equal(result.outcome.applied, false)
  }
})

// Evaluation order.

test('EO (1) no such request answers unknown before any other check', () => {
  const result = runApprove(emptyGate(), { paired: false, approver: false, termsHash: H1 })
  assert.equal(result.outcome.status, 404)
  assert.equal(result.outcome.state, 'unknown')
})

test('EO (2) a final request is refused by its final code before caller permission', () => {
  const consumed = consumedGate()
  const unpairedApprove = runApprove(consumed, { paired: false })
  assert.equal(unpairedApprove.outcome.code, 'ALREADY_CONSUMED')

  const nonApproverHold = hold(refusedGate(), { approver: false })
  assert.equal(nonApproverHold.outcome.code, 'ALREADY_DECIDED')
})

test('EO (3) caller permission is checked before hash or button staleness', () => {
  const gate = pendingGate({ version: 2, termsHash: H2 })

  const unpaired = runApprove(gate, { paired: false, termsHash: H1 })
  assert.equal(unpaired.outcome.code, 'NOT_PAIRED')

  const nonApprover = hold(gate, { approver: false, version: 1, source: 'telegram_button' })
  assert.equal(nonApprover.outcome.code, 'NOT_APPROVER')

  const nonOriginal = amend(approvedGate(), { termsHash: H2, originalRequester: false })
  assert.equal(nonOriginal.outcome.code, 'NOT_ORIGINAL_REQUESTER')
})

test('EO (4) a stale hash is checked before the state row', () => {
  const held = heldGate()
  const staleApprove = runApprove(held, { termsHash: H2 })
  assert.equal(staleApprove.outcome.code, 'STALE_TERMS')

  const currentApprove = runApprove(held, { termsHash: H1 })
  assert.equal(currentApprove.outcome.code, 'ALREADY_DECIDED')
})

// Section 5, grant gate.

test('S5-01 pending and approving answer 202 pending', () => {
  const pending = checkGrant(pendingGate(), H1)
  assert.equal(pending.outcome.status, 202)
  assert.equal(pending.outcome.state, 'pending')

  const approving = checkGrant(approvingGate(), H1)
  assert.equal(approving.outcome.status, 202)
  assert.equal(approving.outcome.state, 'pending')
})

test('S5-02 an active approval answers 200 granted and repeats the same grant id', () => {
  const first = checkGrant(approvedGate({}, 'grant-7'), H1)
  assert.equal(first.outcome.status, 200)
  assert.equal(first.outcome.state, 'granted')
  assert.equal(first.outcome.grantId, 'grant-7')

  const second = checkGrant(first.gate, H1)
  assert.equal(second.outcome.status, 200)
  assert.equal(second.outcome.grantId, 'grant-7')
})

test('S5-03 a held request answers 403 held', () => {
  const result = checkGrant(heldGate(), H1)
  assert.equal(result.outcome.status, 403)
  assert.equal(result.outcome.state, 'held')
})

test('S5-04 an approval voided by an amend answers 409 voided_after_edit', () => {
  const gate = amend(approvedGate(), { termsHash: H2 }).gate
  const result = checkGrant(gate, H1)
  assert.equal(result.outcome.status, 409)
  assert.equal(result.outcome.state, 'voided_after_edit')
})

test('S5-05 a hash that was never approved answers 409 stale_terms', () => {
  const result = checkGrant(pendingGate(), H2)
  assert.equal(result.outcome.status, 409)
  assert.equal(result.outcome.state, 'stale_terms')
})

test('S5-06 a consumed hash answers 409 already_consumed', () => {
  const result = checkGrant(consumedGate(), H1)
  assert.equal(result.outcome.status, 409)
  assert.equal(result.outcome.state, 'already_consumed')
})

test('S5-07 the first event that ended a grant names the answer after an amend', () => {
  const approved = approvedGate()
  const held = hold(approved).gate
  const amended = amend(held, { termsHash: H2 }).gate

  const beforeAmend = checkGrant(held, H1)
  assert.equal(beforeAmend.outcome.status, 403)
  assert.equal(beforeAmend.outcome.state, 'held')

  const oldHash = checkGrant(amended, H1)
  assert.equal(oldHash.outcome.status, 409)
  assert.equal(oldHash.outcome.state, 'held_after_approval')

  const currentHash = checkGrant(amended, H2)
  assert.equal(currentHash.outcome.status, 202)
  assert.equal(currentHash.outcome.state, 'pending')
})

test('S5 (4) the latest grant for a hash that came back decides', () => {
  const H3 = 'c'.repeat(64)
  const revoked = hold(approvedGate({}, 'grant-1')).gate
  assert.equal(revoked.grants.find((row) => row.grantId === 'grant-1')?.revokedAt, AT)

  const backToH1 = amend(amend(revoked, { termsHash: H2 }).gate, { termsHash: H1 }).gate
  assert.equal(backToH1.termsHash, H1)

  const second = runTimer(runApprove(backToH1, { attemptId: 'attempt-2' }).gate, {
    attemptId: 'attempt-2',
    grantId: 'grant-2',
  })
  assert.equal(second.outcome.state, 'approved')

  const voided = amend(second.gate, { termsHash: H3 }).gate
  assert.equal(voided.grants.find((row) => row.grantId === 'grant-1')?.revokedAt, AT)
  assert.equal(voided.grants.find((row) => row.grantId === 'grant-2')?.voidedAt, AT)

  const result = checkGrant(voided, H1)
  assert.equal(result.outcome.status, 409)
  assert.equal(result.outcome.state, 'voided_after_edit')
})

test('S5-08 a refused request answers 409 refused', () => {
  const result = checkGrant(refusedGate(), H1)
  assert.equal(result.outcome.status, 409)
  assert.equal(result.outcome.state, 'refused')
})

test('S5-09 no such request answers 404 unknown', () => {
  const result = checkGrant(emptyGate(), H1)
  assert.equal(result.outcome.status, 404)
  assert.equal(result.outcome.state, 'unknown')
})

test('S5-10 a missing terms hash answers 400 bad_request', () => {
  const result = reduce(pendingGate(), { type: 'check_grant', termsHash: '' })
  assert.equal(result.outcome.status, 400)
  assert.equal(result.outcome.state, 'bad_request')
})

test('S5 (4) an over-cap amend voided grant answers voided_after_edit before refused', () => {
  const gate = amend(approvedGate(), { termsHash: H2, overCap: true }).gate
  assert.equal(gate.state, 'refused')
  const result = checkGrant(gate, H1)
  assert.equal(result.outcome.status, 409)
  assert.equal(result.outcome.state, 'voided_after_edit')
})

test('S5 (4) a held-then-amended grant answers held_after_approval before refused', () => {
  const revoked = hold(approvedGate()).gate
  const gate = amend(revoked, { termsHash: H2, overCap: true }).gate
  assert.equal(gate.state, 'refused')
  const result = checkGrant(gate, H1)
  assert.equal(result.outcome.status, 409)
  assert.equal(result.outcome.state, 'held_after_approval')
})

test('S5 (7) a non-current hash with no grant answers stale_terms on held and approving', () => {
  for (const gate of [heldGate(), approvingGate()]) {
    const result = checkGrant(gate, H2)
    assert.equal(result.outcome.status, 409)
    assert.equal(result.outcome.state, 'stale_terms')
  }
})

// Section 5a, consume.

test('S5a-01 the first consume of an active grant answers 200 consumed', () => {
  const result = consume(approvedGate(), { grantId: 'grant-1', termsHash: H1 })
  assert.equal(result.outcome.status, 200)
  assert.equal(result.outcome.state, 'consumed')
  assert.equal(result.outcome.grantId, 'grant-1')
})

test('S5a-02 a repeat consume answers 409 already_consumed', () => {
  const consumed = consumedGate()
  const result = consume(consumed, { grantId: 'grant-1', termsHash: H1 })
  assert.equal(result.outcome.status, 409)
  assert.equal(result.outcome.state, 'already_consumed')
})

test('S5a-03 a grant voided by an amend answers 409 voided_after_edit', () => {
  const gate = amend(approvedGate(), { termsHash: H2 }).gate
  const result = consume(gate, { grantId: 'grant-1', termsHash: H1 })
  assert.equal(result.outcome.status, 409)
  assert.equal(result.outcome.state, 'voided_after_edit')
})

test('S5a-04 a hash that was never approved answers 409 stale_terms', () => {
  const approved = approvedGate()
  const result = consume(approved, { grantId: 'grant-unknown', termsHash: H2 })
  assert.equal(result.outcome.status, 409)
  assert.equal(result.outcome.state, 'stale_terms')
})

test('S5a-05 a grant that was never issued on a held request answers 403 held', () => {
  const result = consume(heldGate(), { grantId: 'grant-unknown', termsHash: H1 })
  assert.equal(result.outcome.status, 403)
  assert.equal(result.outcome.state, 'held')
})

test('S5a-06 a grant revoked by a hold after approval answers 409 held_after_approval', () => {
  const result = consume(hold(approvedGate()).gate, { grantId: 'grant-1', termsHash: H1 })
  assert.equal(result.outcome.status, 409)
  assert.equal(result.outcome.state, 'held_after_approval')
})

test('S5a-07 consume during the approve window answers 409 approving', () => {
  const result = consume(approvingGate(), { grantId: 'grant-unknown', termsHash: H1 })
  assert.equal(result.outcome.status, 409)
  assert.equal(result.outcome.state, 'approving')
})

test('S5a-08 consume on a refused request answers 409 refused', () => {
  const result = consume(refusedGate(), { grantId: 'grant-unknown', termsHash: H1 })
  assert.equal(result.outcome.status, 409)
  assert.equal(result.outcome.state, 'refused')
})

test('S5a-09 a consume with a missing body field answers 400 bad_request', () => {
  const noGrant = reduce(approvedGate(), { type: 'consume', grantId: '', termsHash: H1, receiptRef: 'receipt-1', at: AT })
  assert.equal(noGrant.outcome.status, 400)
  assert.equal(noGrant.outcome.state, 'bad_request')

  const noReceipt = reduce(approvedGate(), { type: 'consume', grantId: 'grant-1', termsHash: H1, receiptRef: '', at: AT })
  assert.equal(noReceipt.outcome.status, 400)
})

test('S5a-10 consume while pending answers 404 unknown', () => {
  const result = consume(pendingGate(), { grantId: 'grant-unknown', termsHash: H1 })
  assert.equal(result.outcome.status, 404)
  assert.equal(result.outcome.state, 'unknown')
})

test('S5a (2) a grant voided by an over-cap amend answers voided_after_edit before refused', () => {
  const gate = amend(approvedGate(), { termsHash: H2, overCap: true }).gate
  assert.equal(gate.state, 'refused')
  const result = consume(gate, { grantId: 'grant-1', termsHash: H1 })
  assert.equal(result.outcome.status, 409)
  assert.equal(result.outcome.state, 'voided_after_edit')
})

test('S5a (2) a grant revoked by a hold then amended answers held_after_approval before refused', () => {
  const revoked = hold(approvedGate()).gate
  const gate = amend(revoked, { termsHash: H2, overCap: true }).gate
  assert.equal(gate.state, 'refused')
  const result = consume(gate, { grantId: 'grant-1', termsHash: H1 })
  assert.equal(result.outcome.status, 409)
  assert.equal(result.outcome.state, 'held_after_approval')
})

test('S5a (3) a non-current hash with no grant answers stale_terms before approving or held', () => {
  const approving = consume(approvingGate(), { grantId: 'grant-unknown', termsHash: H2 })
  assert.equal(approving.outcome.status, 409)
  assert.equal(approving.outcome.state, 'stale_terms')

  const held = consume(heldGate(), { grantId: 'grant-unknown', termsHash: H2 })
  assert.equal(held.outcome.status, 409)
  assert.equal(held.outcome.state, 'stale_terms')
})
