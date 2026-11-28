import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseAmendCommand } from '../src/amend.ts'
import { loadConfig } from '../src/config.ts'
import { createIntake, handleUpdates, type Intake } from '../src/intake.ts'
import { buildLensView, type LensSignals } from '../src/lensView.ts'
import { DecisionStore } from '../src/store.ts'
import { termsHash, type Terms } from '../src/terms.ts'
import type { InlineKeyboardButton, TelegramPort, TgMessage, TgUpdate } from '../src/telegram.ts'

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
const amended: Terms = { ...terms, amountMinor: 8_100_000_000 }

type Sent = { chatId: number; text: string; replyToMessageId?: number; buttons?: InlineKeyboardButton[][] }
type Edited = { chatId: number; messageId: number; text: string; buttons?: InlineKeyboardButton[][] }

function fakeTelegram() {
  const sent: Sent[] = []
  const edited: Edited[] = []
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
  return { port, sent, edited }
}

type Harness = {
  store: DecisionStore
  intake: Intake
  tg: ReturnType<typeof fakeTelegram>
  deliver(update: TgUpdate): ReturnType<Intake['handle']>
}

function open(): Harness {
  const nowMs = T3.getTime() + 60_000
  const store = new DecisionStore(':memory:', { outbox: { clock: () => nowMs } })
  const tg = fakeTelegram()
  const intake = createIntake({ config, store, telegram: tg.port, startedAt: T0, clock: () => new Date(nowMs) })
  return {
    store,
    intake,
    tg,
    async deliver(update) {
      const outcome = await intake.handle(update)
      await store.outbox.drain()
      return outcome
    },
  }
}

let nextUpdateId = 100

function text({ fromId, body, messageId, at = T1 }: { fromId: number; body: string; messageId: number; at?: Date }): TgMessage {
  return {
    message_id: messageId,
    date: at.getTime() / 1000,
    chat: { id: GROUP, type: 'group' },
    from: { id: fromId, is_bot: false, first_name: fromId === APPROVER ? 'Magic' : 'M (test teammate)' },
    text: body,
  }
}

function say(fromId: number, body: string, messageId: number, at = T1): TgUpdate {
  return { update_id: nextUpdateId++, message: text({ fromId, body, messageId, at }) }
}

function edit(fromId: number, body: string, messageId: number, updateId = nextUpdateId++, editAt = T2): TgUpdate {
  return {
    update_id: updateId,
    edited_message: { ...text({ fromId, body, messageId }), edit_date: editAt.getTime() / 1000 },
  }
}

const REQUEST = '/request 7,800 USDC to Test Vendor A: Q4 hosting'

/** Posts the request as message 10 and waits for the card to be sent. */
async function createRequest(h: Harness): Promise<void> {
  const outcome = await h.deliver(say(TEAMMATE, REQUEST, 10))
  assert.equal(outcome.kind, 'created')
}

function approveAndGrant(store: DecisionStore, hash = termsHash(terms), version = 1): void {
  assert.equal(
    store.approve({
      requestId: 1,
      attemptId: `attempt-${version}`,
      termsHash: hash,
      version,
      paired: true,
      approver: true,
      actor: 'Magic',
      source: 'lens',
      now: T1,
    }).state,
    'approving',
  )
  assert.equal(store.timer({ requestId: 1, attemptId: `attempt-${version}`, grantId: `grant-${version}`, now: T2 }).state, 'approved')
}

function lastEdit(h: Harness): Edited {
  const last = h.tg.edited.at(-1)
  assert.notEqual(last, undefined)
  return last as Edited
}

const signals = (): LensSignals => ({ window: null, heard: null, last_event: null })

// ---------------------------------------------------------------- S7-04

test('S7-04 /amend parses an amount, payee= and reason= form', () => {
  const botUsername = 'aoh_test_team_bot'
  assert.deepEqual(parseAmendCommand({ text: '/amend 3 8,100', botUsername }), {
    kind: 'amend',
    requestId: 3,
    idText: '3',
    change: { field: 'amount', text: '8,100' },
  })
  assert.deepEqual(parseAmendCommand({ text: '/amend@aoh_test_team_bot 3 payee=Test Vendor B', botUsername }), {
    kind: 'amend',
    requestId: 3,
    idText: '3',
    change: { field: 'payee', text: 'Test Vendor B' },
  })
  assert.deepEqual(parseAmendCommand({ text: '/amend 3 reason=Q1 hosting', botUsername }), {
    kind: 'amend',
    requestId: 3,
    idText: '3',
    change: { field: 'reason', text: 'Q1 hosting' },
  })
  assert.deepEqual(parseAmendCommand({ text: '/amend@other_bot 3 8100', botUsername }), { kind: 'not_amend' })
  assert.deepEqual(parseAmendCommand({ text: 'hello', botUsername }), { kind: 'not_amend' })
  for (const bad of ['/amend', '/amend 3', '/amend x 8100', '/amend 3 payee=', '/amend 3 color=red', '/amend 3 8100 USDC']) {
    assert.deepEqual(parseAmendCommand({ text: bad, botUsername }), { kind: 'bad_format' }, bad)
  }
})

