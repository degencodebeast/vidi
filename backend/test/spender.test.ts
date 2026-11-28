import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { appendFileSync, mkdtempSync, readFileSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runConsume, runGrant, type Receipt } from '../../scripts/spender.ts'
import { startHttp } from '../src/http.ts'
import { DecisionStore, Store } from '../src/store.ts'
import { termsHash, type Terms } from '../src/terms.ts'

const GROUP = -100
const APPROVER = '11'
const TEAMMATE = '22'
const T0 = new Date('2026-11-27T10:00:00.000Z')
const T1 = new Date('2026-11-27T10:00:01.000Z')
const T2 = new Date('2026-11-27T10:00:02.000Z')
const T3 = new Date('2026-11-27T10:00:03.000Z')
const GRANT_1 = 'a'.repeat(32)

const TERMS_TEXT = '7,800 USDC to Test Vendor A: Q4 hosting'
const TERMS: Terms = { amountMinor: 7_800_000_000, currency: 'USDC', payee: 'Test Vendor A', reason: 'Q4 hosting' }
const HASH = termsHash(TERMS)

type Fixture = { store: DecisionStore; base: string; receipts: string }

async function withServer(t: TestContext, run: (fixture: Fixture) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'aoh-spender-'))
  const store = new DecisionStore(join(dir, 'decisions.db'), { refusalsPath: join(dir, 'refusals.log') })
  const legacy = new Store(':memory:')
  const server = startHttp({ store: legacy, decisionStore: store, port: 0 })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  t.after(async () => {
    await new Promise<void>((done) => server.close(() => done()))
    legacy.close()
    store.close()
  })
  await run({ store, base: `http://127.0.0.1:${address.port}`, receipts: join(dir, 'receipts.jsonl') })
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

function approveAndCommit(store: DecisionStore, requestId: number): void {
  const approving = store.approve({
    requestId,
    attemptId: 'attempt-1',
    termsHash: HASH,
    version: 1,
    paired: true,
    approver: true,
    actor: APPROVER,
    source: 'lens',
    now: T1,
  })
  assert.equal(approving.state, 'approving')
  assert.equal(store.timer({ requestId, attemptId: 'attempt-1', grantId: GRANT_1, now: T2 }).state, 'approved')
}

function hold(store: DecisionStore, requestId: number, hash = HASH, now = T3): void {
  store.hold({ requestId, termsHash: hash, version: 1, approver: true, actor: APPROVER, actorName: APPROVER, source: 'telegram', now })
}

function lines(path: string): Receipt[] {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Receipt)
}

const FAST = { intervalMs: 10, maxPolls: 3 }

test('S5-01 the spender keeps polling while the answer is pending, then stops at granted', async (t) => {
  await withServer(t, async ({ store, base, receipts }) => {
    const id = create(store)
    const running = runGrant(id, TERMS_TEXT, { base, receipts, intervalMs: 20, maxPolls: 50 })
    await new Promise((done) => setTimeout(done, 70))
    approveAndCommit(store, id)
    const receipt = await running
    assert.equal(receipt.state, 'granted')
    assert.equal(receipt.http_status, 200)
    assert.equal(receipt.terms_hash, HASH)
    assert.equal(receipt.spent, false)
  })
})

test('S5-01 a request that is never approved ends as pending with no grant and no spend', async (t) => {
  await withServer(t, async ({ store, base, receipts }) => {
    const id = create(store)
    const receipt = await runGrant(id, TERMS_TEXT, { base, receipts, ...FAST })
    assert.equal(receipt.state, 'pending')
    assert.equal(receipt.http_status, 202)
    assert.equal(receipt.grant_id, undefined)
    assert.equal(receipt.spent, false)
  })
})

test('S5-02 granted receipt carries the grant id, and a repeat poll gives the same id', async (t) => {
  await withServer(t, async ({ store, base, receipts }) => {
    const id = create(store)
    approveAndCommit(store, id)
    const first = await runGrant(id, TERMS_TEXT, { base, receipts, ...FAST })
    const second = await runGrant(id, TERMS_TEXT, { base, receipts, ...FAST })
    assert.equal(first.state, 'granted')
    assert.equal(first.grant_id, GRANT_1)
    assert.equal(second.grant_id, GRANT_1)
    assert.equal(lines(receipts).length, 2)
  })
})

test('S5-03 a held request gives a held receipt and consume has no grant to use', async (t) => {
  await withServer(t, async ({ store, base, receipts }) => {
    const id = create(store)
    hold(store, id, HASH, T1)
    const receipt = await runGrant(id, TERMS_TEXT, { base, receipts, ...FAST })
    assert.equal(receipt.state, 'held')
    assert.equal(receipt.http_status, 403)
    assert.equal(receipt.spent, false)
    const attempt = await runConsume(id, { base, receipts })
    assert.equal(attempt.state, 'no_grant')
    assert.equal(attempt.spent, false)
  })
})

