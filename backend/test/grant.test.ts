import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RefusalRecord } from '../src/contract.ts'
import { guarded, startHttp } from '../src/http.ts'
import { DecisionStore, type DecisionResult } from '../src/store.ts'
import { termsHash, type Terms } from '../src/terms.ts'

const GROUP = -100
const APPROVER = '11'
const TEAMMATE = '22'
const T0 = new Date('2026-11-27T10:00:00.000Z')
const T1 = new Date('2026-11-27T10:00:01.000Z')
const T2 = new Date('2026-11-27T10:00:02.000Z')
const T3 = new Date('2026-11-27T10:00:03.000Z')
const T4 = new Date('2026-11-27T10:00:04.000Z')
const T5 = new Date('2026-11-27T10:00:05.000Z')
const T6 = new Date('2026-11-27T10:00:06.000Z')
const T7 = new Date('2026-11-27T10:00:07.000Z')

const GRANT_1 = 'a'.repeat(32)
const GRANT_2 = 'b'.repeat(32)
const UNKNOWN_GRANT = 'c'.repeat(32)
const NEVER_APPROVED = 'f'.repeat(64)

const USDC = (amountMinor: number, payee = 'Test Vendor A', reason = 'Q4 hosting'): Terms => ({
  amountMinor,
  currency: 'USDC',
  payee,
  reason,
})

type Answer = { status: number; body: Record<string, unknown> }

type Fixture = { store: DecisionStore; base: string; port: number; dir: string; close: () => Promise<void> }

async function openServer(): Promise<Fixture> {
  const dir = mkdtempSync(join(tmpdir(), 'aoh-grant-'))
  const store = new DecisionStore(':memory:', { refusalsPath: join(dir, 'refusals.log') })
  const server = startHttp({ store, port: 0 })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  return {
    store,
    base: `http://127.0.0.1:${address.port}`,
    port: address.port,
    dir,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      store.close()
    },
  }
}

async function withServer(t: TestContext, run: (fixture: Fixture) => Promise<void>): Promise<void> {
  const fixture = await openServer()
  t.after(() => fixture.close())
  await run(fixture)
}

function create(store: DecisionStore, terms: Terms, now = T0): DecisionResult {
  return store.create({
    chatId: GROUP,
    requester: TEAMMATE,
    requesterKind: 'human',
    requestMessageId: 5,
    terms,
    now,
    valid: true,
    actor: TEAMMATE,
    source: 'telegram',
  })
}

function approve(
  store: DecisionStore,
  requestId: number,
  hash: string,
  attemptId = 'attempt-1',
  now = T1,
  version = 1,
): DecisionResult {
  return store.approve({
    requestId,
    attemptId,
    termsHash: hash,
    version,
    paired: true,
    approver: true,
    actor: APPROVER,
    source: 'lens',
    now,
  })
}

function timer(store: DecisionStore, requestId: number, attemptId = 'attempt-1', grantId = GRANT_1, now = T2): DecisionResult {
  return store.timer({ requestId, attemptId, grantId, now })
}

function grant(store: DecisionStore, requestId: number, hash: string, attemptId = 'attempt-1', grantId = GRANT_1): DecisionResult {
  assert.equal(approve(store, requestId, hash, attemptId).state, 'approving')
  const committed = timer(store, requestId, attemptId, grantId)
  assert.equal(committed.state, 'approved')
  return committed
}

function amend(store: DecisionStore, requestId: number, terms: Terms, overCap = false, now = T3): DecisionResult {
  return store.amend({
    requestId,
    terms,
    overCap,
    originalRequester: true,
    actor: TEAMMATE,
    source: 'telegram',
    now,
  })
}

function hold(store: DecisionStore, requestId: number, hash: string, now = T3): DecisionResult {
  return store.hold({
    requestId,
    termsHash: hash,
    version: 1,
    approver: true,
    actor: APPROVER,
    actorName: APPROVER,
    source: 'telegram',
    now,
  })
}

async function answer(res: Response): Promise<Answer> {
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}

async function getGrant(base: string, requestId: number | string, hash: string | null): Promise<Answer> {
  const url = new URL(`${base}/api/requests/${requestId}/grant`)
  if (hash !== null) url.searchParams.set('terms_hash', hash)
  return answer(await fetch(url))
}

async function consume(base: string, requestId: number | string, body: unknown): Promise<Answer> {
  const res = await fetch(`${base}/api/requests/${requestId}/consume`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return answer(res)
}

/** Sends the path exactly as written, so the server sees dot segments a fetch would normalise away. */
function rawRequest(port: number, method: string, path: string, body?: string): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, method, path, headers: body === undefined ? {} : { 'content-type': 'application/json' } },
      (res) => {
        let text = ''
        res.on('data', (chunk) => (text += chunk))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>) }))
      },
    )
    req.on('error', reject)
    req.end(body)
  })
}

function logLines(dir: string): RefusalRecord[] {
  const path = join(dir, 'refusals.log')
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as RefusalRecord)
}

// ---------------------------------------------------------------- Section 5, grant gate

