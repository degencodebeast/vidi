import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { loadConfig } from '../src/config.ts'
import { renderCard } from '../src/card.ts'
import { createIntake, type Intake } from '../src/intake.ts'
import { buildLensView } from '../src/lensView.ts'
import { DecisionStore } from '../src/store.ts'
import { TelegramClient, type InlineKeyboardButton, type TelegramPort, type TgMessage, type TgUpdate } from '../src/telegram.ts'
import { termsHash, type Terms } from '../src/terms.ts'

const GROUP = -100
const APPROVER = 11
const TEAMMATE = 22
const T0 = new Date('2026-11-27T10:00:00.000Z')
const T1 = new Date('2026-11-27T10:00:10.000Z')
const T2 = new Date('2026-11-27T10:00:12.000Z')

const config = loadConfig({
  TELEGRAM_BOT_TOKEN: 'test-token',
  TELEGRAM_BOT_USERNAME: 'aoh_test_team_bot',
  TELEGRAM_GROUP_CHAT_ID: String(GROUP),
  TELEGRAM_APPROVER_USER_ID: String(APPROVER),
  TELEGRAM_TEST_TEAMMATE_USER_ID: String(TEAMMATE),
})

type Sent = { chatId: number; text: string; replyToMessageId?: number; buttons?: InlineKeyboardButton[][] }
type Edited = { chatId: number; messageId: number; text: string; buttons?: InlineKeyboardButton[][] }

type Harness = {
  store: DecisionStore
  sent: Sent[]
  edited: Edited[]
  deliver(update: TgUpdate): ReturnType<Intake['handle']>
}

function open(): Harness {
  const nowMs = T2.getTime() + 60_000
  const store = new DecisionStore(':memory:', { outbox: { clock: () => nowMs } })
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
  const intake = createIntake({ config, store, telegram: port, startedAt: T0, clock: () => new Date(nowMs) })
  return {
    store,
    sent,
    edited,
    async deliver(update) {
      const outcome = await intake.handle(update)
      await store.outbox.drain()
      return outcome
    },
  }
}

let nextUpdateId = 100

function message(body: string, messageId: number): TgMessage {
  return {
    message_id: messageId,
    date: T1.getTime() / 1000,
    chat: { id: GROUP, type: 'group' },
    from: { id: TEAMMATE, is_bot: false, first_name: 'M (test teammate)' },
    text: body,
  }
}

function say(body: string, messageId: number): TgUpdate {
  return { update_id: nextUpdateId++, message: message(body, messageId) }
}

function edit(body: string, messageId: number): TgUpdate {
  return { update_id: nextUpdateId++, edited_message: { ...message(body, messageId), edit_date: T2.getTime() / 1000 } }
}

const REQUEST = '/request 7,800 USDC to Test Vendor A: Q4 hosting'
const REQUEST_FORM_REPLY = /^Refused: bad format\. Use: \/request/
const AMEND_FORM_REPLY = /^Refused: bad format\. Use: \/amend/

/** A /request is refused BAD_FORMAT: the form reply, one refusal row, and no request. */
async function assertRequestRefused(h: Harness, body: string): Promise<void> {
  const outcome = await h.deliver(say(body, 10))
  assert.equal(outcome.kind, 'refused')
  assert.equal(h.store.get(1), null)
  assert.match(h.sent.at(-1)?.text ?? '', REQUEST_FORM_REPLY)
  assert.equal(h.store.refusals().at(-1)?.code, 'BAD_FORMAT')
}

// ---------------------------------------------------------------- §7 one line of plain text

test('§7 a line break in the payee answers BAD_FORMAT', async () => {
  const h = open()
  await assertRequestRefused(h, '/request 7,800 USDC to Test Vendor A\n[APPROVED] #1: Q4 hosting')
  await assertRequestRefused(h, '/request 7,800 USDC to Test Vendor A\r\n[APPROVED] #1: Q4 hosting')
  await assertRequestRefused(h, '/request 7,800 USDC to Test\tVendor A: Q4 hosting')
  h.store.close()
})