test('S7-04 /amend changes the amount, the payee and the reason, and a bad form gets BAD_FORMAT', async () => {
  const h = open()
  await createRequest(h)

  await h.deliver(say(TEAMMATE, '/amend 1 8100', 11))
  assert.equal(h.store.get(1)?.amountMinor, 8_100_000_000)
  await h.deliver(say(TEAMMATE, '/amend 1 payee=Test Vendor B', 12))
  assert.equal(h.store.get(1)?.payee, 'Test Vendor B')
  await h.deliver(say(TEAMMATE, '/amend 1 reason=Q1 hosting', 13))
  assert.equal(h.store.get(1)?.reason, 'Q1 hosting')
  assert.equal(h.store.get(1)?.version, 4)

  const before = h.tg.sent.length
  const outcome = await h.deliver(say(TEAMMATE, '/amend 1', 14))
  assert.deepEqual(outcome, { kind: 'amend', source: 'command', result: 'bad_format' })
  assert.equal(h.store.get(1)?.version, 4)
  assert.match(h.tg.sent.at(-1)?.text ?? '', /^Refused: bad format\. Use: \/amend/)
  assert.equal(h.tg.sent.length, before + 1)

  const unknown = await h.deliver(say(TEAMMATE, '/amend 9 8100', 15))
  assert.deepEqual(unknown, { kind: 'amend', source: 'command', result: 'unknown' })
  assert.equal(h.tg.sent.at(-1)?.text, 'No request #9.')
  h.store.close()
})

// ---------------------------------------------------------------- S4-16

test('S4-16 a pending amend writes a new version and hash, shows changed and voids nothing', async () => {
  const h = open()
  await createRequest(h)
  const cardId = h.store.get(1)?.cardMessageId

  const outcome = await h.deliver(say(TEAMMATE, '/amend 1 8,100', 11))

  assert.deepEqual(outcome, { kind: 'amend', source: 'command', result: 'applied' })
  const request = h.store.get(1)
  assert.equal(request?.state, 'pending')
  assert.equal(request?.version, 2)
  assert.equal(request?.termsHash, termsHash(amended))
  assert.equal(h.store.grants(1).length, 0)
  const card = lastEdit(h)
  assert.equal(card.messageId, cardId)
  assert.equal(
    card.text,
    `[PENDING, CHANGED] #1 | 8,100 USDC -> Test Vendor A | Q4 hosting | from M (test teammate) ${new Date(T1).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false })} | terms #${termsHash(amended).slice(0, 4)} (was 7,800)\nTest data. No real payments.`,
  )
  assert.deepEqual(card.buttons?.[0]?.map((button) => button.callback_data), ['h:1:2', 'w:1:2'])
  h.store.close()
})

test('S4-16 a redelivered amend update queues nothing and the answer comes from the committed result', async () => {
  const h = open()
  await createRequest(h)
  const update = say(TEAMMATE, '/amend 1 8100', 11)
  await h.deliver(update)
  const sends = h.tg.sent.length
  const edits = h.tg.edited.length

  const again = await h.deliver(update)

  assert.deepEqual(again, { kind: 'ignored', why: 'duplicate update' })
  assert.equal(h.store.get(1)?.version, 2)
  assert.equal(h.tg.sent.length, sends)
  assert.equal(h.tg.edited.length, edits)
  h.store.close()
})

test('S4-16 an amend that rolls back leaves the update unclaimed so the next delivery handles it', async () => {
  const h = open()
  await createRequest(h)
  const update = say(TEAMMATE, '/amend 1 8100', 11)
  const original = h.store.amend.bind(h.store)
  h.store.amend = () => {
    throw new Error('store error')
  }
  const cursor: { offset: number | undefined } = { offset: undefined }
  await assert.rejects(handleUpdates({ updates: [update], intake: h.intake, cursor }), /store error/)
  assert.equal(cursor.offset, undefined)
  assert.equal(h.store.get(1)?.version, 1)

  h.store.amend = original
  await handleUpdates({ updates: [update], intake: h.intake, cursor })
  assert.equal(h.store.get(1)?.version, 2)
  assert.equal(cursor.offset, update.update_id + 1)
  h.store.close()
})