test('S5-01 pending and approving answer 202 pending', async (t) => {
  await withServer(t, async ({ store, base }) => {
    const terms = USDC(7_800_000_000)
    const hash = termsHash(terms)
    const id = create(store, terms).requestId

    const pending = await getGrant(base, id, hash)
    assert.equal(pending.status, 202)
    assert.deepEqual(pending.body, { state: 'pending', request_id: id })

    approve(store, id, hash)
    const approving = await getGrant(base, id, hash)
    assert.equal(approving.status, 202)
    assert.deepEqual(approving.body, { state: 'pending', request_id: id })
  })
})

test('S5-02 an active approval answers 200 granted with the same grant id on repeat', async (t) => {
  await withServer(t, async ({ store, base }) => {
    const terms = USDC(7_800_000_000)
    const hash = termsHash(terms)
    const id = create(store, terms).requestId
    grant(store, id, hash)

    const first = await getGrant(base, id, hash)
    assert.equal(first.status, 200)
    assert.deepEqual(first.body, {
      state: 'granted',
      request_id: id,
      grant_id: GRANT_1,
      decided_by: APPROVER,
      decided_at: T2.toISOString(),
    })

    const second = await getGrant(base, id, hash)
    assert.equal(second.status, 200)
    assert.equal(second.body.grant_id, GRANT_1)
  })
})

test('S5-03 a held request answers 403 held with who held it and when', async (t) => {
  await withServer(t, async ({ store, base }) => {
    const terms = USDC(7_800_000_000)
    const hash = termsHash(terms)
    const id = create(store, terms).requestId
    hold(store, id, hash, T1)

    const result = await getGrant(base, id, hash)
    assert.equal(result.status, 403)
    assert.deepEqual(result.body, { state: 'held', decided_by: APPROVER, decided_at: T1.toISOString() })
  })
})

test('S5-04 an approval voided by an amend answers 409 voided_after_edit', async (t) => {
  await withServer(t, async ({ store, base }) => {
    const terms = USDC(7_800_000_000)
    const oldHash = termsHash(terms)
    const id = create(store, terms).requestId
    grant(store, id, oldHash)
    amend(store, id, USDC(9_000_000_000), false, T3)

    const result = await getGrant(base, id, oldHash)
    assert.equal(result.status, 409)
    assert.deepEqual(result.body, {
      state: 'voided_after_edit',
      voided_at: T3.toISOString(),
      current_state: 'pending',
    })
  })
})

test('S5-05 a hash that was never approved answers 409 stale_terms', async (t) => {
  await withServer(t, async ({ store, base }) => {
    const terms = USDC(7_800_000_000)
    const id = create(store, terms).requestId

    const result = await getGrant(base, id, NEVER_APPROVED)
    assert.equal(result.status, 409)
    assert.deepEqual(result.body, { state: 'stale_terms', current_state: 'pending' })
  })
})

test('S5-06 a consumed hash answers 409 already_consumed with its consumed_at', async (t) => {
  await withServer(t, async ({ store, base }) => {
    const terms = USDC(7_800_000_000)
    const hash = termsHash(terms)
    const id = create(store, terms).requestId
    grant(store, id, hash)

    const first = await consume(base, id, { grant_id: GRANT_1, terms_hash: hash, receipt_ref: 'receipt-1' })
    assert.equal(first.status, 200)
    const consumedAt = store.grants(id)[0]?.consumed_at

    const result = await getGrant(base, id, hash)
    assert.equal(result.status, 409)
    assert.deepEqual(result.body, { state: 'already_consumed', consumed_at: consumedAt })
  })
})

test('S5-07 a grant revoked by a hold then amended answers 409 held_after_approval', async (t) => {
  await withServer(t, async ({ store, base }) => {
    const terms = USDC(7_800_000_000)
    const oldHash = termsHash(terms)
    const id = create(store, terms).requestId
    grant(store, id, oldHash)
    hold(store, id, oldHash, T3)
    amend(store, id, USDC(9_000_000_000), false, T4)

    const result = await getGrant(base, id, oldHash)
    assert.equal(result.status, 409)
    assert.deepEqual(result.body, {
      state: 'held_after_approval',
      revoked_at: T3.toISOString(),
      current_state: 'pending',
    })
  })
})

test('S5-08 a refused request answers 409 refused', async (t) => {
  await withServer(t, async ({ store, base }) => {
    const id = create(store, USDC(7_800_000_000)).requestId
    const overCap = USDC(24_000_000_000)
    amend(store, id, overCap, true, T1)

    const result = await getGrant(base, id, termsHash(overCap))
    assert.equal(result.status, 409)
    assert.deepEqual(result.body, { state: 'refused' })
  })
})

test('S5-09 no such request answers 404 unknown', async (t) => {
  await withServer(t, async ({ base }) => {
    const result = await getGrant(base, 999, NEVER_APPROVED)
    assert.equal(result.status, 404)
    assert.deepEqual(result.body, { state: 'unknown' })
  })
})

test('S5-10 a missing terms hash or a non-safe route parameter answers 400 bad_request', async (t) => {
  await withServer(t, async ({ store, base }) => {
    const terms = USDC(7_800_000_000)
    const hash = termsHash(terms)
    const id = create(store, terms).requestId

    assert.deepEqual(await getGrant(base, id, null), { status: 400, body: { state: 'bad_request' } })
    assert.deepEqual(await getGrant(base, 'abc', hash), { status: 400, body: { state: 'bad_request' } })
    assert.deepEqual(await getGrant(base, id, hash.toUpperCase()), { status: 400, body: { state: 'bad_request' } })
    assert.deepEqual(await getGrant(base, id, 'not-hex'), { status: 400, body: { state: 'bad_request' } })
  })
})

