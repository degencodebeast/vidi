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
import type { InlineKeyboardButton, TelegramPort } from '../src/telegram.ts'
import { termsHash, type Terms } from '../src/terms.ts'

/** Design pack "Spent once": a committed consume edits the card to `[APPROVED, SPENT]` (§5a, TC23). */

const CHAT = -100
const APPROVER = '11'
const TEAMMATE = 22
const TOKEN = 'a'.repeat(64)
const VENDOR_A: Terms = { amountMinor: 7_800_000_000, currency: 'USDC', payee: 'Test Vendor A', reason: 'Q4 hosting' }

type Sent = { chatId: number; text: string; replyToMessageId?: number; buttons?: InlineKeyboardButton[][] }
type Edited = { chatId: number; messageId: number; text: string; buttons?: InlineKeyboardButton[][] }

const config = loadConfig({
  TELEGRAM_BOT_TOKEN: 'test-token',
  TELEGRAM_BOT_USERNAME: 'aoh_test_team_bot',
  TELEGRAM_GROUP_CHAT_ID: String(CHAT),
  TELEGRAM_APPROVER_USER_ID: APPROVER,
  TELEGRAM_TEST_TEAMMATE_USER_ID: String(TEAMMATE),
})

/** `holdCardSend`: the card's send waits until `releaseCard()`, so later commits find no card message yet. */
async function open({ terms = VENDOR_A, holdCardSend = false }: { terms?: Terms; holdCardSend?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'aoh-spent-'))
  const dbPath = join(dir, 'aoh.sqlite')
  const store = new DecisionStore(dbPath, { refusalsPath: join(dir, 'refusals.log') })
  const sent: Sent[] = []
  const edited: Edited[] = []
  let failNextEdit = false
  let releaseCard = (): void => {}
  const cardGate = holdCardSend ? new Promise<void>((resolve) => (releaseCard = resolve)) : Promise.resolve()
  const port: TelegramPort = {
    async sendMessage(input) {
      if (sent.length === 0) await cardGate
      sent.push(input)
      return { messageId: 1000 + sent.length }
    },
    async editMessageText(input) {
      if (failNextEdit) {
        // An unknown result: the row waits for a retry.
        failNextEdit = false
        throw new Error('socket hang up')
      }
      edited.push(input)
    },
    async answerCallbackQuery() {},
  }
  const now = (): Date => new Date()
  const intake = createIntake({ config, store, telegram: port, startedAt: now(), clock: now })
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
  const hash = termsHash(terms)

  const id = store.create({
    chatId: CHAT,
    requester: 'Test requester',
    requesterKind: 'human',
    requestMessageId: 5,
    terms,
    now: now(),
    valid: true,
    actor: 'Test requester',
    source: 'telegram',
  }).requestId
  store.runQueued(now(), (enqueue) => cards.postCard({ requestId: id }, enqueue))
  if (!holdCardSend) await store.outbox.drain()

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
    sent,
    edited,
    approve: async () => String((await post(`/api/requests/${id}/decision`, { action: 'approve', terms_hash: hash }, TOKEN)).body.grant_id),
    hold: () => post(`/api/requests/${id}/decision`, { action: 'hold', terms_hash: hash }, TOKEN),
    consume: (grantId: string, receiptRef = 'r-0012') =>
      post(`/api/requests/${id}/consume`, { grant_id: grantId, terms_hash: hash, receipt_ref: receiptRef }),
    drain: (at?: Date) => store.outbox.drain(at),
    failNextEdit: () => (failNextEdit = true),
    releaseCard: () => releaseCard(),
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

