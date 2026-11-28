import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cardKeyboard, renderCard, TEST_DATA_LINE, buttonsPerState } from '../src/card.ts'
import { loadConfig } from '../src/config.ts'
import { createIntake } from '../src/intake.ts'
import { DecisionStore } from '../src/store.ts'
import { termsHash, type Terms } from '../src/terms.ts'
import type { InlineKeyboardButton, TelegramPort, TgUpdate } from '../src/telegram.ts'

// TC50: the buttons and the closing line of each card state. Made-up test data only.

const GROUP = -100
const APPROVER = '11'
const TEAMMATE = '22'
const T0 = new Date('2026-11-27T10:00:00.000Z')
const T1 = new Date('2026-11-27T10:00:01.000Z')
const T2 = new Date('2026-11-27T10:00:02.000Z')
const T3 = new Date('2026-11-27T10:00:03.000Z')

const TERMS: Terms = { amountMinor: 7_800_000_000, currency: 'USDC', payee: 'Test Vendor A', reason: 'Q4 hosting' }
const OTHER: Terms = { ...TERMS, amountMinor: 8_100_000_000 }

const HOLD_AND_WHY = ['Hold payment', 'Ask why?']
const WHY_ONLY = ['Ask why?']

function create(store: DecisionStore): void {
  store.create({
    chatId: GROUP,
    requester: TEAMMATE,
    requesterKind: 'human',
    requestMessageId: 5,
    terms: TERMS,
    now: T0,
    valid: true,
    actor: TEAMMATE,
    source: 'telegram',
  })
}

function approve(store: DecisionStore, terms: Terms, version: number): void {
  const attemptId = `attempt-${version}`
  const approved = store.approve({
    requestId: 1,
    attemptId,
    termsHash: termsHash(terms),
    version,
    paired: true,
    approver: true,
    actor: APPROVER,
    source: 'lens',
    now: T1,
  })
  assert.equal(approved.state, 'approving')
  assert.equal(store.timer({ requestId: 1, attemptId, grantId: `grant-${version}`, now: T1 }).state, 'approved')
}

function hold(store: DecisionStore, terms: Terms, version: number): void {
  const held = store.hold({
    requestId: 1,
    termsHash: termsHash(terms),
    version,
    approver: true,
    actor: APPROVER,
    actorName: 'Approver (test)',
    source: 'telegram',
    now: T2,
  })
  assert.equal(held.state, 'held')
}

function amend(store: DecisionStore, terms: Terms): void {
  assert.equal(
    store.amend({ requestId: 1, terms, overCap: false, originalRequester: true, actor: TEAMMATE, source: 'telegram', now: T2 }).state,
    'pending',
  )
}

function shown(store: DecisionStore): { text: string; labels: string[]; callbacks: string[] } {
  const request = store.get(1)
  assert.ok(request !== null)
  const grants = store.grants(1)
  const versions = store.versions(1)
  const text = renderCard({ request, grants, versions })
  const buttons: InlineKeyboardButton[] = cardKeyboard(request)?.flat() ?? []
  return { text, labels: buttons.map((b) => b.text), callbacks: buttons.map((b) => b.callback_data ?? '') }
}

function assertCard(store: DecisionStore, head: RegExp, labels: string[]): void {
  const card = shown(store)
  assert.match(card.text, head)
  assert.ok(card.text.endsWith(`\n${TEST_DATA_LINE}`), card.text)
  assert.deepEqual(card.labels, labels)
  assert.equal(JSON.stringify(card.labels).toLowerCase().includes('approve'), false)
}