test('S5-10 a 20-digit id answers 404 unknown', async (t) => {
  await withServer(t, async ({ store, base, dir }) => {
    const terms = USDC(7_800_000_000)
    const hash = termsHash(terms)
    create(store, terms)
    const body = { grant_id: GRANT_1, terms_hash: hash, receipt_ref: 'receipt-1' }
    // 16 digits and more never reach a Number: 9007199254740993 would round to a different id.
    for (const id of ['99999999999999999999', '9007199254740993', '0000000000000001']) {
      assert.deepEqual({ id, ...(await getGrant(base, id, hash)) }, { id, status: 404, body: { state: 'unknown' } })
      assert.deepEqual({ id, ...(await consume(base, id, body)) }, { id, status: 404, body: { state: 'unknown' } })
    }
    assert.equal(store.grants(1).length, 0)
    assert.equal(logLines(dir).length, 0)
  })
})

test('S5-10 a 15-digit unknown id answers 404 unknown', async (t) => {
  await withServer(t, async ({ base }) => {
    const id = '999999999999999'
    assert.deepEqual(await getGrant(base, id, NEVER_APPROVED), { status: 404, body: { state: 'unknown' } })
    const consumed = await consume(base, id, { grant_id: GRANT_1, terms_hash: NEVER_APPROVED, receipt_ref: 'receipt-1' })
    assert.deepEqual(consumed, { status: 404, body: { state: 'unknown' } })
  })
})

// ---------------------------------------------------------------- Section 5a, consume

test('S5a-01 the first consume of an active grant answers 200 consumed', async (t) => {
  await withServer(t, async ({ store, base }) => {
    const terms = USDC(7_800_000_000)
    const hash = termsHash(terms)
    const id = create(store, terms).requestId
    grant(store, id, hash)

    const result = await consume(base, id, { grant_id: GRANT_1, terms_hash: hash, receipt_ref: 'receipt-1' })
    assert.equal(result.status, 200)
    assert.equal(result.body.state, 'consumed')
    assert.equal(result.body.request_id, id)
    assert.equal(result.body.grant_id, GRANT_1)
    assert.equal(result.body.consumed_at, store.grants(id)[0]?.consumed_at)
    assert.equal(store.get(id)?.state, 'consumed')
    assert.equal(store.grants(id)[0]?.receipt_ref, 'receipt-1')
  })
})

test('S5a-02 a repeat consume answers 409 already_consumed', async (t) => {
  await withServer(t, async ({ store, base }) => {
    const terms = USDC(7_800_000_000)
    const hash = termsHash(terms)
    const id = create(store, terms).requestId
    grant(store, id, hash)
    await consume(base, id, { grant_id: GRANT_1, terms_hash: hash, receipt_ref: 'receipt-1' })
    const consumedAt = store.grants(id)[0]?.consumed_at

    const second = await consume(base, id, { grant_id: GRANT_1, terms_hash: hash, receipt_ref: 'receipt-2' })
    assert.equal(second.status, 409)
    assert.deepEqual(second.body, { state: 'already_consumed', consumed_at: consumedAt })
    assert.equal(store.grants(id)[0]?.receipt_ref, 'receipt-1')
  })
})

test('S5a-03 a grant voided by an amend answers 409 voided_after_edit', async (t) => {
  await withServer(t, async ({ store, base }) => {
    const terms = USDC(7_800_000_000)
    const oldHash = termsHash(terms)
    const id = create(store, terms).requestId
    grant(store, id, oldHash)
    amend(store, id, USDC(9_000_000_000), false, T3)

    const result = await consume(base, id, { grant_id: GRANT_1, terms_hash: oldHash, receipt_ref: 'receipt-1' })
    assert.equal(result.status, 409)
    assert.deepEqual(result.body, { state: 'voided_after_edit', voided_at: T3.toISOString() })
  })
})

test('S5a-04 a hash that was never approved answers 409 stale_terms', async (t) => {
  await withServer(t, async ({ store, base }) => {
    const id = create(store, USDC(7_800_000_000)).requestId

    const result = await consume(base, id, { grant_id: UNKNOWN_GRANT, terms_hash: NEVER_APPROVED, receipt_ref: 'receipt-1' })
    assert.equal(result.status, 409)
    assert.deepEqual(result.body, { state: 'stale_terms' })
  })
})

test('S5a-05 a grant that was never issued on a held request answers 403 held', async (t) => {
  await withServer(t, async ({ store, base }) => {
    const terms = USDC(7_800_000_000)
    const hash = termsHash(terms)
    const id = create(store, terms).requestId
    hold(store, id, hash, T1)

    const result = await consume(base, id, { grant_id: UNKNOWN_GRANT, terms_hash: hash, receipt_ref: 'receipt-1' })
    assert.equal(result.status, 403)
    assert.deepEqual(result.body, { state: 'held' })
  })
})

