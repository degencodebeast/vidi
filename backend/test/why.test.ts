import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { loadConfig } from '../src/config.ts'
import { createIntake, type Intake } from '../src/intake.ts'
import { buildLensView } from '../src/lensView.ts'
import { DecisionStore } from '../src/store.ts'
import { termsHash, type Terms } from '../src/terms.ts'
import type { InlineKeyboardButton, TelegramPort, TgCallbackQuery, TgMessage, TgUpdate } from '../src/telegram.ts'
import { TEAMMATE_REPLY_MAX, WHY_UNMATCHED_TEXT, teammateReplyLine } from '../src/why.ts'

const GROUP = -100
const APPROVER = 11
const TEAMMATE = 22
const OTHER = 33
const T0 = new Date('2026-11-27T10:00:00.000Z')
const T1 = new Date('2026-11-27T10:00:10.000Z')
const T2 = new Date('2026-11-27T10:00:12.000Z')
const T3 = new Date('2026-11-27T10:00:20.000Z')
const BOT_ID = 999
/** The intake clock: a card Why button is stamped with it, so replies in these tests use it too. */
const NOW = new Date(T3.getTime() + 60_000)

const config = loadConfig({
  TELEGRAM_BOT_TOKEN: 'test-token',
  TELEGRAM_BOT_USERNAME: 'aoh_test_team_bot',
  TELEGRAM_GROUP_CHAT_ID: String(GROUP),
  TELEGRAM_APPROVER_USER_ID: String(APPROVER),
  TELEGRAM_TEST_TEAMMATE_USER_ID: String(TEAMMATE),
})

const terms: Terms = { amountMinor: 7_800_000_000, currency: 'USDC', payee: 'Test Vendor A', reason: 'Q4 hosting' }

type Sent = { chatId: number; text: string; replyToMessageId?: number; buttons?: InlineKeyboardButton[][]; messageId: number }

/**
 * The fake port answers each send with Telegram's own `date`, read from `telegramNow`, which is
 * not the server clock. `loseWhyResults` makes that many "Why?" sends fail with an unknown result.
 */
function fakeTelegram(telegramNow: () => Date) {
  const sent: Sent[] = []
  const state = { loseWhyResults: 0 }
  const port: TelegramPort = {
    async sendMessage(input) {
      if (input.text.startsWith('Why is this needed?') && state.loseWhyResults > 0) {
        state.loseWhyResults -= 1
        throw new Error('network')
      }
      const messageId = 1000 + sent.length + 1
      sent.push({ ...input, messageId })
      return { messageId, date: Math.floor(telegramNow().getTime() / 1000) }
    },
    async editMessageText() {},
    async answerCallbackQuery() {},
  }
  return { port, sent, state }
}

type Harness = {
  store: DecisionStore
  intake: Intake
  tg: ReturnType<typeof fakeTelegram>
  deliver(update: TgUpdate): ReturnType<Intake['handle']>
  /** Moves both clocks, so an outbox retry wait can end. */
  tick(ms: number): Promise<void>
  /** Telegram's time: replies in these tests are dated with it. */
  telegramNow(): Date
}

/** `serverAheadMs` sets the server clock that far ahead of Telegram's clock. */
function open({ serverAheadMs = 0, path = ':memory:' }: { serverAheadMs?: number; path?: string } = {}): Harness {
  let telegramMs = NOW.getTime()
  const serverNow = (): Date => new Date(telegramMs + serverAheadMs)
  const store = new DecisionStore(path, { outbox: { clock: () => serverNow().getTime() } })
  const tg = fakeTelegram(() => new Date(telegramMs))
  const intake = createIntake({ config, store, telegram: tg.port, startedAt: T0, clock: serverNow })
  return {
    store,
    intake,
    tg,
    async deliver(update) {
      const outcome = await intake.handle(update)
      await store.outbox.drain()
      return outcome
    },
    async tick(ms) {
      telegramMs += ms
      await store.outbox.drain()
    },
    telegramNow: () => new Date(telegramMs),
  }
}