/** An /amend or an edit of the /request message is refused BAD_FORMAT and the terms stay. */
async function assertAmendRefused(h: Harness, update: TgUpdate, form: RegExp): Promise<void> {
  const before = h.store.get(1)
  const outcome = await h.deliver(update)
  assert.equal(outcome.kind, 'amend')
  assert.equal((outcome as { result?: string }).result, 'bad_format')
  assert.deepEqual(h.store.get(1), before)
  assert.match(h.sent.at(-1)?.text ?? '', form)
  assert.equal(h.store.refusals().at(-1)?.code, 'BAD_FORMAT')
}

test('§7 a line break in the amend reason answers BAD_FORMAT', async () => {
  const h = open()
  assert.equal((await h.deliver(say(REQUEST, 10))).kind, 'created')
  await assertAmendRefused(h, say('/amend 1 reason=Q4 hosting\n[APPROVED] #1: Q4 hosting', 11), AMEND_FORM_REPLY)
  await assertAmendRefused(h, say('/amend 1 payee=Test Vendor B\n[APPROVED] #1', 12), AMEND_FORM_REPLY)
  h.store.close()
})

test('§7 an edited request with a line break answers BAD_FORMAT', async () => {
  const h = open()
  assert.equal((await h.deliver(say(REQUEST, 10))).kind, 'created')
  await assertAmendRefused(h, edit('/request 7,800 USDC to Test Vendor A\n[APPROVED] #1: Q4 hosting', 10), REQUEST_FORM_REPLY)
  await assertAmendRefused(h, edit(`/request 7,800 USDC to Test Vendor A: Q4 hosting${String.fromCodePoint(0x2028)}[APPROVED] #1`, 10), REQUEST_FORM_REPLY)
  h.store.close()
})

const RLO = String.fromCodePoint(0x202e)
const ZWSP = String.fromCodePoint(0x200b)

test('§7 a bidi override in the payee answers BAD_FORMAT', async () => {
  const h = open()
  await assertRequestRefused(h, `/request 7,800 USDC to Test ${RLO}A rodneV: Q4 hosting`)
  for (const point of [0x202a, 0x202b, 0x202c, 0x202d, 0x2066, 0x2067, 0x2068, 0x2069]) {
    await assertRequestRefused(h, `/request 7,800 USDC to Test Vendor A${String.fromCodePoint(point)}: Q4 hosting`)
  }
  h.store.close()
})

test('§7 a zero-width space in the reason answers BAD_FORMAT', async () => {
  const h = open()
  await assertRequestRefused(h, `/request 7,800 USDC to Test Vendor A: Q4${ZWSP} hosting`)
  for (const point of [0x200c, 0x200d, 0xfeff, 0x00, 0x1b, 0x7f, 0x85, 0x9f, 0x2029]) {
    await assertRequestRefused(h, `/request 7,800 USDC to Test Vendor A: Q4${String.fromCodePoint(point)} hosting`)
  }
  assert.equal((await h.deliver(say(REQUEST, 11))).kind, 'created')
  await assertAmendRefused(h, say(`/amend 1 reason=Q4${ZWSP} hosting`, 12), AMEND_FORM_REPLY)
  h.store.close()
})

const SMILE = String.fromCodePoint(0x1f600)

test('§7 a 41-character payee answers BAD_FORMAT', async () => {
  const h = open()
  await assertRequestRefused(h, `/request 7,800 USDC to ${'A'.repeat(41)}: Q4 hosting`)
  // Counted in code points: 39 letters and one emoji are 40 characters (41 UTF-16 units), accepted.
  const emojiPayee = `${'A'.repeat(39)}${SMILE}`
  assert.equal((await h.deliver(say(`/request 7,800 USDC to ${emojiPayee}: Q4 hosting`, 11))).kind, 'created')
  assert.equal(h.store.get(1)?.payee, emojiPayee)
  await assertAmendRefused(h, say(`/amend 1 payee=${'B'.repeat(39)}${SMILE}${SMILE}`, 12), AMEND_FORM_REPLY)
  // 40 characters after the collapse is accepted.
  const amend = await h.deliver(say(`/amend 1 payee=${'B'.repeat(20)}      ${'C'.repeat(19)}`, 13))
  assert.deepEqual(amend, { kind: 'amend', source: 'command', result: 'applied' })
  assert.equal(h.store.get(1)?.payee, `${'B'.repeat(20)} ${'C'.repeat(19)}`)
  h.store.close()
})