test('§10 pending card shows Hold payment, Ask why? and the test-data line', () => {
  const store = new DecisionStore(':memory:')
  create(store)
  assertCard(store, /^\[PENDING\] #1 /, HOLD_AND_WHY)
  assert.deepEqual(shown(store).callbacks, ['h:1:1', 'w:1:1'])
  store.close()
})

test('§10 changed card shows Hold payment, Ask why? and the test-data line', () => {
  const store = new DecisionStore(':memory:')
  create(store)
  amend(store, OTHER)
  assertCard(store, /^\[PENDING, CHANGED\] #1 /, HOLD_AND_WHY)
  store.close()
})

test('§10 approved card shows Hold payment, Ask why? and the test-data line', () => {
  const store = new DecisionStore(':memory:')
  create(store)
  approve(store, TERMS, 1)
  assertCard(store, /^\[APPROVED\] #1 /, HOLD_AND_WHY)
  store.close()
})

test('§10 held card shows Ask why? and the test-data line', () => {
  const store = new DecisionStore(':memory:')
  create(store)
  hold(store, TERMS, 1)
  assertCard(store, /^\[HELD\] #1 /, WHY_ONLY)
  assert.deepEqual(shown(store).callbacks, ['w:1:1'])
  store.close()
})

test('§10 held before spend card shows Ask why? and the test-data line', () => {
  const store = new DecisionStore(':memory:')
  create(store)
  approve(store, TERMS, 1)
  hold(store, TERMS, 1)
  assertCard(store, /^\[HELD BEFORE SPEND\] #1 /, WHY_ONLY)
  store.close()
})

test('§10 spent once card shows no buttons and the test-data line', () => {
  const store = new DecisionStore(':memory:')
  create(store)
  approve(store, TERMS, 1)
  store.consume({ requestId: 1, grantId: 'grant-1', termsHash: termsHash(TERMS), receiptRef: 'r-0012', now: T3, actor: 'stand-in runner', source: 'consume' })
  assertCard(store, /^\[APPROVED, SPENT\] #1 /, [])
  store.close()
})

test('§10 the button table has no Approve button in any state', () => {
  for (const names of Object.values(buttonsPerState)) assert.ok(!names.some((name) => (name as string) === 'approve'))
})

test('§10 the longest card stays under the 4096-character Telegram limit', () => {
  const store = new DecisionStore(':memory:')
  store.create({
    chatId: GROUP,
    requester: TEAMMATE,
    requesterKind: 'human',
    requestMessageId: 5,
    terms: { ...TERMS, payee: 'P'.repeat(40), reason: 'R'.repeat(80) },
    requesterName: 'N'.repeat(64),
    now: T0,
    valid: true,
    actor: TEAMMATE,
    source: 'telegram',
  })
  amend(store, { ...OTHER, payee: 'P'.repeat(40), reason: 'S'.repeat(80) })
  const request = store.get(1)
  assert.ok(request !== null)
  const text = renderCard({ request, grants: store.grants(1), versions: store.versions(1) })
  assert.ok([...text].length < 4096, String([...text].length))
  store.close()
})

// ---------------------------------------------------------------- service level

const config = loadConfig({
  TELEGRAM_BOT_TOKEN: 'test-token',
  TELEGRAM_BOT_USERNAME: 'aoh_test_team_bot',
  TELEGRAM_GROUP_CHAT_ID: String(GROUP),
  TELEGRAM_APPROVER_USER_ID: APPROVER,
  TELEGRAM_TEST_TEAMMATE_USER_ID: TEAMMATE,
})

type Edited = { chatId: number; messageId: number; text: string; buttons?: InlineKeyboardButton[][] }
let nextUpdateId = 900

function say(fromId: number, text: string, messageId: number): TgUpdate {
  return {
    update_id: nextUpdateId++,
    message: {
      message_id: messageId,
      date: T1.getTime() / 1000,
      chat: { id: GROUP, type: 'group' },
      from: { id: fromId, is_bot: false, first_name: fromId === Number(APPROVER) ? 'Approver (test)' : 'Teammate (test)' },
      text,
    },
  }
}

function tap(data: string, cardMessageId: number): TgUpdate {
  return {
    update_id: nextUpdateId++,
    callback_query: {
      id: `cb-${nextUpdateId}`,
      from: { id: Number(APPROVER), is_bot: false, first_name: 'Approver (test)' },
      message: {
        message_id: cardMessageId,
        date: T2.getTime() / 1000,
        chat: { id: GROUP, type: 'group' },
        from: { id: 999, is_bot: true, first_name: 'Approve or hold' },
      },
      data,
    },
  }
}

function open() {
  const nowMs = T3.getTime() + 60_000
  const store = new DecisionStore(':memory:', { outbox: { clock: () => nowMs } })
  const edited: Edited[] = []
  const sent: Edited[] = []
  const port: TelegramPort = {
    async sendMessage(input) {
      sent.push({ chatId: input.chatId, messageId: 1000 + sent.length, text: input.text, ...(input.buttons === undefined ? {} : { buttons: input.buttons }) })
      return { messageId: 1000 + sent.length - 1 }
    },
    async editMessageText(input) {
      edited.push(input)
    },
    async answerCallbackQuery() {},
  }
  const intake = createIntake({ config, store, telegram: port, startedAt: T0, clock: () => new Date(nowMs) })
  async function deliver(update: TgUpdate) {
    const outcome = await intake.handle(update)
    await store.outbox.drain()
    return outcome
  }
  return { store, edited, sent, deliver }
}

test('S4-19 a reopened card gets the pending buttons back', async () => {
  const h = open()
  await h.deliver(say(Number(TEAMMATE), '/request 7,800 USDC to Test Vendor A: Q4 hosting', 10))
  approve(h.store, TERMS, 1)
  await h.deliver(say(Number(APPROVER), '/hold 1 not this week', 11))
  assert.equal(h.store.get(1)?.state, 'held')
  assert.deepEqual(h.edited.at(-1)?.buttons?.flat().map((b) => b.text), WHY_ONLY)

  await h.deliver(say(Number(TEAMMATE), '/amend 1 7800', 12))

  assert.equal(h.store.get(1)?.state, 'pending')
  const card = h.edited.at(-1)
  assert.match(card?.text ?? '', /^\[PENDING\] #1 /)
  assert.deepEqual(card?.buttons?.flat().map((b) => b.text), HOLD_AND_WHY)
  h.store.close()
})

test('§10 a stale Hold on a held card still answers ALREADY_DECIDED', async () => {
  const h = open()
  await h.deliver(say(Number(TEAMMATE), '/request 7,800 USDC to Test Vendor A: Q4 hosting', 10))
  const cardId = h.sent[0]?.messageId ?? 0
  await h.deliver(say(Number(APPROVER), '/hold 1 not now', 11))
  assert.equal(h.store.get(1)?.state, 'held')

  const outcome = await h.deliver(tap('h:1:1', cardId))

  assert.deepEqual(outcome, { kind: 'card', action: 'hold', result: 'refused' })
  assert.equal(h.store.refusals().at(-1)?.code, 'ALREADY_DECIDED')
  assert.equal(h.store.get(1)?.state, 'held')
  assert.deepEqual(h.edited.at(-1)?.buttons?.flat().map((b) => b.text), WHY_ONLY)
  h.store.close()
})

test('§10 a voided card is pending again and shows the pending buttons', async () => {
  const h = open()
  await h.deliver(say(Number(TEAMMATE), '/request 7,800 USDC to Test Vendor A: Q4 hosting', 10))
  const cardId = h.sent[0]?.messageId ?? 0
  approve(h.store, TERMS, 1)
  await h.deliver(say(Number(TEAMMATE), '/amend 1 8100', 12))
  assert.equal(h.store.get(1)?.state, 'pending')
  assertCard(h.store, /^\[VOIDED: /, HOLD_AND_WHY)
  assert.deepEqual(shown(h.store).callbacks, ['h:1:2', 'w:1:2'])
  const card = h.edited.at(-1)
  assert.match(card?.text ?? '', new RegExp(`new terms #${termsHash(OTHER).slice(0, 4)}`))
  assert.deepEqual(card?.buttons?.flat().map((b) => b.text), HOLD_AND_WHY)

  const outcome = await h.deliver(tap('h:1:2', cardId))

  assert.deepEqual(outcome, { kind: 'card', action: 'hold', result: 'applied' })
  const held = h.store.get(1)
  assert.equal(held?.state, 'held')
  assert.equal(held?.version, 2)
  assert.equal(held?.termsHash, termsHash(OTHER))
  assert.match(h.edited.at(-1)?.text ?? '', /^\[HELD\] #1 \| 8,100 USDC -> Test Vendor A /)
  h.store.close()
})