/** Asks Why on the card while the first "Why?" send has an unknown result; the resend goes out. */
async function askWhyLosingFirstSend(h: Harness, requestId: number, cardMessageId: number): Promise<void> {
  h.tg.state.loseWhyResults = 1
  await h.deliver(whyButton({ requestId, version: 1, cardMessageId }))
  assert.equal(h.tg.sent.some((row) => row.text.startsWith('Why is this needed?') && row.replyToMessageId === cardMessageId), false)
  await h.tick(10 * 60_000)
  assert.equal(h.tg.sent.at(-1)?.text, 'Why is this needed? Reply to this message.')
}

let nextUpdateId = 100

function botMessage(messageId: number, at: Date): TgMessage {
  return { message_id: messageId, date: at.getTime() / 1000, chat: { id: GROUP, type: 'group' }, from: { id: BOT_ID, is_bot: true, first_name: 'Approve or hold' } }
}

/** A copy of the bot's message as Telegram quotes it in `reply_to_message`, with the bot's username. */
function botCopy(messageId: number, text: string): TgMessage {
  return {
    ...botMessage(messageId, NOW),
    from: { id: BOT_ID, is_bot: true, first_name: 'Approve or hold', username: 'aoh_test_team_bot' },
    text,
  }
}

function say({
  fromId,
  text,
  messageId,
  replyTo,
  at = NOW,
}: {
  fromId: number
  text: string
  messageId: number
  replyTo?: TgMessage
  at?: Date
}): TgUpdate {
  const message: TgMessage = {
    message_id: messageId,
    date: at.getTime() / 1000,
    chat: { id: GROUP, type: 'group' },
    from: { id: fromId, is_bot: false, first_name: fromId === APPROVER ? 'Magic' : 'Test requester' },
    text,
    ...(replyTo === undefined ? {} : { reply_to_message: replyTo }),
  }
  return { update_id: nextUpdateId++, message }
}

function whyButton({ requestId, version, cardMessageId, fromId = APPROVER }: { requestId: number; version: number; cardMessageId: number; fromId?: number }): TgUpdate {
  const query: TgCallbackQuery = {
    id: `cb-${nextUpdateId}`,
    from: { id: fromId, is_bot: false, first_name: fromId === APPROVER ? 'Magic' : 'Test requester' },
    message: botMessage(cardMessageId, T2),
    data: `w:${requestId}:${version}`,
  }
  return { update_id: nextUpdateId++, callback_query: query }
}

async function createRequest(h: Harness): Promise<number> {
  const outcome = await h.deliver(say({ fromId: TEAMMATE, text: '/request 7,800 USDC to Test Vendor A: Q4 hosting', messageId: 10 }))
  assert.equal(outcome.kind, 'created')
  const cardMessageId = h.store.get(1)?.cardMessageId ?? null
  assert.notEqual(cardMessageId, null)
  return cardMessageId ?? 0
}

/** Taps Why on the card and returns the bot's sent "Why?" message. */
async function askWhy(h: Harness, cardMessageId: number, version = 1): Promise<Sent> {
  await h.deliver(whyButton({ requestId: 1, version, cardMessageId }))
  const why = h.tg.sent.at(-1)
  assert.equal(why?.text, 'Why is this needed? Reply to this message.')
  return why as Sent
}

function startApprove(store: DecisionStore): void {
  assert.equal(
    store.approve({ requestId: 1, attemptId: 'attempt-1', termsHash: termsHash(terms), version: 1, paired: true, approver: true, actor: 'Magic', source: 'lens', now: T1 }).state,
    'approving',
  )
}

function lensCard(store: DecisionStore) {
  const view = buildLensView({ store, paired: true, now: T3 })
  assert.equal(view.paired, true)
  return view.paired ? view.cards[0] : undefined
}

// ---------------------------------------------------------------- S4-30

test('S4-30 a card Why button posts Why? asked from the card in the card thread and sets why_asked', async () => {
  const h = open()
  const cardId = await createRequest(h)

  const outcome = await h.deliver(whyButton({ requestId: 1, version: 1, cardMessageId: cardId }))

  assert.deepEqual(outcome, { kind: 'card', action: 'why', result: 'applied' })
  const why = h.tg.sent.at(-1)
  assert.equal(why?.text, 'Why is this needed? Reply to this message.')
  assert.equal(why?.replyToMessageId, cardId)
  assert.equal(h.store.get(1)?.whyAsked, true)
  assert.equal(h.store.get(1)?.state, 'pending')
  assert.equal(lensCard(h.store)?.why_asked, true)
  h.store.close()
})