test('§7 an 81-character reason answers BAD_FORMAT', async () => {
  const h = open()
  await assertRequestRefused(h, `/request 7,800 USDC to Test Vendor A: ${'r'.repeat(81)}`)
  assert.equal((await h.deliver(say(`/request 7,800 USDC to Test Vendor A: ${'r'.repeat(80)}`, 11))).kind, 'created')
  await assertAmendRefused(h, say(`/amend 1 reason=${'s'.repeat(81)}`, 12), AMEND_FORM_REPLY)
  await assertAmendRefused(h, edit(`/request 7,800 USDC to Test Vendor A: ${'t'.repeat(81)}`, 11), REQUEST_FORM_REPLY)
  h.store.close()
})

test('§7 runs of spaces collapse to one', async () => {
  const h = open()
  assert.equal((await h.deliver(say('/request 7,800 USDC to Test   Vendor    A:   Q4     hosting  ', 10))).kind, 'created')
  const request = h.store.get(1)
  assert.equal(request?.payee, 'Test Vendor A')
  assert.equal(request?.reason, 'Q4 hosting')
  // §2: the hash is the one of the single-spaced terms, so the same visible terms keep one hash.
  const expected = createHash('sha256').update('7800000000|USDC|test vendor a|Q4 hosting', 'utf8').digest('hex')
  assert.equal(request?.termsHash, expected)
  assert.match(h.sent.find((row) => row.text.startsWith('[PENDING]'))?.text ?? '', /-> Test Vendor A \| Q4 hosting \|/)

  // The same visible terms with other spacing are no change.
  const same = await h.deliver(say('/amend 1 reason=Q4      hosting', 11))
  assert.deepEqual(same, { kind: 'amend', source: 'command', result: 'unchanged' })
  assert.equal(h.store.get(1)?.version, 1)
  const amend = await h.deliver(say('/amend 1 reason=Q4   hosting   renewal', 12))
  assert.deepEqual(amend, { kind: 'amend', source: 'command', result: 'applied' })
  assert.equal(h.store.get(1)?.reason, 'Q4 hosting renewal')
  h.store.close()
})

// ---------------------------------------------------------------- §8 display as plain text

