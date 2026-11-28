import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig } from '../src/config.ts'
import { HOOK_PATH, signHook } from '../src/hook.ts'
import { startHttp } from '../src/http.ts'
import { createIntake, type Intake } from '../src/intake.ts'
import { parseParakeetTranscript } from '../src/parakeet.ts'
import { createPairing } from '../src/pairing.ts'
import { WAV_HEADER_BYTES } from '../src/speech.ts'
import { DecisionStore } from '../src/store.ts'
import type { TelegramPort, TgUpdate } from '../src/telegram.ts'
import { termsHash, type Terms } from '../src/terms.ts'

// §12: only an approve from the paired lens creates a grant ("only your glasses can approve").
// Every other write route runs first and the grants table stays empty; then one lens approve adds
// the one grant. A source check backs it: one grants INSERT, reached through the lens decision.
// Made-up test data only.

const SRC = join(import.meta.dirname, '../src')
const CHAT = -100
const APPROVER = 11
const TEAMMATE = 22
const TOKEN = 'c'.repeat(64)
const SECRET = 'test-hook-secret-0123456789abcdef-never-in-a-log'
const AGENT = 'pagelog-stand-in'
const VENDOR_A: Terms = { amountMinor: 7_800_000_000, currency: 'USDC', payee: 'Test Vendor A', reason: 'Q4 hosting' }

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

type Fixture = { base: string; store: DecisionStore; intake: Intake; close(): Promise<void> }

async function open(): Promise<Fixture> {
  const dir = mkdtempSync(join(tmpdir(), 'aoh-grant-origin-'))
  const store = new DecisionStore(join(dir, 'aoh.sqlite'), { refusalsPath: join(dir, 'refusals.log') })
  const config = loadConfig({
    TELEGRAM_BOT_TOKEN: 'test-token',
    TELEGRAM_BOT_USERNAME: 'aoh_test_team_bot',
    TELEGRAM_GROUP_CHAT_ID: String(CHAT),
    TELEGRAM_APPROVER_USER_ID: String(APPROVER),
    TELEGRAM_TEST_TEAMMATE_USER_ID: String(TEAMMATE),
  })
  const now = () => new Date()
  const pairing = createPairing({ store, approver: String(APPROVER), now, generateCode: () => '123456', generateToken: () => TOKEN })
  const intake = createIntake({ config, store, telegram: fakeTelegram(), startedAt: now(), clock: now, pairing })
  pairing.issueCode({ now: now(), approverName: 'Magic' })
  assert.equal(pairing.pair({ code: '123456' }).status, 200)
  const server: Server = startHttp({
    store,
    pairing,
    approvers: [String(APPROVER)],
    ...(intake.cards === undefined ? {} : { cards: intake.cards }),
    port: 0,
    now,
    speech: {
      parakeet: {
        // Every clip reads as the word "approve".
        run: async (wav) => {
          assert.ok(wav.length > WAV_HEADER_BYTES)
          return parseParakeetTranscript({ text: ' Approve.', sentences: [{ text: 'Approve.', confidence: 0.91 }] })
        },
        clock: () => 0,
      },
    },
    hook: {
      secret: SECRET,
      requesters: [AGENT],
      capMinor: { USDC: 10_000_000_000, USD: 100 },
      chatId: () => CHAT,
      ...(intake.cards === undefined ? {} : { cards: intake.cards }),
    },
  })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  return {
    base: `http://127.0.0.1:${address.port}`,
    store,
    intake,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      store.close()
    },
  }
}

let nextUpdateId = 700
let nextMessageId = 70

async function deliver(fixture: Fixture, update: TgUpdate): ReturnType<Intake['handle']> {
  const outcome = await fixture.intake.handle(update)
  await fixture.store.outbox.drain()
  return outcome
}

function message(fromId: number, text: string, chat: 'group' | 'private' = 'group'): TgUpdate {
  return {
    update_id: nextUpdateId++,
    message: {
      message_id: nextMessageId++,
      date: Math.floor(Date.now() / 1000),
      chat: chat === 'group' ? { id: CHAT, type: 'group' } : { id: fromId, type: 'private' },
      from: { id: fromId, is_bot: false, first_name: fromId === APPROVER ? 'Magic' : 'M (test teammate)' },
      text,
    },
  }
}

function button(fixture: Fixture, requestId: number, data: string): TgUpdate {
  const request = fixture.store.get(requestId)
  assert.ok(request !== null && request.cardMessageId !== null)
  return {
    update_id: nextUpdateId++,
    callback_query: {
      id: `cb-${nextUpdateId}`,
      from: { id: APPROVER, is_bot: false, first_name: 'Magic' },
      message: {
        message_id: request.cardMessageId,
        date: Math.floor(Date.now() / 1000),
        chat: { id: CHAT, type: 'group' },
        from: { id: 999, is_bot: true, first_name: 'Approve or hold' },
      },
      data,
    },
  }
}