test('S4-30 a Why on an approving request leaves the state and its approve attempt unchanged', async () => {
  const h = open()
  const cardId = await createRequest(h)
  startApprove(h.store)

  await askWhy(h, cardId)

  const request = h.store.get(1)
  assert.equal(request?.state, 'approving')
  assert.equal(request?.approveAttemptId, 'attempt-1')
  assert.equal(request?.whyAsked, true)
  h.store.close()
})

test('S4-30 a Why on an approved or a held request posts Why? and leaves the state unchanged', async () => {
  for (const state of ['approved', 'held'] as const) {
    const h = open()
    const cardId = await createRequest(h)
    if (state === 'approved') {
      startApprove(h.store)
      h.store.timer({ requestId: 1, attemptId: 'attempt-1', grantId: 'grant-1', now: T2 })
    } else {
      await h.deliver(say({ fromId: APPROVER, text: '/hold 1', messageId: 11 }))
    }
    assert.equal(h.store.get(1)?.state, state)

    await askWhy(h, cardId)

    assert.equal(h.store.get(1)?.state, state)
    assert.equal(h.store.get(1)?.whyAsked, true)
    h.store.close()
  }
})

test('S4-30 a redelivered Why button update posts Why? only once', async () => {
  const h = open()
  const cardId = await createRequest(h)
  const update = whyButton({ requestId: 1, version: 1, cardMessageId: cardId })

  await h.deliver(update)
  const outcome = await h.deliver(update)

  assert.deepEqual(outcome, { kind: 'ignored', why: 'duplicate update' })
  assert.equal(h.tg.sent.filter((row) => row.text.startsWith('Why is this needed?')).length, 1)
  h.store.close()
})

// ---------------------------------------------------------------- S4-31

test('S4-31 a Why on a consumed request is refused ALREADY_CONSUMED with its own refusal row', async () => {
  const h = open()
  const cardId = await createRequest(h)
  startApprove(h.store)
  h.store.timer({ requestId: 1, attemptId: 'attempt-1', grantId: 'grant-1', now: T2 })
  h.store.consume({ requestId: 1, grantId: 'grant-1', termsHash: termsHash(terms), receiptRef: 'r-1', now: T3, actor: 'runner', source: 'consume' })
  const refusals = h.store.refusals().length

  const outcome = await h.deliver(whyButton({ requestId: 1, version: 1, cardMessageId: cardId }))

  assert.deepEqual(outcome, { kind: 'card', action: 'why', result: 'refused' })
  assert.equal(h.store.get(1)?.state, 'consumed')
  assert.equal(h.store.get(1)?.whyAsked, false)
  assert.equal(h.tg.sent.at(-1)?.text, 'Refused: that request was already spent.')
  assert.equal(h.tg.sent.some((row) => row.text.startsWith('Why is this needed?')), false)
  assert.equal(h.store.refusals().length, refusals + 1)
  assert.equal(h.store.refusals().at(-1)?.code, 'ALREADY_CONSUMED')
  h.store.close()
})

// ---------------------------------------------------------------- §10 teammate_reply

test('§10 teammate_reply a reply from the requester to the card sets the lens reply', async () => {
  const h = open()
  const cardId = await createRequest(h)
  await askWhy(h, cardId)

  const outcome = await h.deliver(say({ fromId: TEAMMATE, text: 'New vendor, quote attached', messageId: 20, replyTo: botMessage(cardId, T2) }))

  assert.deepEqual(outcome, { kind: 'teammate_reply', requestId: 1 })
  assert.equal(h.store.get(1)?.teammateReply, 'New vendor, quote attached')
  assert.equal(lensCard(h.store)?.teammate_reply, 'New vendor, quote attached')
  h.store.close()
})

