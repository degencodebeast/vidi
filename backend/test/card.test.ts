import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  cardButtons,
  cardKind,
  cardRefusalText,
  parseCallbackData,
  parseHoldCommand,
  parseHoldIdForm,
  renderCard,
} from '../src/card.ts'
import { loadConfig } from '../src/config.ts'
import { createIntake, handleUpdates, type Intake } from '../src/intake.ts'
import { DecisionStore } from '../src/store.ts'
import { termsHash, type Terms } from '../src/terms.ts'
import type { InlineKeyboardButton, TelegramPort, TgCallbackQuery, TgMessage, TgUpdate } from '../src/telegram.ts'

const GROUP = -100
const APPROVER = 11
const TEAMMATE = 22
const T0 = new Date('2026-11-27T10:00:00.000Z')
const T1 = new Date('2026-11-27T10:00:10.000Z')
const T2 = new Date('2026-11-27T10:00:12.000Z')
const T3 = new Date('2026-11-27T10:00:20.000Z')

const config = loadConfig({
  TELEGRAM_BOT_TOKEN: 'test-token',
  TELEGRAM_BOT_USERNAME: 'aoh_test_team_bot',
  TELEGRAM_GROUP_CHAT_ID: String(GROUP),
  TELEGRAM_APPROVER_USER_ID: String(APPROVER),
  TELEGRAM_TEST_TEAMMATE_USER_ID: String(TEAMMATE),
})

const terms: Terms = { amountMinor: 7_800_000_000, currency: 'USDC', payee: 'Test Vendor A', reason: 'Q4 hosting' }

type Sent = { chatId: number; text: string; replyToMessageId?: number; buttons?: InlineKeyboardButton[][] }
type Edited = { chatId: number; messageId: number; text: string; buttons?: InlineKeyboardButton[][] }