test('S5a-06 approve, window ends, hold, consume answers 409 held_after_approval and keeps the grant unconsumed', async (t) => {
  await withServer(t, async ({ store, base }) => {
    const terms = USDC(7_800_000_000)
    const hash = termsHash(terms)
    const id = create(store, terms).requestId
    grant(store, id, hash)
    hold(store, id, hash, T3)

    const result = await consume(base, id, { grant_id: GRANT_1, terms_hash: hash, receipt_ref: 'receipt-late' })
    assert.equal(result.status, 409)
    assert.deepEqual(result.body, { state: 'held_after_approval', revoked_at: T3.toISOString() })
    assert.equal(store.grants(id)[0]?.consumed_at, null)
    assert.equal(store.grants(id)[0]?.receipt_ref, null)
  })
})

test('S5a-07 consume during the approve window answers 409 approving', async (t) => {
  await withServer(t, async ({ store, base }) => {
    const terms = USDC(7_800_000_000)
    const hash = termsHash(terms)
    const id = create(store, terms).requestId
    approve(store, id, hash)

    const result = await consume(base, id, { grant_id: UNKNOWN_GRANT, terms_hash: hash, receipt_ref: 'receipt-1' })
    assert.equal(result.status, 409)
    assert.deepEqual(result.body, { state: 'approving' })
  })
})

test('S5a-08 consume on a refused request answers 409 refused', async (t) => {
  await withServer(t, async ({ store, base }) => {
    const id = create(store, USDC(7_800_000_000)).requestId
    const overCap = USDC(24_000_000_000)
    amend(store, id, overCap, true, T1)

    const result = await consume(base, id, { grant_id: UNKNOWN_GRANT, terms_hash: termsHash(overCap), receipt_ref: 'receipt-1' })
    assert.equal(result.status, 409)
    assert.deepEqual(result.body, { state: 'refused' })
  })
})

test('S5a-09 a bad route parameter or a missing body field answers 400 bad_request', async (t) => {
  await withServer(t, async ({ store, base }) => {
    const terms = USDC(7_800_000_000)
    const hash = termsHash(terms)
    const id = create(store, terms).requestId

    assert.deepEqual(await consume(base, 'abc', { grant_id: GRANT_1, terms_hash: hash, receipt_ref: 'r' }), {
      status: 400,
      body: { state: 'bad_request' },
    })
    assert.deepEqual(await consume(base, id, {}), { status: 400, body: { state: 'bad_request' } })
    assert.deepEqual(await consume(base, id, { grant_id: GRANT_1, terms_hash: hash }), {
      status: 400,
      body: { state: 'bad_request' },
    })
    assert.deepEqual(await consume(base, id, { grant_id: GRANT_1, terms_hash: hash.toUpperCase(), receipt_ref: 'r' }), {
      status: 400,
      body: { state: 'bad_request' },
    })
  })
})

test('S5a-10 no such request or grant, or consume while pending, answers 404 unknown', async (t) => {
  await withServer(t, async ({ store, base }) => {
    const terms = USDC(7_800_000_000)
    const hash = termsHash(terms)
    const id = create(store, terms).requestId

    const missing = await consume(base, 999, { grant_id: UNKNOWN_GRANT, terms_hash: hash, receipt_ref: 'receipt-1' })
    assert.equal(missing.status, 404)
    assert.deepEqual(missing.body, { state: 'unknown' })

    const pending = await consume(base, id, { grant_id: UNKNOWN_GRANT, terms_hash: hash, receipt_ref: 'receipt-1' })
    assert.equal(pending.status, 404)
    assert.deepEqual(pending.body, { state: 'unknown' })
  })
})

// ---------------------------------------------------------------- §5a answer order

test('§5a answer order (2): a grant row decides before the request state, a mismatched hash answers stale_terms', async (t) => {
  await withServer(t, async ({ store, base }) => {
    const terms = USDC(7_800_000_000)
    const hash = termsHash(terms)
    const id = create(store, terms).requestId
    grant(store, id, hash)

    const result = await consume(base, id, { grant_id: GRANT_1, terms_hash: NEVER_APPROVED, receipt_ref: 'receipt-1' })
    assert.equal(result.status, 409)
    assert.deepEqual(result.body, { state: 'stale_terms' })
    assert.equal(store.grants(id)[0]?.consumed_at, null)
  })
})

// ---------------------------------------------------------------- Round 3 verdicts + controller additions

test('§5 (4) the latest grant for a hash that came back decides, and consume reads the grant row', async (t) => {
  await withServer(t, async ({ store, base }) => {
    const h1 = USDC(7_800_000_000)
    const h1Hash = termsHash(h1)
    const id = create(store, h1).requestId

    grant(store, id, h1Hash, 'attempt-1', GRANT_1)
    amend(store, id, USDC(9_000_000_000), false, T3)
    amend(store, id, h1, false, T4)
    approve(store, id, h1Hash, 'attempt-2', T4, 3)
    timer(store, id, 'attempt-2', GRANT_2, T5)
    store.hold({ requestId: id, termsHash: h1Hash, version: 3, approver: true, actor: APPROVER, source: 'telegram', now: T6 })
    amend(store, id, USDC(9_500_000_000), false, T7)

    const grantAnswer = await getGrant(base, id, h1Hash)
    assert.equal(grantAnswer.status, 409)
    assert.deepEqual(grantAnswer.body, {
      state: 'held_after_approval',
      revoked_at: T6.toISOString(),
      current_state: 'pending',
    })

    const consumeAnswer = await consume(base, id, { grant_id: GRANT_1, terms_hash: h1Hash, receipt_ref: 'receipt-1' })
    assert.equal(consumeAnswer.status, 409)
    assert.deepEqual(consumeAnswer.body, { state: 'voided_after_edit', voided_at: T3.toISOString() })
  })
})