test('S5a-01 a consume edits the card to [APPROVED, SPENT]', async () => {
  const f = await open()
  try {
    const cardMessageId = f.store.get(f.id)?.cardMessageId
    const grantId = await f.approve()
    await f.drain()
    const before = f.edited.length

    assert.equal((await f.consume(grantId)).status, 200)
    await f.drain()
    const consumedAt = f.store.grants(f.id)[0]?.consumed_at ?? ''
    // One edit, to the design pack "Spent once" text, with no Hold or Why keyboard.
    assert.deepEqual(f.edited.slice(before), [
      {
        chatId: CHAT,
        messageId: cardMessageId,
        text: `[APPROVED, SPENT] #${f.id} | 7,800 USDC -> Test Vendor A | grant used ${hhmm(consumedAt)}\nTest data. No real payments.`,
      },
    ])
  } finally {
    await f.close()
  }
})

test('S5a-02 a repeat consume does not edit the card again', async () => {
  const f = await open()
  try {
    const grantId = await f.approve()
    assert.equal((await f.consume(grantId)).status, 200)
    await f.drain()
    const before = f.edited.length

    const again = await f.consume(grantId, 'r-0013')
    assert.equal(again.status, 409)
    assert.equal(again.body.state, 'already_consumed')
    await f.drain()
    assert.equal(f.edited.length, before)
  } finally {
    await f.close()
  }
})

test('S5a-01 the spent card edit commits in the consume transaction', async () => {
  const f = await open()
  try {
    const grantId = await f.approve()
    await f.drain()
    const before = f.edited.length
    const side = new DatabaseSync(f.dbPath)
    side.exec(
      "CREATE TRIGGER fail_spent BEFORE INSERT ON outbox WHEN NEW.payload LIKE '%APPROVED, SPENT%' BEGIN SELECT RAISE(ABORT, 'test store error'); END",
    )
    const failed = await f.consume(grantId)
    assert.equal(failed.status, 503)
    // The consume rolled back with its card edit: the grant is unspent and the card is unchanged.
    assert.equal(f.store.get(f.id)?.state, 'approved')
    assert.equal(f.store.grants(f.id)[0]?.consumed_at, null)
    await f.drain()
    assert.equal(f.edited.length, before)
    side.exec('DROP TRIGGER fail_spent')
    side.close()

    assert.equal((await f.consume(grantId)).status, 200)
    await f.drain()
    assert.match(f.edited.at(-1)?.text ?? '', /^\[APPROVED, SPENT\] /)
  } finally {
    await f.close()
  }
})

test('S5a-01 a refused consume does not edit the card', async () => {
  const f = await open()
  try {
    const grantId = await f.approve()
    assert.equal((await f.hold()).status, 200)
    await f.drain()
    const before = f.edited.length

    const refused = await f.consume(grantId)
    assert.equal(refused.status, 409)
    assert.equal(refused.body.state, 'held_after_approval')
    await f.drain()
    assert.equal(f.edited.length, before)
    assert.doesNotMatch(f.edited.at(-1)?.text ?? '', /SPENT/)
  } finally {
    await f.close()
  }
})

test('S5a-01 the spent edit targets the latest card copy (TC30)', async () => {
  const f = await open()
  try {
    const grantId = await f.approve()
    // A second copy of the card, as after a resend whose first answer was lost.
    f.store.setCardMessageId({ requestId: f.id, cardMessageId: 4242 })
    await f.drain()
    const before = f.edited.length

    assert.equal((await f.consume(grantId)).status, 200)
    await f.drain()
    const edits = f.edited.slice(before)
    assert.equal(edits.length, 1)
    assert.equal(edits[0]?.messageId, 4242)
    assert.match(edits[0]?.text ?? '', /^\[APPROVED, SPENT\] /)
  } finally {
    await f.close()
  }
})

test('S5a-01 a card sent between the approve and the consume ends on [APPROVED, SPENT]', async () => {
  const f = await open({ holdCardSend: true })
  try {
    const grantId = await f.approve()
    // The card goes out after the approve; its catch-up edit shows the approved state.
    f.releaseCard()
    await f.drain()
    assert.match(f.edited.at(-1)?.text ?? '', /^\[APPROVED\] /)

    assert.equal((await f.consume(grantId)).status, 200)
    await f.drain()
    const consumedAt = f.store.grants(f.id)[0]?.consumed_at ?? ''
    const last = f.edited.at(-1)
    assert.equal(last?.messageId, f.store.get(f.id)?.cardMessageId)
    assert.equal(last?.text, `[APPROVED, SPENT] #${f.id} | 7,800 USDC -> Test Vendor A | grant used ${hhmm(consumedAt)}\nTest data. No real payments.`)
    assert.equal(last?.buttons, undefined)
  } finally {
    await f.close()
  }
})

