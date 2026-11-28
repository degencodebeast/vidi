import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { InlineKeyboardButton } from '../src/telegram.ts'
import { createIntake } from '../src/intake.ts'
import { loadConfig } from '../src/config.ts'
import { lensView } from '../src/lensView.ts'
import { parseRequestCommand } from '../src/requestCommand.ts'
import { DecisionStore } from '../src/store.ts'
import type { TelegramPort, TgUpdate } from '../src/telegram.ts'

const GROUP = -100
const TEAMMATE = 22
const APPROVER = 11
const config = loadConfig({
  TELEGRAM_BOT_TOKEN: 'test-token',
  TELEGRAM_BOT_USERNAME: 'aoh_test_team_bot',
  TELEGRAM_GROUP_CHAT_ID: String(GROUP),
  TELEGRAM_APPROVER_USER_ID: String(APPROVER),
  TELEGRAM_TEST_TEAMMATE_USER_ID: String(TEAMMATE),
})

/** Records what the backend would send to Telegram. The real Bot API cannot run in a test. */
function fakeTelegram() {
  const sent: { chatId: number; text: string; replyToMessageId?: number; buttons?: InlineKeyboardButton[][] }[] = []
  const edited: { chatId: number; messageId: number; text: string; buttons?: InlineKeyboardButton[][] }[] = []
  const answered: { callbackQueryId: string; text?: string }[] = []
  const port: TelegramPort = {
    async sendMessage(input) {
      sent.push(input)
      return { messageId: 1000 + sent.length }
    },
    async editMessageText(input) {
      edited.push(input)
    },
    async answerCallbackQuery(input) {
      answered.push(input)
    },
  }
  return { port, sent, edited, answered }
}

const startedAt = new Date('2026-11-27T10:00:00Z')
const update = (fromId: number, text: string, messageId = 5): TgUpdate => ({
  update_id: messageId,
  message: { message_id: messageId, date: startedAt.getTime() / 1000 + 10, chat: { id: GROUP, type: 'group' }, from: { id: fromId, is_bot: false, first_name: 'M (test teammate)' }, text },
})

test('S7-01 a valid /request from the requester creates a pending request, posts the card, and shows on the lens', async () => {
  const store = new DecisionStore(':memory:')
  const tg = fakeTelegram()
  const intake = createIntake({ config, store, telegram: tg.port, startedAt })
  const outcome = await intake.handle(update(TEAMMATE, '/request 7,800 USDC to Test Vendor A: Q4 hosting'))
  assert.equal(outcome.kind, 'created')
  await store.outbox.drain()
  assert.equal(tg.sent.length, 1)
  assert.match(tg.sent[0]?.text ?? '', /^\[PENDING\] #1 \| 7,800 USDC -> Test Vendor A \| Q4 hosting \| from M \(test teammate\) \d\d:\d\d \| terms #[0-9a-f]{4}/)
  assert.equal(tg.sent[0]?.replyToMessageId, 5)
  const view = lensView({ pending: store.pending(), now: startedAt })
  assert.equal(view.pending_count, 1)
  assert.equal(view.card?.amount_display, '7,800 USDC')
  assert.equal(store.get(1)?.cardMessageId, 1001)
  store.close()
})

test('S7-03 refusals: not a requester, over the cap, bad format; no card is created', async () => {
  const store = new DecisionStore(':memory:')
  const tg = fakeTelegram()
  const intake = createIntake({ config, store, telegram: tg.port, startedAt })
  assert.deepEqual(await intake.handle(update(APPROVER, '/request 10 USDC to X: y', 6)), { kind: 'refused', code: 'NOT_REQUESTER' })
  assert.deepEqual(await intake.handle(update(TEAMMATE, '/request 24,000 USDC to Test Vendor B: annual licence', 7)), { kind: 'refused', code: 'OVER_CAP' })
  assert.deepEqual(await intake.handle(update(TEAMMATE, '/request lots USDC to X: y', 8)), { kind: 'refused', code: 'BAD_FORMAT' })
  assert.equal(store.pending().length, 0)
  await store.outbox.drain()
  assert.match(tg.sent[1]?.text ?? '', /24,000 USDC is over the cap of 10,000 USDC/)
  store.close()
})

test('stale messages and other chats are ignored; a migration moves the active chat', async () => {
  const store = new DecisionStore(':memory:')
  const tg = fakeTelegram()
  const intake = createIntake({ config, store, telegram: tg.port, startedAt })
  const stale = update(TEAMMATE, '/request 1 USD to X: y')
  if (stale.message) stale.message.date = startedAt.getTime() / 1000 - 3600
  assert.equal((await intake.handle(stale)).kind, 'ignored')
  const migrate: TgUpdate = { update_id: 9, message: { message_id: 9, date: startedAt.getTime() / 1000, chat: { id: GROUP, type: 'group' }, migrate_to_chat_id: -1001 } }
  assert.deepEqual(await intake.handle(migrate), { kind: 'chat_migrated', newChatId: -1001 })
  assert.equal(intake.activeChatId(), -1001)
  assert.equal(tg.sent.length, 0)
  store.close()
})

test('S7-06 a duplicate update_id is dropped and stays dropped across a restart within the stale window', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aoh-intake-'))
  const dbPath = join(dir, 'requests.sqlite')
  const tg = fakeTelegram()
  const request = update(TEAMMATE, '/request 7,800 USDC to Test Vendor A: Q4 hosting', 42)

  const firstStore = new DecisionStore(dbPath)
  const firstIntake = createIntake({ config, store: firstStore, telegram: tg.port, startedAt })
  assert.equal((await firstIntake.handle(request)).kind, 'created')
  await firstStore.outbox.drain()
  assert.equal(tg.sent.length, 1)
  assert.deepEqual(await firstIntake.handle(request), { kind: 'ignored', why: 'duplicate update' })
  await firstStore.outbox.drain()
  assert.equal(tg.sent.length, 1)
  assert.equal(firstStore.pending().length, 1)
  firstStore.close()

  const secondStore = new DecisionStore(dbPath)
  const secondIntake = createIntake({ config, store: secondStore, telegram: tg.port, startedAt: new Date(startedAt.getTime() + 20_000) })
  assert.deepEqual(await secondIntake.handle(request), { kind: 'ignored', why: 'duplicate update' })
  await secondStore.outbox.drain()
  assert.equal(tg.sent.length, 1)
  assert.equal(secondStore.pending().length, 1)
  secondStore.close()
})

