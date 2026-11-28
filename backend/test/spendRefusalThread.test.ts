import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig } from '../src/config.ts'
import { startHttp } from '../src/http.ts'
import { createIntake } from '../src/intake.ts'
import { createPairing } from '../src/pairing.ts'
import { DecisionStore, type SpendRefusalFollowUp } from '../src/store.ts'
import type { TelegramPort } from '../src/telegram.ts'
import { termsHash, type Terms } from '../src/terms.ts'

/**
 * A refused spend (already used, void after an edit, on hold) posts one fixed line in the card's
 * thread, once per grant and code, and the status codes and refusals.log lines stay the same.
 * Made-up test data only.
 */

const CHAT = -100
const APPROVER = '11'
const TOKEN = 'a'.repeat(64)
const VENDOR_A: Terms = { amountMinor: 7_800_000_000, currency: 'USDC', payee: 'Test Vendor A', reason: 'Q4 hosting' }
const HASH_A = termsHash(VENDOR_A)

const USED = 'Spend refused: this approval was already used.'
const VOID = 'Spend refused: the approval is void after an edit.'
const HOLD = 'Spend refused: the request is on hold.'

type Sent = { chatId: number; text: string; replyToMessageId?: number }

async function open() {
  const dir = mkdtempSync(join(tmpdir(), 'aoh-spend-refusal-'))
  const refusalsPath = join(dir, 'refusals.log')
  const store = new DecisionStore(join(dir, 'aoh.sqlite'), { refusalsPath })
  const sent: Sent[] = []
  const port: TelegramPort = {
    async sendMessage(input) {
      sent.push(input)
      return { messageId: 1000 + sent.length }
    },
    async editMessageText() {},
    async answerCallbackQuery() {},
  }
  const now = (): Date => new Date()
  const intake = createIntake({
    config: loadConfig({
      TELEGRAM_BOT_TOKEN: 'test-token',
      TELEGRAM_BOT_USERNAME: 'aoh_test_team_bot',
      TELEGRAM_GROUP_CHAT_ID: String(CHAT),
      TELEGRAM_APPROVER_USER_ID: APPROVER,
      TELEGRAM_TEST_TEAMMATE_USER_ID: '22',
    }),
    store,
    telegram: port,
    startedAt: now(),
    clock: now,
  })
  const pairing = createPairing({ store, approver: APPROVER, now, generateCode: () => '123456', generateToken: () => TOKEN })
  pairing.issueCode({ now: now(), approverName: 'Magic' })
  assert.equal(pairing.pair({ code: '123456' }).status, 200)
  const cards = intake.cards
  assert.ok(cards !== undefined)
  const server = startHttp({ store, pairing, approvers: [APPROVER], cards, port: 0, now })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  const base = `http://127.0.0.1:${address.port}`

  const id = store.create({
    chatId: CHAT,
    requester: 'Test requester',
    requesterKind: 'human',
    requestMessageId: 5,
    terms: VENDOR_A,
    now: now(),
    valid: true,
    actor: 'Test requester',
    source: 'telegram',
  }).requestId
  store.runQueued(now(), (enqueue) => cards.postCard({ requestId: id }, enqueue))
  await store.outbox.drain()
  const cardMessageId = store.get(id)?.cardMessageId
  assert.equal(typeof cardMessageId, 'number')

  async function post(path: string, body: unknown, token: string | null = null) {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (token !== null) headers['x-device-token'] = token
    const res = await fetch(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify(body) })
    return { status: res.status, body: (await res.json()) as Record<string, unknown> }
  }

  async function approveGrantFor(hash: string): Promise<string> {
    const answer = await post(`/api/requests/${id}/decision`, { action: 'approve', terms_hash: hash }, TOKEN)
    assert.equal(answer.status, 200)
    return String(answer.body.grant_id)
  }

  return {
    store,
    id,
    cardMessageId: cardMessageId as number,
    approveGrant: () => approveGrantFor(HASH_A),
    approveGrantFor,
    hold: () => post(`/api/requests/${id}/decision`, { action: 'hold', terms_hash: HASH_A }, TOKEN),
    amend: () =>
      store.amend({
        requestId: id,
        terms: { ...VENDOR_A, amountMinor: 8_100_000_000 },
        overCap: false,
        originalRequester: true,
        actor: 'Test requester',
        source: 'telegram',
        now: now(),
      }),
    consume: (grantId: string, hash = HASH_A, requestId: number | string = id) =>
      post(`/api/requests/${requestId}/consume`, { grant_id: grantId, terms_hash: hash, receipt_ref: 'receipt-0123456789abcdef' }),
    poll: async (hash = HASH_A, requestId: number | string = id) => {
      const res = await fetch(`${base}/api/requests/${requestId}/grant?terms_hash=${hash}`)
      return { status: res.status, body: (await res.json()) as Record<string, unknown> }
    },
    /** The spend refusal lines in the thread, after the card and the other audit lines. */
    spendLines: async () => {
      await store.outbox.drain()
      return sent.filter((message) => message.text.startsWith('Spend refused'))
    },
    /** Every message after the card itself. */
    replies: async () => {
      await store.outbox.drain()
      return sent.slice(1)
    },
    refusalLines: async () => {
      await store.outbox.drain()
      if (!existsSync(refusalsPath)) return []
      return readFileSync(refusalsPath, 'utf8')
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line) as Record<string, unknown>)
    },
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      store.close()
    },
  }
}