test('§10 teammate_reply a reply from the requester to the Why? message sets the lens reply', async () => {
  const h = open()
  const cardId = await createRequest(h)
  const why = await askWhy(h, cardId)

  await h.deliver(say({ fromId: TEAMMATE, text: 'New vendor', messageId: 20, replyTo: botMessage(why.messageId, T2) }))

  assert.equal(h.store.get(1)?.teammateReply, 'New vendor')
  h.store.close()
})

test('§10 teammate_reply a reply to an older copy of the card sets the lens reply', async () => {
  const h = open()
  const firstCopy = await createRequest(h)
  // A resent card (§7 S7-05): the request now has a second, newer copy.
  h.store.setCardMessageId({ requestId: 1, cardMessageId: 5000 })
  assert.equal(h.store.get(1)?.cardMessageId, 5000)
  await askWhy(h, 5000)

  await h.deliver(say({ fromId: TEAMMATE, text: 'Quote attached', messageId: 20, replyTo: botMessage(firstCopy, T2) }))

  assert.equal(h.store.get(1)?.teammateReply, 'Quote attached')
  h.store.close()
})

test('§10 teammate_reply a reply to any other message, or no reply, is not kept', async () => {
  const h = open()
  const cardId = await createRequest(h)
  await askWhy(h, cardId)

  // The requester's own /request message, an unknown bot message, and a plain message.
  await h.deliver(say({ fromId: TEAMMATE, text: 'reply to my request', messageId: 20, replyTo: { ...botMessage(10, T1), from: { id: TEAMMATE, is_bot: false, first_name: 'Test requester' } } }))
  await h.deliver(say({ fromId: TEAMMATE, text: 'reply to another bot message', messageId: 21, replyTo: botMessage(4242, T2) }))
  const outcome = await h.deliver(say({ fromId: TEAMMATE, text: 'not a reply', messageId: 22 }))

  assert.deepEqual(outcome, { kind: 'ignored', why: 'not a request' })
  assert.equal(h.store.get(1)?.teammateReply, null)
  assert.equal(lensCard(h.store)?.teammate_reply, undefined)
  h.store.close()
})

test('§10 teammate_reply a reply from anyone but the original requester is not kept', async () => {
  const h = open()
  const cardId = await createRequest(h)
  const why = await askWhy(h, cardId)

  await h.deliver(say({ fromId: APPROVER, text: 'I asked', messageId: 20, replyTo: botMessage(why.messageId, T2) }))
  await h.deliver(say({ fromId: OTHER, text: 'Not mine', messageId: 21, replyTo: botMessage(cardId, T2) }))

  assert.equal(h.store.get(1)?.teammateReply, null)
  h.store.close()
})

test('§10 teammate_reply only the first reply after the Why? is kept', async () => {
  const h = open()
  const cardId = await createRequest(h)
  const why = await askWhy(h, cardId)

  await h.deliver(say({ fromId: TEAMMATE, text: 'First answer', messageId: 20, replyTo: botMessage(why.messageId, T2) }))
  const second = await h.deliver(say({ fromId: TEAMMATE, text: 'Second answer', messageId: 21, replyTo: botMessage(cardId, T2) }))

  assert.deepEqual(second, { kind: 'ignored', why: 'reply already kept' })
  assert.equal(h.store.get(1)?.teammateReply, 'First answer')
  h.store.close()
})

test('§10 teammate_reply a reply sent before the Why? is not kept', async () => {
  const h = open()
  const cardId = await createRequest(h)

  await h.deliver(say({ fromId: TEAMMATE, text: 'Early answer', messageId: 20, replyTo: botMessage(cardId, T2) }))
  assert.equal(h.store.get(1)?.teammateReply, null)
  await askWhy(h, cardId)

  assert.equal(h.store.get(1)?.teammateReply, null)
  assert.equal(lensCard(h.store)?.why_asked, true)
  h.store.close()
})