test('S7-03 a whitespace-only payee is refused as BAD_FORMAT with no stored request', async () => {
  const text = '/request 100 USDC to  : Q4 hosting'
  assert.deepEqual(parseRequestCommand({ text, botUsername: 'aoh_test_team_bot' }), { kind: 'bad_format' })

  const store = new DecisionStore(':memory:')
  const tg = fakeTelegram()
  const intake = createIntake({ config, store, telegram: tg.port, startedAt })
  assert.deepEqual(await intake.handle(update(TEAMMATE, text, 43)), { kind: 'refused', code: 'BAD_FORMAT' })
  await store.outbox.drain()
  assert.match(tg.sent[0]?.text ?? '', /Refused: bad format\. Use: \/request <amount> <USD\|USDC> to <payee>: <reason>/)
  assert.equal(store.pending().length, 0)
  store.close()
})

test('S7-03 an empty payee with a colon in the reason is refused, while a valid reason colon parses and is stored', async () => {
  const store = new DecisionStore(':memory:')
  const tg = fakeTelegram()
  const intake = createIntake({ config, store, telegram: tg.port, startedAt })

  for (const [text, messageId] of [
    ['/request 100 USDC to  : Q4: hosting', 44],
    ['/request 100 USDC to : 14:30 invoice', 45],
  ] as const) {
    assert.deepEqual(parseRequestCommand({ text, botUsername: 'aoh_test_team_bot' }), { kind: 'bad_format' })
    assert.deepEqual(await intake.handle(update(TEAMMATE, text, messageId)), { kind: 'refused', code: 'BAD_FORMAT' })
  }
  assert.equal(store.pending().length, 0)

  const valid = '/request 100 USDC to Vendor A: 14:30 invoice'
  assert.deepEqual(parseRequestCommand({ text: valid, botUsername: 'aoh_test_team_bot' }), {
    kind: 'terms',
    terms: { amountMinor: 100_000_000, currency: 'USDC', payee: 'Vendor A', reason: '14:30 invoice' },
  })
  assert.equal((await intake.handle(update(TEAMMATE, valid, 46))).kind, 'created')
  assert.equal(store.pending().length, 1)
  assert.equal(store.get(1)?.payee, 'Vendor A')
  assert.equal(store.get(1)?.reason, '14:30 invoice')
  store.close()
})

test('the lens version changes when a request arrives and ignores the clock', async () => {
  const { lensVersion } = await import('../src/lensView.ts')
  const store = new DecisionStore(':memory:')
  const tg = fakeTelegram()
  const intake = createIntake({ config, store, telegram: tg.port, startedAt })
  const idleA = lensVersion(lensView({ pending: store.pending(), now: startedAt }))
  const idleB = lensVersion(lensView({ pending: store.pending(), now: new Date(startedAt.getTime() + 60_000) }))
  assert.equal(idleA, idleB)
  await intake.handle(update(TEAMMATE, '/request 7,800 USDC to Test Vendor A: Q4 hosting'))
  assert.notEqual(lensVersion(lensView({ pending: store.pending(), now: startedAt })), idleA)
  store.close()
})
