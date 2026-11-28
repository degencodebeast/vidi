import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync } from 'node:fs'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { LensPayload, LensResponse } from '../src/contract.ts'
import { loadConfig } from '../src/config.ts'
import { startHttp } from '../src/http.ts'
import { createIntake, type Intake } from '../src/intake.ts'
import { createPairing } from '../src/pairing.ts'
import { DecisionStore } from '../src/store.ts'
import type { TelegramPort, TgUpdate } from '../src/telegram.ts'
import { termsHash, type Terms } from '../src/terms.ts'

// §8 Hold result: every accepted hold by the approver shows its result on the lens, whatever its
// source. The Telegram side runs through the intake with a fake port; the lens side is the real
// long poll route.

const CHAT = -100
const APPROVER = 11
const TEAMMATE = 22
const TOKEN = 'b'.repeat(64)
const VENDOR_A: Terms = { amountMinor: 7_800_000_000, currency: 'USDC', payee: 'Test Vendor A', reason: 'Q4 hosting' }
const HASH_A = termsHash(VENDOR_A)

type Fixture = {
  base: string
  store: DecisionStore
  intake: Intake
  now(): Date
  /** Moves the backend clock (decisions, Telegram dates and lens views) by this many milliseconds. */
  shift(ms: number): void
  close(): Promise<void>
}

function fakeTelegram(): TelegramPort {
  let sent = 0
  return {
    async sendMessage() {
      sent += 1
      return { messageId: 1000 + sent }
    },
    async editMessageText() {},
    async answerCallbackQuery() {},
  }
}

async function open(): Promise<Fixture> {
  const dir = mkdtempSync(join(tmpdir(), 'aoh-hold-result-'))
  let offset = 0
  const now = (): Date => new Date(Date.now() + offset)
  const store = new DecisionStore(join(dir, 'aoh.sqlite'), { refusalsPath: join(dir, 'refusals.log'), outbox: { clock: () => now().getTime() } })
  const config = loadConfig({
    TELEGRAM_BOT_TOKEN: 'test-token',
    TELEGRAM_BOT_USERNAME: 'aoh_test_team_bot',
    TELEGRAM_GROUP_CHAT_ID: String(CHAT),
    TELEGRAM_APPROVER_USER_ID: String(APPROVER),
    TELEGRAM_TEST_TEAMMATE_USER_ID: String(TEAMMATE),
  })
  const intake = createIntake({ config, store, telegram: fakeTelegram(), startedAt: now(), clock: now })
  const pairing = createPairing({ store, approver: String(APPROVER), now, generateCode: () => '123456', generateToken: () => TOKEN })
  pairing.issueCode({ now: now(), approverName: 'Magic' })
  assert.equal(pairing.pair({ code: '123456' }).status, 200)
  const server: Server = startHttp({
    store,
    pairing,
    approvers: [String(APPROVER)],
    ...(intake.cards === undefined ? {} : { cards: intake.cards }),
    port: 0,
    now,
  })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  return {
    base: `http://127.0.0.1:${address.port}`,
    store,
    intake,
    now,
    shift: (ms) => {
      offset += ms
    },
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      store.close()
    },
  }
}

let nextUpdateId = 500
let nextMessageId = 50

/** A `/request` from the teammate; returns the request id once its card is sent. */
async function createRequest(fixture: Fixture): Promise<number> {
  const outcome = await deliver(fixture, groupMessage(fixture, TEAMMATE, '/request 7,800 USDC to Test Vendor A: Q4 hosting'))
  assert.equal(outcome.kind, 'created')
  const id = outcome.kind === 'created' ? outcome.requestId : 0
  assert.equal(typeof fixture.store.get(id)?.cardMessageId, 'number')
  return id
}

async function deliver(fixture: Fixture, update: TgUpdate): ReturnType<Intake['handle']> {
  const outcome = await fixture.intake.handle(update)
  await fixture.store.outbox.drain()
  return outcome
}