test('§10 teammate_reply S7-06 a redelivered reply update changes nothing', async () => {
  const h = open()
  const cardId = await createRequest(h)
  await askWhy(h, cardId)
  const reply = say({ fromId: TEAMMATE, text: 'First answer', messageId: 20, replyTo: botMessage(cardId, T2) })
  await h.deliver(reply)
  // A hold clears the reply; a second Why asks again.
  await h.deliver(say({ fromId: APPROVER, text: '/hold 1', messageId: 21 }))
  assert.equal(h.store.get(1)?.teammateReply, null)
  await askWhy(h, cardId)
  const sends = h.tg.sent.length

  const outcome = await h.deliver(reply)

  assert.deepEqual(outcome, { kind: 'ignored', why: 'duplicate update' })
  assert.equal(h.store.get(1)?.teammateReply, null)
  assert.equal(h.tg.sent.length, sends)
  h.store.close()
})

test('§10 teammate_reply is one line and cut to fit', async () => {
  const h = open()
  const cardId = await createRequest(h)
  await askWhy(h, cardId)
  const text = `New vendor.\nQuote attached\r\nin the\u2028thread\tand ${'more words '.repeat(15)}`

  await h.deliver(say({ fromId: TEAMMATE, text, messageId: 20, replyTo: botMessage(cardId, T2) }))

  const kept = h.store.get(1)?.teammateReply ?? ''
  assert.equal(kept, `New vendor. Quote attached in the thread and ${'more words '.repeat(15)}`.slice(0, TEAMMATE_REPLY_MAX - 3).trimEnd() + '...')
  assert.equal(/[\r\n\u2028\u2029\t]/.test(kept), false)
  assert.ok([...kept].length <= TEAMMATE_REPLY_MAX)
  assert.equal(lensCard(h.store)?.teammate_reply, kept)
  h.store.close()
})

test('§10 teammate_reply the cut keeps short text and never splits a character', () => {
  assert.equal(teammateReplyLine('  New vendor  '), 'New vendor')
  assert.equal(teammateReplyLine(' \n\t '), null)
  assert.equal(teammateReplyLine('a'.repeat(TEAMMATE_REPLY_MAX)), 'a'.repeat(TEAMMATE_REPLY_MAX))
  const emoji = '\u{1F600}'.repeat(TEAMMATE_REPLY_MAX + 5)
  const cut = teammateReplyLine(emoji) ?? ''
  assert.equal(cut, `${'\u{1F600}'.repeat(TEAMMATE_REPLY_MAX - 3)}...`)
})

test('§8 a hold and an amend clear why_asked and teammate_reply', async () => {
  for (const clear of ['/hold 1', '/amend 1 8100'] as const) {
    const h = open()
    const cardId = await createRequest(h)
    await askWhy(h, cardId)
    await h.deliver(say({ fromId: TEAMMATE, text: 'Quote attached', messageId: 20, replyTo: botMessage(cardId, T2) }))
    assert.equal(h.store.get(1)?.teammateReply, 'Quote attached')

    await h.deliver(say({ fromId: clear === '/hold 1' ? APPROVER : TEAMMATE, text: clear, messageId: 21 }))

    assert.equal(h.store.get(1)?.whyAsked, false, clear)
    assert.equal(h.store.get(1)?.teammateReply, null, clear)
    assert.equal(lensCard(h.store)?.teammate_reply, undefined)
    h.store.close()
  }
})

// ---------------------------------------------------------------- §10 "after the Why?" (Telegram dates)

test('§10 teammate_reply a reply dated before the Why is not kept', async () => {
  const h = open()
  const cardId = await createRequest(h)
  await askWhy(h, cardId)

  // Typed 2 s before the Why? post went out; the poll delivers it after.
  const before = new Date(h.telegramNow().getTime() - 2_000)
  const outcome = await h.deliver(say({ fromId: TEAMMATE, text: 'Typed before the Why', messageId: 20, replyTo: botMessage(cardId, T0), at: before }))

  assert.deepEqual(outcome, { kind: 'ignored', why: 'reply before the why' })
  assert.equal(h.store.get(1)?.teammateReply, null)
  h.store.close()
})

test('§10 teammate_reply a reply in the same second as the Why? post is kept', async () => {
  const h = open()
  const cardId = await createRequest(h)
  await askWhy(h, cardId)

  await h.deliver(say({ fromId: TEAMMATE, text: 'Same second', messageId: 20, replyTo: botMessage(cardId, T0), at: h.telegramNow() }))

  assert.equal(h.store.get(1)?.teammateReply, 'Same second')
  h.store.close()
})

