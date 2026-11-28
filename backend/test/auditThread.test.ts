import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { loadConfig } from '../src/config.ts'
import { startHttp } from '../src/http.ts'
import { createIntake } from '../src/intake.ts'
import { createPairing } from '../src/pairing.ts'
import { DecisionStore } from '../src/store.ts'
import type { TelegramPort } from '../src/telegram.ts'
import { termsHash, type Terms } from '../src/terms.ts'

/** §11 audit thread: one reply in the card's thread per approve commit and per consume. */

const CHAT = -100
const APPROVER = '11'
const TOKEN = 'a'.repeat(64)
const VENDOR_A: Terms = { amountMinor: 7_800_000_000, currency: 'USDC', payee: 'Test Vendor A', reason: 'Q4 hosting' }
const HASH_A = termsHash(VENDOR_A)
const TERMS_ID_A = HASH_A.slice(0, 4)

type Sent = { chatId: number; text: string; replyToMessageId?: number }

async function open() {
  const dir = mkdtempSync(join(tmpdir(), 'aoh-audit-'))
  const dbPath = join(dir, 'aoh.sqlite')
  const store = new DecisionStore(dbPath, { refusalsPath: join(dir, 'refusals.log') })
  const sent: Sent[] = []
  const edited: { messageId: number; text: string }[] = []
  const port: TelegramPort = {
    async sendMessage(input) {
      sent.push(input)
      return { messageId: 1000 + sent.length }
    },
    async editMessageText(input) {
      edited.push(input)
    },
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

  return {
    store,
    dbPath,
    id,
    cardMessageId: cardMessageId as number,
    sent,
    edited,
    approve: () => post(`/api/requests/${id}/decision`, { action: 'approve', terms_hash: HASH_A }, TOKEN),
    hold: () => post(`/api/requests/${id}/decision`, { action: 'hold', terms_hash: HASH_A }, TOKEN),
    consume: (grantId: string, receiptRef: string) =>
      post(`/api/requests/${id}/consume`, { grant_id: grantId, terms_hash: HASH_A, receipt_ref: receiptRef }),
    /** The thread replies after the card itself. */
    replies: async () => {
      await store.outbox.drain()
      return sent.slice(1)
    },
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      store.close()
    },
  }
}

/** HH:MM in the server's local time, worked out apart from the code under test. */
function hhmm(iso: string): string {
  const at = new Date(iso)
  return `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`
}

test('S4-04 an approve commit posts one APPROVED audit line in the card thread', async () => {
  const f = await open()
  try {
    const answer = await f.approve()
    assert.equal(answer.status, 200)
    const grantId = String(answer.body.grant_id)
    const decidedAt = f.store.grants(f.id)[0]?.decided_at ?? ''

    assert.deepEqual(await f.replies(), [
      {
        chatId: CHAT,
        text: `APPROVED by Magic ${hhmm(decidedAt)}, terms #${TERMS_ID_A}, grant ${grantId.slice(0, 4)}`,
        replyToMessageId: f.cardMessageId,
      },
    ])
    // The card is still edited to its approved state.
    assert.match(f.edited.at(-1)?.text ?? '', /^\[APPROVED\] /)
  } finally {
    await f.close()
  }
})

test('S4-04 the APPROVED audit line commits in the approve transaction', async () => {
  const f = await open()
  try {
    const side = new DatabaseSync(f.dbPath)
    side.exec(
      "CREATE TRIGGER fail_audit BEFORE INSERT ON outbox WHEN NEW.payload LIKE '%APPROVED by%' BEGIN SELECT RAISE(ABORT, 'test store error'); END",
    )
    const failed = await f.approve()
    assert.equal(failed.status, 503)
    // The approve rolled back with its audit line: no grant, still pending, no reply.
    assert.equal(f.store.get(f.id)?.state, 'pending')
    assert.deepEqual(f.store.grants(f.id), [])
    assert.deepEqual(await f.replies(), [])
    side.exec('DROP TRIGGER fail_audit')
    side.close()
  } finally {
    await f.close()
  }
})

test('S4-14 a consume posts one SPENT audit line with the grant and the receipt', async () => {
  const f = await open()
  try {
    const grantId = String((await f.approve()).body.grant_id)
    await f.replies()
    const before = f.sent.length

    const spent = await f.consume(grantId, 'r-0012')
    assert.equal(spent.status, 200)
    const consumedAt = f.store.grants(f.id)[0]?.consumed_at ?? ''
    await f.replies()
    assert.deepEqual(f.sent.slice(before), [
      {
        chatId: CHAT,
        text: `SPENT by stand-in runner ${hhmm(consumedAt)}, terms #${TERMS_ID_A}, grant ${grantId.slice(0, 4)}, receipt r-0012`,
        replyToMessageId: f.cardMessageId,
      },
    ])

    // One reply per event: a repeat consume is refused and posts no second SPENT line, only the
    // one spend refusal line (§12 TC77).
    const again = await f.consume(grantId, 'r-0013')
    assert.equal(again.status, 409)
    await f.replies()
    assert.deepEqual(f.sent.slice(before + 1).map((sent) => sent.text), ['Spend refused: this approval was already used.'])
  } finally {
    await f.close()
  }
})

test('S4-14 the SPENT audit line commits in the consume transaction', async () => {
  const f = await open()
  try {
    const grantId = String((await f.approve()).body.grant_id)
    await f.replies()
    const before = f.sent.length
    const side = new DatabaseSync(f.dbPath)
    side.exec(
      "CREATE TRIGGER fail_audit BEFORE INSERT ON outbox WHEN NEW.payload LIKE '%SPENT by%' BEGIN SELECT RAISE(ABORT, 'test store error'); END",
    )
    const failed = await f.consume(grantId, 'r-0012')
    assert.equal(failed.status, 503)
    assert.equal(f.store.get(f.id)?.state, 'approved')
    assert.equal(f.store.grants(f.id)[0]?.consumed_at, null)
    await f.replies()
    assert.equal(f.sent.length, before)
    side.exec('DROP TRIGGER fail_audit')
    side.close()
  } finally {
    await f.close()
  }
})

test('§11 the receipt in the audit line shows as plain text', async () => {
  const f = await open()
  try {
    const grantId = String((await f.approve()).body.grant_id)
    await f.replies()
    assert.equal((await f.consume(grantId, 'r-1\nAPPROVED by Mallory‮')).status, 200)
    const last = (await f.replies()).at(-1)?.text ?? ''
    assert.match(last, /^SPENT by stand-in runner /)
    assert.ok(last.endsWith(', receipt r-1?APPROVED by Mallory?'), last)
  } finally {
    await f.close()
  }
})

test('§11 a hold posts only its HELD reply and no second audit line', async () => {
  const f = await open()
  try {
    assert.equal((await f.hold()).status, 200)
    assert.deepEqual(await f.replies(), [
      { chatId: CHAT, text: `HELD #${f.id} Test Vendor A: not now`, replyToMessageId: f.cardMessageId },
    ])
  } finally {
    await f.close()
  }
})

test('§11 no audit line says signed', async () => {
  const f = await open()
  try {
    const grantId = String((await f.approve()).body.grant_id)
    await f.consume(grantId, 'r-0012')
    const replies = await f.replies()
    assert.equal(replies.length, 2)
    for (const reply of replies) assert.doesNotMatch(reply.text, /signed/i)
  } finally {
    await f.close()
  }
})