/** A group message; `sentMsAgo` dates it in the past, as a Telegram update handled late is. */
function groupMessage(fixture: Fixture, fromId: number, text: string, replyToMessageId?: number, sentMsAgo = 0): TgUpdate {
  const date = Math.floor((fixture.now().getTime() - sentMsAgo) / 1000)
  return {
    update_id: nextUpdateId++,
    message: {
      message_id: nextMessageId++,
      date,
      chat: { id: CHAT, type: 'group' },
      from: { id: fromId, is_bot: false, first_name: fromId === APPROVER ? 'Magic' : 'M (test teammate)' },
      text,
      ...(replyToMessageId === undefined
        ? {}
        : {
            reply_to_message: {
              message_id: replyToMessageId,
              date,
              chat: { id: CHAT, type: 'group' },
              from: { id: 999, is_bot: true, first_name: 'Approve or hold' },
            },
          }),
    },
  }
}

/** A press of the card's Hold button. */
function cardHold(fixture: Fixture, requestId: number, fromId = APPROVER): TgUpdate {
  const request = fixture.store.get(requestId)
  assert.ok(request !== null && request.cardMessageId !== null)
  return {
    update_id: nextUpdateId++,
    callback_query: {
      id: `cb-${nextUpdateId}`,
      from: { id: fromId, is_bot: false, first_name: fromId === APPROVER ? 'Magic' : 'M (test teammate)' },
      message: {
        message_id: request.cardMessageId,
        date: Math.floor(fixture.now().getTime() / 1000),
        chat: { id: CHAT, type: 'group' },
        from: { id: 999, is_bot: true, first_name: 'Approve or hold' },
      },
      data: `h:${requestId}:${request.version}`,
    },
  }
}