test('§10 teammate_reply a server clock 3 s ahead still keeps a reply 1 s after the Why? post', async () => {
  const h = open({ serverAheadMs: 3_000 })
  const cardId = await createRequest(h)
  await askWhy(h, cardId)

  const after = new Date(h.telegramNow().getTime() + 1_000)
  const outcome = await h.deliver(say({ fromId: TEAMMATE, text: 'One second later', messageId: 20, replyTo: botMessage(cardId, T0), at: after }))

  assert.deepEqual(outcome, { kind: 'teammate_reply', requestId: 1 })
  assert.equal(h.store.get(1)?.teammateReply, 'One second later')
  h.store.close()
})

test('§10 teammate_reply a card reply while no Why? post is sent yet is not kept', async () => {
  const h = open()
  const cardId = await createRequest(h)
  // A lens Why commits; its Why? post is not sent (here: no post at all), so no Telegram date exists.
  assert.equal(h.store.why({ requestId: 1, termsHash: termsHash(terms), approver: true, actor: 'Magic', source: 'lens', now: T2 }).code, null)

  const outcome = await h.deliver(say({ fromId: TEAMMATE, text: 'Too early to tell', messageId: 20, replyTo: botMessage(cardId, T0) }))

  assert.deepEqual(outcome, { kind: 'ignored', why: 'reply before the why' })
  assert.equal(h.store.get(1)?.teammateReply, null)
  h.store.close()
})

test('§10 teammate_reply an open Why from before the upgrade ignores a card reply', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aoh-why-upgrade-'))
  const path = join(dir, 'aoh.sqlite')
  const first = open({ path })
  const cardId = await createRequest(first)
  first.store.close()
  // The database as an older build left it: an open Why, and no Why? post table or round.
  const db = new DatabaseSync(path)
  db.exec('DROP TABLE IF EXISTS why_messages')
  db.exec('ALTER TABLE requests DROP COLUMN why_round')
  db.exec('UPDATE requests SET why_asked = 1 WHERE id = 1')
  db.close()

  const h = open({ path })
  assert.equal(h.store.get(1)?.whyAsked, true)
  const outcome = await h.deliver(say({ fromId: TEAMMATE, text: 'Old why answer', messageId: 20, replyTo: botMessage(cardId, T0) }))

  assert.deepEqual(outcome, { kind: 'ignored', why: 'reply before the why' })
  assert.equal(h.store.get(1)?.teammateReply, null)
  h.store.close()
  rmSync(dir, { recursive: true, force: true })
})

test('§10 teammate_reply a reply to a Why? post of a closed Why is not kept after a new Why', async () => {
  const h = open()
  const cardId = await createRequest(h)
  const oldWhy = await askWhy(h, cardId)
  await h.deliver(say({ fromId: APPROVER, text: '/hold 1', messageId: 21 }))
  await askWhy(h, cardId)

  const outcome = await h.deliver(say({ fromId: TEAMMATE, text: 'To the old Why', messageId: 22, replyTo: botCopy(oldWhy.messageId, oldWhy.text) }))

  assert.deepEqual(outcome, { kind: 'ignored', why: 'reply to a closed why' })
  assert.equal(h.store.get(1)?.teammateReply, null)
  h.store.close()
})

// ---------------------------------------------------------------- §10 a Why? copy with a lost send result

