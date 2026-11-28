import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { RefusalRecord } from '../src/contract.ts'
import { DecisionStore, type CreateRequestInput, type DecisionResult } from '../src/store.ts'
import type { Terms } from '../src/terms.ts'
import { termsHash } from '../src/terms.ts'
import { parseRefusalsLog } from '../../scripts/refusal-count.ts'

const GROUP = -100
const APPROVER = '11'
const TEAMMATE = '22'
const T0 = new Date('2026-11-27T10:00:00.000Z')
const T1 = new Date('2026-11-27T10:00:10.000Z')
const T2 = new Date('2026-11-27T10:00:12.000Z')
const T3 = new Date('2026-11-27T10:00:20.000Z')

const USDC = (amountMinor: number, payee = 'Test Vendor A', reason = 'Q4 hosting'): Terms => ({
  amountMinor,
  currency: 'USDC',
  payee,
  reason,
})

function openStore(): { store: DecisionStore; dir: string; logPath: string } {
  const dir = mkdtempSync(join(tmpdir(), 'aoh-store-'))
  const logPath = join(dir, 'refusals.log')
  return { store: new DecisionStore(':memory:', { refusalsPath: logPath }), dir, logPath }
}

function create(store: DecisionStore, terms: Terms, overrides: Partial<CreateRequestInput> = {}): DecisionResult {
  return store.create({
    chatId: GROUP,
    requester: TEAMMATE,
    requesterKind: 'human',
    requestMessageId: 5,
    terms,
    now: T0,
    valid: true,
    actor: TEAMMATE,
    source: 'telegram',
    ...overrides,
  })
}

function approve(store: DecisionStore, requestId: number, hash: string, overrides: Record<string, unknown> = {}): DecisionResult {
  return store.approve({
    requestId,
    attemptId: 'attempt-1',
    termsHash: hash,
    version: 1,
    paired: true,
    approver: true,
    actor: APPROVER,
    source: 'lens',
    now: T1,
    ...overrides,
  })
}

function timer(store: DecisionStore, requestId: number, attemptId = 'attempt-1', grantId = 'grant-1', now = T2): DecisionResult {
  return store.timer({ requestId, attemptId, grantId, now })
}

function approveAndGrant(store: DecisionStore, requestId: number, hash: string): DecisionResult {
  assert.equal(approve(store, requestId, hash).state, 'approving')
  const committed = timer(store, requestId)
  assert.equal(committed.state, 'approved')
  return committed
}

function logRecords(path: string): RefusalRecord[] {
  if (!existsSync(path)) return []
  return parseRefusalsLog(readFileSync(path, 'utf8'))
}

function refusalRows(store: DecisionStore): RefusalRecord[] {
  return store.refusals()
}

// ---------------------------------------------------------------- S4-03

test('S4-03 approve with the matching hash opens a live attempt and issues no grant', () => {
  const { store, logPath } = openStore()
  const terms = USDC(7_800_000_000)
  const hash = termsHash(terms)
  const created = create(store, terms)
  assert.equal(created.status, 201)
  assert.equal(created.state, 'pending')
  const id = created.requestId

  const result = approve(store, id, hash)
  assert.equal(result.status, 200)
  assert.equal(result.state, 'approving')
  assert.equal(result.applied, true)

  const request = store.get(id)
  assert.equal(request?.state, 'approving')
  assert.equal(request?.approveAttemptId, 'attempt-1')

  const attempts = store.attempts(id)
  assert.equal(attempts.length, 1)
  assert.equal(attempts[0]?.approve_attempt_id, 'attempt-1')
  assert.equal(attempts[0]?.version, 1)
  assert.equal(attempts[0]?.terms_hash, hash)
  assert.equal(attempts[0]?.started_at, T1.toISOString())
  assert.equal(attempts[0]?.ends_at, new Date(T1.getTime() + 2000).toISOString())
  assert.equal(attempts[0]?.ended_at, null)

  assert.deepEqual(store.grants(id), [])
  assert.equal(store.checkGrant({ requestId: id, termsHash: hash }).state, 'pending')
  assert.equal(store.checkGrant({ requestId: id, termsHash: hash }).status, 202)
  assert.deepEqual(refusalRows(store), [])
  assert.deepEqual(logRecords(logPath), [])
  store.close()
})