async function decide(fixture: Fixture, id: number, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${fixture.base}/api/requests/${id}/decision`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-device-token': TOKEN },
    body: JSON.stringify(body),
  })
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}

async function lens(fixture: Fixture, after?: string): Promise<LensPayload> {
  const res = await fetch(`${fixture.base}/api/lens${after === undefined ? '' : `?after=${after}`}`, { headers: { 'x-device-token': TOKEN } })
  assert.equal(res.status, 200)
  const view = (await res.json()) as LensResponse
  assert.equal(view.paired, true)
  return view as LensPayload
}

test('§8 a card hold sets last_event held', async () => {
  const fixture = await open()
  try {
    const id = await createRequest(fixture)
    const outcome = await deliver(fixture, cardHold(fixture, id))
    assert.equal(fixture.store.get(id)?.state, 'held')
    assert.equal(outcome.kind, 'card')

    const view = await lens(fixture)
    assert.equal(view.last_event?.kind, 'held')
    assert.equal(view.last_event?.kind === 'held' ? view.last_event.request_id : null, id)
    assert.equal(view.last_event?.kind === 'held' ? view.last_event.payee : null, 'Test Vendor A')
    assert.equal(view.last_event?.kind === 'held' ? view.last_event.source : null, 'telegram')
  } finally {
    await fixture.close()
  }
})

test('§8 a card hold during an open long poll returns within 1 s with last_event held', async () => {
  const fixture = await open()
  try {
    const id = await createRequest(fixture)
    const before = await lens(fixture)
    assert.equal(before.last_event, null)

    const started = Date.now()
    const poll = lens(fixture, before.version)
    await new Promise((resolve) => setTimeout(resolve, 100))
    await deliver(fixture, cardHold(fixture, id))
    const view = await poll
    const elapsed = Date.now() - started

    assert.ok(elapsed < 1_000, `the long poll took ${elapsed} ms`)
    assert.notEqual(view.version, before.version)
    assert.equal(view.last_event?.kind, 'held')
  } finally {
    await fixture.close()
  }
})

test('§8 a repeat hold does not set last_event again', async () => {
  const fixture = await open()
  try {
    const id = await createRequest(fixture)
    await deliver(fixture, cardHold(fixture, id))
    // Let the first result screen expire (3 s), so only the repeat could set it again.
    fixture.shift(4_000)
    const cleared = await lens(fixture)
    assert.equal(cleared.last_event, null)

    await deliver(fixture, cardHold(fixture, id))
    await deliver(fixture, groupMessage(fixture, APPROVER, `/hold ${id} again`))

    assert.equal(fixture.store.get(id)?.state, 'held')
    const view = await lens(fixture)
    assert.equal(view.last_event, null)
    assert.equal(view.version, cleared.version)
  } finally {
    await fixture.close()
  }
})

test('§8 a NOT_APPROVER hold does not set last_event', async () => {
  const fixture = await open()
  try {
    const id = await createRequest(fixture)
    const before = await lens(fixture)

    await deliver(fixture, cardHold(fixture, id, TEAMMATE))
    await deliver(fixture, groupMessage(fixture, TEAMMATE, `/hold ${id} not mine to hold`))

    assert.equal(fixture.store.get(id)?.state, 'pending')
    const view = await lens(fixture)
    assert.equal(view.last_event, null)
    assert.equal(view.version, before.version)
  } finally {
    await fixture.close()
  }
})

test('§8 a /hold in the thread sets last_event held', async () => {
  const fixture = await open()
  try {
    const id = await createRequest(fixture)
    await deliver(fixture, groupMessage(fixture, APPROVER, `/hold ${id} out of budget`))

    assert.equal(fixture.store.get(id)?.state, 'held')
    const view = await lens(fixture)
    assert.equal(view.last_event?.kind, 'held')
    assert.equal(view.last_event?.kind === 'held' ? view.last_event.request_id : null, id)
    assert.equal(view.last_event?.kind === 'held' ? view.last_event.source : null, 'telegram')
  } finally {
    await fixture.close()
  }
})

test('§8 a /hold during an open long poll returns within 1 s with last_event held', async () => {
  const fixture = await open()
  try {
    const id = await createRequest(fixture)
    const cardMessageId = fixture.store.get(id)?.cardMessageId ?? undefined
    const before = await lens(fixture)

    const started = Date.now()
    const poll = lens(fixture, before.version)
    await new Promise((resolve) => setTimeout(resolve, 100))
    // The reply form: a /hold that answers the card holds that card.
    await deliver(fixture, groupMessage(fixture, APPROVER, '/hold not now', cardMessageId))
    const view = await poll

    assert.ok(Date.now() - started < 1_000)
    assert.equal(view.last_event?.kind, 'held')
  } finally {
    await fixture.close()
  }
})

test('§8 a card hold after approval sets last_event held_before_spend', async () => {
  const fixture = await open()
  try {
    const id = await createRequest(fixture)
    const approve = await decide(fixture, id, { action: 'approve', terms_hash: HASH_A })
    assert.equal(approve.status, 200)
    fixture.shift(4_000)

    await deliver(fixture, cardHold(fixture, id))

    assert.equal(fixture.store.get(id)?.state, 'held')
    const view = await lens(fixture)
    assert.equal(view.last_event?.kind, 'held_before_spend')
    assert.equal(view.last_event?.kind === 'held_before_spend' ? view.last_event.source : null, 'telegram')
  } finally {
    await fixture.close()
  }
})

test('§8 a /hold after approval sets last_event held_before_spend', async () => {
  const fixture = await open()
  try {
    const id = await createRequest(fixture)
    assert.equal((await decide(fixture, id, { action: 'approve', terms_hash: HASH_A })).status, 200)
    fixture.shift(4_000)

    await deliver(fixture, groupMessage(fixture, APPROVER, `/hold ${id} wrong vendor`))

    const view = await lens(fixture)
    assert.equal(view.last_event?.kind, 'held_before_spend')
  } finally {
    await fixture.close()
  }
})

test('§8 a lens hold stores its source as lens', async () => {
  const fixture = await open()
  try {
    const id = await createRequest(fixture)
    const hold = await decide(fixture, id, { action: 'hold', terms_hash: HASH_A })
    assert.equal(hold.status, 200)

    const view = await lens(fixture)
    assert.equal(view.last_event?.kind, 'held')
    assert.equal(view.last_event?.kind === 'held' ? view.last_event.source : null, 'lens')
  } finally {
    await fixture.close()
  }
})

test('§8 a /hold handled late still shows its result for 3 s from when the backend sets it', async () => {
  const fixture = await open()
  try {
    const id = await createRequest(fixture)
    // The message was sent 5 s before the backend handles it (Telegram dates are whole seconds).
    await deliver(fixture, groupMessage(fixture, APPROVER, `/hold ${id} out of budget`, undefined, 5_000))
    assert.equal(fixture.store.get(id)?.state, 'held')

    assert.equal((await lens(fixture)).last_event?.kind, 'held')
    fixture.shift(2_500)
    assert.equal((await lens(fixture)).last_event?.kind, 'held')
    fixture.shift(1_000)
    assert.equal((await lens(fixture)).last_event, null)
  } finally {
    await fixture.close()
  }
})