test('S4-18 approve then amend to over cap: consume and check grant answer voided_after_edit before refused', async (t) => {
  await withServer(t, async ({ store, base }) => {
    const terms = USDC(7_800_000_000)
    const hash = termsHash(terms)
    const id = create(store, terms).requestId
    grant(store, id, hash)
    amend(store, id, USDC(24_000_000_000), true, T3)

    const checked = await getGrant(base, id, hash)
    assert.equal(checked.status, 409)
    assert.equal(checked.body.state, 'voided_after_edit')

    const consumed = await consume(base, id, { grant_id: GRANT_1, terms_hash: hash, receipt_ref: 'receipt-1' })
    assert.equal(consumed.status, 409)
    assert.deepEqual(consumed.body, { state: 'voided_after_edit', voided_at: T3.toISOString() })
  })
})

test('S4-20 then S4-10: consume and check grant answer held_after_approval before refused', async (t) => {
  await withServer(t, async ({ store, base }) => {
    const terms = USDC(7_800_000_000)
    const hash = termsHash(terms)
    const id = create(store, terms).requestId
    grant(store, id, hash)
    store.hold({ requestId: id, termsHash: hash, version: 1, approver: true, actor: APPROVER, source: 'telegram', now: T3 })
    amend(store, id, USDC(24_000_000_000), true, T4)

    const checked = await getGrant(base, id, hash)
    assert.equal(checked.status, 409)
    assert.equal(checked.body.state, 'held_after_approval')

    const consumed = await consume(base, id, { grant_id: GRANT_1, terms_hash: hash, receipt_ref: 'receipt-1' })
    assert.equal(consumed.status, 409)
    assert.deepEqual(consumed.body, { state: 'held_after_approval', revoked_at: T3.toISOString() })
    assert.equal(store.grants(id)[0]?.consumed_at, null)
  })
})

test('§5 (7) and §5a (3): held or approving with no grant and a non-current hash answers stale_terms', async (t) => {
  await withServer(t, async ({ store, base }) => {
    const terms = USDC(7_800_000_000)
    const hash = termsHash(terms)

    const approvingId = create(store, terms).requestId
    approve(store, approvingId, hash)
    const approvingGrant = await getGrant(base, approvingId, NEVER_APPROVED)
    assert.equal(approvingGrant.status, 409)
    assert.deepEqual(approvingGrant.body, { state: 'stale_terms', current_state: 'approving' })
    const approvingConsume = await consume(base, approvingId, {
      grant_id: UNKNOWN_GRANT,
      terms_hash: NEVER_APPROVED,
      receipt_ref: 'receipt-1',
    })
    assert.equal(approvingConsume.status, 409)
    assert.deepEqual(approvingConsume.body, { state: 'stale_terms' })

    const heldTerms = USDC(7_900_000_000)
    const heldHash = termsHash(heldTerms)
    const heldId = create(store, heldTerms).requestId
    hold(store, heldId, heldHash, T1)
    const heldGrant = await getGrant(base, heldId, NEVER_APPROVED)
    assert.equal(heldGrant.status, 409)
    assert.deepEqual(heldGrant.body, { state: 'stale_terms', current_state: 'held' })
    const heldConsume = await consume(base, heldId, {
      grant_id: UNKNOWN_GRANT,
      terms_hash: NEVER_APPROVED,
      receipt_ref: 'receipt-1',
    })
    assert.equal(heldConsume.status, 409)
    assert.deepEqual(heldConsume.body, { state: 'stale_terms' })
  })
})

test('§12 W5 path-safe parameters: both routes reject a non-digit id and an uppercase hash', async (t) => {
  await withServer(t, async ({ store, base }) => {
    const terms = USDC(7_800_000_000)
    const hash = termsHash(terms)
    const id = create(store, terms).requestId

    const badGrantId = await getGrant(base, '1.0', hash)
    assert.equal(badGrantId.status, 400)
    assert.deepEqual(badGrantId.body, { state: 'bad_request' })

    const badConsumeId = await consume(base, '1.0', { grant_id: GRANT_1, terms_hash: hash, receipt_ref: 'r' })
    assert.equal(badConsumeId.status, 400)
    assert.deepEqual(badConsumeId.body, { state: 'bad_request' })

    const uppercaseHash = await getGrant(base, id, hash.slice(0, 32).toUpperCase() + hash.slice(32))
    assert.equal(uppercaseHash.status, 400)
    assert.deepEqual(uppercaseHash.body, { state: 'bad_request' })
  })
})

// ---------------------------------------------------------------- TC21 (contract §5, §5a, §9, §12 W5)

test('TC21 ten polls with a voided hash write one line', async (t) => {
  await withServer(t, async ({ store, base, dir }) => {
    const terms = USDC(7_800_000_000)
    const oldHash = termsHash(terms)
    const id = create(store, terms).requestId
    grant(store, id, oldHash)
    amend(store, id, USDC(9_000_000_000), false, T3)

    for (let poll = 0; poll < 10; poll += 1) {
      const result = await getGrant(base, id, oldHash)
      assert.equal(result.status, 409)
      assert.equal(result.body.state, 'voided_after_edit')
    }

    const grantLines = store.refusals().filter((line) => line.source === 'grant')
    assert.equal(grantLines.length, 1)
    const line = grantLines[0]
    assert.ok(line !== undefined)
    const { at: _at, ...shape } = line
    assert.deepEqual(shape, {
      code: 'VOIDED_AFTER_EDIT',
      http_status: 409,
      request_id: id,
      actor: 'spender',
      source: 'grant',
    })
    assert.equal(logLines(dir).filter((line) => line.source === 'grant' && line.code === 'VOIDED_AFTER_EDIT').length, 1)
  })
})