test('S5-04 terms the amend changed give a voided_after_edit receipt and no spend', async (t) => {
  await withServer(t, async ({ store, base, receipts }) => {
    const id = create(store)
    approveAndCommit(store, id)
    store.amend({
      requestId: id,
      terms: { ...TERMS, amountMinor: 9_000_000_000 },
      overCap: false,
      originalRequester: true,
      actor: TEAMMATE,
      source: 'telegram',
      now: T3,
    })
    const receipt = await runGrant(id, TERMS_TEXT, { base, receipts, ...FAST })
    assert.equal(receipt.state, 'voided_after_edit')
    assert.equal(receipt.http_status, 409)
    assert.equal(receipt.spent, false)
    assert.equal(receipt.grant_id, undefined)
  })
})

test('S5a-01 consume takes the ids from the last granted receipt and spends once', async (t) => {
  await withServer(t, async ({ store, base, receipts }) => {
    const id = create(store)
    approveAndCommit(store, id)
    await runGrant(id, TERMS_TEXT, { base, receipts, ...FAST })
    const receipt = await runConsume(id, { base, receipts })
    assert.equal(receipt.state, 'consumed')
    assert.equal(receipt.http_status, 200)
    assert.equal(receipt.spent, true)
    assert.equal(receipt.grant_id, GRANT_1)
    assert.equal(receipt.terms_hash, HASH)
    assert.match(receipt.receipt_ref ?? '', /^receipt-/)
    assert.notEqual(store.grants(id)[0]?.consumed_at, null)
    assert.equal(store.grants(id)[0]?.receipt_ref, receipt.receipt_ref)
  })
})

test('S5a-02 consume --again answers already_consumed and does not spend', async (t) => {
  await withServer(t, async ({ store, base, receipts }) => {
    const id = create(store)
    approveAndCommit(store, id)
    await runGrant(id, TERMS_TEXT, { base, receipts, ...FAST })
    const first = await runConsume(id, { base, receipts })
    const again = await runConsume(id, { base, receipts, again: true })
    assert.equal(first.spent, true)
    assert.equal(again.state, 'already_consumed')
    assert.equal(again.http_status, 409)
    assert.equal(again.spent, false)
    assert.equal(again.again, true)
    assert.equal(lines(receipts).filter((line) => line.spent).length, 1)
  })
})

test('S5a-06 approve, hold, consume gives 409 held_after_approval and no spend', async (t) => {
  await withServer(t, async ({ store, base, receipts }) => {
    const id = create(store)
    approveAndCommit(store, id)
    await runGrant(id, TERMS_TEXT, { base, receipts, ...FAST })
    hold(store, id)
    const receipt = await runConsume(id, { base, receipts })
    assert.equal(receipt.state, 'held_after_approval')
    assert.equal(receipt.http_status, 409)
    assert.equal(receipt.spent, false)
    assert.equal(store.grants(id)[0]?.consumed_at, null)
  })
})

test('§5 runner rule: a status and state that do not match never spend', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aoh-spender-fake-'))
  const receipts = join(dir, 'receipts.jsonl')
  // A fake gate that says 200 with a `held` state on grant, and 200 with an unknown state on consume.
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json')
    res.statusCode = 200
    if (req.url?.includes('/grant')) res.end(JSON.stringify({ state: 'held' }))
    else res.end(JSON.stringify({ state: 'paid_in_full' }))
  })
  server.listen(0)
  await once(server, 'listening')
  t.after(() => new Promise<void>((done) => server.close(() => done())))
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  const base = `http://127.0.0.1:${address.port}`

  const mismatched = await runGrant(1, TERMS_TEXT, { base, receipts, ...FAST })
  assert.equal(mismatched.state, 'mismatch')
  assert.equal(mismatched.spent, false)

  // Seed a granted line by hand, so consume has ids to send.
  const seeded: Receipt = { at: T0.toISOString(), action: 'grant', request_id: 1, state: 'granted', http_status: 200, spent: false, terms_hash: HASH, grant_id: GRANT_1 }
  appendFileSync(receipts, `${JSON.stringify(seeded)}\n`)
  const consumed = await runConsume(1, { base, receipts })
  assert.equal(consumed.state, 'mismatch')
  assert.equal(consumed.spent, false)
})

// ---------------------------------------------------------------- the real command line

const SCRIPT = fileURLToPath(new URL('../../scripts/spender.ts', import.meta.url))

type Run = { code: number; stdout: string; stderr: string }

/** Runs the real script. It must be async: the test server shares this process and a blocked loop would hang it. */
function spender(args: string[]): Promise<Run> {
  return new Promise((done) => {
    execFile(process.execPath, [SCRIPT, ...args], (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof error.code === 'number' ? error.code : 1
      done({ code, stdout, stderr })
    })
  })
}