test('S4-16 an amend to the same terms writes nothing', async () => {
  const h = open()
  await createRequest(h)
  const sends = h.tg.sent.length
  const edits = h.tg.edited.length

  const outcome = await h.deliver(say(TEAMMATE, '/amend 1 7800', 11))

  assert.deepEqual(outcome, { kind: 'amend', source: 'command', result: 'unchanged' })
  assert.equal(h.store.get(1)?.version, 1)
  assert.equal(h.tg.edited.length, edits)
  assert.equal(h.tg.sent.length, sends + 1)
  assert.equal(h.tg.sent.at(-1)?.text, 'No change to #1.')
  h.store.close()
})

// ---------------------------------------------------------------- S4-08

test('S4-08 an amend in the approve window ends the attempt and writes a new version', async () => {
  const h = open()
  await createRequest(h)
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
  })
  assert.equal(h.store.get(1)?.state, 'approving')

  await h.deliver(say(TEAMMATE, '/amend 1 8100', 11))

  const request = h.store.get(1)
  assert.equal(request?.state, 'pending')
  assert.equal(request?.version, 2)
  assert.equal(request?.termsHash, termsHash(amended))
  assert.notEqual(h.store.attempts(1)[0]?.ended_at, null)
  assert.equal(h.store.timer({ requestId: 1, attemptId: 'attempt-1', grantId: 'grant-x', now: T3 }).state, 'no_live_attempt')
  assert.equal(h.store.grants(1).length, 0)
  h.store.close()
})

// ---------------------------------------------------------------- S4-10