test('TC21 consume of a voided grant writes VOIDED_AFTER_EDIT', async (t) => {
  await withServer(t, async ({ store, base, dir }) => {
    const terms = USDC(7_800_000_000)
    const oldHash = termsHash(terms)
    const id = create(store, terms).requestId
    grant(store, id, oldHash)
    amend(store, id, USDC(9_000_000_000), false, T3)

    const result = await consume(base, id, { grant_id: GRANT_1, terms_hash: oldHash, receipt_ref: 'receipt-1' })
    assert.equal(result.status, 409)
    assert.equal(result.body.state, 'voided_after_edit')

    const consumeLines = store.refusals().filter((line) => line.source === 'consume')
    assert.equal(consumeLines.length, 1)
    assert.equal(consumeLines[0]?.code, 'VOIDED_AFTER_EDIT')
    assert.equal(consumeLines[0]?.http_status, 409)
    assert.equal(consumeLines[0]?.request_id, id)
    assert.equal(logLines(dir).filter((line) => line.source === 'consume' && line.code === 'VOIDED_AFTER_EDIT').length, 1)
  })
})

test('TC21 consume of a revoked grant writes HELD_AFTER_APPROVAL', async (t) => {
  await withServer(t, async ({ store, base, dir }) => {
    const terms = USDC(7_800_000_000)
    const hash = termsHash(terms)
    const id = create(store, terms).requestId
    grant(store, id, hash)
    hold(store, id, hash, T3)

    const result = await consume(base, id, { grant_id: GRANT_1, terms_hash: hash, receipt_ref: 'receipt-1' })
    assert.equal(result.status, 409)
    assert.deepEqual(result.body, { state: 'held_after_approval', revoked_at: T3.toISOString() })

    const consumeLines = store.refusals().filter((line) => line.source === 'consume')
    assert.equal(consumeLines.length, 1)
    assert.equal(consumeLines[0]?.code, 'HELD_AFTER_APPROVAL')
    assert.equal(consumeLines[0]?.http_status, 409)
    assert.equal(consumeLines[0]?.request_id, id)
    assert.equal(logLines(dir).filter((line) => line.source === 'consume' && line.code === 'HELD_AFTER_APPROVAL').length, 1)
  })
})

test('TC21 a store error before commit answers 503 and a retry consumes', async (t) => {
  await withServer(t, async ({ store, base }) => {
    const terms = USDC(7_800_000_000)
    const hash = termsHash(terms)
    const id = create(store, terms).requestId
    grant(store, id, hash)

    const realConsume = store.consume.bind(store)
    store.consume = () => {
      throw new Error('store down before commit')
    }
    const failed = await consume(base, id, { grant_id: GRANT_1, terms_hash: hash, receipt_ref: 'receipt-1' })
    assert.deepEqual(failed, { status: 503, body: { state: 'unavailable' } })
    assert.equal(store.refusals().filter((line) => line.source === 'consume').length, 0)
    assert.equal(store.grants(id)[0]?.consumed_at, null)

    store.consume = realConsume
    const retried = await consume(base, id, { grant_id: GRANT_1, terms_hash: hash, receipt_ref: 'receipt-1' })
    assert.equal(retried.status, 200)
    assert.equal(retried.body.state, 'consumed')
    assert.notEqual(store.grants(id)[0]?.consumed_at, null)
  })
})

test('TC21 a store error after a committed consume still answers 200 consumed', async (t) => {
  await withServer(t, async ({ store, base }) => {
    const terms = USDC(7_800_000_000)
    const hash = termsHash(terms)
    const id = create(store, terms).requestId
    grant(store, id, hash)

    const realGrants = store.grants.bind(store)
    store.grants = () => {
      throw new Error('store down after commit')
    }
    const result = await consume(base, id, { grant_id: GRANT_1, terms_hash: hash, receipt_ref: 'receipt-1' })
    assert.equal(result.status, 200)
    assert.deepEqual(result.body, { state: 'consumed', request_id: id, grant_id: GRANT_1, consumed_at: null })

    store.grants = realGrants
    assert.notEqual(store.grants(id)[0]?.consumed_at, null)
  })
})

test('TC21 a store error on grant answers 503 and the server answers the next request', async (t) => {
  await withServer(t, async ({ store, base, dir }) => {
    const terms = USDC(7_800_000_000)
    const hash = termsHash(terms)
    const id = create(store, terms).requestId

    const realCheck = store.checkGrant.bind(store)
    store.checkGrant = () => {
      throw new Error('store down on grant')
    }
    const failed = await getGrant(base, id, hash)
    assert.deepEqual(failed, { status: 503, body: { state: 'unavailable' } })
    assert.equal(store.refusals().length, 0)
    assert.equal(logLines(dir).length, 0)

    store.checkGrant = realCheck
    const next = await getGrant(base, id, hash)
    assert.equal(next.status, 202)
    assert.deepEqual(next.body, { state: 'pending', request_id: id })
  })
})