test('S5-02 the grant command writes a granted receipt and exits 0', async (t) => {
  await withServer(t, async ({ store, base, receipts }) => {
    const id = create(store)
    approveAndCommit(store, id)
    const run = await spender(['grant', String(id), '--terms', TERMS_TEXT, '--base', base, '--receipts', receipts])
    assert.equal(run.code, 0, run.stderr)
    const [line, ...rest] = lines(receipts)
    assert.equal(rest.length, 0)
    assert.equal(line?.state, 'granted')
    assert.equal(line?.grant_id, GRANT_1)
    assert.equal(line?.terms_hash, HASH)
    assert.equal((JSON.parse(run.stdout) as Receipt).state, 'granted')
  })
})

test('S5a-01 the consume command spends once from the last granted receipt', async (t) => {
  await withServer(t, async ({ store, base, receipts }) => {
    const id = create(store)
    approveAndCommit(store, id)
    await spender(['grant', String(id), '--terms', TERMS_TEXT, '--base', base, '--receipts', receipts])
    const run = await spender(['consume', String(id), '--base', base, '--receipts', receipts])
    assert.equal(run.code, 0, run.stderr)
    const last = lines(receipts).at(-1)
    assert.equal(last?.state, 'consumed')
    assert.equal(last?.spent, true)
    assert.equal(last?.grant_id, GRANT_1)
    assert.notEqual(store.grants(id)[0]?.consumed_at, null)
  })
})

test('S5a-02 consume --again answers already_consumed and spends nothing', async (t) => {
  await withServer(t, async ({ store, base, receipts }) => {
    const id = create(store)
    approveAndCommit(store, id)
    await spender(['grant', String(id), '--terms', TERMS_TEXT, '--base', base, '--receipts', receipts])
    await spender(['consume', String(id), '--base', base, '--receipts', receipts])
    const run = await spender(['consume', String(id), '--again', '--base', base, '--receipts', receipts])
    assert.notEqual(run.code, 0)
    const last = lines(receipts).at(-1)
    assert.equal(last?.state, 'already_consumed')
    assert.equal(last?.spent, false)
    assert.equal(last?.again, true)
    assert.equal(lines(receipts).filter((line) => line.spent).length, 1)
  })
})

test('§5 a bad or missing --terms exits non-zero and writes no receipt', async (t) => {
  await withServer(t, async ({ store, base, receipts }) => {
    const id = create(store)
    approveAndCommit(store, id)
    const missing = await spender(['grant', String(id), '--base', base, '--receipts', receipts])
    const bad = await spender(['grant', String(id), '--terms', 'pay him soon', '--base', base, '--receipts', receipts])
    const noId = await spender(['grant', 'abc', '--terms', TERMS_TEXT, '--base', base, '--receipts', receipts])
    assert.notEqual(missing.code, 0)
    assert.notEqual(bad.code, 0)
    assert.notEqual(noId.code, 0)
    assert.equal(existsSync(receipts), false)
  })
})

// ---------------------------------------------------------------- §6 the runner waits without a limit

/** A fake gate: `pending` for the first `pendingAnswers` grant polls, then `granted`. */
async function fakeGate(t: TestContext, pendingAnswers: number): Promise<string> {
  let polls = 0
  const server = createServer((_req, res) => {
    res.setHeader('content-type', 'application/json')
    polls += 1
    if (polls <= pendingAnswers) {
      res.statusCode = 202
      res.end(JSON.stringify({ state: 'pending', request_id: 1 }))
    } else {
      res.statusCode = 200
      res.end(JSON.stringify({ state: 'granted', request_id: 1, grant_id: GRANT_1 }))
    }
  })
  server.listen(0)
  await once(server, 'listening')
  t.after(() => new Promise<void>((done) => server.close(() => done())))
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  return `http://127.0.0.1:${address.port}`
}

test('§6 the stand-in runner waits past 60 polls until granted', async (t) => {
  const receipts = join(mkdtempSync(join(tmpdir(), 'aoh-spender-wait-')), 'receipts.jsonl')
  const base = await fakeGate(t, 70)
  const receipt = await runGrant(1, TERMS_TEXT, { base, receipts, intervalMs: 1 })
  assert.equal(receipt.state, 'granted')
  assert.equal(lines(receipts).length, 1)
})

test('§6 the stand-in runner shows a poll counter', async (t) => {
  const receipts = join(mkdtempSync(join(tmpdir(), 'aoh-spender-count-')), 'receipts.jsonl')
  const base = await fakeGate(t, 3)
  const run = await spender(['grant', '1', '--terms', TERMS_TEXT, '--base', base, '--receipts', receipts, '--interval-ms', '5'])
  assert.equal(run.code, 0, run.stderr)
  const output = run.stdout + run.stderr
  assert.match(output, /waiting for approval #1 \(poll 1\)/)
  assert.match(output, /waiting for approval #1 \(poll 3\)/)
  assert.equal(lines(receipts).length, 1)
  assert.equal((JSON.parse(run.stdout.trim().split('\n').at(-1) ?? '') as Receipt).state, 'granted')
})