// ---------------------------------------------------------------- S4-05

test('S4-05 cancel ends the live attempt and writes nothing', () => {
  const { store, logPath } = openStore()
  const terms = USDC(7_800_000_000)
  const hash = termsHash(terms)
  const id = create(store, terms).requestId
  approve(store, id, hash)

  const result = store.cancel({
    requestId: id,
    termsHash: hash,
    version: 1,
    paired: true,
    approver: true,
    actor: APPROVER,
    source: 'lens',
    now: T2,
  })
  assert.equal(result.status, 200)
  assert.equal(result.state, 'pending')
  assert.equal(result.applied, true)

  assert.equal(store.get(id)?.state, 'pending')
  assert.equal(store.get(id)?.approveAttemptId, null)
  assert.deepEqual(store.grants(id), [])
  assert.equal(store.attempts(id)[0]?.ended_at, T2.toISOString())
  assert.deepEqual(refusalRows(store), [])
  assert.deepEqual(logRecords(logPath), [])
  store.close()
})

// ---------------------------------------------------------------- S4-07

test('S4-07 hold during the window holds the card, ends the attempt and issues no grant', () => {
  const { store } = openStore()
  const terms = USDC(7_800_000_000)
  const hash = termsHash(terms)
  const id = create(store, terms).requestId
  approve(store, id, hash)

  const result = store.hold({
    requestId: id,
    termsHash: hash,
    version: 1,
    approver: true,
    actor: APPROVER,
    source: 'lens',
    now: T2,
  })
  assert.equal(result.status, 200)
  assert.equal(result.state, 'held')
  assert.equal(result.applied, true)

  assert.equal(store.get(id)?.state, 'held')
  assert.equal(store.get(id)?.approveAttemptId, null)
  assert.equal(store.attempts(id)[0]?.ended_at, T2.toISOString())
  assert.deepEqual(store.grants(id), [])
  assert.equal(store.checkGrant({ requestId: id, termsHash: hash }).state, 'held')
  store.close()
})

// ---------------------------------------------------------------- S4-08

test('S4-08 amend during the window starts a new version and ends the attempt', () => {
  const { store } = openStore()
  const terms = USDC(7_800_000_000)
  const oldHash = termsHash(terms)
  const id = create(store, terms).requestId
  approve(store, id, oldHash)

  const nextTerms = USDC(9_000_000_000)
  const result = store.amend({
    requestId: id,
    terms: nextTerms,
    overCap: false,
    originalRequester: true,
    actor: TEAMMATE,
    source: 'telegram',
    now: T2,
  })
  assert.equal(result.status, 200)
  assert.equal(result.state, 'pending')
  assert.equal(result.applied, true)

  const request = store.get(id)
  assert.equal(request?.state, 'pending')
  assert.equal(request?.version, 2)
  assert.equal(request?.termsHash, termsHash(nextTerms))
  assert.equal(request?.amountMinor, 9_000_000_000)
  assert.equal(request?.approveAttemptId, null)

  const versions = store.versions(id)
  assert.equal(versions.length, 2)
  assert.equal(versions[0]?.terms_hash, oldHash)
  assert.equal(versions[1]?.terms_hash, termsHash(nextTerms))
  assert.equal(versions[1]?.version, 2)

  assert.equal(store.attempts(id)[0]?.ended_at, T2.toISOString())
  assert.deepEqual(store.grants(id), [])
  assert.equal(store.checkGrant({ requestId: id, termsHash: oldHash }).state, 'stale_terms')
  assert.equal(store.checkGrant({ requestId: id, termsHash: termsHash(nextTerms) }).state, 'pending')
  store.close()
})

// ---------------------------------------------------------------- S4-10

