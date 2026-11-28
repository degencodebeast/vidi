import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { auditLine } from '../src/card.ts'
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


const FULL = 'receipt-cc572f5b-4863-4ad2-b29d-ba6d0442c3d6'

test('§11 the SPENT line shows an 8-character receipt', async () => {
  const f = await open()
  try {
    const grantId = String((await f.approve()).body.grant_id)
    await f.replies()
    assert.equal((await f.consume(grantId, FULL)).status, 200)
    const last = (await f.replies()).at(-1)?.text ?? ''
    assert.ok(last.endsWith(', receipt cc572f5b'), last)
  } finally {
    await f.close()
  }
})

test('§11 the receipt short form: bare hex shortens; anything else shows unchanged', () => {
  const line = (receiptRef: string): string =>
    auditLine({ state: 'SPENT', name: 'x', at: '2026-11-28T12:44:00Z', termsHash: HASH_A, receiptRef })
  const tail = (receiptRef: string): string => line(receiptRef).split(', receipt ')[1] ?? ''
  assert.equal(tail('cc572f5b9a1d4e6f'), 'cc572f5b')
  assert.equal(tail('receipt-CC572F5B9A'), 'CC572F5B')
  assert.equal(tail('receipt-cc572f5b'), 'cc572f5b')
  assert.equal(tail('cc572f5b'), 'cc572f5b')
  assert.equal(tail('receipt-cc572f5b-4863-4ad2-b29d-ba6d0442c3d6'), 'cc572f5b')
  assert.equal(tail('CC572F5B-4863-4AD2-B29D-BA6D0442C3D6'), 'CC572F5B')
  assert.equal(tail('receipt-cc572f5b-xyz'), 'receipt-cc572f5b-xyz')
  assert.equal(tail('r-0012'), 'r-0012')
  assert.equal(tail('receipt-abc'), 'receipt-abc')
  assert.equal(tail('receipt-cc572f5bzz99'), 'receipt-cc572f5bzz99')
  assert.equal(tail('receipt-'), 'receipt-')
})

test('§5a the consume answer keeps the full receipt id', async () => {
  const f = await open()
  try {
    const grantId = String((await f.approve()).body.grant_id)
    await f.replies()
    const answer = await f.consume(grantId, FULL)
    assert.equal(answer.status, 200)
    assert.deepEqual(Object.keys(answer.body).sort(), ['consumed_at', 'grant_id', 'request_id', 'state'])
    assert.ok(!JSON.stringify(answer.body).includes('cc572f5b'))
    assert.equal(f.store.grants(f.id)[0]?.receipt_ref, FULL)
  } finally {
    await f.close()
  }
})