async function post(fixture: Fixture, path: string, body: unknown, headers: Record<string, string> = {}): Promise<number> {
  const res = await fetch(`${fixture.base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: body instanceof Blob ? body : JSON.stringify(body),
  })
  await res.arrayBuffer()
  return res.status
}

function grantCount(store: DecisionStore): number {
  return store.read((db) => Number((db.prepare('SELECT count(*) AS n FROM grants').get() as { n: number }).n))
}

test('no route except the lens approve creates a grant', async () => {
  const fixture = await open()
  try {
    const { store } = fixture
    const version = (id: number) => store.get(id)?.version ?? 0
    const hash = (id: number) => store.get(id)?.termsHash ?? ''

    // Requester: a /request in the group.
    const created = await deliver(fixture, message(TEAMMATE, '/request 7,800 USDC to Test Vendor A: Q4 hosting'))
    assert.equal(created.kind, 'created')
    const human = created.kind === 'created' ? created.requestId : 0
    assert.equal(hash(human), termsHash(VENDOR_A))

    // Agent hook: a signed request.
    const raw = JSON.stringify({ request_key: 'run-1', requester: AGENT, amount: '0.10', currency: 'USD', payee: 'Pagelog', reason: 'Raise my cap' })
    const timestamp = String(Math.floor(Date.now() / 1000))
    const hooked = await fetch(`${fixture.base}${HOOK_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-aoh-timestamp': timestamp, 'x-aoh-signature': signHook({ secret: SECRET, timestamp, body: raw }) },
      body: raw,
    })
    const agent = Number(((await hooked.json()) as { request_id: number }).request_id)
    assert.equal(store.get(agent)?.state, 'pending')

    // Telegram buttons: Why, Hold, and a made-up approve button the card never shows.
    await deliver(fixture, button(fixture, agent, `w:${agent}:${version(agent)}`))
    await deliver(fixture, button(fixture, human, `a:${human}:${version(human)}`))
    await deliver(fixture, button(fixture, human, `h:${human}:${version(human)}`))
    assert.equal(store.get(human)?.state, 'held')
    // Amend: the requester changes the held request, which reopens it.
    await deliver(fixture, message(TEAMMATE, `/amend ${human} 8,100`))
    assert.equal(store.get(human)?.state, 'pending')
    // Approve words in Telegram decide nothing.
    await deliver(fixture, message(APPROVER, 'approve'))
    await deliver(fixture, message(APPROVER, `/approve ${human}`))
    // A second pairing is refused.
    await deliver(fixture, message(APPROVER, '/pair', 'private'))
    assert.equal(await post(fixture, '/api/pair', { code: '123456' }), 403)

    // Lens: why and cancel on the agent request, voice "approve" (voice is hold-only).
    const device = { 'x-device-token': TOKEN }
    for (const action of ['why', 'cancel']) {
      await post(fixture, `/api/requests/${agent}/decision`, { action, terms_hash: hash(agent) }, device)
    }
    const clip = new Blob([new Uint8Array(3_200)])
    const voice = await post(fixture, `/api/voice?request_id=${human}&terms_hash=${hash(human)}`, clip, { ...device, 'content-type': 'application/octet-stream' })
    assert.equal(voice, 200)
    assert.equal(store.get(human)?.state, 'pending')

    // The spender: grant poll and consume with no grant.
    await fetch(`${fixture.base}/api/requests/${human}/grant?terms_hash=${hash(human)}`).then((res) => res.arrayBuffer())
    await post(fixture, `/api/requests/${human}/consume`, { grant_id: 'd'.repeat(32), terms_hash: hash(human), receipt_ref: 'receipt-1' })

    assert.equal(grantCount(store), 0, 'no grant before a lens approve')

    // The lens approve: the one route that creates a grant.
    assert.equal(await post(fixture, `/api/requests/${human}/decision`, { action: 'approve', terms_hash: hash(human) }, device), 200)
    assert.equal(grantCount(store), 1)
    assert.equal(store.grants(human).length, 1)
  } finally {
    await fixture.close()
  }
})

test('no route except the lens approve creates a grant: one grants INSERT, reached only through the lens decision', () => {
  const files = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith('.ts'))
  const inserts = files.flatMap((name) => (readFileSync(join(SRC, name), 'utf8').match(/INSERT\s+(OR\s+\w+\s+)?INTO\s+grants\b/gi) ?? []).map(() => name))
  assert.deepEqual(inserts, ['store.ts'])

  // Only the reducer's timer event adds a grant, and the store sends that event from the lens
  // approve alone (its two-step `timer` has no caller outside store.ts, see the TC44 check).
  const store = readFileSync(join(SRC, 'store.ts'), 'utf8')
  assert.equal(store.match(/type: 'timer'/g)?.length, 2)

  // The lens decision callers: the decision route, the voice route (hold only) and the start-up seed
  // of one consumed test payment.
  const callers = files.filter((name) => name !== 'store.ts' && /\.lensDecision\(/.test(readFileSync(join(SRC, name), 'utf8'))).sort()
  assert.deepEqual(callers, ['lensRoutes.ts', 'seedKnownPayee.ts', 'voiceRoute.ts'])
  const voice = readFileSync(join(SRC, 'voiceRoute.ts'), 'utf8')
  assert.match(voice, /action: 'hold',/)
  assert.doesNotMatch(voice, /action: 'approve'/)
})
