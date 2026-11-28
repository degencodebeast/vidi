import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  cardButtons,
  cardKind,
  parseCallbackData,
  parseHoldCommand,
  parseHoldIdForm,
  renderCard,
} from '../src/card.ts'
import { loadConfig } from '../src/config.ts'
import { createIntake } from '../src/intake.ts'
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

function fakeTelegram() {
  const sent: Sent[] = []
  const edited: Edited[] = []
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

function open(): { store: DecisionStore; intake: ReturnType<typeof createIntake>; tg: ReturnType<typeof fakeTelegram> } {
  const store = new DecisionStore(':memory:')
  const tg = fakeTelegram()
  const intake = createIntake({ config, store, telegram: tg.port, startedAt: T0 })
  return { store, intake, tg }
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

async function createRequest(intake: ReturnType<typeof createIntake>, messageId = 10): Promise<number> {
  const outcome = await intake.handle(groupMessage({ fromId: TEAMMATE, text: '/request 7,800 USDC to Test Vendor A: Q4 hosting', messageId }))
  assert.equal(outcome.kind, 'created')
  return outcome.kind === 'created' ? outcome.cardMessageId : 0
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
  const { store, intake, tg } = open()
  const cardId = await createRequest(intake)

  const outcome = await intake.handle(groupMessage({ fromId: APPROVER, text: '/hold 1 out of budget', messageId: 11, at: T1 }))

  assert.deepEqual(outcome, { kind: 'card', action: 'hold', result: 'applied' })
  assert.equal(store.get(1)?.state, 'held')
  const edited = tg.edited.at(-1)
  assert.equal(edited?.messageId, cardId)
  assert.match(edited?.text ?? '', /^\[HELD\] #1 \| 7,800 USDC -> Test Vendor A \| by Magic \d\d:\d\d$/)
  const reply = tg.sent.at(-1)
  assert.equal(reply?.text, 'HELD #1 Test Vendor A: out of budget')
  assert.equal(reply?.replyToMessageId, cardId)
  assert.deepEqual(store.refusals(), [])
  store.close()
})

test('S4-13 hold reply names the id and payee', async () => {
  const { store, intake, tg } = open()
  await createRequest(intake)

  await intake.handle(groupMessage({ fromId: APPROVER, text: '/hold 1', messageId: 11, at: T1 }))

  assert.equal(tg.sent.at(-1)?.text, 'HELD #1 Test Vendor A: not now')
  assert.equal(store.get(1)?.state, 'held')
  store.close()
})

test('S4-13 a failed card edit still sends the HELD reply', async () => {
  const store = new DecisionStore(':memory:')
  const tg = fakeTelegram()
  const intake = createIntake({
    config,
    store,
    telegram: { ...tg.port, async editMessageText() { throw new Error('boom') } },
    startedAt: T0,
  })
  await createRequest(intake)

  const outcome = await intake.handle(groupMessage({ fromId: APPROVER, text: '/hold 1 no', messageId: 11, at: T1 }))

  assert.deepEqual(outcome, { kind: 'card', action: 'hold', result: 'applied' })
  assert.equal(store.get(1)?.state, 'held')
  assert.equal(tg.sent.at(-1)?.text, 'HELD #1 Test Vendor A: no')
  store.close()
})

// ---------------------------------------------------------------- S7-05

test('S7-05 reply to card 1 with "/hold 2 vendors disagree" holds 1', async () => {
  const { store, intake, tg } = open()
  const card1 = await createRequest(intake, 10)
  await createRequest(intake, 11)
  assert.equal(store.get(2)?.state, 'pending')

  const outcome = await intake.handle(
    groupMessage({ fromId: APPROVER, text: '/hold 2 vendors disagree', messageId: 12, replyToMessageId: card1, at: T1 }),
  )

  assert.deepEqual(outcome, { kind: 'card', action: 'hold', result: 'applied' })
  assert.equal(store.get(1)?.state, 'held')
  assert.equal(store.get(2)?.state, 'pending')
  assert.equal(tg.sent.at(-1)?.text, 'HELD #1 Test Vendor A: 2 vendors disagree')
  store.close()
})

test('S7-05 reply to card 2 with "/hold 1 week too early" holds 2', async () => {
  const { store, intake, tg } = open()
  await createRequest(intake, 10)
  const card2 = await createRequest(intake, 11)

  const outcome = await intake.handle(
    groupMessage({ fromId: APPROVER, text: '/hold 1 week too early', messageId: 12, replyToMessageId: card2, at: T1 }),
  )

  assert.deepEqual(outcome, { kind: 'card', action: 'hold', result: 'applied' })
  assert.equal(store.get(2)?.state, 'held')
  assert.equal(store.get(1)?.state, 'pending')
  assert.equal(tg.sent.at(-1)?.text, 'HELD #2 Test Vendor A: 1 week too early')
  store.close()
})

test('S7-05 reply to a non-card with "/hold 2" holds 2', async () => {
  const { store, intake } = open()
  await createRequest(intake, 10)
  await createRequest(intake, 11)

  const outcome = await intake.handle(
    groupMessage({ fromId: APPROVER, text: '/hold 2', messageId: 12, replyToMessageId: 11, at: T1 }),
  )

  assert.deepEqual(outcome, { kind: 'card', action: 'hold', result: 'applied' })
  assert.equal(store.get(2)?.state, 'held')
  assert.equal(store.get(1)?.state, 'pending')
  store.close()
})

test('S7-05 reply to a non-card with "/hold" is BAD_FORMAT', async () => {
  const { store, intake, tg } = open()
  await createRequest(intake, 10)

  const outcome = await intake.handle(
    groupMessage({ fromId: APPROVER, text: '/hold', messageId: 12, replyToMessageId: 10, at: T1 }),
  )

  assert.deepEqual(outcome, { kind: 'card', action: 'hold', result: 'refused' })
  assert.equal(store.get(1)?.state, 'pending')
  assert.match(tg.sent.at(-1)?.text ?? '', /BAD_FORMAT/)
  assert.equal(store.refusals().at(-1)?.code, 'BAD_FORMAT')
  store.close()
})

test('S7-05 /hold@botname works', async () => {
  const { store, intake } = open()
  await createRequest(intake)

  const outcome = await intake.handle(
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
  const { store, intake } = open()
  await createRequest(intake)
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
  await assert.rejects(intake.handle(update))
  const again = await intake.handle(update)

  assert.deepEqual(again, { kind: 'card', action: 'hold', result: 'applied' })
  assert.equal(store.get(1)?.state, 'held')
  store.close()
})

test('S7-06 a request with no card gets one on redelivery', async () => {
  const store = new DecisionStore(':memory:')
  const tg = fakeTelegram()
  let fail = true
  const intake = createIntake({
    config,
    store,
    telegram: {
      ...tg.port,
      async sendMessage(input) {
        if (fail) throw new Error('network')
        return tg.port.sendMessage(input)
      },
    },
    startedAt: T0,
  })
  const update = groupMessage({ fromId: TEAMMATE, text: '/request 7,800 USDC to Test Vendor A: Q4 hosting', messageId: 10 })
  await assert.rejects(intake.handle(update))
  assert.equal(store.get(1)?.cardMessageId, null)

  fail = false
  const again = await intake.handle(update)

  assert.equal(again.kind, 'created')
  assert.equal(tg.sent.length, 1)
  assert.equal(store.get(1)?.cardMessageId, 1001)
  store.close()
})

// ---------------------------------------------------------------- S4-20

test('S4-20 a Telegram Hold after approval revokes the grant and shows held before spend', async () => {
  const { store, intake, tg } = open()
  const cardId = await createRequest(intake)
  approveAndGrant(store, 1)

  const outcome = await intake.handle(groupMessage({ fromId: APPROVER, text: '/hold 1', messageId: 11, at: T3 }))

  assert.deepEqual(outcome, { kind: 'card', action: 'hold', result: 'applied' })
  assert.equal(store.get(1)?.state, 'held')
  const grants = store.grants(1)
  assert.equal(grants.length, 1)
  assert.notEqual(grants[0]?.revoked_at, null)
  const edited = tg.edited.at(-1)
  assert.equal(edited?.messageId, cardId)
  assert.match(edited?.text ?? '', /^\[HELD BEFORE SPEND\] #1 \| 7,800 USDC \| approval withdrawn \d\d:\d\d$/)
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

  assert.match(text, /^\[HELD BEFORE SPEND\] #1 \| 7,800 USDC \| approval withdrawn \d\d:\d\d$/)
  assert.equal(text.includes('->'), false)
  store.close()
})

// ---------------------------------------------------------------- S4-29

test('S4-29 a stale button on a held card keeps the holder and hold time', async () => {
  const { store, intake, tg } = open()
  const card = await createRequest(intake)
  const newTerms: Terms = { amountMinor: 8_100_000_000, currency: 'USDC', payee: 'Test Vendor A', reason: 'Q4 hosting' }
  assert.equal(
    store.amend({ requestId: 1, terms: newTerms, overCap: false, originalRequester: true, actor: String(TEAMMATE), source: 'telegram', now: T1 }).state,
    'pending',
  )

  await intake.handle(groupMessage({ fromId: APPROVER, text: '/hold 1 not now', messageId: 12, at: T1 }))
  const heldCard = tg.edited.at(-1)?.text
  assert.match(heldCard ?? '', /^\[HELD\] #1 \| 8,100 USDC -> Test Vendor A \| by Magic \d\d:\d\d$/)

  await intake.handle(callbackUpdate({ action: 'w', requestId: 1, version: 1, cardMessageId: card }))
  const afterStale = tg.edited.at(-1)?.text

  assert.equal(afterStale, heldCard)
  store.close()
})

// ---------------------------------------------------------------- S4-26

test('S4-26 /hold from someone who is not the approver is refused with a thread reply', async () => {
  const { store, intake, tg } = open()
  const cardId = await createRequest(intake)

  const outcome = await intake.handle(groupMessage({ fromId: TEAMMATE, text: '/hold 1', messageId: 11 }))

  assert.deepEqual(outcome, { kind: 'card', action: 'hold', result: 'refused' })
  assert.equal(store.get(1)?.state, 'pending')
  assert.equal(tg.sent.at(-1)?.text, 'Refused: only the approver can hold or ask why.')
  assert.equal(store.refusals().at(-1)?.code, 'NOT_APPROVER')

  const button = await intake.handle(callbackUpdate({ action: 'h', requestId: 1, version: 1, cardMessageId: cardId, fromId: TEAMMATE }))
  assert.deepEqual(button, { kind: 'card', action: 'hold', result: 'refused' })
  assert.equal(store.get(1)?.state, 'pending')
  assert.equal(store.refusals().at(-1)?.code, 'NOT_APPROVER')
  store.close()
})

test('S4-26 a Why button from someone who is not the approver is refused with a thread reply', async () => {
  const { store, intake, tg } = open()
  const cardId = await createRequest(intake)

  const outcome = await intake.handle(callbackUpdate({ action: 'w', requestId: 1, version: 1, cardMessageId: cardId, fromId: TEAMMATE }))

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
  const { store, intake, tg } = open()
  const cardId = await createRequest(intake)
  const newTerms: Terms = { amountMinor: 8_100_000_000, currency: 'USDC', payee: 'Test Vendor A', reason: 'Q4 hosting' }
  assert.equal(
    store.amend({ requestId: 1, terms: newTerms, overCap: false, originalRequester: true, actor: String(TEAMMATE), source: 'telegram', now: T1 }).state,
    'pending',
  )
  assert.equal(store.get(1)?.version, 2)

  const outcome = await intake.handle(callbackUpdate({ action: 'h', requestId: 1, version: 1, cardMessageId: cardId }))

  assert.deepEqual(outcome, { kind: 'card', action: 'hold', result: 'refused' })
  assert.equal(store.get(1)?.state, 'pending')
  assert.equal(store.get(1)?.version, 2)
  assert.equal(store.refusals().at(-1)?.code, 'STALE_TERMS')
  const edited = tg.edited.at(-1)
  assert.equal(edited?.messageId, cardId)
  assert.match(edited?.text ?? '', /^\[PENDING\] #1 \| 8,100 USDC -> Test Vendor A \| Q4 hosting \| from /)
  assert.match(edited?.text ?? '', new RegExp(`terms #${termsHash(newTerms).slice(0, 4)}`))
  assert.deepEqual(edited?.buttons, [[{ text: 'Hold', callback_data: 'h:1:2' }, { text: 'Why', callback_data: 'w:1:2' }]])
  store.close()
})

test('S4-29 a Why button whose version is not current is refused with STALE_TERMS and the card is updated', async () => {
  const { store, intake, tg } = open()
  const cardId = await createRequest(intake)
  store.amend({ requestId: 1, terms: { ...terms, reason: 'Q4 hosting, revised' }, overCap: false, originalRequester: true, actor: String(TEAMMATE), source: 'telegram', now: T1 })

  const outcome = await intake.handle(callbackUpdate({ action: 'w', requestId: 1, version: 1, cardMessageId: cardId }))

  assert.deepEqual(outcome, { kind: 'card', action: 'why', result: 'refused' })
  assert.equal(store.get(1)?.whyAsked, false)
  assert.equal(store.refusals().at(-1)?.code, 'STALE_TERMS')
  assert.match(tg.edited.at(-1)?.text ?? '', /Q4 hosting, revised/)
  store.close()
})

// ---------------------------------------------------------------- card states

test('the card renders the approved and spent-once states from the grant rows', async () => {
  const { store, intake } = open()
  await createRequest(intake)
  approveAndGrant(store, 1)
  const approved = store.get(1)
  assert.ok(approved !== null)
  assert.equal(cardKind(approved, store.grants(1)), 'approved')
  assert.match(renderCard({ request: approved, grants: store.grants(1) }), /^\[APPROVED\] #1 \| 7,800 USDC -> Test Vendor A \| by Magic \d\d:\d\d \| terms #[0-9a-f]{4}$/)

  store.consume({ requestId: 1, grantId: 'grant-1', termsHash: termsHash(terms), receiptRef: 'r-0012', now: T3, actor: 'stand-in runner', source: 'consume' })
  const spent = store.get(1)
  assert.ok(spent !== null)
  assert.equal(cardKind(spent, store.grants(1)), 'consumed')
  assert.match(renderCard({ request: spent, grants: store.grants(1) }), /^\[APPROVED, SPENT\] #1 \| 7,800 USDC -> Test Vendor A \| grant used \d\d:\d\d$/)
  store.close()
})

// ---------------------------------------------------------------- §12 W2

test('§12 W2 the card has only Hold and Why buttons, in h:<id>:<version> and w:<id>:<version> form', async () => {
  const { store, intake, tg } = open()
  await createRequest(intake)

  const card = tg.sent[0]
  assert.deepEqual(card?.buttons, [[{ text: 'Hold', callback_data: 'h:1:1' }, { text: 'Why', callback_data: 'w:1:1' }]])
  assert.equal(JSON.stringify(card?.buttons).toLowerCase().includes('approve'), false)
  assert.deepEqual(parseCallbackData('h:1:1'), { action: 'hold', requestId: 1, version: 1 })
  assert.deepEqual(parseCallbackData('w:12:3'), { action: 'why', requestId: 12, version: 3 })
  assert.equal(parseCallbackData('a:1:1'), null)
  assert.equal(parseCallbackData('h:1'), null)

  const snapshot = store.get(1)
  assert.ok(snapshot !== null)
  assert.deepEqual(cardButtons(snapshot), [[{ text: 'Hold', callback_data: 'h:1:1' }, { text: 'Why', callback_data: 'w:1:1' }]])
  store.close()
})

test('no Approve button or command exists', async () => {
  const { store, intake, tg } = open()
  await createRequest(intake)

  const outcome = await intake.handle(groupMessage({ fromId: APPROVER, text: '/approve 1', messageId: 11 }))

  assert.deepEqual(outcome, { kind: 'ignored', why: 'not a request' })
  assert.equal(store.get(1)?.state, 'pending')
  assert.equal(tg.edited.length, 0)
  assert.equal(JSON.stringify(tg.sent[0]?.buttons).toLowerCase().includes('approve'), false)
  store.close()
})