test('second consume posts one already used line in the thread', async () => {
  const f = await open()
  try {
    const grantId = await f.approveGrant()
    assert.equal((await f.consume(grantId)).status, 200)
    const second = await f.consume(grantId)
    assert.equal(second.status, 409)
    assert.equal(second.body.state, 'already_consumed')
    assert.deepEqual(await f.spendLines(), [{ chatId: CHAT, text: USED, replyToMessageId: f.cardMessageId }])
  } finally {
    await f.close()
  }
})

test('consume of a voided approval posts one void line', async () => {
  const f = await open()
  try {
    const grantId = await f.approveGrant()
    assert.equal(f.amend().state, 'pending')
    const answer = await f.consume(grantId)
    assert.equal(answer.status, 409)
    assert.equal(answer.body.state, 'voided_after_edit')
    assert.deepEqual(await f.spendLines(), [{ chatId: CHAT, text: VOID, replyToMessageId: f.cardMessageId }])
  } finally {
    await f.close()
  }
})

test('consume while held posts one hold line', async () => {
  const f = await open()
  try {
    const grantId = await f.approveGrant()
    assert.equal((await f.hold()).status, 200)
    const answer = await f.consume(grantId)
    assert.equal(answer.status, 409)
    assert.equal(answer.body.state, 'held_after_approval')
    assert.deepEqual(await f.spendLines(), [{ chatId: CHAT, text: HOLD, replyToMessageId: f.cardMessageId }])
  } finally {
    await f.close()
  }
})

test('repeated refusals of one grant post only one line per code', async () => {
  const f = await open()
  try {
    // The first grant is voided by an amend. A grant poll and two consumes are refused for it.
    const first = await f.approveGrant()
    assert.equal(f.amend().state, 'pending')
    const poll = await f.poll(HASH_A)
    assert.equal(poll.status, 409)
    assert.equal(poll.body.state, 'voided_after_edit')
    assert.deepEqual(await f.spendLines(), [{ chatId: CHAT, text: VOID, replyToMessageId: f.cardMessageId }])
    for (let i = 0; i < 2; i += 1) assert.equal((await f.consume(first)).body.state, 'voided_after_edit')
    assert.equal((await f.poll(HASH_A)).body.state, 'voided_after_edit')

    // The second grant spends once; its repeats, by consume and by poll, post one used line.
    const newHash = f.store.get(f.id)?.termsHash ?? ''
    const answer = await f.approveGrantFor(newHash)
    assert.equal((await f.consume(answer, newHash)).status, 200)
    for (let i = 0; i < 3; i += 1) assert.equal((await f.consume(answer, newHash)).body.state, 'already_consumed')
    for (let i = 0; i < 2; i += 1) assert.equal((await f.poll(newHash)).body.state, 'already_consumed')

    assert.deepEqual(
      (await f.spendLines()).map((line) => line.text),
      [VOID, USED],
    )
  } finally {
    await f.close()
  }
})