test('S4-10 amend to over cap from pending refuses the new terms and logs OVER_CAP', () => {
  const { store, logPath } = openStore()
  const terms = USDC(7_800_000_000)
  const id = create(store, terms).requestId

  const result = store.amend({
    requestId: id,
    terms: USDC(24_000_000_000),
    overCap: true,
    originalRequester: true,
    actor: TEAMMATE,
    source: 'telegram',
    now: T1,
  })
  assert.equal(result.status, 422)
  assert.equal(result.state, 'refused')
  assert.equal(result.code, 'OVER_CAP')
  assert.equal(result.applied, true)

  assert.equal(store.get(id)?.state, 'refused')
  assert.equal(store.get(id)?.version, 2)
  assert.deepEqual(store.grants(id), [])

  const rows = refusalRows(store)
  assert.equal(rows.length, 1)
  assert.equal(rows[0]?.code, 'OVER_CAP')
  assert.equal(rows[0]?.http_status, 422)
  assert.equal(rows[0]?.request_id, id)
  assert.equal(rows[0]?.source, 'telegram')
  assert.equal(rows[0]?.actor, TEAMMATE)
  const lines = logRecords(logPath)
  assert.equal(lines.length, 1)
  assert.deepEqual(lines[0], rows[0])
  store.close()
})

test('S4-10 amend to over cap during the window ends the attempt before refusing', () => {
  const { store } = openStore()
  const terms = USDC(7_800_000_000)
  const hash = termsHash(terms)
  const id = create(store, terms).requestId
  approve(store, id, hash)

  const result = store.amend({
    requestId: id,
    terms: USDC(24_000_000_000),
    overCap: true,
    originalRequester: true,
    actor: TEAMMATE,
    source: 'telegram',
    now: T2,
  })
  assert.equal(result.state, 'refused')
  assert.equal(store.get(id)?.state, 'refused')
  assert.equal(store.get(id)?.approveAttemptId, null)
  assert.equal(store.attempts(id)[0]?.ended_at, T2.toISOString())
  assert.deepEqual(store.grants(id), [])
  store.close()
})

test('S4-10 amend to over cap from held refuses the new terms', () => {
  const { store } = openStore()
  const terms = USDC(7_800_000_000)
  const id = create(store, terms).requestId
  store.hold({
    requestId: id,
    approver: true,
    actor: APPROVER,
    source: 'telegram',
    now: T1,
  })
  assert.equal(store.get(id)?.state, 'held')

  const result = store.amend({
    requestId: id,
    terms: USDC(24_000_000_000),
    overCap: true,
    originalRequester: true,
    actor: TEAMMATE,
    source: 'telegram',
    now: T2,
  })
  assert.equal(result.status, 422)
  assert.equal(result.code, 'OVER_CAP')
  assert.equal(store.get(id)?.state, 'refused')
  assert.equal(store.get(id)?.version, 2)
  store.close()
})

// ---------------------------------------------------------------- S4-13

test('S4-13 hold from pending holds the request and logs no refusal', () => {
  const { store, logPath } = openStore()
  const terms = USDC(7_800_000_000)
  const hash = termsHash(terms)
  const id = create(store, terms).requestId

  const result = store.hold({
    requestId: id,
    termsHash: hash,
    version: 1,
    approver: true,
    actor: APPROVER,
    source: 'telegram',
    now: T1,
  })
  assert.equal(result.status, 200)
  assert.equal(result.state, 'held')
  assert.equal(result.applied, true)

  assert.equal(store.get(id)?.state, 'held')
  assert.equal(store.checkGrant({ requestId: id, termsHash: hash }).state, 'held')
  assert.equal(store.checkGrant({ requestId: id, termsHash: hash }).status, 403)
  assert.deepEqual(refusalRows(store), [])
  assert.deepEqual(logRecords(logPath), [])
  store.close()
})

// ---------------------------------------------------------------- S4-14