test('S5a-01 a card sent after the consume catches up to [APPROVED, SPENT]', async () => {
  const f = await open({ holdCardSend: true })
  try {
    const grantId = await f.approve()
    assert.equal((await f.consume(grantId)).status, 200)
    // The consume committed while the card send was still out: no card message to edit yet.
    assert.equal(f.store.get(f.id)?.cardMessageId, null)
    assert.equal(f.edited.length, 0)

    f.releaseCard()
    await f.drain()
    await f.drain()
    const consumedAt = f.store.grants(f.id)[0]?.consumed_at ?? ''
    assert.match(f.sent[0]?.text ?? '', /^\[PENDING\] /)
    // One catch-up edit, straight to the spent text, with no keyboard.
    assert.deepEqual(f.edited, [
      {
        chatId: CHAT,
        messageId: f.store.get(f.id)?.cardMessageId,
        text: `[APPROVED, SPENT] #${f.id} | 7,800 USDC -> Test Vendor A | grant used ${hhmm(consumedAt)}\nTest data. No real payments.`,
      },
    ])
  } finally {
    await f.close()
  }
})

test('S5a-01 the spent card shows the payee as plain text', async () => {
  const f = await open({ terms: { ...VENDOR_A, payee: 'Vendor\u202eA' } })
  try {
    const grantId = await f.approve()
    assert.equal((await f.consume(grantId)).status, 200)
    await f.drain()
    assert.match(f.edited.at(-1)?.text ?? '', /^\[APPROVED, SPENT\] #\d+ \| 7,800 USDC -> Vendor\?A \| grant used \d\d:\d\d\nTest data\. No real payments\.$/)
  } finally {
    await f.close()
  }
})

/** A drain far enough ahead that every retry wait is over. */
const LATER = (): Date => new Date(Date.now() + 60 * 60_000)

test('S5a-01 a retried older card edit never replaces the spent card', async () => {
  const f = await open()
  try {
    f.failNextEdit()
    const grantId = await f.approve()
    await f.drain()
    // The approved edit got an unknown result and waits for its retry.
    assert.equal(f.edited.length, 0)

    assert.equal((await f.consume(grantId)).status, 200)
    await f.drain()
    await f.drain(LATER())
    const consumedAt = f.store.grants(f.id)[0]?.consumed_at ?? ''
    assert.deepEqual(f.edited.at(-1), {
      chatId: CHAT,
      messageId: f.store.get(f.id)?.cardMessageId,
      text: `[APPROVED, SPENT] #${f.id} | 7,800 USDC -> Test Vendor A | grant used ${hhmm(consumedAt)}\nTest data. No real payments.`,
    })
    assert.equal(f.edited.filter((row) => row.text.startsWith('[APPROVED] ')).length, 0)
  } finally {
    await f.close()
  }
})

test('S4-20 a retried approved edit never replaces the held card', async () => {
  const f = await open()
  try {
    f.failNextEdit()
    await f.approve()
    await f.drain()
    assert.equal(f.edited.length, 0)

    assert.equal((await f.hold()).status, 200)
    await f.drain()
    await f.drain(LATER())
    const last = f.edited.at(-1)
    assert.match(last?.text ?? '', /^\[HELD BEFORE SPEND\] #\d+ \| 7,800 USDC \| approval withdrawn \d\d:\d\d\nTest data\. No real payments\.$/)
    assert.equal(f.edited.filter((row) => row.text.startsWith('[APPROVED] ')).length, 0)
  } finally {
    await f.close()
  }
})