test('unknown grant refusal posts nothing', async () => {
  const f = await open()
  try {
    const grantId = await f.approveGrant()
    const otherGrant = 'f'.repeat(32)
    // A grant this request never issued, with the current hash and with an old one.
    assert.equal((await f.consume(otherGrant)).status, 404)
    assert.equal((await f.consume(otherGrant, 'b'.repeat(64))).body.state, 'stale_terms')
    // No such request, a bad route and a bad body.
    assert.equal((await f.consume(grantId, HASH_A, f.id + 50)).status, 404)
    assert.equal((await f.consume(grantId, HASH_A, 'x1')).status, 400)
    assert.equal((await f.consume(grantId, 'NOT-HEX')).status, 400)
    // A grant poll of an unknown request, and of a hash that was never approved.
    assert.equal((await f.poll(HASH_A, f.id + 50)).status, 404)
    assert.equal((await f.poll('c'.repeat(64))).body.state, 'stale_terms')

    // The thread holds only the APPROVED line: no spend line and no other reply.
    const replies = await f.replies()
    assert.equal(replies.length, 1)
    assert.match(replies[0]?.text ?? '', /^APPROVED by /)
  } finally {
    await f.close()
  }

  // No lens alert either, once the approved result has cleared.
  const c = clockedStore()
  try {
    c.decide('approve', 1_000)
    assert.equal(c.consume('f'.repeat(32), 10_000).state, 'unknown')
    assert.equal(c.event(10_000), null)
  } finally {
    c.store.close()
  }
})

test('consume answers and refusal log lines are unchanged', async () => {
  const f = await open()
  try {
    const grantId = await f.approveGrant()
    const spent = await f.consume(grantId)
    assert.equal(spent.status, 200)
    const consumedAt = spent.body.consumed_at

    // Every repeat keeps its 409 and its own consume line, also after the thread line is posted.
    for (let i = 0; i < 3; i += 1) {
      assert.deepEqual(await f.consume(grantId), { status: 409, body: { state: 'already_consumed', consumed_at: consumedAt } })
    }
    // A grant poll keeps its 409 and writes one grant line per (request, grant, code).
    for (let i = 0; i < 2; i += 1) {
      assert.deepEqual(await f.poll(HASH_A), { status: 409, body: { state: 'already_consumed', consumed_at: consumedAt } })
    }

    const lines = (await f.refusalLines()).map(({ code, http_status, request_id, actor, source }) => ({ code, http_status, request_id, actor, source }))
    const line = (source: string) => ({ code: 'ALREADY_CONSUMED', http_status: 409, request_id: f.id, actor: 'spender', source })
    assert.deepEqual(lines, [line('consume'), line('consume'), line('consume'), line('grant')])
    assert.deepEqual((await f.spendLines()).map((sent) => sent.text), [USED])
  } finally {
    await f.close()
  }
})

/** A store on its own clock, for the lens slot rules. */
function clockedStore() {
  const dir = mkdtempSync(join(tmpdir(), 'aoh-spend-lens-'))
  const store = new DecisionStore(join(dir, 'aoh.sqlite'), { refusalsPath: join(dir, 'refusals.log') })
  const T0 = Date.parse('2026-11-28T10:00:00.000Z')
  const at = (ms: number) => new Date(T0 + ms)
  const id = store.create({
    chatId: CHAT,
    requester: 'Test requester',
    requesterKind: 'human',
    terms: VENDOR_A,
    now: at(0),
    valid: true,
    actor: 'Test requester',
    source: 'telegram',
  }).requestId
  const decide = (action: 'approve' | 'hold', ms: number) =>
    store.lensDecision({ requestId: id, action, termsHash: HASH_A, approver: true, actor: APPROVER, now: at(ms) })
  const consume = (grantId: string, ms: number, afterSpendRefusal?: SpendRefusalFollowUp) =>
    store.consume(
      { requestId: id, grantId, termsHash: HASH_A, receiptRef: 'receipt-01234567', now: at(ms), actor: 'spender', source: 'consume' },
      undefined,
      afterSpendRefusal,
    )
  const event = (ms: number) => store.lensSignals(at(ms)).lastEvent
  return { store, id, at, decide, consume, event }
}