test('W5 dot segments in the route answer 400', async (t) => {
  await withServer(t, async ({ port }) => {
    const hash = 'ab'.repeat(32)
    const body = JSON.stringify({ grant_id: GRANT_1, terms_hash: hash, receipt_ref: 'receipt-1' })
    const cases: [string, string, string | undefined][] = [
      ['GET', `/api/requests/%2e%2e/grant?terms_hash=${hash}`, undefined],
      ['GET', `/api/requests/../grant?terms_hash=${hash}`, undefined],
      ['GET', `/api/requests/abc/%2e%2e/1/grant?terms_hash=${hash}`, undefined],
      ['POST', '/api/requests/%2e%2e/consume', body],
      ['POST', '/api/requests/../consume', body],
      ['POST', '/api/requests/abc/%2e%2e/1/consume', body],
    ]
    for (const [method, path, requestBody] of cases) {
      const got = await rawRequest(port, method, path, requestBody)
      assert.deepEqual({ method, path, ...got }, { method, path, status: 400, body: { state: 'bad_request' } })
    }
  })
})

test('TC21 a log append error after a committed consume answers the committed result', async (t) => {
  await withServer(t, async ({ store, base, dir }) => {
    const terms = USDC(7_800_000_000)
    const hash = termsHash(terms)
    const id = create(store, terms).requestId
    grant(store, id, hash)
    const body = { grant_id: GRANT_1, terms_hash: hash, receipt_ref: 'receipt-1' }
    assert.equal((await consume(base, id, body)).status, 200)

    // refusals.log is now a directory, so every append throws after the commit.
    const logPath = join(dir, 'refusals.log')
    mkdirSync(logPath)
    const second = await consume(base, id, body)
    assert.equal(second.status, 409)
    assert.equal(second.body.state, 'already_consumed')
    assert.equal(store.refusals().filter((line) => line.source === 'consume').length, 1)

    // The line is still in the outbox and is written once the log works again.
    rmdirSync(logPath)
    await store.outbox.drain(new Date(Date.now() + 60_000))
    assert.equal(logLines(dir).filter((line) => line.source === 'consume' && line.code === 'ALREADY_CONSUMED').length, 1)
  })
})

test('TC21 a failed grant log append is written on the next drain', async (t) => {
  await withServer(t, async ({ store, base, dir }) => {
    const terms = USDC(7_800_000_000)
    const hash = termsHash(terms)
    const id = create(store, terms).requestId
    grant(store, id, hash)
    assert.equal((await consume(base, id, { grant_id: GRANT_1, terms_hash: hash, receipt_ref: 'receipt-1' })).status, 200)

    const logPath = join(dir, 'refusals.log')
    mkdirSync(logPath)
    const first = await getGrant(base, id, hash)
    assert.equal(first.status, 409)
    assert.equal(first.body.state, 'already_consumed')
    rmdirSync(logPath)

    for (let poll = 0; poll < 3; poll += 1) assert.equal((await getGrant(base, id, hash)).status, 409)
    await store.outbox.drain(new Date(Date.now() + 60_000))
    await store.outbox.drain(new Date(Date.now() + 120_000))

    const rows = store.refusals().filter((line) => line.source === 'grant')
    assert.equal(rows.length, 1)
    const lines = logLines(dir).filter((line) => line.source === 'grant')
    assert.equal(lines.length, 1)
    assert.equal(lines[0]?.code, 'ALREADY_CONSUMED')
    assert.equal(lines[0]?.request_id, id)
  })
})

test('TC21 a read error after a record answers 503 and writes no line', async (t) => {
  await withServer(t, async ({ store, base, dir }) => {
    const terms = USDC(7_800_000_000)
    const hash = termsHash(terms)
    const id = create(store, terms).requestId
    grant(store, id, hash)
    assert.equal((await consume(base, id, { grant_id: GRANT_1, terms_hash: hash, receipt_ref: 'receipt-1' })).status, 200)

    const realGrants = store.grants.bind(store)
    store.grants = () => {
      throw new Error('store down on a detail read')
    }
    const failed = await getGrant(base, id, hash)
    assert.deepEqual(failed, { status: 503, body: { state: 'unavailable' } })
    assert.equal(store.refusals().filter((line) => line.source === 'grant').length, 0)
    assert.equal(logLines(dir).filter((line) => line.source === 'grant').length, 0)

    // The next poll answers and writes its one line.
    store.grants = realGrants
    const next = await getGrant(base, id, hash)
    assert.equal(next.status, 409)
    assert.equal(logLines(dir).filter((line) => line.source === 'grant').length, 1)
  })
})

