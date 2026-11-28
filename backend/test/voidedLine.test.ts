import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { loadConfig } from '../src/config.ts'
import { createIntake, type Intake } from '../src/intake.ts'
import { DecisionStore } from '../src/store.ts'
import { termsHash, type Terms } from '../src/terms.ts'
import type { TelegramPort, TgUpdate } from '../src/telegram.ts'

/** §11, design pack audit thread: an amend that voids an approval posts one VOIDED line. */

const GROUP = -100
const APPROVER = 11
const TEAMMATE = 22
const T0 = new Date('2026-11-27T10:00:00.000Z')
const T1 = new Date('2026-11-27T10:00:10.000Z')
const T2 = new Date('2026-11-27T10:00:12.000Z')
const T3 = new Date('2026-11-27T10:07:20.000Z')
const GRANT_ID = '3f9a0c1d'

const config = loadConfig({
  TELEGRAM_BOT_TOKEN: 'test-token',
  TELEGRAM_BOT_USERNAME: 'aoh_test_team_bot',
  TELEGRAM_GROUP_CHAT_ID: String(GROUP),
  TELEGRAM_APPROVER_USER_ID: String(APPROVER),
  TELEGRAM_TEST_TEAMMATE_USER_ID: String(TEAMMATE),
})

const terms: Terms = { amountMinor: 7_800_000_000, currency: 'USDC', payee: 'Test Vendor A', reason: 'Q4 hosting' }
const NEW_TERMS_ID = termsHash({ ...terms, amountMinor: 8_100_000_000 }).slice(0, 4)
const OVER_CAP_TERMS_ID = termsHash({ ...terms, amountMinor: 20_000_000_000 }).slice(0, 4)

type Sent = { chatId: number; text: string; replyToMessageId?: number }

function open(dbPath = ':memory:') {
  const nowMs = T3.getTime() + 60_000
  const store = new DecisionStore(dbPath, { outbox: { clock: () => nowMs } })
  const sent: Sent[] = []
  const port: TelegramPort = {
    async sendMessage(input) {
      sent.push(input)
      return { messageId: 1000 + sent.length }
    },
    async editMessageText() {},
    async answerCallbackQuery() {},
  }
  const intake: Intake = createIntake({ config, store, telegram: port, startedAt: T0, clock: () => new Date(nowMs) })
  return {
    store,
    sent,
    async deliver(update: TgUpdate) {
      const outcome = await intake.handle(update).catch((error: unknown) => error)
      await store.outbox.drain()
      return outcome
    },
  }
}

let nextUpdateId = 100

function say(fromId: number, body: string, messageId: number, at = T1): TgUpdate {
  return {
    update_id: nextUpdateId++,
    message: {
      message_id: messageId,
      date: at.getTime() / 1000,
      chat: { id: GROUP, type: 'group' },
      from: { id: fromId, is_bot: false, first_name: fromId === APPROVER ? 'Magic' : 'M (test teammate)' },
      text: body,
    },
  }
}

/** Posts the request, then approves it and commits the grant. */
async function approvedRequest(h: ReturnType<typeof open>): Promise<number> {
  await h.deliver(say(TEAMMATE, '/request 7,800 USDC to Test Vendor A: Q4 hosting', 10))
  assert.equal(
    h.store.approve({
      requestId: 1,
      attemptId: 'attempt-1',
      termsHash: termsHash(terms),
      version: 1,
      paired: true,
      approver: true,
      actor: 'Magic',
      source: 'lens',
      now: T1,
    }).state,
    'approving',
  )
  assert.equal(h.store.timer({ requestId: 1, attemptId: 'attempt-1', grantId: GRANT_ID, now: T2 }).state, 'approved')
  await h.store.outbox.drain()
  const cardMessageId = h.store.get(1)?.cardMessageId
  assert.equal(typeof cardMessageId, 'number')
  return cardMessageId as number
}

/** HH:MM in the server's local time, worked out apart from the code under test. */
function hhmm(at: Date): string {
  return `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`
}

test('S4-17 an amend that voids posts one VOIDED thread line', async () => {
  const h = open()
  const cardMessageId = await approvedRequest(h)
  const before = h.sent.length

  await h.deliver(say(TEAMMATE, '/amend 1 8100', 11, T3))

  assert.notEqual(h.store.grants(1)[0]?.voided_at, null)
  assert.deepEqual(h.sent.slice(before), [
    {
      chatId: GROUP,
      text: `VOIDED by amend ${hhmm(T3)}, terms #${NEW_TERMS_ID}`,
      replyToMessageId: cardMessageId,
    },
  ])
  h.store.close()
})

test('S4-17 an amend over the cap after approval posts the VOIDED line before the refusal', async () => {
  const h = open()
  const cardMessageId = await approvedRequest(h)
  const before = h.sent.length

  await h.deliver(say(TEAMMATE, '/amend 1 20000', 11, T3))

  assert.equal(h.store.get(1)?.state, 'refused')
  assert.deepEqual(
    h.sent.slice(before).map((row) => row.text),
    [
      `VOIDED by amend ${hhmm(T3)}, terms #${OVER_CAP_TERMS_ID}`,
      'Refused: 20,000 USDC is over the cap of 10,000 USDC.',
    ],
  )
  assert.equal(h.sent.at(-2)?.replyToMessageId, cardMessageId)
  h.store.close()
})

test('S4-17 an amend with no approval to void posts no VOIDED line', async () => {
  const h = open()
  await h.deliver(say(TEAMMATE, '/request 7,800 USDC to Test Vendor A: Q4 hosting', 10))
  await h.deliver(say(TEAMMATE, '/amend 1 8100', 11, T3))
  // A second amend after the void has no live approval left either.
  await h.deliver(say(TEAMMATE, '/amend 1 8200', 12, T3))
  assert.equal(h.sent.filter((row) => row.text.startsWith('VOIDED')).length, 0)
  h.store.close()
})

test('S4-17 a refused amend of an approved request posts no VOIDED line', async () => {
  const h = open()
  await approvedRequest(h)
  await h.deliver(say(APPROVER, '/amend 1 8100', 11, T3))
  assert.equal(h.store.get(1)?.state, 'approved')
  assert.equal(h.sent.filter((row) => row.text.startsWith('VOIDED')).length, 0)
  h.store.close()
})

test('S4-17 the VOIDED line commits in the amend transaction', async () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'aoh-voided-')), 'aoh.sqlite')
  const h = open(dbPath)
  await approvedRequest(h)
  const before = h.sent.length
  const side = new DatabaseSync(dbPath)
  side.exec(
    "CREATE TRIGGER fail_voided BEFORE INSERT ON outbox WHEN NEW.payload LIKE '%VOIDED by%' BEGIN SELECT RAISE(ABORT, 'test store error'); END",
  )
  await h.deliver(say(TEAMMATE, '/amend 1 8100', 11, T3))
  // The amend rolled back with its line: still approved, the grant not voided, nothing sent.
  assert.equal(h.store.get(1)?.state, 'approved')
  assert.equal(h.store.get(1)?.version, 1)
  assert.equal(h.store.grants(1)[0]?.voided_at, null)
  assert.equal(h.sent.length, before)
  side.exec('DROP TRIGGER fail_voided')
  side.close()
  h.store.close()
})