test('S4-14 consume with the matching grant consumes once and records the receipt', () => {
  const { store } = openStore()
  const terms = USDC(7_800_000_000)
  const hash = termsHash(terms)
  const id = create(store, terms).requestId
  approveAndGrant(store, id, hash)

  const result = store.consume({
    requestId: id,
    grantId: 'grant-1',
    termsHash: hash,
    receiptRef: 'receipt-1',
    now: T3,
    actor: 'spender',
    source: 'consume',
  })
  assert.equal(result.status, 200)
  assert.equal(result.state, 'consumed')
  assert.equal(result.applied, true)

  assert.equal(store.get(id)?.state, 'consumed')
  const grant = store.grants(id)[0]
  assert.equal(grant?.grant_id, 'grant-1')
  assert.equal(grant?.decided_by, APPROVER)
  assert.equal(grant?.decided_at, T2.toISOString())
  assert.equal(grant?.consumed_at, T3.toISOString())
  assert.equal(grant?.receipt_ref, 'receipt-1')
  assert.equal(grant?.revoked_at, null)
  assert.equal(grant?.voided_at, null)

  const second = store.consume({
    requestId: id,
    grantId: 'grant-1',
    termsHash: hash,
    receiptRef: 'receipt-2',
    now: T3,
    actor: 'spender',
    source: 'consume',
  })
  assert.equal(second.status, 409)
  assert.equal(second.state, 'already_consumed')
  assert.equal(second.applied, false)
  assert.equal(store.grants(id)[0]?.receipt_ref, 'receipt-1')
  store.close()
})

// ---------------------------------------------------------------- S4-17

test('S4-17 amend after approval voids the old grant and returns the request to pending', () => {
  const { store } = openStore()
  const terms = USDC(7_800_000_000)
  const oldHash = termsHash(terms)
  const id = create(store, terms).requestId
  approveAndGrant(store, id, oldHash)

  const nextTerms = USDC(9_000_000_000)
  const result = store.amend({
    requestId: id,
    terms: nextTerms,
    overCap: false,
    originalRequester: true,
    actor: TEAMMATE,
    source: 'telegram',
    now: T3,
  })
  assert.equal(result.state, 'pending')
  assert.equal(result.applied, true)

  const request = store.get(id)
  assert.equal(request?.state, 'pending')
  assert.equal(request?.version, 2)
  assert.equal(request?.termsHash, termsHash(nextTerms))

  const grant = store.grants(id)[0]
  assert.equal(grant?.voided_at, T3.toISOString())
  assert.equal(grant?.revoked_at, null)
  assert.equal(grant?.consumed_at, null)

  assert.equal(store.versions(id).length, 2)
  assert.equal(store.checkGrant({ requestId: id, termsHash: oldHash }).state, 'voided_after_edit')
  assert.equal(store.checkGrant({ requestId: id, termsHash: termsHash(nextTerms) }).state, 'pending')
  store.close()
})

// ---------------------------------------------------------------- S4-18

test('S4-18 amend to over cap after approval voids the approval and refuses the new terms', () => {
  const { store } = openStore()
  const terms = USDC(7_800_000_000)
  const hash = termsHash(terms)
  const id = create(store, terms).requestId
  approveAndGrant(store, id, hash)

  const result = store.amend({
    requestId: id,
    terms: USDC(24_000_000_000),
    overCap: true,
    originalRequester: true,
    actor: TEAMMATE,
    source: 'telegram',
    now: T3,
  })
  assert.equal(result.status, 422)
  assert.equal(result.state, 'refused')
  assert.equal(result.code, 'OVER_CAP')

  assert.equal(store.get(id)?.state, 'refused')
  const grant = store.grants(id)[0]
  assert.equal(grant?.voided_at, T3.toISOString())
  assert.equal(grant?.revoked_at, null)
  assert.equal(refusalRows(store).length, 1)
  assert.equal(refusalRows(store)[0]?.code, 'OVER_CAP')
  store.close()
})

// ---------------------------------------------------------------- S4-20