test('§10 both Why? sends unknown: a reply to the lost copy is ignored and no request gets it', async () => {
  const h = open()
  const cardId = await createRequest(h)
  // Request 1: its Why? send lost a result, then a hold closed that Why.
  await askWhyLosingFirstSend(h, 1, cardId)
  await h.deliver(say({ fromId: APPROVER, text: '/hold 1', messageId: 20, at: h.telegramNow() }))
  // Request 2 by the same requester: an open Why whose Why? send also lost a result.
  await h.deliver(say({ fromId: TEAMMATE, text: '/request 100 USDC to Test Vendor C: domains', messageId: 30, at: h.telegramNow() }))
  await askWhyLosingFirstSend(h, 2, h.store.get(2)?.cardMessageId ?? 0)
  assert.equal(h.store.whyMessage({ chatId: GROUP, messageId: 7777 }), null)

  // The requester answers request 1's lost Why? copy.
  const outcome = await h.deliver(say({ fromId: TEAMMATE, text: 'Answer for request 1', messageId: 31, replyTo: botCopy(7777, 'Why is this needed? Reply to this message.'), at: h.telegramNow() }))

  assert.deepEqual(outcome, { kind: 'ignored', why: 'not a request' })
  assert.equal(h.store.get(1)?.teammateReply, null)
  assert.equal(h.store.get(2)?.teammateReply, null)
  h.store.close()
})

test('§10 a reply to request 1\'s recorded copy still goes to request 1 while request 2 has an unknown copy', async () => {
  const h = open()
  const cardId = await createRequest(h)
  const why1 = await askWhy(h, cardId)
  await h.deliver(say({ fromId: TEAMMATE, text: '/request 100 USDC to Test Vendor C: domains', messageId: 30, at: h.telegramNow() }))
  await askWhyLosingFirstSend(h, 2, h.store.get(2)?.cardMessageId ?? 0)

  const outcome = await h.deliver(say({ fromId: TEAMMATE, text: 'Answer for request 1', messageId: 31, replyTo: botCopy(why1.messageId, why1.text), at: h.telegramNow() }))

  assert.deepEqual(outcome, { kind: 'teammate_reply', requestId: 1 })
  assert.equal(h.store.get(1)?.teammateReply, 'Answer for request 1')
  assert.equal(h.store.get(2)?.teammateReply, null)
  h.store.close()
})

test('§10 teammate_reply a reply to a Why? copy that is not recorded is never matched, even with one open Why', async () => {
  const h = open()
  const cardId = await createRequest(h)
  await askWhyLosingFirstSend(h, 1, cardId)

  const outcome = await h.deliver(say({ fromId: TEAMMATE, text: 'Answer to the lost copy', messageId: 20, replyTo: botCopy(7777, 'Why is this needed? Reply to this message.'), at: h.telegramNow() }))

  assert.deepEqual(outcome, { kind: 'ignored', why: 'not a request' })
  assert.equal(h.store.get(1)?.teammateReply, null)
  h.store.close()
})

// ---------------------------------------------------------------- §10 the answer to an unmatched reply

test('§10 teammate_reply an unmatched reply to an open Why gets one answer in its thread', async () => {
  const cases: { name: string; reply: (h: Harness, cardId: number, oldWhy: Sent) => TgUpdate }[] = [
    { name: 'card reply dated before the Why? post', reply: (h, cardId) => say({ fromId: TEAMMATE, text: 'Too early', messageId: 40, replyTo: botMessage(cardId, T0), at: new Date(h.telegramNow().getTime() - 2_000) }) },
    { name: 'reply to the Why? post of a closed Why', reply: (h, _cardId, oldWhy) => say({ fromId: TEAMMATE, text: 'To the old Why', messageId: 40, replyTo: botCopy(oldWhy.messageId, oldWhy.text), at: h.telegramNow() }) },
    { name: 'reply to a Why? copy that is not recorded', reply: (h) => say({ fromId: TEAMMATE, text: 'To a lost copy', messageId: 40, replyTo: botCopy(7777, 'Why is this needed? Reply to this message. (asked from the glasses)'), at: h.telegramNow() }) },
  ]
  for (const { name, reply } of cases) {
    const h = open()
    const cardId = await createRequest(h)
    const oldWhy = await askWhy(h, cardId)
    await h.deliver(say({ fromId: APPROVER, text: '/hold 1', messageId: 21, at: h.telegramNow() }))
    await h.tick(5_000)
    await askWhy(h, cardId)
    const update = reply(h, cardId, oldWhy)
    const sends = h.tg.sent.length

    await h.deliver(update)
    await h.deliver(update)

    assert.equal(h.store.get(1)?.teammateReply, null, name)
    assert.deepEqual(
      h.tg.sent.slice(sends).map((row) => ({ text: row.text, replyToMessageId: row.replyToMessageId })),
      [{ text: WHY_UNMATCHED_TEXT, replyToMessageId: 40 }],
      name,
    )
    h.store.close()
  }
})