test('S4-10 an amend over the cap refuses the request from pending, approving and held', async () => {
  for (const from of ['pending', 'approving', 'held'] as const) {
    const h = open()
    await createRequest(h)
    if (from === 'approving') {
      h.store.approve({ requestId: 1, attemptId: 'a1', termsHash: termsHash(terms), version: 1, paired: true, approver: true, actor: 'Magic', source: 'lens', now: T1 })
    }
    if (from === 'held') {
      h.store.hold({ requestId: 1, approver: true, actor: String(APPROVER), actorName: 'Magic', source: 'telegram', now: T1 })
    }
    assert.equal(h.store.get(1)?.state, from)

    const outcome = await h.deliver(say(TEAMMATE, '/amend 1 10,000.01', 11))

    assert.deepEqual(outcome, { kind: 'amend', source: 'command', result: 'refused' }, from)
    assert.equal(h.store.get(1)?.state, 'refused', from)
    assert.equal(h.store.get(1)?.version, 2, from)
    assert.equal(h.tg.sent.at(-1)?.text, 'Refused: 10,000.01 USDC is over the cap of 10,000 USDC.', from)
    assert.match(lastEdit(h).text, /^\[REFUSED\] #1 \|/, from)
    assert.equal(lastEdit(h).buttons, undefined, from)
    assert.equal(h.store.checkGrant({ requestId: 1, termsHash: termsHash(terms) }).state, 'refused', from)
    h.store.close()
  }
})

// ---------------------------------------------------------------- S4-17

test('S4-17 an amend after approval voids the grant, shows the voided card and lens L5', async () => {
  const h = open()
  await createRequest(h)
  approveAndGrant(h.store)

  await h.deliver(say(TEAMMATE, '/amend 1 8100', 11))

  const request = h.store.get(1)
  assert.equal(request?.state, 'pending')
  assert.equal(request?.version, 2)
  assert.notEqual(h.store.grants(1)[0]?.voided_at, null)
  assert.equal(
    lastEdit(h).text,
    `[VOIDED: 7,800 -> 8,100 USDC] #1 | approval #${termsHash(terms).slice(0, 4)} is void | new terms #${termsHash(amended).slice(0, 4)} | pending again`,
  )
  assert.equal(h.store.checkGrant({ requestId: 1, termsHash: termsHash(terms) }).state, 'voided_after_edit')
  const view = buildLensView({ store: h.store, paired: true, now: T3, signals: signals() })
  assert.equal(view.paired, true)
  if (view.paired) {
    assert.equal(view.cards[0]?.voided?.amount_old_display, '7,800 USDC')
    assert.equal(view.cards[0]?.voided?.amount_new_display, '8,100 USDC')
  }
  h.store.close()
})

// ---------------------------------------------------------------- S4-18

test('S4-18 an amend over the cap after approval voids the grant and refuses the new terms', async () => {
  const h = open()
  await createRequest(h)
  approveAndGrant(h.store)

  await h.deliver(say(TEAMMATE, '/amend 1 20000', 11))

  assert.equal(h.store.get(1)?.state, 'refused')
  assert.notEqual(h.store.grants(1)[0]?.voided_at, null)
  assert.equal(h.tg.sent.at(-1)?.text, 'Refused: 20,000 USDC is over the cap of 10,000 USDC.')
  assert.match(lastEdit(h).text, /^\[REFUSED\] #1 \|/)
  h.store.close()
})

// ---------------------------------------------------------------- S4-19

test('S4-19 an amend of a held request reopens it as pending with a new version', async () => {
  const h = open()
  await createRequest(h)
  h.store.hold({ requestId: 1, approver: true, actor: String(APPROVER), actorName: 'Magic', source: 'telegram', now: T1 })

  await h.deliver(say(TEAMMATE, '/amend 1 payee=Test Vendor B', 11))

  const request = h.store.get(1)
  assert.equal(request?.state, 'pending')
  assert.equal(request?.version, 2)
  assert.equal(request?.heldBy, null)
  assert.match(lastEdit(h).text, /^\[PENDING, CHANGED\] #1 \| 7,800 USDC -> Test Vendor B \|.*\(was payee Test Vendor A\)/)
  h.store.close()
})

// ---------------------------------------------------------------- S4-15

test('S4-15 an amend of a consumed request is refused ALREADY_CONSUMED and changes nothing', async () => {
  const h = open()
  await createRequest(h)
  approveAndGrant(h.store)
  h.store.consume({ requestId: 1, grantId: 'grant-1', termsHash: termsHash(terms), receiptRef: 'r-1', now: T3, actor: 'runner', source: 'consume' })
  const edits = h.tg.edited.length

  const outcome = await h.deliver(say(TEAMMATE, '/amend 1 8100', 11))

  assert.deepEqual(outcome, { kind: 'amend', source: 'command', result: 'refused' })
  assert.equal(h.store.get(1)?.state, 'consumed')
  assert.equal(h.store.get(1)?.version, 1)
  assert.equal(h.tg.sent.at(-1)?.text, 'Refused: that request was already spent.')
  assert.equal(h.tg.edited.length, edits)
  assert.equal(h.store.refusals().at(-1)?.code, 'ALREADY_CONSUMED')
  h.store.close()
})

// ---------------------------------------------------------------- S4-25

test('S4-25 an amend by anyone else is refused NOT_ORIGINAL_REQUESTER and changes nothing', async () => {
  const h = open()
  await createRequest(h)
  const edits = h.tg.edited.length

  const outcome = await h.deliver(say(APPROVER, '/amend 1 8100', 11))

  assert.deepEqual(outcome, { kind: 'amend', source: 'command', result: 'refused' })
  assert.equal(h.store.get(1)?.version, 1)
  assert.equal(h.store.get(1)?.amountMinor, terms.amountMinor)
  assert.equal(h.tg.sent.at(-1)?.text, 'Refused: only the original requester can amend #1.')
  assert.equal(h.tg.edited.length, edits)
  assert.equal(h.store.refusals().at(-1)?.code, 'NOT_ORIGINAL_REQUESTER')
  h.store.close()
})

// ---------------------------------------------------------------- S4-27

test('S4-27 an edit of the /request message by the requester works as an amend', async () => {
  const h = open()
  await createRequest(h)
  approveAndGrant(h.store)

  const outcome = await h.deliver(edit(TEAMMATE, '/request 8,100 USDC to Test Vendor A: Q4 hosting', 10))

  assert.deepEqual(outcome, { kind: 'amend', source: 'edit', result: 'applied' })
  const request = h.store.get(1)
  assert.equal(request?.version, 2)
  assert.equal(request?.termsHash, termsHash(amended))
  assert.equal(request?.state, 'pending')
  assert.notEqual(h.store.grants(1)[0]?.voided_at, null)
  assert.match(lastEdit(h).text, /^\[VOIDED: 7,800 -> 8,100 USDC\] #1/)
  h.store.close()
})

test('S4-27 a redelivered edit queues nothing and a second edit to the same terms writes nothing', async () => {
  const h = open()
  await createRequest(h)
  const update = edit(TEAMMATE, '/request 8,100 USDC to Test Vendor A: Q4 hosting', 10)
  await h.deliver(update)
  const sends = h.tg.sent.length
  const edits = h.tg.edited.length

  assert.deepEqual(await h.deliver(update), { kind: 'ignored', why: 'duplicate update' })
  const same = await h.deliver(edit(TEAMMATE, '/request 8,100 USDC to Test Vendor A: Q4 hosting', 10))

  assert.deepEqual(same, { kind: 'amend', source: 'edit', result: 'unchanged' })
  assert.equal(h.store.get(1)?.version, 2)
  assert.equal(h.tg.sent.length, sends)
  assert.equal(h.tg.edited.length, edits)
  h.store.close()
})

test('S4-27 an edit by someone else is refused, an edit over the cap refuses the request, other edits are ignored', async () => {
  const h = open()
  await createRequest(h)

  const other = await h.deliver(edit(APPROVER, '/request 8,100 USDC to Test Vendor A: Q4 hosting', 10))
  assert.deepEqual(other, { kind: 'amend', source: 'edit', result: 'refused' })
  assert.equal(h.store.get(1)?.version, 1)
  assert.equal(h.store.refusals().at(-1)?.code, 'NOT_ORIGINAL_REQUESTER')

  const unrelated = await h.deliver(edit(TEAMMATE, 'hello', 77))
  assert.equal(unrelated.kind, 'ignored')
  const notRequest = await h.deliver(edit(TEAMMATE, 'hello again', 10))
  assert.equal(notRequest.kind, 'ignored')
  assert.equal(h.store.get(1)?.version, 1)

  const over = await h.deliver(edit(TEAMMATE, '/request 20,000 USDC to Test Vendor A: Q4 hosting', 10))
  assert.deepEqual(over, { kind: 'amend', source: 'edit', result: 'refused' })
  assert.equal(h.store.get(1)?.state, 'refused')
  assert.equal(h.tg.sent.at(-1)?.text, 'Refused: 20,000 USDC is over the cap of 10,000 USDC.')
  h.store.close()
})

test('S4-27 an edit to a bad format keeps the terms and replies BAD_FORMAT', async () => {
  const h = open()
  await createRequest(h)

  const outcome = await h.deliver(edit(TEAMMATE, '/request lots of money', 10))

  assert.deepEqual(outcome, { kind: 'amend', source: 'edit', result: 'bad_format' })
  assert.equal(h.store.get(1)?.version, 1)
  assert.match(h.tg.sent.at(-1)?.text ?? '', /^Refused: bad format\. Use: \/request/)
  assert.equal(h.store.refusals().at(-1)?.code, 'BAD_FORMAT')
  h.store.close()
})

// ---------------------------------------------------------------- S4-33

test('S4-33 a refused request answers ALREADY_DECIDED to an amend and to an amend over the cap', async () => {
  const h = open()
  await createRequest(h)
  await h.deliver(say(TEAMMATE, '/amend 1 20000', 11))
  assert.equal(h.store.get(1)?.state, 'refused')
  const edits = h.tg.edited.length

  for (const [index, body] of ['/amend 1 8100', '/amend 1 30000'].entries()) {
    const outcome = await h.deliver(say(TEAMMATE, body, 12 + index))
    assert.deepEqual(outcome, { kind: 'amend', source: 'command', result: 'refused' })
    assert.equal(h.tg.sent.at(-1)?.text, 'Refused: that request was already decided.')
    assert.equal(h.store.refusals().at(-1)?.code, 'ALREADY_DECIDED')
  }
  assert.equal(h.store.get(1)?.version, 2)
  assert.equal(h.tg.edited.length, edits)
  assert.equal(h.store.why({ requestId: 1, approver: true, actor: 'Magic', source: 'telegram', now: T3 }).code, 'ALREADY_DECIDED')
  h.store.close()
})

// ---------------------------------------------------------------- review fixes

test('S4-17 a currency change shows both amounts with their currencies on the voided card', async () => {
  const h = open()
  await createRequest(h)
  approveAndGrant(h.store)
  await h.deliver(edit(TEAMMATE, '/request 0.50 USD to Test Vendor A: Q4 hosting', 10))
  assert.match(lastEdit(h).text, /^\[VOIDED: 7,800 USDC -> USD 0\.50\] #1 \|/)
  h.store.close()

  const g = open()
  await g.deliver(say(TEAMMATE, '/request 0.0001 USDC to Test Vendor A: Q4 hosting', 10))
  g.store.approve({ requestId: 1, attemptId: 'a', termsHash: g.store.get(1)?.termsHash ?? '', version: 1, paired: true, approver: true, actor: 'Magic', source: 'lens', now: T1 })
  g.store.timer({ requestId: 1, attemptId: 'a', grantId: 'g', now: T2 })
  await g.deliver(edit(TEAMMATE, '/request 1.00 USD to Test Vendor A: Q4 hosting', 10))
  assert.match(lastEdit(g).text, /^\[VOIDED: 0\.0001 USDC -> USD 1\] #1 \|/)
  g.store.close()
})

test('S4-16 a currency change shows the old currency in was', async () => {
  const h = open()
  await createRequest(h)
  await h.deliver(edit(TEAMMATE, '/request 0.50 USD to Test Vendor A: Q4 hosting', 10))
  assert.match(lastEdit(h).text, /\| USD 0\.50 -> Test Vendor A \|.*\(was 7,800 USDC\)/)
  h.store.close()
})

test('S7-04 an amend with two fields answers BAD_FORMAT', async () => {
  const botUsername = 'aoh_test_team_bot'
  assert.deepEqual(parseAmendCommand({ text: '/amend 1 payee=Test Vendor B reason=Q1 hosting', botUsername }), { kind: 'bad_format' })
  const h = open()
  await createRequest(h)
  const outcome = await h.deliver(say(TEAMMATE, '/amend 1 payee=Test Vendor B reason=Q1 hosting', 11))
  assert.deepEqual(outcome, { kind: 'amend', source: 'command', result: 'bad_format' })
  assert.equal(h.store.get(1)?.version, 1)
  h.store.close()
})

test('S4-19 a same-terms amend reopens a held request', async () => {
  const h = open()
  await createRequest(h)
  approveAndGrant(h.store)
  h.store.hold({ requestId: 1, approver: true, actor: String(APPROVER), actorName: 'Magic', source: 'telegram', now: T3 })
  assert.equal(h.store.get(1)?.state, 'held')

  const outcome = await h.deliver(say(TEAMMATE, '/amend 1 7800', 11))

  assert.deepEqual(outcome, { kind: 'amend', source: 'command', result: 'applied' })
  assert.equal(h.store.get(1)?.state, 'pending')
  assert.equal(h.store.get(1)?.version, 2)
  assert.equal(h.store.checkGrant({ requestId: 1, termsHash: termsHash(terms) }).state, 'pending')
  const spend = h.store.consume({ requestId: 1, grantId: 'grant-1', termsHash: termsHash(terms), receiptRef: 'r', now: T3, actor: 'runner', source: 'consume' })
  assert.equal(spend.state, 'held_after_approval')
  assert.equal(h.store.get(1)?.state, 'pending')
  h.store.close()
})

test('S4-34 an amend with a 20-digit id quotes the id as typed', async () => {
  const h = open()
  await createRequest(h)
  const huge = '99999999999999999999'
  assert.deepEqual(parseAmendCommand({ text: `/amend ${huge} 8,100`, botUsername: 'aoh_test_team_bot' }), {
    kind: 'amend',
    requestId: null,
    idText: huge,
    change: { field: 'amount', text: '8,100' },
  })
  const outcome = await h.deliver(say(TEAMMATE, `/amend ${huge} 8,100`, 11))
  assert.deepEqual(outcome, { kind: 'amend', source: 'command', result: 'unknown' })
  assert.equal(h.tg.sent.at(-1)?.text, `No request #${huge}.`)
  const nines = '9'.repeat(400)
  await h.deliver(say(TEAMMATE, `/amend ${nines} 8,100`, 12))
  assert.equal(h.tg.sent.at(-1)?.text, `No request #${nines}.`)
  assert.equal(h.store.get(1)?.version, 1)
  h.store.close()
})

test('S7-04 a reason may contain payee=', async () => {
  const h = open()
  await createRequest(h)
  const outcome = await h.deliver(say(TEAMMATE, '/amend 1 reason=Q4 hosting, payee=Test Vendor A asked', 11))
  assert.deepEqual(outcome, { kind: 'amend', source: 'command', result: 'applied' })
  assert.equal(h.store.get(1)?.reason, 'Q4 hosting, payee=Test Vendor A asked')
  assert.equal(h.store.get(1)?.payee, 'Test Vendor A')
  h.store.close()
})