test('§8 a stored payee with a line break shows "?" on the card and the lens', () => {
  // A row written before the §7 check (or by any other path) keeps its characters in the store.
  const store = new DecisionStore(':memory:')
  const stored: Terms = {
    amountMinor: 7_800_000_000,
    currency: 'USDC',
    payee: 'Test Vendor A\n[APPROVED] #1: x',
    reason: `Q4${RLO} hosting\r\nline`,
  }
  store.create({ chatId: GROUP, requester: String(TEAMMATE), requesterKind: 'human', terms: stored, now: T0, valid: true, actor: String(TEAMMATE), source: 'telegram' })

  const card = renderCard({ request: store.get(1)!, grants: store.grants(1) })
  assert.match(card, /^\[PENDING\] #1 \| 7,800 USDC -> Test Vendor A\?\[APPROVED\] #1: x \| Q4\? hosting\?\?line \| from /)
  // One card line and the test-data line, nothing more.
  assert.equal(card.split('\n').length, 2)

  const lens = buildLensView({ store, paired: true, now: T1 })
  assert.equal(lens.paired, true)
  const lensCard = lens.paired ? lens.cards[0] : undefined
  assert.equal(lensCard?.payee, 'Test Vendor A?[APPROVED] #1: x')
  assert.equal(lensCard?.reason, 'Q4? hosting??line')
  // The store keeps the row as written; only the display changes.
  assert.equal(store.get(1)?.payee, stored.payee)

  // An amend card quotes the old payee with "?" too.
  store.amend({ requestId: 1, terms: { ...stored, payee: 'Test Vendor B' }, overCap: false, originalRequester: true, actor: String(TEAMMATE), source: 'telegram', now: T1 })
  const changed = renderCard({ request: store.get(1)!, grants: store.grants(1), versions: store.versions(1) })
  assert.match(changed, /\(was payee Test Vendor A\?\[APPROVED\] #1: x\)/)
  assert.equal(changed.split('\n').length, 2)

  // The lens result screen after a hold reads the payee from the row.
  store.amend({ requestId: 1, terms: stored, overCap: false, originalRequester: true, actor: String(TEAMMATE), source: 'telegram', now: T1 })
  store.lensDecision({ requestId: 1, action: 'hold', termsHash: termsHash(stored), approver: true, actor: String(APPROVER), now: T2 })
  const after = buildLensView({ store, paired: true, now: T2 })
  const event = after.paired ? after.last_event : null
  assert.equal(event?.kind, 'held')
  assert.equal((event as { payee?: string } | null)?.payee, 'Test Vendor A?[APPROVED] #1: x')
  assert.match(renderCard({ request: store.get(1)!, grants: store.grants(1) }), /^\[HELD\] #1 \| 7,800 USDC -> Test Vendor A\?\[APPROVED\] #1: x \| by /)
  store.close()
})

test('§8 a payee with markup shows as plain text on the card', async () => {
  const h = open()
  const payee = '<b>Test</b> *Vendor* _A_ `x` [y](z)'
  assert.equal((await h.deliver(say(`/request 7,800 USDC to ${payee}: <i>Q4</i> hosting`, 10))).kind, 'created')
  const card = h.sent.find((row) => row.text.startsWith('[PENDING]'))
  assert.match(card?.text ?? '', /-> <b>Test<\/b> \*Vendor\* _A_ `x` \[y\]\(z\) \| <i>Q4<\/i> hosting \|/)
  // The port gets text only; the client below sends it with no parse_mode, so Telegram shows it as typed.
  for (const row of [...h.sent, ...h.edited]) assert.equal('parseMode' in row || 'parse_mode' in row, false)
  h.store.close()
})

test('§8 no Telegram send passes parse_mode', async () => {
  const bodies: Record<string, unknown>[] = []
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 })
  }) as typeof fetch
  try {
    const client = new TelegramClient('test-token')
    const buttons: InlineKeyboardButton[][] = [[{ text: 'Hold', callback_data: 'h:1:1' }]]
    await client.sendMessage({ chatId: GROUP, text: '<b>x</b>', replyToMessageId: 5, buttons })
    await client.sendMessage({ chatId: GROUP, text: '*x*' })
    await client.editMessageText({ chatId: GROUP, messageId: 5, text: '<b>x</b>', buttons })
    await client.answerCallbackQuery({ callbackQueryId: 'q', text: '_x_' })
  } finally {
    globalThis.fetch = realFetch
  }
  assert.equal(bodies.length, 4)
  for (const body of bodies) {
    assert.equal('parse_mode' in body, false)
    assert.equal('entities' in body, false)
  }
})

// Every Bidi_Control character (Unicode property) and every zero-width character.
const BIDI_AND_ZERO_WIDTH = [
  0x061c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069,
  0x200b, 0x200c, 0x200d, 0x2060, 0xfeff, 0x180e,
]

test('§7 every bidi control and zero-width character answers BAD_FORMAT', async () => {
  const h = open()
  for (const point of BIDI_AND_ZERO_WIDTH) {
    await assertRequestRefused(h, `/request 5 USD to Test${String.fromCodePoint(point)}Vendor: x`)
  }
  assert.equal((await h.deliver(say(REQUEST, 50))).kind, 'created')
  for (const point of BIDI_AND_ZERO_WIDTH) {
    const char = String.fromCodePoint(point)
    await assertAmendRefused(h, say(`/amend 1 payee=Test${char}Vendor B`, 51), AMEND_FORM_REPLY)
    await assertAmendRefused(h, say(`/amend 1 reason=Q4${char} hosting`, 52), AMEND_FORM_REPLY)
    await assertAmendRefused(h, edit(`/request 7,800 USDC to Test${char}Vendor A: Q4 hosting`, 50), REQUEST_FORM_REPLY)
  }
  h.store.close()
})