test('S4-20 hold after approval revokes the grant and a later consume answers held_after_approval', () => {
  const { store } = openStore()
  const terms = USDC(7_800_000_000)
  const hash = termsHash(terms)
  const id = create(store, terms).requestId
  approveAndGrant(store, id, hash)

  const result = store.hold({
    requestId: id,
    termsHash: hash,
    version: 1,
    approver: true,
    actor: APPROVER,
    source: 'telegram',
    now: T3,
  })
  assert.equal(result.status, 200)
  assert.equal(result.state, 'held')
  assert.equal(result.applied, true)

  assert.equal(store.get(id)?.state, 'held')
  const grant = store.grants(id)[0]
  assert.equal(grant?.revoked_at, T3.toISOString())
  assert.equal(grant?.consumed_at, null)
  assert.equal(grant?.voided_at, null)

  const blocked = store.consume({
    requestId: id,
    grantId: 'grant-1',
    termsHash: hash,
    receiptRef: 'receipt-late',
    now: new Date(T3.getTime() + 1000),
    actor: 'spender',
    source: 'consume',
  })
  assert.equal(blocked.status, 409)
  assert.equal(blocked.state, 'held_after_approval')
  assert.equal(store.grants(id)[0]?.consumed_at, null)
  assert.equal(store.grants(id)[0]?.receipt_ref, null)
  store.close()
})

// ---------------------------------------------------------------- §12 W1

test('§12 W1 one writer: every refusal row has exactly one matching refusals.log line', () => {
  const { store, logPath } = openStore()
  const terms = USDC(7_800_000_000)
  const hash = termsHash(terms)
  const id = create(store, terms).requestId

  store.approve({
    requestId: id,
    attemptId: 'attempt-1',
    termsHash: hash,
    version: 1,
    paired: false,
    approver: true,
    actor: APPROVER,
    source: 'lens',
    now: T1,
  })
  store.hold({
    requestId: id,
    termsHash: hash,
    version: 1,
    approver: false,
    actor: TEAMMATE,
    source: 'telegram',
    now: T1,
  })
  store.amend({
    requestId: id,
    terms: terms,
    overCap: false,
    originalRequester: false,
    actor: APPROVER,
    source: 'telegram',
    now: T1,
  })
  store.create({
    chatId: GROUP,
    requester: TEAMMATE,
    requesterKind: 'human',
    requestMessageId: 6,
    terms: USDC(24_000_000_000),
    now: T1,
    valid: false,
    refusal: 'OVER_CAP',
    actor: TEAMMATE,
    source: 'telegram',
  })

  const rows = refusalRows(store)
  const lines = logRecords(logPath)
  assert.equal(rows.length, 4)
  assert.equal(lines.length, 4)
  assert.deepEqual(lines, rows)
  assert.deepEqual(
    rows.map((row) => row.code),
    ['NOT_PAIRED', 'NOT_APPROVER', 'NOT_ORIGINAL_REQUESTER', 'OVER_CAP'],
  )
  store.close()
})

// ---------------------------------------------------------------- §12 W2

test('§12 W2 version keying: a stale hash or button version is refused and changes nothing', () => {
  const { store } = openStore()
  const terms = USDC(7_800_000_000)
  const oldHash = termsHash(terms)
  const id = create(store, terms).requestId
  const nextTerms = USDC(9_000_000_000)
  const newHash = termsHash(nextTerms)
  store.amend({
    requestId: id,
    terms: nextTerms,
    overCap: false,
    originalRequester: true,
    actor: TEAMMATE,
    source: 'telegram',
    now: T1,
  })

  const staleApprove = store.approve({
    requestId: id,
    attemptId: 'attempt-1',
    termsHash: oldHash,
    version: 1,
    paired: true,
    approver: true,
    actor: APPROVER,
    source: 'lens',
    now: T2,
  })
  assert.equal(staleApprove.status, 409)
  assert.equal(staleApprove.state, 'refused')
  assert.equal(staleApprove.code, 'STALE_TERMS')
  assert.equal(staleApprove.currentTermsHash, newHash)

  const staleHold = store.hold({
    requestId: id,
    termsHash: newHash,
    version: 1,
    approver: true,
    actor: APPROVER,
    source: 'telegram',
    now: T2,
  })
  assert.equal(staleHold.status, 409)
  assert.equal(staleHold.code, 'STALE_TERMS')

  const request = store.get(id)
  assert.equal(request?.state, 'pending')
  assert.equal(request?.version, 2)
  assert.deepEqual(store.grants(id), [])
  assert.equal(refusalRows(store).filter((row) => row.code === 'STALE_TERMS').length, 2)
  store.close()
})