test('W5 a dot segment anywhere in the path answers 400', async (t) => {
  await withServer(t, async ({ store, port, dir }) => {
    const terms = USDC(7_800_000_000)
    const hash = termsHash(terms)
    const id = create(store, terms).requestId
    grant(store, id, hash)
    const body = JSON.stringify({ grant_id: GRANT_1, terms_hash: hash, receipt_ref: 'receipt-1' })
    const cases: [string, string, string | undefined][] = [
      ['GET', `/api/x/../requests/${id}/grant?terms_hash=${hash}`, undefined],
      ['GET', `/api/requests/../requests/${id}/grant?terms_hash=${hash}`, undefined],
      ['GET', `/api/requests/${id}/x/../grant?terms_hash=${hash}`, undefined],
      ['GET', `/api/requests/${id}/grant/..?terms_hash=${hash}`, undefined],
      ['GET', `/api/requests/${id}/grant/.?terms_hash=${hash}`, undefined],
      ['GET', `/api/requests/${id}/./grant?terms_hash=${hash}`, undefined],
      ['GET', `/api/%2E%2e/requests/${id}/grant?terms_hash=${hash}`, undefined],
      ['POST', `/api/x/../requests/${id}/consume`, body],
      ['POST', `/api/requests/${id}/consume/..`, body],
      ['POST', `/api/requests/${id}/x/../consume`, body],
    ]
    for (const [method, path, requestBody] of cases) {
      const got = await rawRequest(port, method, path, requestBody)
      assert.deepEqual({ method, path, ...got }, { method, path, status: 400, body: { state: 'bad_request' } })
    }
    // Nothing was consumed and nothing was logged.
    assert.equal(store.grants(id)[0]?.consumed_at, null)
    assert.equal(logLines(dir).length, 0)
  })
})

test('W5 an absolute-form target is matched by its path', async (t) => {
  await withServer(t, async ({ store, port }) => {
    const terms = USDC(7_800_000_000)
    const hash = termsHash(terms)
    const id = create(store, terms).requestId
    grant(store, id, hash)
    const origin = `http://127.0.0.1:${port}`

    const granted = await rawRequest(port, 'GET', `${origin}/api/requests/${id}/grant?terms_hash=${hash}`)
    assert.equal(granted.status, 200)
    assert.equal(granted.body.state, 'granted')
    assert.equal(granted.body.grant_id, GRANT_1)

    const dotted = await rawRequest(port, 'GET', `${origin}/api/x/../requests/${id}/grant?terms_hash=${hash}`)
    assert.deepEqual(dotted, { status: 400, body: { state: 'bad_request' } })

    const body = JSON.stringify({ grant_id: GRANT_1, terms_hash: hash, receipt_ref: 'receipt-1' })
    const consumed = await rawRequest(port, 'POST', `${origin}/api/requests/${id}/consume`, body)
    assert.equal(consumed.status, 200)
    assert.equal(consumed.body.state, 'consumed')
  })
})

test('W5 a dot segment that resolves to /api/lens answers 400', async (t) => {
  await withServer(t, async ({ port }) => {
    for (const path of ['/api/requests/1/../../lens', '/api/x/../lens', '/api/%2e%2E/api/lens', '/api/./lens', '/x/../api/health']) {
      assert.deepEqual({ path, ...(await rawRequest(port, 'GET', path)) }, { path, status: 400, body: { state: 'bad_request' } })
    }
    // The plain path still answers.
    assert.equal((await rawRequest(port, 'GET', '/api/lens')).status, 200)
  })
})

test('W5 GET // answers 400 and the server answers the next request', async (t) => {
  await withServer(t, async ({ port }) => {
    // Each of these targets makes `new URL` throw "Invalid URL".
    for (const path of ['//', 'http://', 'http://[']) {
      assert.deepEqual({ path, ...(await rawRequest(port, 'GET', path)) }, { path, status: 400, body: { state: 'bad_request' } })
      assert.deepEqual(await rawRequest(port, 'GET', '/api/health'), { status: 200, body: { ok: true } })
    }
  })
})

test('W5 an async rejection answers 500 and the server answers the next request', async (t) => {
  // A store that throws on every write: the decision route answers its own 503 (a store error is
  // "try again", never a spend) and the server answers the next request. The guard below answers
  // any error a route does not handle itself with 500.
  const failing = (): never => {
    throw new Error('store failed')
  }
  const throwing = { recordNotPaired: failing, read: failing, lensSignals: failing } as unknown as DecisionStore
  const routes = startHttp({ store: throwing, port: 0 })
  t.after(() => new Promise<void>((resolve) => routes.close(() => resolve())))
  await once(routes, 'listening')
  const routesPort = (routes.address() as { port: number }).port
  assert.deepEqual(await rawRequest(routesPort, 'POST', '/api/requests/1/decision', '{}'), {
    status: 503,
    body: { state: 'unavailable' },
  })
  assert.deepEqual(await rawRequest(routesPort, 'GET', '/api/health'), { status: 200, body: { ok: true } })

  const server = createServer(
    guarded(async (req, res) => {
      await Promise.resolve()
      if (req.url === '/reject') throw new Error('handler rejected')
      if (req.url === '/reject-after-headers') {
        res.writeHead(200, { 'content-type': 'application/json' })
        throw new Error('handler rejected after headers')
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true}')
    }),
  ).listen(0, '127.0.0.1')
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())))
  await once(server, 'listening')
  const port = (server.address() as { port: number }).port

  assert.deepEqual(await rawRequest(port, 'GET', '/reject'), { status: 500, body: { state: 'error' } })
  assert.deepEqual(await rawRequest(port, 'GET', '/ok'), { status: 200, body: { ok: true } })
  // Headers already sent: the response ends with no body.
  assert.deepEqual(await rawRequest(port, 'GET', '/reject-after-headers'), { status: 200, body: {} })
  assert.deepEqual(await rawRequest(port, 'GET', '/ok'), { status: 200, body: { ok: true } })
})