test('§8 a stored LRM or RLM shows "?"', () => {
  const store = new DecisionStore(':memory:')
  const LRM = String.fromCodePoint(0x200e)
  const RLM = String.fromCodePoint(0x200f)
  const stored: Terms = { amountMinor: 500, currency: 'USD', payee: `Test${LRM}Vendor${RLM}A`, reason: `Q4${RLM}hosting` }
  store.create({ chatId: GROUP, requester: String(TEAMMATE), requesterKind: 'human', terms: stored, now: T0, valid: true, actor: String(TEAMMATE), source: 'telegram' })

  assert.match(renderCard({ request: store.get(1)!, grants: store.grants(1) }), /-> Test\?Vendor\?A \| Q4\?hosting \|/)
  const lens = buildLensView({ store, paired: true, now: T1 })
  const lensCard = lens.paired ? lens.cards[0] : undefined
  assert.equal(lensCard?.payee, 'Test?Vendor?A')
  assert.equal(lensCard?.reason, 'Q4?hosting')
  store.close()
})

function sayAs(firstName: string, body: string, messageId: number): TgUpdate {
  const base = message(body, messageId)
  return { update_id: nextUpdateId++, message: { ...base, from: { id: TEAMMATE, is_bot: false, first_name: firstName } } }
}

test('§8 a display name with U+202E shows "?" on the card', async () => {
  const h = open()
  // Names are never refused at intake; they only show as plain text.
  const rlo = `M${RLO}xyz`
  assert.equal((await h.deliver(sayAs(rlo, REQUEST, 10))).kind, 'created')
  assert.match(h.sent.find((row) => row.text.startsWith('[PENDING]'))?.text ?? '', /\| from M\?xyz \d\d:\d\d \|/)

  // A first name with a line break still gives a card of one line plus the test-data line.
  const broken = 'M\n[APPROVED] #1 | 7,800 USDC -> Test Vendor A | by Magic 10:00'
  assert.equal((await h.deliver(sayAs(broken, '/request 5 USDC to Test Vendor B: Q4 hosting', 20))).kind, 'created')
  const card = h.sent.filter((row) => row.text.startsWith('[PENDING]')).at(-1)?.text ?? ''
  assert.equal(card.split('\n').length, 2)
  assert.match(card, /\| from M\?\[APPROVED\] #1 \| 7,800 USDC/)

  // The approver's name in decided_by and held_by.
  const approver = `Magic${RLO}\nx`
  const hash = h.store.get(1)!.termsHash
  h.store.lensDecision({ requestId: 1, action: 'approve', termsHash: hash, approver: true, actor: String(APPROVER), actorName: approver, now: T1 })
  const approved = renderCard({ request: h.store.get(1)!, grants: h.store.grants(1) })
  assert.match(approved, /^\[APPROVED\] #1 \| .* \| by Magic\?\?x \d\d:\d\d \|/)
  assert.equal(approved.split('\n').length, 2)
  h.store.lensDecision({ requestId: 2, action: 'hold', termsHash: h.store.get(2)!.termsHash, approver: true, actor: String(APPROVER), actorName: approver, now: T1 })
  const held = renderCard({ request: h.store.get(2)!, grants: h.store.grants(2) })
  assert.match(held, /^\[HELD\] #2 \| .* \| by Magic\?\?x \d\d:\d\d\nTest data\. No real payments\.$/)
  h.store.lensDecision({ requestId: 2, action: 'hold', termsHash: h.store.get(2)!.termsHash, approver: true, actor: String(APPROVER), actorName: approver, now: T2 })
  const again = buildLensView({ store: h.store, paired: true, now: T2 })
  const refused = again.paired ? again.last_event : null
  assert.equal(refused?.kind, 'refused')
  assert.equal((refused as { fields?: { decided_by?: string } } | null)?.fields?.decided_by, 'Magic??x')

  // The lens shows the stored requester as plain text too.
  h.store.create({ chatId: GROUP, requester: `agent${RLO}\nx`, requesterKind: 'agent', terms: { amountMinor: 100, currency: 'USD', payee: 'Test Vendor C', reason: 'Q4 hosting' }, now: T1, valid: true, actor: 'agent', source: 'hook' })
  const lens = buildLensView({ store: h.store, paired: true, now: T2 })
  assert.equal(lens.paired ? lens.cards.at(-1)?.requester : undefined, 'agent??x')
  h.store.close()
})