// ---------------------------------------------------------------- §12 W3

test('§12 W3 attempts: a timer from an ended attempt writes nothing, the live attempt commits', () => {
  const { store } = openStore()
  const terms = USDC(7_800_000_000)
  const hash = termsHash(terms)
  const id = create(store, terms).requestId

  approve(store, id, hash, { attemptId: 'attempt-a' })
  store.cancel({
    requestId: id,
    termsHash: hash,
    version: 1,
    paired: true,
    approver: true,
    actor: APPROVER,
    source: 'lens',
    now: T2,
  })
  approve(store, id, hash, { attemptId: 'attempt-b', now: new Date(T2.getTime() + 500) })

  const staleTimer = timer(store, id, 'attempt-a', 'grant-a', new Date(T2.getTime() + 1000))
  assert.equal(staleTimer.state, 'no_live_attempt')
  assert.equal(store.get(id)?.state, 'approving')
  assert.deepEqual(store.grants(id), [])

  const liveTimer = timer(store, id, 'attempt-b', 'grant-b', new Date(T2.getTime() + 2500))
  assert.equal(liveTimer.state, 'approved')
  assert.equal(store.get(id)?.state, 'approved')
  assert.deepEqual(
    store.grants(id).map((grant) => grant.grant_id),
    ['grant-b'],
  )
  assert.equal(store.attempts(id).find((attempt) => attempt.approve_attempt_id === 'attempt-a')?.ended_at, T2.toISOString())
  store.close()
})

// ---------------------------------------------------------------- §12 W4

test('§12 W4 no write into a final record: a consumed request refuses a later amend with its own row', () => {
  const { store } = openStore()
  const terms = USDC(7_800_000_000)
  const hash = termsHash(terms)
  const id = create(store, terms).requestId
  approveAndGrant(store, id, hash)
  store.consume({
    requestId: id,
    grantId: 'grant-1',
    termsHash: hash,
    receiptRef: 'receipt-1',
    now: T3,
    actor: 'spender',
    source: 'consume',
  })

  const result = store.amend({
    requestId: id,
    terms: USDC(9_000_000_000),
    overCap: false,
    originalRequester: true,
    actor: TEAMMATE,
    source: 'telegram',
    now: new Date(T3.getTime() + 1000),
  })
  assert.equal(result.status, 409)
  assert.equal(result.code, 'ALREADY_CONSUMED')
  assert.equal(result.applied, false)

  assert.equal(store.get(id)?.state, 'consumed')
  assert.equal(store.versions(id).length, 1)
  assert.equal(store.grants(id)[0]?.receipt_ref, 'receipt-1')
  assert.equal(refusalRows(store).length, 1)
  assert.equal(refusalRows(store)[0]?.code, 'ALREADY_CONSUMED')
  assert.equal(refusalRows(store)[0]?.request_id, id)
  store.close()
})

test('§12 W4 no write into a final record: a refused request keeps its refusal and logs each later attempt', () => {
  const { store } = openStore()
  const terms = USDC(7_800_000_000)
  const id = create(store, terms).requestId
  store.amend({
    requestId: id,
    terms: USDC(24_000_000_000),
    overCap: true,
    originalRequester: true,
    actor: TEAMMATE,
    source: 'telegram',
    now: T1,
  })

  const hold = store.hold({
    requestId: id,
    approver: true,
    actor: APPROVER,
    source: 'telegram',
    now: T2,
  })
  assert.equal(hold.status, 409)
  assert.equal(hold.code, 'ALREADY_DECIDED')

  const approveAgain = store.approve({
    requestId: id,
    attemptId: 'attempt-1',
    termsHash: termsHash(USDC(24_000_000_000)),
    paired: true,
    approver: true,
    actor: APPROVER,
    source: 'lens',
    now: T2,
  })
  assert.equal(approveAgain.code, 'ALREADY_DECIDED')

  assert.equal(store.get(id)?.state, 'refused')
  assert.deepEqual(store.grants(id), [])
  const rows = refusalRows(store)
  assert.deepEqual(
    rows.map((row) => row.code),
    ['OVER_CAP', 'ALREADY_DECIDED', 'ALREADY_DECIDED'],
  )
  store.close()
})