test('spend blocked never replaces a live decision result', () => {
  // The approved result is live for 3 s; a refused spend inside it leaves it on the lens.
  const a = clockedStore()
  try {
    const grantId = String(a.decide('approve', 1_000).grantId)
    assert.equal(a.consume(grantId, 1_500).state, 'consumed')
    assert.equal(a.consume(grantId, 2_000).state, 'already_consumed')
    assert.equal(a.event(2_000)?.kind, 'approved')
    assert.equal(a.event(3_999)?.kind, 'approved')
    // After the approved result clears, a later refusal of the same grant may show it once.
    assert.equal(a.consume(grantId, 10_000).state, 'already_consumed')
    assert.deepEqual(a.event(10_000), { kind: 'spend_refused', request_id: a.id, code: 'ALREADY_CONSUMED' })
  } finally {
    a.store.close()
  }

  // The held-before-spend result is live for 3 s; the refused spend of the revoked grant leaves it.
  const h = clockedStore()
  try {
    const grantId = String(h.decide('approve', 1_000).grantId)
    assert.equal(h.decide('hold', 5_000).state, 'held')
    assert.equal(h.consume(grantId, 6_000).state, 'held_after_approval')
    assert.equal(h.event(6_000)?.kind, 'held_before_spend')
  } finally {
    h.store.close()
  }
})

test('spend blocked after a backward clock step shows at most 5 s', () => {
  const c = clockedStore()
  try {
    const grantId = String(c.decide('approve', 1_000).grantId)
    assert.equal(c.consume(grantId, 10_000).state, 'consumed')
    const refusedAt = 3_600_000
    assert.equal(c.consume(grantId, refusedAt).state, 'already_consumed')
    // The server clock steps back one hour; read the lens every second until it passes the alert again.
    const back = refusedAt - 3_600_000 + 20_000
    let shownMs = 0
    for (let t = 0; t < 3_700_000; t += 1_000) {
      if (c.event(back + t)?.kind === 'spend_refused') shownMs += 1_000
    }
    assert.ok(shownMs <= 5_000, `SPEND BLOCKED showed for ${shownMs} ms after the clock step`)
  } finally {
    c.store.close()
  }
})

test('a spend refusal does not hold back the pairing alert', () => {
  const pair = (c: ReturnType<typeof clockedStore>, ms: number) =>
    c.store.recordPairRefusal({ at: c.at(ms), code: 'PAIR_LOCKED', actor: 'unknown', source: 'pair' })

  // The quiet time runs from the approve at 1 s, not from the refused spend at 31 s.
  const c = clockedStore()
  try {
    const grantId = String(c.decide('approve', 1_000).grantId)
    assert.equal(c.consume(grantId, 2_000).state, 'consumed')
    assert.equal(c.consume(grantId, 31_000).state, 'already_consumed')
    assert.equal(c.event(31_000)?.kind, 'spend_refused')
    pair(c, 41_000)
    assert.equal(c.event(41_000)?.kind, 'pair_locked')
  } finally {
    c.store.close()
  }

  // A spend refusal that replaced an expired decision result keeps that decision's quiet time.
  const d = clockedStore()
  try {
    const grantId = String(d.decide('approve', 1_000).grantId)
    assert.equal(d.consume(grantId, 2_000).state, 'consumed')
    assert.equal(d.consume(grantId, 10_000).state, 'already_consumed')
    assert.equal(d.event(10_000)?.kind, 'spend_refused')
    pair(d, 15_000)
    assert.notEqual(d.event(15_000)?.kind, 'pair_locked')
    pair(d, 41_000)
    assert.equal(d.event(41_000)?.kind, 'pair_locked')
  } finally {
    d.store.close()
  }
})

test('spend refusal does not replace a live pairing alert', () => {
  const c = clockedStore()
  try {
    const lines: string[] = []
    const thread: SpendRefusalFollowUp = ({ code }) => {
      lines.push(code)
    }
    const grantId = String(c.decide('approve', 1_000).grantId)
    assert.equal(c.consume(grantId, 2_000).state, 'consumed')
    c.store.recordPairRefusal({ at: c.at(40_000), code: 'PAIR_LOCKED', actor: 'unknown', source: 'pair' })
    assert.equal(c.event(40_000)?.kind, 'pair_locked')

    // The refused spend meets the live pairing alert: L9 stays, and the thread still gets its line.
    assert.equal(c.consume(grantId, 40_500, thread).state, 'already_consumed')
    assert.equal(c.event(40_500)?.kind, 'pair_locked')
    assert.deepEqual(lines, ['ALREADY_CONSUMED'])

    // The lens mark for this grant and code is used: a later refusal sets no alert and posts no line.
    assert.equal(c.consume(grantId, 50_000, thread).state, 'already_consumed')
    assert.equal(c.event(50_000), null)
    assert.deepEqual(lines, ['ALREADY_CONSUMED'])
  } finally {
    c.store.close()
  }
})
