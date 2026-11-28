import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DecisionStore } from '../src/store.ts'
import { termsHash, type Terms } from '../src/terms.ts'

// The lens approve commits at once: `approving` is never stored (contract §4, §12). No product
// path calls the store's two-step approve and timer, a crash inside the approve leaves the request
// `pending`, and a normal approve leaves no `approving` row. Made-up test data only.

const SRC = join(import.meta.dirname, '../src')
const GROUP = -100
const APPROVER = '11'
const TEAMMATE = '22'
const T0 = new Date('2026-11-28T10:00:00.000Z')
const T1 = new Date('2026-11-28T10:00:01.000Z')
const T2 = new Date('2026-11-28T10:00:02.000Z')
const TERMS: Terms = { amountMinor: 7_800_000_000, currency: 'USDC', payee: 'Test Vendor A', reason: 'Q4 hosting' }
const HASH = termsHash(TERMS)

function fileStore(): { dbPath: string; dir: string; store: DecisionStore } {
  const dir = mkdtempSync(join(tmpdir(), 'aoh-no-approving-'))
  const dbPath = join(dir, 'gate.db')
  return { dbPath, dir, store: new DecisionStore(dbPath, { refusalsPath: join(dir, 'refusals.log') }) }
}

function create(store: DecisionStore): number {
  return store.create({
    chatId: GROUP,
    requester: TEAMMATE,
    requesterKind: 'human',
    requestMessageId: 5,
    terms: TERMS,
    now: T0,
    valid: true,
    actor: TEAMMATE,
    source: 'telegram',
  }).requestId
}

function lensApprove(store: DecisionStore, requestId: number, now: Date) {
  return store.lensDecision({ requestId, action: 'approve', termsHash: HASH, approver: true, actor: APPROVER, now })
}

function approvingRows(dbPath: string): number {
  const db = new DatabaseSync(dbPath)
  try {
    return (db.prepare("SELECT count(*) AS n FROM requests WHERE state = 'approving'").get() as { n: number }).n
  } finally {
    db.close()
  }
}

// A text check for any member use of the store's two-step `approve` and `timer` outside store.ts:
// `.approve` not followed by a name character (so `(`, ` (`, `.call`, `.bind`), the quoted
// bracket forms, and an unquoted name in a destructuring `{ ... } =`. A computed key such as
// `store[k](x)` cannot be found by text and is not checked here.
const STORED_STEP = [
  /\.\s*(approve|timer)(?![\w$])/,
  /\[\s*(['"`])(approve|timer)\1\s*\]/,
  /\{[^{}]*(?<![\w$'"`])(approve|timer)(?![\w$'"`])[^{}]*\}\s*=(?![=>])/,
]
const usesStoredStep = (text: string): boolean => STORED_STEP.some((pattern) => pattern.test(text))

test('TC44 the stored step matcher catches each way to reach approve or timer', () => {
  const caught = [
    'store.approve({ requestId })',
    'store?.approve({ requestId })',
    "store['approve']({ requestId })",
    'store["timer"]({ requestId })',
    'store.approve.call(store, { requestId })',
    'const ok = store.approve.bind(store); ok({ requestId })',
    'const { approve } = store; approve.call(store, x)',
    'store.approve ({ requestId })',
    'const { requestId, timer: tick } = store',
  ]
  for (const text of caught) assert.equal(usesStoredStep(text), true, text)
  // Words and strings that are not a use of the stored steps.
  const clean = [
    "action: 'approve'",
    "type Action = 'approve' | 'hold'",
    "reduce(gate, { type: 'timer', attemptId })",
    'const timer = setInterval(tick, 10); timer.unref(); clearInterval(timer)',
    'store.approved, approve_attempts, approver',
    'const { approver } = config',
  ]
  for (const text of clean) assert.equal(usesStoredStep(text), false, text)
})

test('TC44 no product path calls the stored approve or timer', () => {
  const callers = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.ts') && name !== 'store.ts')
    .filter((name) => usesStoredStep(readFileSync(join(SRC, name), 'utf8')))
  assert.deepEqual(callers, [])
})

test('TC44 a crash inside the lens approve leaves the request pending after restart', () => {
  const { dbPath, dir, store } = fileStore()
  const id = create(store)
  const side = new DatabaseSync(dbPath)
  side.exec("CREATE TRIGGER fail_grant BEFORE INSERT ON grants BEGIN SELECT RAISE(ABORT, 'test store error'); END")
  assert.throws(() => lensApprove(store, id, T1), /test store error/)
  store.close()
  side.exec('DROP TRIGGER fail_grant')
  side.close()

  const reopened = new DecisionStore(dbPath, { refusalsPath: join(dir, 'refusals.log') })
  try {
    assert.equal(reopened.get(id)?.state, 'pending')
    assert.deepEqual(reopened.grants(id), [])
    assert.equal(approvingRows(dbPath), 0)

    const again = lensApprove(reopened, id, T2)
    assert.equal(again.state, 'approved')
    assert.equal(reopened.grants(id).length, 1)
  } finally {
    reopened.close()
  }
})

test('TC44 a normal lens approve never leaves approving in the database', () => {
  const { dbPath, store } = fileStore()
  try {
    const id = create(store)
    assert.equal(lensApprove(store, id, T1).state, 'approved')
    assert.equal(approvingRows(dbPath), 0)
  } finally {
    store.close()
  }
})