// ---------------------------------------------------------------- §9 refusals.log

test('§9 refusals.log: one JSON object per refusal with the contract fields', () => {
  const { store, logPath } = openStore()
  const terms = USDC(7_800_000_000)
  const hash = termsHash(terms)
  const id = create(store, terms).requestId
  store.approve({
    requestId: id,
    attemptId: 'attempt-1',
    termsHash: hash,
    version: 1,
    paired: true,
    approver: false,
    actor: TEAMMATE,
    source: 'lens',
    now: T1,
  })

  const lines = readFileSync(logPath, 'utf8').split('\n').filter((line) => line.trim() !== '')
  assert.equal(lines.length, 1)
  const record = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>
  // TC23: a line carries its refusals row id, so the video count is unique ids.
  assert.deepEqual(Object.keys(record), ['id', 'at', 'code', 'http_status', 'request_id', 'actor', 'source'])
  assert.equal(typeof record.id, 'number')
  assert.equal(record.at, T1.toISOString())
  assert.equal(record.code, 'NOT_APPROVER')
  assert.equal(record.http_status, 403)
  assert.equal(record.request_id, id)
  assert.equal(record.actor, TEAMMATE)
  assert.equal(record.source, 'lens')
  store.close()
})

test('§9 refusals.log: an intake refusal has no request_id and a refusal count sees every line', () => {
  const { store, logPath } = openStore()
  const refused = store.create({
    chatId: GROUP,
    requester: TEAMMATE,
    requesterKind: 'human',
    requestMessageId: 7,
    terms: USDC(24_000_000_000),
    now: T1,
    valid: false,
    refusal: 'OVER_CAP',
    actor: TEAMMATE,
    source: 'telegram',
  })
  assert.equal(refused.status, 422)
  assert.equal(refused.code, 'OVER_CAP')
  assert.equal(refused.requestId, 0)

  store.create({
    chatId: GROUP,
    requester: TEAMMATE,
    requesterKind: 'human',
    requestMessageId: 8,
    terms: USDC(7_800_000_000),
    now: T1,
    valid: false,
    refusal: 'BAD_FORMAT',
    actor: TEAMMATE,
    source: 'telegram',
  })

  const records = logRecords(logPath)
  assert.equal(records.length, 2)
  assert.equal(records[0]?.request_id, undefined)
  assert.equal(records[0]?.code, 'OVER_CAP')
  assert.equal(records[1]?.code, 'BAD_FORMAT')
  assert.equal(store.refusals().length, 2)
  store.close()
})

// ---------------------------------------------------------------- ADV-1 W4

test('W4 a second consume on a consumed request writes its own refusal row', () => {
  const { store, logPath } = openStore()
  const terms = USDC(7_800_000_000)
  const hash = termsHash(terms)
  const id = create(store, terms).requestId
  approveAndGrant(store, id, hash)

  const first = store.consume({
    requestId: id,
    grantId: 'grant-1',
    termsHash: hash,
    receiptRef: 'receipt-1',
    now: T3,
    actor: 'spender',
    source: 'consume',
  })
  assert.equal(first.state, 'consumed')
  assert.deepEqual(refusalRows(store), [])

  const second = store.consume({
    requestId: id,
    grantId: 'grant-1',
    termsHash: hash,
    receiptRef: 'receipt-2',
    now: new Date(T3.getTime() + 1000),
    actor: 'spender',
    source: 'consume',
  })
  assert.equal(second.status, 409)
  assert.equal(second.state, 'already_consumed')
  assert.equal(second.applied, false)

  const rows = refusalRows(store)
  assert.equal(rows.length, 1)
  assert.equal(rows[0]?.code, 'ALREADY_CONSUMED')
  assert.equal(rows[0]?.http_status, 409)
  assert.equal(rows[0]?.request_id, id)
  assert.equal(rows[0]?.source, 'consume')
  assert.equal(rows[0]?.actor, 'spender')

  const lines = logRecords(logPath)
  assert.deepEqual(lines, rows)
  store.close()
})