function fakeTelegram({ failSend }: { failSend?: (input: Sent) => boolean } = {}) {
  const sent: Sent[] = []
  const edited: Edited[] = []
  const answered: { callbackQueryId: string; text?: string }[] = []
  const port: TelegramPort = {
    async sendMessage(input) {
      if (failSend?.(input) === true) throw new Error('network')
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

type Harness = {
  store: DecisionStore
  intake: Intake
  tg: ReturnType<typeof fakeTelegram>
  /** Handles one update, then waits for the outbox pass that sends its replies. */
  deliver(update: TgUpdate): ReturnType<Intake['handle']>
  /** Moves the outbox clock, so a retry wait can end without a real sleep. */
  tick(ms: number): void
}

function open({ telegram }: { telegram?: (port: TelegramPort) => TelegramPort } = {}): Harness {
  let nowMs = T3.getTime() + 60_000
  const store = new DecisionStore(':memory:', { outbox: { clock: () => nowMs } })
  const tg = fakeTelegram()
  const intake = createIntake({
    config,
    store,
    telegram: telegram === undefined ? tg.port : telegram(tg.port),
    startedAt: T0,
    clock: () => new Date(nowMs),
  })
  return {
    store,
    intake,
    tg,
    async deliver(update) {
      const outcome = await intake.handle(update)
      await store.outbox.drain()
      return outcome
    },
    tick(ms) {
      nowMs += ms
    },
  }
}

let nextUpdateId = 100

function groupMessage({
  fromId,
  text,
  messageId,
  replyToMessageId,
  at = T1,
  name,
}: {
  fromId: number
  text: string
  messageId: number
  replyToMessageId?: number
  at?: Date
  name?: string
}): TgUpdate {
  const message: TgMessage = {
    message_id: messageId,
    date: at.getTime() / 1000,
    chat: { id: GROUP, type: 'group' },
    from: { id: fromId, is_bot: false, first_name: name ?? (fromId === APPROVER ? 'Magic' : 'M (test teammate)') },
    text,
    ...(replyToMessageId === undefined
      ? {}
      : {
          reply_to_message: {
            message_id: replyToMessageId,
            date: at.getTime() / 1000,
            chat: { id: GROUP, type: 'group' },
            from: { id: 999, is_bot: true, first_name: 'Approve or hold' },
          },
        }),
  }
  return { update_id: nextUpdateId++, message }
}

function callbackUpdate({
  action,
  requestId,
  version,
  cardMessageId,
  fromId = APPROVER,
}: {
  action: 'h' | 'w'
  requestId: number
  version: number
  cardMessageId: number
  fromId?: number
}): TgUpdate {
  const query: TgCallbackQuery = {
    id: `cb-${nextUpdateId}`,
    from: { id: fromId, is_bot: false, first_name: fromId === APPROVER ? 'Magic' : 'M (test teammate)' },
    message: {
      message_id: cardMessageId,
      date: T2.getTime() / 1000,
      chat: { id: GROUP, type: 'group' },
      from: { id: 999, is_bot: true, first_name: 'Approve or hold' },
    },
    data: `${action}:${requestId}:${version}`,
  }
  return { update_id: nextUpdateId++, callback_query: query }
}

/** Posts a request and returns the card's message id once the outbox has sent the card. */
async function createRequest(h: Harness, messageId = 10): Promise<number> {
  const outcome = await h.deliver(groupMessage({ fromId: TEAMMATE, text: '/request 7,800 USDC to Test Vendor A: Q4 hosting', messageId }))
  assert.equal(outcome.kind, 'created')
  const requestId = outcome.kind === 'created' ? outcome.requestId : 0
  const cardMessageId = h.store.get(requestId)?.cardMessageId ?? null
  assert.notEqual(cardMessageId, null)
  return cardMessageId ?? 0
}

function approveAndGrant(store: DecisionStore, requestId: number): void {
  const hash = termsHash(terms)
  assert.equal(
    store.approve({
      requestId,
      attemptId: 'attempt-1',
      termsHash: hash,
      version: 1,
      paired: true,
      approver: true,
      actor: 'Magic',
      source: 'lens',
      now: T1,
    }).state,
    'approving',
  )
  assert.equal(store.timer({ requestId, attemptId: 'attempt-1', grantId: 'grant-1', now: T2 }).state, 'approved')
}

// ---------------------------------------------------------------- S4-13

test('S4-13 /hold <id> <reason> from the approver holds the card and replies in the thread', async () => {
  const h = open()
  const { store, tg } = h
  const cardId = await createRequest(h)

  const outcome = await h.deliver(groupMessage({ fromId: APPROVER, text: '/hold 1 out of budget', messageId: 11, at: T1 }))

  assert.deepEqual(outcome, { kind: 'card', action: 'hold', result: 'applied' })
  assert.equal(store.get(1)?.state, 'held')
  const edited = tg.edited.at(-1)
  assert.equal(edited?.messageId, cardId)
  assert.match(edited?.text ?? '', /^\[HELD\] #1 \| 7,800 USDC -> Test Vendor A \| by Magic \d\d:\d\d\nTest data\. No real payments\.$/)
  const reply = tg.sent.at(-1)
  assert.equal(reply?.text, 'HELD #1 Test Vendor A: out of budget')
  assert.equal(reply?.replyToMessageId, cardId)
  assert.deepEqual(store.refusals(), [])
  store.close()
})

test('S4-13 hold reply names the id and payee', async () => {
  const h = open()
  const { store, tg } = h
  await createRequest(h)

  await h.deliver(groupMessage({ fromId: APPROVER, text: '/hold 1', messageId: 11, at: T1 }))

  assert.equal(tg.sent.at(-1)?.text, 'HELD #1 Test Vendor A: not now')
  assert.equal(store.get(1)?.state, 'held')
  store.close()
})

test('S4-13 a failed card edit still sends the HELD reply', async () => {
  const h = open({ telegram: (port) => ({ ...port, async editMessageText() { throw new Error('boom') } }) })
  const { store, tg } = h
  await createRequest(h)

  const outcome = await h.deliver(groupMessage({ fromId: APPROVER, text: '/hold 1 no', messageId: 11, at: T1 }))

  assert.deepEqual(outcome, { kind: 'card', action: 'hold', result: 'applied' })
  assert.equal(store.get(1)?.state, 'held')
  assert.equal(tg.sent.at(-1)?.text, 'HELD #1 Test Vendor A: no')
  store.close()
})

test('S4-13 a failed HELD reply send is sent on the next drain and the card is edited', async () => {
  let failHeld = true
  const h = open({
    telegram: (port) => ({
      ...port,
      async sendMessage(input) {
        if (failHeld && input.text.startsWith('HELD')) {
          failHeld = false
          throw new Error('network')
        }
        return port.sendMessage(input)
      },
    }),
  })
  const { store, tg } = h
  const cardId = await createRequest(h)
  const update = groupMessage({ fromId: APPROVER, text: '/hold 1 out of budget', messageId: 11, at: T1 })

  assert.deepEqual(await h.deliver(update), { kind: 'card', action: 'hold', result: 'applied' })
  assert.equal(tg.sent.filter((row) => row.text.startsWith('HELD')).length, 0)
  // A redelivery of the same update is a duplicate and queues nothing more.
  assert.deepEqual(await h.deliver(update), { kind: 'ignored', why: 'duplicate update' })

  h.tick(1_000)
  await store.outbox.drain()

  const held = tg.sent.filter((row) => row.text.startsWith('HELD'))
  assert.deepEqual(held.map((row) => row.text), ['HELD #1 Test Vendor A: out of budget'])
  assert.equal(held[0]?.replyToMessageId, cardId)
  assert.equal(tg.edited.length, 1)
  assert.equal(tg.edited[0]?.messageId, cardId)
  assert.match(tg.edited[0]?.text ?? '', /^\[HELD\] #1 \| 7,800 USDC -> Test Vendor A \| by Magic \d\d:\d\d\nTest data\. No real payments\.$/)
  store.close()
})

test('S4-13 a hold before the card is sent edits the card once it is sent', async () => {
  let failCard = true
  const h = open({
    telegram: (port) => ({
      ...port,
      async sendMessage(input) {
        if (failCard && input.text.startsWith('[PENDING]')) {
          failCard = false
          throw new Error('network')
        }
        return port.sendMessage(input)
      },
    }),
  })
  const { store, tg } = h
  await h.deliver(groupMessage({ fromId: TEAMMATE, text: '/request 7,800 USDC to Test Vendor A: Q4 hosting', messageId: 10 }))
  assert.equal(store.get(1)?.cardMessageId, null)

  await h.deliver(groupMessage({ fromId: APPROVER, text: '/hold 1 not yet', messageId: 11, at: T1 }))
  h.tick(1_000)
  await store.outbox.drain()
  await store.outbox.drain()

  const cardId = store.get(1)?.cardMessageId ?? null
  assert.notEqual(cardId, null)
  assert.equal(tg.sent.filter((row) => row.text.startsWith('[PENDING]')).length, 1)
  assert.equal(tg.sent.filter((row) => row.text.startsWith('HELD')).length, 1)
  assert.equal(tg.edited.at(-1)?.messageId, cardId)
  assert.match(tg.edited.at(-1)?.text ?? '', /^\[HELD\] #1 /)
  store.close()
})

test('S4-13 a hold before the card is sent gets a thread reply once the card is sent', async () => {
  let failCard = true
  const h = open({
    telegram: (port) => ({
      ...port,
      async sendMessage(input) {
        if (failCard && input.text.startsWith('[PENDING]')) {
          failCard = false
          throw new Error('network')
        }
        return port.sendMessage(input)
      },
    }),
  })
  const { store, tg } = h
  await h.deliver(groupMessage({ fromId: TEAMMATE, text: '/request 7,800 USDC to Test Vendor A: Q4 hosting', messageId: 10 }))
  await h.deliver(groupMessage({ fromId: APPROVER, text: '/hold 1 not yet', messageId: 11, at: T1 }))
  // The card is still pending in the outbox, so the HELD reply waits for it.
  assert.equal(tg.sent.filter((row) => row.text.startsWith('HELD')).length, 0)

  h.tick(1_000)
  await store.outbox.drain()
  await store.outbox.drain()

  const cardId = store.get(1)?.cardMessageId ?? null
  assert.notEqual(cardId, null)
  assert.deepEqual(
    tg.sent.map((row) => [row.text.slice(0, 9), row.replyToMessageId ?? null]),
    [
      ['[PENDING]', 10],
      ['HELD #1 T', cardId],
    ],
  )
  assert.equal(tg.sent[1]?.text, 'HELD #1 Test Vendor A: not yet')
  store.close()
})

test('S4-13 a card send that fails for good still sends the HELD reply as a plain message', async () => {
  let cardTries = 0
  const h = open({
    telegram: (port) => ({
      ...port,
      async sendMessage(input) {
        if (input.text.startsWith('[PENDING]')) {
          cardTries += 1
          // First an unknown result (retried), then a permanent refusal: the card is lost.
          if (cardTries === 1) throw new Error('network')
          throw Object.assign(new Error('Forbidden: bot was kicked'), { status: 403 })
        }
        return port.sendMessage(input)
      },
    }),
  })
  const { store, tg } = h
  await h.deliver(groupMessage({ fromId: TEAMMATE, text: '/request 7,800 USDC to Test Vendor A: Q4 hosting', messageId: 10 }))
  await h.deliver(groupMessage({ fromId: APPROVER, text: '/hold 1 no', messageId: 11, at: T1 }))
  assert.equal(store.get(1)?.state, 'held')
  assert.equal(tg.sent.length, 0)

  h.tick(1_000)
  await store.outbox.drain()
  await store.outbox.drain()

  assert.equal(store.get(1)?.cardMessageId, null)
  assert.equal(tg.sent.length, 1)
  assert.equal(tg.sent[0]?.text, 'HELD #1 Test Vendor A: no')
  assert.equal(tg.sent[0]?.replyToMessageId, undefined)
  store.close()
})

// ---------------------------------------------------------------- S7-05

test('S7-05 a reply /hold to the first copy of a resent card holds that card', async () => {
  let lostAnswer = true
  const h = open({
    telegram: (port) => ({
      ...port,
      async sendMessage(input) {
        const sent = await port.sendMessage(input)
        // Telegram posts the first card but the answer is lost: an unknown result, so it is resent.
        if (lostAnswer && input.text.startsWith('[PENDING] #1')) {
          lostAnswer = false
          throw new Error('fetch failed')
        }
        return sent
      },
    }),
  })
  const { store, tg } = h
  await h.deliver(groupMessage({ fromId: TEAMMATE, text: '/request 7,800 USDC to Test Vendor A: Q4 hosting', messageId: 10 }))
  await h.deliver(groupMessage({ fromId: TEAMMATE, text: '/request 100 USDC to Test Vendor B: pens', messageId: 20 }))
  h.tick(60_000)
  await store.outbox.drain()
  assert.equal(tg.sent.filter((row) => row.text.startsWith('[PENDING] #1')).length, 2)
  assert.equal(store.get(1)?.cardMessageId, 1003)

  // The approver replies to the first copy (1001). Telegram includes the replied card with its keyboard.
  const update = groupMessage({ fromId: APPROVER, text: '/hold 2 vendors disagree', messageId: 30, replyToMessageId: 1001, at: T1 })
  const reply = update.message?.reply_to_message
  assert.ok(reply !== undefined)
  reply.from = { id: 999, is_bot: true, first_name: 'Approve or hold', username: config.botUsername }
  reply.text = tg.sent[0]?.text
  reply.reply_markup = { inline_keyboard: tg.sent[0]?.buttons ?? [] }
  const outcome = await h.deliver(update)

  assert.deepEqual(outcome, { kind: 'card', action: 'hold', result: 'applied' })
  assert.equal(store.get(1)?.state, 'held')
  assert.equal(store.get(2)?.state, 'pending')
  const held = tg.sent.at(-1)
  assert.equal(held?.text, 'HELD #1 Test Vendor A: 2 vendors disagree')
  assert.equal(held?.replyToMessageId, 1003)
  assert.equal(tg.edited.at(-1)?.messageId, 1003)
  store.close()
})

test('S7-05 a reply /hold to a card sent after the request is final gets ALREADY_CONSUMED', async () => {
  let blockCard = true
  const h = open({
    telegram: (port) => ({
      ...port,
      async sendMessage(input) {
        if (blockCard && input.text.startsWith('[PENDING]')) throw new Error('network')
        return port.sendMessage(input)
      },
    }),
  })
  const { store, tg } = h
  await h.deliver(groupMessage({ fromId: TEAMMATE, text: '/request 7,800 USDC to Test Vendor A: Q4 hosting', messageId: 10 }))
  approveAndGrant(store, 1)
  store.consume({ requestId: 1, grantId: 'grant-1', termsHash: termsHash(terms), receiptRef: 'receipt-1', now: T2, actor: 'spender', source: 'consume' })
  assert.equal(store.get(1)?.state, 'consumed')

  blockCard = false
  h.tick(60_000)
  await store.outbox.drain()
  await store.outbox.drain()

  assert.equal(store.get(1)?.cardMessageId, 1001)
  assert.equal(store.get(1)?.state, 'consumed')
  // The late card catches up to the final state.
  assert.equal(tg.edited.length, 1)
  assert.equal(tg.edited[0]?.messageId, 1001)
  assert.match(tg.edited[0]?.text ?? '', /^\[APPROVED, SPENT\] #1 /)

  const outcome = await h.deliver(groupMessage({ fromId: APPROVER, text: '/hold', messageId: 30, replyToMessageId: 1001, at: T3 }))

  assert.deepEqual(outcome, { kind: 'card', action: 'hold', result: 'refused' })
  assert.equal(tg.sent.at(-1)?.text, cardRefusalText.alreadyConsumed)
  assert.equal(tg.sent.at(-1)?.replyToMessageId, 1001)
  assert.deepEqual(store.refusals().map((row) => row.code), ['ALREADY_CONSUMED'])
  store.close()
})

// ---------------------------------------------------------------- S7-05

test('S7-05 reply to card 1 with "/hold 2 vendors disagree" holds 1', async () => {
  const h = open()
  const { store, tg } = h
  const card1 = await createRequest(h, 10)
  await createRequest(h, 11)
  assert.equal(store.get(2)?.state, 'pending')

  const outcome = await h.deliver(
    groupMessage({ fromId: APPROVER, text: '/hold 2 vendors disagree', messageId: 12, replyToMessageId: card1, at: T1 }),
  )

  assert.deepEqual(outcome, { kind: 'card', action: 'hold', result: 'applied' })
  assert.equal(store.get(1)?.state, 'held')
  assert.equal(store.get(2)?.state, 'pending')
  assert.equal(tg.sent.at(-1)?.text, 'HELD #1 Test Vendor A: 2 vendors disagree')
  store.close()
})

test('S7-05 reply to card 2 with "/hold 1 week too early" holds 2', async () => {
  const h = open()
  const { store, tg } = h
  await createRequest(h, 10)
  const card2 = await createRequest(h, 11)

  const outcome = await h.deliver(
    groupMessage({ fromId: APPROVER, text: '/hold 1 week too early', messageId: 12, replyToMessageId: card2, at: T1 }),
  )

  assert.deepEqual(outcome, { kind: 'card', action: 'hold', result: 'applied' })
  assert.equal(store.get(2)?.state, 'held')
  assert.equal(store.get(1)?.state, 'pending')
  assert.equal(tg.sent.at(-1)?.text, 'HELD #2 Test Vendor A: 1 week too early')
  store.close()
})

test('S7-05 reply to a non-card with "/hold 2" holds 2', async () => {
  const h = open()
  const { store } = h
  await createRequest(h, 10)
  await createRequest(h, 11)

  const outcome = await h.deliver(
    groupMessage({ fromId: APPROVER, text: '/hold 2', messageId: 12, replyToMessageId: 11, at: T1 }),
  )

  assert.deepEqual(outcome, { kind: 'card', action: 'hold', result: 'applied' })
  assert.equal(store.get(2)?.state, 'held')
  assert.equal(store.get(1)?.state, 'pending')
  store.close()
})

test('S7-05 reply to a non-card with "/hold" is BAD_FORMAT', async () => {
  const h = open()
  const { store, tg } = h
  await createRequest(h, 10)

  const outcome = await h.deliver(
    groupMessage({ fromId: APPROVER, text: '/hold', messageId: 12, replyToMessageId: 10, at: T1 }),
  )

  assert.deepEqual(outcome, { kind: 'card', action: 'hold', result: 'refused' })
  assert.equal(store.get(1)?.state, 'pending')
  assert.match(tg.sent.at(-1)?.text ?? '', /BAD_FORMAT/)
  assert.equal(store.refusals().at(-1)?.code, 'BAD_FORMAT')
  store.close()
})

test('S7-05 a reply /hold to a card copy with no reply_markup and an unknown message id uses the id form', async () => {
  const h = open()
  const { store, tg } = h
  await createRequest(h, 10)
  await createRequest(h, 11)
  const unknownBotCopy = (text: string, messageId: number): TgUpdate => {
    const update = groupMessage({ fromId: APPROVER, text, messageId, replyToMessageId: 500, at: T1 })
    const replied = update.message?.reply_to_message
    assert.ok(replied !== undefined)
    replied.from = { id: 999, is_bot: true, first_name: 'Approve or hold', username: config.botUsername }
    assert.equal(replied.reply_markup, undefined)
    return update
  }

  const held = await h.deliver(unknownBotCopy('/hold 2 x', 12))
  assert.deepEqual(held, { kind: 'card', action: 'hold', result: 'applied' })
  assert.equal(store.get(2)?.state, 'held')
  assert.equal(store.get(1)?.state, 'pending')
  assert.equal(tg.sent.at(-1)?.text, 'HELD #2 Test Vendor A: x')

  const bare = await h.deliver(unknownBotCopy('/hold', 13))
  assert.deepEqual(bare, { kind: 'card', action: 'hold', result: 'refused' })
  assert.equal(store.get(1)?.state, 'pending')
  assert.match(tg.sent.at(-1)?.text ?? '', /BAD_FORMAT/)
  assert.equal(store.refusals().at(-1)?.code, 'BAD_FORMAT')
  store.close()
})

test('S7-05 /hold@botname works', async () => {
  const h = open()
  const { store } = h
  await createRequest(h)

  const outcome = await h.deliver(
    groupMessage({ fromId: APPROVER, text: '/hold@aoh_test_team_bot 1 stale', messageId: 11, at: T1 }),
  )

  assert.deepEqual(outcome, { kind: 'card', action: 'hold', result: 'applied' })
  assert.equal(store.get(1)?.state, 'held')
  store.close()
})

test('S7-05 parses /hold and the id form, and ignores another bot address', () => {
  assert.deepEqual(parseHoldCommand({ text: '/hold 12 not now', botUsername: 'aoh_test_team_bot' }), { kind: 'hold', body: '12 not now' })
  assert.deepEqual(parseHoldCommand({ text: '/hold', botUsername: 'aoh_test_team_bot' }), { kind: 'hold', body: '' })
  assert.deepEqual(parseHoldCommand({ text: '/hold@aoh_test_team_bot 12', botUsername: 'aoh_test_team_bot' }), { kind: 'hold', body: '12' })
  assert.deepEqual(parseHoldCommand({ text: '/hold@other_bot 12', botUsername: 'aoh_test_team_bot' }), { kind: 'not_hold' })
  assert.deepEqual(parseHoldCommand({ text: '/approve 12', botUsername: 'aoh_test_team_bot' }), { kind: 'not_hold' })
  assert.deepEqual(parseHoldIdForm('12 not now'), { id: 12, reason: 'not now' })
  assert.deepEqual(parseHoldIdForm('12'), { id: 12 })
  assert.equal(parseHoldIdForm(''), null)
  assert.equal(parseHoldIdForm('budget moved'), null)
})

test('S7-06 a hold that throws is applied on redelivery', async () => {
  const h = open()
  const { store } = h
  await createRequest(h)
  const originalHold = store.hold.bind(store)
  let crash = true
  store.hold = (input) => {
    if (crash) {
      crash = false
      throw new Error('crash')
    }
    return originalHold(input)
  }

  const update = groupMessage({ fromId: APPROVER, text: '/hold 1 no', messageId: 11, at: T1 })
  await assert.rejects(h.deliver(update))
  const again = await h.deliver(update)

  assert.deepEqual(again, { kind: 'card', action: 'hold', result: 'applied' })
  assert.equal(store.get(1)?.state, 'held')
  assert.equal(h.tg.sent.filter((row) => row.text.startsWith('HELD')).length, 1)
  store.close()
})

test('S7-06 a card whose send fails is sent on the next drain, once', async () => {
  let fail = true
  const h = open({
    telegram: (port) => ({
      ...port,
      async sendMessage(input) {
        if (fail) {
          fail = false
          throw new Error('network')
        }
        return port.sendMessage(input)
      },
    }),
  })
  const { store, tg } = h
  const update = groupMessage({ fromId: TEAMMATE, text: '/request 7,800 USDC to Test Vendor A: Q4 hosting', messageId: 10 })
  assert.equal((await h.deliver(update)).kind, 'created')
  assert.equal(store.get(1)?.cardMessageId, null)
  assert.deepEqual(await h.deliver(update), { kind: 'ignored', why: 'duplicate update' })

  h.tick(1_000)
  await store.outbox.drain()

  assert.equal(tg.sent.length, 1)
  assert.equal(store.get(1)?.cardMessageId, 1001)
  store.close()
})

test('S7-06 a redelivered /hold with no id sends BAD_FORMAT once', async () => {
  const h = open()
  const { store, tg } = h
  await createRequest(h, 10)
  const update = groupMessage({ fromId: APPROVER, text: '/hold', messageId: 12, replyToMessageId: 10, at: T1 })

  assert.deepEqual(await h.deliver(update), { kind: 'card', action: 'hold', result: 'refused' })
  assert.deepEqual(await h.deliver(update), { kind: 'ignored', why: 'duplicate update' })

  assert.equal(tg.sent.filter((row) => row.text.includes('BAD_FORMAT')).length, 1)
  assert.equal(store.refusals().filter((row) => row.code === 'BAD_FORMAT').length, 1)
  store.close()
})

test('S7-06 a redelivered tap for an unknown request sends No request once', async () => {
  const h = open()
  const { store, tg } = h
  const cardId = await createRequest(h)
  const hold = callbackUpdate({ action: 'h', requestId: 77, version: 1, cardMessageId: cardId })
  const why = callbackUpdate({ action: 'w', requestId: 77, version: 1, cardMessageId: cardId })

  assert.deepEqual(await h.deliver(hold), { kind: 'card', action: 'hold', result: 'unknown' })
  assert.deepEqual(await h.deliver(hold), { kind: 'ignored', why: 'duplicate update' })
  assert.deepEqual(await h.deliver(why), { kind: 'card', action: 'why', result: 'unknown' })
  assert.deepEqual(await h.deliver(why), { kind: 'ignored', why: 'duplicate update' })

  assert.equal(tg.sent.filter((row) => row.text === 'No request #77.').length, 2)
  store.close()
})

test('S7-06 offset moves only after the update commits', async () => {
  const handled: number[] = []
  let failOn: number | null = 2
  const intake: Intake = {
    activeChatId: () => GROUP,
    async handle(update) {
      if (update.update_id === failOn) throw new Error('crash')
      handled.push(update.update_id)
      return { kind: 'ignored', why: 'test' }
    },
  }
  const updates: TgUpdate[] = [1, 2, 3].map((id) => ({ update_id: id }))
  const cursor: { offset: number | undefined } = { offset: undefined }

  await assert.rejects(handleUpdates({ updates, intake, cursor }))
  assert.equal(cursor.offset, 2)
  assert.deepEqual(handled, [1])

  failOn = null
  await handleUpdates({ updates: updates.slice(1), intake, cursor })
  assert.equal(cursor.offset, 4)
  assert.deepEqual(handled, [1, 2, 3])
})


// ---------------------------------------------------------------- S4-20

test('S4-20 a Telegram Hold after approval revokes the grant and shows held before spend', async () => {
  const h = open()
  const { store, tg } = h
  const cardId = await createRequest(h)
  approveAndGrant(store, 1)

  const outcome = await h.deliver(groupMessage({ fromId: APPROVER, text: '/hold 1', messageId: 11, at: T3 }))

  assert.deepEqual(outcome, { kind: 'card', action: 'hold', result: 'applied' })
  assert.equal(store.get(1)?.state, 'held')
  const grants = store.grants(1)
  assert.equal(grants.length, 1)
  assert.notEqual(grants[0]?.revoked_at, null)
  const edited = tg.edited.at(-1)
  assert.equal(edited?.messageId, cardId)
  assert.match(edited?.text ?? '', /^\[HELD BEFORE SPEND\] #1 \| 7,800 USDC \| approval withdrawn \d\d:\d\d\nTest data\. No real payments\.$/)
  assert.equal(tg.sent.at(-1)?.text, 'HELD #1 Test Vendor A: not now')

  const consume = store.consume({
    requestId: 1,
    grantId: 'grant-1',
    termsHash: termsHash(terms),
    receiptRef: 'receipt-1',
    now: T3,
    actor: 'spender',
    source: 'consume',
  })
  assert.equal(consume.state, 'held_after_approval')
  store.close()
})

test('design held before spend card has no payee', () => {
  const store = new DecisionStore(':memory:')
  const vendorTerms: Terms = { amountMinor: 7_800_000_000, currency: 'USDC', payee: 'Test Vendor A', reason: 'Q4 hosting' }
  store.create({ chatId: GROUP, requester: '22', requesterKind: 'human', terms: vendorTerms, now: T0, valid: true, actor: '22', source: 'telegram' })
  store.approve({ requestId: 1, attemptId: 'a1', termsHash: termsHash(vendorTerms), version: 1, paired: true, approver: true, actor: 'Magic', source: 'lens', now: T0 })
  store.timer({ requestId: 1, attemptId: 'a1', grantId: 'g1', now: T1 })
  store.hold({ requestId: 1, approver: true, actor: '11', source: 'telegram', now: T1 })

  const text = renderCard({ request: store.get(1)!, grants: store.grants(1) })

  assert.match(text, /^\[HELD BEFORE SPEND\] #1 \| 7,800 USDC \| approval withdrawn \d\d:\d\d\nTest data\. No real payments\.$/)
  assert.equal(text.includes('->'), false)
  store.close()
})

// ---------------------------------------------------------------- S4-29

test('S4-29 a stale button on a held card keeps the holder and hold time', async () => {
  const h = open()
  const { store, tg } = h
  const card = await createRequest(h)
  const newTerms: Terms = { amountMinor: 8_100_000_000, currency: 'USDC', payee: 'Test Vendor A', reason: 'Q4 hosting' }
  assert.equal(
    store.amend({ requestId: 1, terms: newTerms, overCap: false, originalRequester: true, actor: String(TEAMMATE), source: 'telegram', now: T1 }).state,
    'pending',
  )

  await h.deliver(groupMessage({ fromId: APPROVER, text: '/hold 1 not now', messageId: 12, at: T1 }))
  const heldCard = tg.edited.at(-1)?.text
  assert.match(heldCard ?? '', /^\[HELD\] #1 \| 8,100 USDC -> Test Vendor A \| by Magic \d\d:\d\d\nTest data\. No real payments\.$/)

  await h.deliver(callbackUpdate({ action: 'w', requestId: 1, version: 1, cardMessageId: card }))
  const afterStale = tg.edited.at(-1)?.text

  assert.equal(afterStale, heldCard)
  store.close()
})

// ---------------------------------------------------------------- S4-26

test('S4-26 /hold from someone who is not the approver is refused with a thread reply', async () => {
  const h = open()
  const { store, tg } = h
  const cardId = await createRequest(h)

  const outcome = await h.deliver(groupMessage({ fromId: TEAMMATE, text: '/hold 1', messageId: 11 }))

  assert.deepEqual(outcome, { kind: 'card', action: 'hold', result: 'refused' })
  assert.equal(store.get(1)?.state, 'pending')
  assert.equal(tg.sent.at(-1)?.text, 'Refused: only the approver can hold or ask why.')
  assert.equal(store.refusals().at(-1)?.code, 'NOT_APPROVER')

  const button = await h.deliver(callbackUpdate({ action: 'h', requestId: 1, version: 1, cardMessageId: cardId, fromId: TEAMMATE }))
  assert.deepEqual(button, { kind: 'card', action: 'hold', result: 'refused' })
  assert.equal(store.get(1)?.state, 'pending')
  assert.equal(store.refusals().at(-1)?.code, 'NOT_APPROVER')
  store.close()
})

test('S4-26 a Why button from someone who is not the approver is refused with a thread reply', async () => {
  const h = open()
  const { store, tg } = h
  const cardId = await createRequest(h)

  const outcome = await h.deliver(callbackUpdate({ action: 'w', requestId: 1, version: 1, cardMessageId: cardId, fromId: TEAMMATE }))

  assert.deepEqual(outcome, { kind: 'card', action: 'why', result: 'refused' })
  assert.equal(store.get(1)?.state, 'pending')
  assert.equal(store.get(1)?.whyAsked, false)
  assert.equal(tg.sent.at(-1)?.text, 'Refused: only the approver can hold or ask why.')
  assert.equal(store.refusals().at(-1)?.code, 'NOT_APPROVER')
  assert.equal(tg.answered.length, 1)
  store.close()
})

// ---------------------------------------------------------------- S4-29

test('S4-29 a Hold button whose version is not current is refused with STALE_TERMS and the card is updated', async () => {
  const h = open()
  const { store, tg } = h
  const cardId = await createRequest(h)
  const newTerms: Terms = { amountMinor: 8_100_000_000, currency: 'USDC', payee: 'Test Vendor A', reason: 'Q4 hosting' }
  assert.equal(
    store.amend({ requestId: 1, terms: newTerms, overCap: false, originalRequester: true, actor: String(TEAMMATE), source: 'telegram', now: T1 }).state,
    'pending',
  )
  assert.equal(store.get(1)?.version, 2)

  const outcome = await h.deliver(callbackUpdate({ action: 'h', requestId: 1, version: 1, cardMessageId: cardId }))

  assert.deepEqual(outcome, { kind: 'card', action: 'hold', result: 'refused' })
  assert.equal(store.get(1)?.state, 'pending')
  assert.equal(store.get(1)?.version, 2)
  assert.equal(store.refusals().at(-1)?.code, 'STALE_TERMS')
  const edited = tg.edited.at(-1)
  assert.equal(edited?.messageId, cardId)
  assert.match(edited?.text ?? '', /^\[PENDING, CHANGED\] #1 \| 8,100 USDC -> Test Vendor A \| Q4 hosting \| from /)
  assert.match(edited?.text ?? '', new RegExp(`terms #${termsHash(newTerms).slice(0, 4)}`))
  assert.deepEqual(edited?.buttons, [[{ text: 'Hold payment', callback_data: 'h:1:2' }, { text: 'Ask why?', callback_data: 'w:1:2' }]])
  store.close()
})

test('S4-29 a Why button whose version is not current is refused with STALE_TERMS and the card is updated', async () => {
  const h = open()
  const { store, tg } = h
  const cardId = await createRequest(h)
  store.amend({ requestId: 1, terms: { ...terms, reason: 'Q4 hosting, revised' }, overCap: false, originalRequester: true, actor: String(TEAMMATE), source: 'telegram', now: T1 })

  const outcome = await h.deliver(callbackUpdate({ action: 'w', requestId: 1, version: 1, cardMessageId: cardId }))

  assert.deepEqual(outcome, { kind: 'card', action: 'why', result: 'refused' })
  assert.equal(store.get(1)?.whyAsked, false)
  assert.equal(store.refusals().at(-1)?.code, 'STALE_TERMS')
  assert.match(tg.edited.at(-1)?.text ?? '', /Q4 hosting, revised/)
  store.close()
})

// ---------------------------------------------------------------- card states

test('the card renders the approved and spent-once states from the grant rows', async () => {
  const h = open()
  const { store } = h
  await createRequest(h)
  approveAndGrant(store, 1)
  const approved = store.get(1)
  assert.ok(approved !== null)
  assert.equal(cardKind(approved, store.grants(1)), 'approved')
  assert.match(renderCard({ request: approved, grants: store.grants(1) }), /^\[APPROVED\] #1 \| 7,800 USDC -> Test Vendor A \| by Magic \d\d:\d\d \| terms #[0-9a-f]{4}\nTest data\. No real payments\.$/)

  store.consume({ requestId: 1, grantId: 'grant-1', termsHash: termsHash(terms), receiptRef: 'r-0012', now: T3, actor: 'stand-in runner', source: 'consume' })
  const spent = store.get(1)
  assert.ok(spent !== null)
  assert.equal(cardKind(spent, store.grants(1)), 'consumed')
  assert.match(renderCard({ request: spent, grants: store.grants(1) }), /^\[APPROVED, SPENT\] #1 \| 7,800 USDC -> Test Vendor A \| grant used \d\d:\d\d\nTest data\. No real payments\.$/)
  store.close()
})

// ---------------------------------------------------------------- §12 W2

test('§12 W2 the card has only Hold and Why buttons, in h:<id>:<version> and w:<id>:<version> form', async () => {
  const h = open()
  const { store, tg } = h
  await createRequest(h)

  const card = tg.sent[0]
  assert.deepEqual(card?.buttons, [[{ text: 'Hold payment', callback_data: 'h:1:1' }, { text: 'Ask why?', callback_data: 'w:1:1' }]])
  assert.equal(JSON.stringify(card?.buttons).toLowerCase().includes('approve'), false)
  assert.deepEqual(parseCallbackData('h:1:1'), { action: 'hold', requestId: 1, version: 1 })
  assert.deepEqual(parseCallbackData('w:12:3'), { action: 'why', requestId: 12, version: 3 })
  assert.equal(parseCallbackData('a:1:1'), null)
  assert.equal(parseCallbackData('h:1'), null)

  const snapshot = store.get(1)
  assert.ok(snapshot !== null)
  assert.deepEqual(cardButtons(snapshot), [[{ text: 'Hold payment', callback_data: 'h:1:1' }, { text: 'Ask why?', callback_data: 'w:1:1' }]])
  store.close()
})

test('no Approve button or command exists', async () => {
  const h = open()
  const { store, tg } = h
  await createRequest(h)

  const outcome = await h.deliver(groupMessage({ fromId: APPROVER, text: '/approve 1', messageId: 11 }))

  assert.deepEqual(outcome, { kind: 'ignored', why: 'not a request' })
  assert.equal(store.get(1)?.state, 'pending')
  assert.equal(tg.edited.length, 0)
  assert.equal(JSON.stringify(tg.sent[0]?.buttons).toLowerCase().includes('approve'), false)
  store.close()
})