test('§10 teammate_reply no answer to a reply that is not an unmatched answer to an open Why', async () => {
  const h = open()
  const cardId = await createRequest(h)
  // No Why open: a requester's card reply and a reply to a Why? text get no answer.
  await h.deliver(say({ fromId: TEAMMATE, text: 'Chat about the card', messageId: 20, replyTo: botMessage(cardId, T0) }))
  await h.deliver(say({ fromId: TEAMMATE, text: 'To a Why? text', messageId: 21, replyTo: botCopy(7777, 'Why is this needed? Reply to this message.') }))
  const why = await askWhy(h, cardId)
  const sends = h.tg.sent.length

  // A Why is open: someone else's reply, another bot's Why? text, a second reply, and a kept reply get no answer.
  await h.deliver(say({ fromId: OTHER, text: 'Not mine', messageId: 22, replyTo: botMessage(cardId, T0), at: new Date(h.telegramNow().getTime() - 2_000) }))
  const otherBot = { ...botCopy(7777, 'Why is this needed? Reply to this message.'), from: { id: 5, is_bot: true, first_name: 'Other bot', username: 'other_bot' } }
  await h.deliver(say({ fromId: TEAMMATE, text: 'To another bot', messageId: 23, replyTo: otherBot }))
  await h.deliver(say({ fromId: TEAMMATE, text: 'First answer', messageId: 24, replyTo: botCopy(why.messageId, why.text) }))
  await h.deliver(say({ fromId: TEAMMATE, text: 'Second answer', messageId: 25, replyTo: botMessage(cardId, T0) }))

  assert.equal(h.store.get(1)?.teammateReply, 'First answer')
  assert.equal(h.tg.sent.length, sends)
  h.store.close()
})

test('§10 teammate_reply a lost Why? copy of a closed Why is not kept on another request', async () => {
  const h = open()
  const cardId = await createRequest(h)
  // Request 1: its Why? send lost a result, then a hold closed that Why.
  await askWhyLosingFirstSend(h, 1, cardId)
  await h.deliver(say({ fromId: APPROVER, text: '/hold 1', messageId: 20, at: h.telegramNow() }))
  assert.equal(h.store.get(1)?.whyAsked, false)
  // Request 2 by the same requester: an open Why whose Why? post went out with a known result.
  await h.deliver(say({ fromId: TEAMMATE, text: '/request 100 USDC to Test Vendor C: domains', messageId: 30, at: h.telegramNow() }))
  const secondCard = h.store.get(2)?.cardMessageId ?? 0
  await h.deliver(whyButton({ requestId: 2, version: 1, cardMessageId: secondCard }))
  assert.equal(h.store.get(2)?.whyAsked, true)

  // The requester answers request 1's lost Why? copy.
  const outcome = await h.deliver(say({ fromId: TEAMMATE, text: 'Answer for request 1', messageId: 31, replyTo: botCopy(7777, 'Why is this needed? Reply to this message.'), at: h.telegramNow() }))

  assert.deepEqual(outcome, { kind: 'ignored', why: 'not a request' })
  assert.equal(h.store.get(1)?.teammateReply, null)
  assert.equal(h.store.get(2)?.teammateReply, null)
  h.store.close()
})

test('TC39 a reply to an old-text Why post after an upgrade gets the one could-not-match answer', async () => {
  for (const oldText of ['Why? (asked from the card)', 'Why? (asked from the glasses)', 'Why?']) {
    const h = open()
    const cardId = await createRequest(h)
    await askWhy(h, cardId)
    const sends = h.tg.sent.length

    await h.deliver(say({ fromId: TEAMMATE, text: 'To an old post', messageId: 40, replyTo: botCopy(7777, oldText), at: h.telegramNow() }))

    assert.deepEqual(h.tg.sent.slice(sends).map((row) => row.text), [WHY_UNMATCHED_TEXT], oldText)
    assert.equal(h.store.get(1)?.teammateReply, null)
    h.store.close()
  }
})