// ---------------------------------------------------------------- ADV-2 §9

test('§9 no refusals.log line for a refusal whose commit failed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aoh-store-locked-'))
  const dbPath = join(dir, 'aoh.db')
  const logPath = join(dir, 'refusals.log')
  const store = new DecisionStore(dbPath, { refusalsPath: logPath })
  const terms = USDC(7_800_000_000)
  const id = create(store, terms).requestId
  store.hold({ requestId: id, approver: true, actor: APPROVER, source: 'lens', now: T1 })
  assert.equal(refusalRows(store).length, 0)

  // Another connection holds a read transaction, so the next COMMIT cannot get its lock.
  const reader = new DatabaseSync(dbPath)
  reader.exec('BEGIN')
  reader.prepare('SELECT count(*) FROM requests').get()

  let error: unknown = null
  try {
    store.hold({ requestId: id, approver: true, actor: APPROVER, source: 'lens', now: T2 })
  } catch (caught) {
    error = caught
  }
  reader.exec('COMMIT')
  reader.close()

  assert.notEqual(error, null, 'the blocked COMMIT should fail')
  const rows = refusalRows(store)
  const lines = logRecords(logPath)
  assert.equal(rows.length, 0, 'the failed refusal row rolled back')
  assert.equal(lines.length, 0, '§9: a rolled-back refusal leaves no line in refusals.log')
  assert.equal(lines.length, rows.length, 'the log and the refusals table must not drift')
  store.close()
})

// ---------------------------------------------------------------- ADV-4 W4

test('W4 setTeammateReply does not edit a final record and setCardMessageId only links the card', () => {
  const { store } = openStore()
  const terms = USDC(7_800_000_000)
  const hash = termsHash(terms)
  const id = create(store, terms).requestId
  approveAndGrant(store, id, hash)
  store.consume({
    requestId: id,
    grantId: 'grant-1',
    termsHash: hash,
    receiptRef: 'receipt-1',
    now: T3,
    actor: 'spender',
    source: 'consume',
  })

  store.setTeammateReply({ requestId: id, reply: 'late reply' })
  store.setCardMessageId({ requestId: id, cardMessageId: 999 })

  const snapshot = store.get(id)
  assert.equal(snapshot?.state, 'consumed')
  assert.equal(snapshot?.teammateReply, null)
  // Card housekeeping: a card sent after the record is final is linked, so a reply to it resolves.
  assert.equal(snapshot?.cardMessageId, 999)
  store.close()
})

test('W4 setTeammateReply does not edit a refused record and setCardMessageId only links the card', () => {
  const { store } = openStore()
  const terms = USDC(7_800_000_000)
  const stored = create(store, terms).requestId
  store.amend({
    requestId: stored,
    terms: USDC(24_000_000_000),
    overCap: true,
    originalRequester: true,
    actor: TEAMMATE,
    source: 'telegram',
    now: T1,
  })
  assert.equal(store.get(stored)?.state, 'refused')

  store.setTeammateReply({ requestId: stored, reply: 'late reply' })
  store.setCardMessageId({ requestId: stored, cardMessageId: 999 })

  const snapshot = store.get(stored)
  assert.equal(snapshot?.state, 'refused')
  assert.equal(snapshot?.teammateReply, null)
  // Card housekeeping: a card sent after the record is final is linked, so a reply to it resolves.
  assert.equal(snapshot?.cardMessageId, 999)
  store.close()
})
