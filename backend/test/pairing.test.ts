import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { RefusalRecord } from '../src/contract.ts'
import { loadConfig } from '../src/config.ts'
import { clock } from '../src/copy.ts'
import { buildLensView } from '../src/lensView.ts'
import { termsHash } from '../src/terms.ts'
import { startHttp } from '../src/http.ts'
import { createIntake } from '../src/intake.ts'
import {
  createPairing,
  handlePairCommand,
  type PairResult,
  type Pairing,
} from '../src/pairing.ts'
import { DecisionStore } from '../src/store.ts'
import type { TelegramPort, TgMessage, TgUpdate } from '../src/telegram.ts'
import { parseRefusalsLog } from '../../scripts/refusal-count.ts'

const GROUP = -100
const APPROVER = 11
const TEAMMATE = 22
const T0 = new Date('2026-11-27T10:00:00.000Z')
const TEN_MINUTES_MS = 10 * 60 * 1000

const config = loadConfig({
  TELEGRAM_BOT_TOKEN: 'test-token',
  TELEGRAM_BOT_USERNAME: 'aoh_test_team_bot',
  TELEGRAM_GROUP_CHAT_ID: String(GROUP),
  TELEGRAM_APPROVER_USER_ID: String(APPROVER),
  TELEGRAM_TEST_TEAMMATE_USER_ID: String(TEAMMATE),
})

type PairingFixture = {
  store: DecisionStore
  pairing: Pairing
  logPath: string
  setNow: (value: Date) => void
}

function openPairing({
  code = '123456',
  token = 'device-token-1',
  codes,
}: {
  code?: string
  token?: string
  /** A fixed sequence of codes for tests that issue more than one `/pair` code. */
  codes?: string[]
} = {}): PairingFixture {
  const dir = mkdtempSync(join(tmpdir(), 'aoh-pairing-'))
  const logPath = join(dir, 'refusals.log')
  const store = new DecisionStore(':memory:', { refusalsPath: logPath })
  let current = new Date(T0)
  const queue = codes === undefined ? null : [...codes]
  const pairing = createPairing({
    store,
    approver: String(APPROVER),
    now: () => current,
    generateCode:
      queue === null
        ? () => code
        : () => {
            const next = queue.shift()
            if (next === undefined) throw new Error('ran out of queued pair codes')
            return next
          },
    generateToken: () => token,
  })
  return {
    store,
    pairing,
    logPath,
    setNow: (value) => {
      current = value
    },
  }
}

function fakeTelegram() {
  const sent: { chatId: number; text: string; replyToMessageId?: number }[] = []
  const port: TelegramPort = {
    async sendMessage(input) {
      sent.push(input)
      return { messageId: 1000 + sent.length }
    },
    async editMessageText() {},
    async answerCallbackQuery() {},
  }
  return { port, sent }
}

function privateMessage(text: string, fromId = APPROVER, messageId = 5): TgMessage {
  return {
    message_id: messageId,
    date: T0.getTime() / 1000,
    chat: { id: fromId, type: 'private' },
    from: { id: fromId, is_bot: false, first_name: 'Magic' },
    text,
  }
}

function groupMessage(text: string, fromId = APPROVER, messageId = 6): TgMessage {
  return { ...privateMessage(text, fromId, messageId), chat: { id: GROUP, type: 'group' } }
}

function logRecords(path: string): RefusalRecord[] {
  if (!existsSync(path)) return []
  return parseRefusalsLog(readFileSync(path, 'utf8'))
}

function assertRefused(result: PairResult, status: 401 | 403, code: 'BAD_PAIR_CODE' | 'PAIR_LOCKED'): void {
  if (result.status === 200) assert.fail(`expected ${code}, got a device token`)
  assert.equal(result.status, status)
  assert.equal(result.code, code)
}

async function withServer(pairing: Pairing, run: (base: string) => Promise<void>): Promise<void> {
  const store = new DecisionStore(':memory:')
  const server = startHttp({ store, pairing, approvers: [String(APPROVER)], port: 0 })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  try {
    await run(`http://127.0.0.1:${address.port}`)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    store.close()
  }
}

/** A raw POST so an oversize body is sent in full; `fetch` may reset before the server answers. */
function rawPairPost(base: string, body: string): Promise<{ status: number | string; body: string }> {
  const url = new URL(`${base}/api/pair`)
  return new Promise((resolve) => {
    const req = request(
      {
        host: url.hostname,
        port: url.port,
        path: url.pathname,
        method: 'POST',
        agent: false,
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          connection: 'close',
        },
      },
      (res) => {
        let data = ''
        res.setEncoding('utf8')
        res.on('data', (chunk: string) => {
          data += chunk
        })
        res.on('end', () => resolve({ status: res.statusCode ?? 'none', body: data }))
      },
    )
    req.on('error', (error) =>
      resolve({ status: `error ${(error as NodeJS.ErrnoException).code}`, body: '' }),
    )
    req.end(body)
  })
}

// ---------------------------------------------------------------- §8 pairing

test('§8 pairing: /pair in a private chat gives a six-digit code with a ten-minute life through the bot port', async () => {
  const { pairing, logPath } = openPairing()
  const tg = fakeTelegram()

  const outcome = await handlePairCommand({
    message: privateMessage('/pair'),
    config,
    telegram: tg.port,
    pairing,
    now: T0,
  })

  assert.equal(outcome.kind, 'code')
  if (outcome.kind !== 'code') return
  assert.match(outcome.code, /^\d{6}$/)
  assert.equal(outcome.code, '123456')
  assert.equal(outcome.expiresAt, new Date(T0.getTime() + TEN_MINUTES_MS).toISOString())
  assert.equal(outcome.messageId, 1001)
  assert.equal(tg.sent.length, 1)
  assert.equal(tg.sent[0]?.chatId, APPROVER)
  assert.match(tg.sent[0]?.text ?? '', /123456/)
  assert.equal(tg.sent[0]?.replyToMessageId, 5)
  assert.deepEqual(logRecords(logPath), [])
})

test('§8 pairing: a valid code pairs the first device, and the same code never pairs a second one', async () => {
  const { pairing, store, logPath } = openPairing()
  const { code } = pairing.issueCode({ now: T0 })

  const first = pairing.pair({ code, now: new Date(T0.getTime() + 1_000) })
  assert.equal(first.status, 200)
  if (first.status !== 200) return
  assert.equal(first.deviceToken, 'device-token-1')
  assert.deepEqual(store.pairedDevice(), {
    deviceToken: 'device-token-1',
    approver: String(APPROVER),
    pairedAt: new Date(T0.getTime() + 1_000).toISOString(),
  })

  const second = pairing.pair({ code, now: new Date(T0.getTime() + 2_000) })
  assertRefused(second, 403, 'PAIR_LOCKED')
  assert.equal(store.pairedDevice()?.deviceToken, 'device-token-1')
  const records = logRecords(logPath)
  assert.equal(records.length, 1)
  assert.equal(records[0]?.at, new Date(T0.getTime() + 2_000).toISOString())
  assert.equal(records[0]?.code, 'PAIR_LOCKED')
  assert.equal(records[0]?.http_status, 403)
  assert.equal(records[0]?.actor, 'unknown')
  assert.equal(records[0]?.source, 'pair')
  store.close()
})

test('§8 pairing: /pair from someone other than the approver is refused and issues no code', async () => {
  const { pairing, logPath } = openPairing()
  const tg = fakeTelegram()

  const outcome = await handlePairCommand({
    message: privateMessage('/pair', TEAMMATE),
    config,
    telegram: tg.port,
    pairing,
    now: T0,
  })

  assert.deepEqual(outcome, { kind: 'refused', code: 'NOT_APPROVER' })
  assert.equal(tg.sent.length, 1)
  assert.match(tg.sent[0]?.text ?? '', /only the approver/i)
  const records = logRecords(logPath)
  assert.equal(records.length, 1)
  assert.equal(records[0]?.code, 'NOT_APPROVER')
  assert.equal(records[0]?.source, 'telegram')
})

test('§8 pairing: /pair in the group chat is ignored, so a code never appears in the group', async () => {
  const { pairing } = openPairing()
  const tg = fakeTelegram()

  const outcome = await handlePairCommand({
    message: groupMessage('/pair'),
    config,
    telegram: tg.port,
    pairing,
    now: T0,
  })

  assert.deepEqual(outcome, { kind: 'ignored', why: 'not a private chat' })
  assert.equal(tg.sent.length, 0)
})

test('§8 pairing: POST /api/pair returns the device token once and then PAIR_LOCKED without a token', async () => {
  const { pairing, store } = openPairing()
  const { code } = pairing.issueCode({ now: T0 })

  await withServer(pairing, async (base) => {
    const first = await fetch(`${base}/api/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code }),
    })
    assert.equal(first.status, 200)
    assert.deepEqual(await first.json(), { device_token: 'device-token-1' })

    const second = await fetch(`${base}/api/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code }),
    })
    assert.equal(second.status, 403)
    assert.deepEqual(await second.json(), { state: 'refused', code: 'PAIR_LOCKED' })
  })
  store.close()
})

// ---------------------------------------------------------------- §9 BAD_PAIR_CODE

test('§9 BAD_PAIR_CODE: a wrong code gets 401 BAD_PAIR_CODE and pairs nothing', () => {
  const { pairing, store, logPath } = openPairing()
  pairing.issueCode({ now: T0 })

  const result = pairing.pair({ code: '000000', now: new Date(T0.getTime() + 1_000) })

  assertRefused(result, 401, 'BAD_PAIR_CODE')
  assert.equal(store.pairedDevice(), null)
  const records = logRecords(logPath)
  assert.equal(records.length, 1)
  assert.equal(records[0]?.at, new Date(T0.getTime() + 1_000).toISOString())
  assert.equal(records[0]?.code, 'BAD_PAIR_CODE')
  assert.equal(records[0]?.http_status, 401)
  assert.equal(records[0]?.actor, 'unknown')
  assert.equal(records[0]?.source, 'pair')
  store.close()
})

test('§9 BAD_PAIR_CODE: an expired code gets 401 BAD_PAIR_CODE and pairs nothing', () => {
  const { pairing, store, logPath } = openPairing()
  const { code } = pairing.issueCode({ now: T0 })

  const result = pairing.pair({ code, now: new Date(T0.getTime() + TEN_MINUTES_MS) })

  assertRefused(result, 401, 'BAD_PAIR_CODE')
  assert.equal(store.pairedDevice(), null)
  assert.equal(logRecords(logPath)[0]?.code, 'BAD_PAIR_CODE')
  store.close()
})

test('§9 BAD_PAIR_CODE: POST /api/pair with a wrong code answers 401 and the refusal body', async () => {
  const { pairing, store } = openPairing()
  pairing.issueCode({ now: T0 })

  await withServer(pairing, async (base) => {
    const response = await fetch(`${base}/api/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: '999999' }),
    })
    assert.equal(response.status, 401)
    assert.deepEqual(await response.json(), { state: 'refused', code: 'BAD_PAIR_CODE' })
  })
  store.close()
})

test('§8 pair code stops after 5 wrong codes', () => {
  const { pairing, store, logPath } = openPairing({ codes: ['111111', '222222'] })
  assert.equal(pairing.issueCode({ now: T0 }).code, '111111')

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const result = pairing.pair({ code: '000000', now: new Date(T0.getTime() + attempt * 1_000) })
    assertRefused(result, 401, 'BAD_PAIR_CODE')
  }
  assert.equal(logRecords(logPath).filter((record) => record.code === 'BAD_PAIR_CODE').length, 5)

  // The sixth try is the right code, but the current code has stopped working.
  const lockedOut = pairing.pair({ code: '111111', now: new Date(T0.getTime() + 6_000) })
  assertRefused(lockedOut, 401, 'BAD_PAIR_CODE')
  assert.equal(store.pairedDevice(), null)

  // A new `/pair` code replaces the old one and pairs the first device.
  assert.equal(pairing.issueCode({ now: new Date(T0.getTime() + 7_000) }).code, '222222')
  const paired = pairing.pair({ code: '222222', now: new Date(T0.getTime() + 8_000) })
  assert.equal(paired.status, 200)
  if (paired.status !== 200) return
  assert.equal(paired.deviceToken, 'device-token-1')

  // Once paired, a wrong try still answers PAIR_LOCKED before any code check.
  const afterPairing = pairing.pair({ code: '000000', now: new Date(T0.getTime() + 9_000) })
  assertRefused(afterPairing, 403, 'PAIR_LOCKED')
  assert.equal(pairing.pairedDevice()?.deviceToken, 'device-token-1')
  store.close()
})

test('§8 pairing: a new /pair code starts its own wrong-code count at zero', () => {
  const { pairing, store } = openPairing({ codes: ['111111', '222222'] })
  assert.equal(pairing.issueCode({ now: T0 }).code, '111111')

  // Four wrong tries leave the first code one try short of the limit.
  for (let attempt = 0; attempt < 4; attempt += 1) {
    assertRefused(pairing.pair({ code: '000000', now: new Date(T0.getTime() + attempt * 1_000) }), 401, 'BAD_PAIR_CODE')
  }

  // A new `/pair` replaces the old code; its own count starts at zero, so four more wrong tries
  // still leave it usable (a shared count of eight would have locked it).
  assert.equal(pairing.issueCode({ now: new Date(T0.getTime() + 5_000) }).code, '222222')
  for (let attempt = 0; attempt < 4; attempt += 1) {
    assertRefused(pairing.pair({ code: '000000', now: new Date(T0.getTime() + 6_000 + attempt * 1_000) }), 401, 'BAD_PAIR_CODE')
  }

  const paired = pairing.pair({ code: '222222', now: new Date(T0.getTime() + 11_000) })
  assert.equal(paired.status, 200)
  if (paired.status !== 200) return
  assert.equal(paired.deviceToken, 'device-token-1')
  store.close()
})

test('§8 pairing: a new /pair code replaces the old one', () => {
  const { pairing, store } = openPairing({ codes: ['111111', '222222'] })
  assert.equal(pairing.issueCode({ now: T0 }).code, '111111')
  assert.equal(pairing.issueCode({ now: new Date(T0.getTime() + 1_000) }).code, '222222')

  const oldCode = pairing.pair({ code: '111111', now: new Date(T0.getTime() + 2_000) })
  assertRefused(oldCode, 401, 'BAD_PAIR_CODE')
  assert.equal(store.pairedDevice(), null)

  const newCode = pairing.pair({ code: '222222', now: new Date(T0.getTime() + 3_000) })
  assert.equal(newCode.status, 200)
  store.close()
})

// ---------------------------------------------------------------- §9 PAIR_LOCKED

test('§9 PAIR_LOCKED: a second device gets 403 PAIR_LOCKED and the first token stays valid', () => {
  const { pairing, store, logPath } = openPairing({ token: 'device-token-2' })
  const { code } = pairing.issueCode({ now: T0 })
  const first = pairing.pair({ code, now: new Date(T0.getTime() + 1_000) })
  assert.equal(first.status, 200)

  const result = pairing.pair({ code: '654321', now: new Date(T0.getTime() + 2_000) })

  assertRefused(result, 403, 'PAIR_LOCKED')
  assert.equal(pairing.isPaired('device-token-2'), true)
  assert.equal(pairing.pairedDevice()?.deviceToken, 'device-token-2')
  const records = logRecords(logPath)
  assert.equal(records.length, 1)
  assert.equal(records[0]?.code, 'PAIR_LOCKED')
  store.close()
})

test('§9 PAIR_LOCKED: /pair after the first success is refused with PAIR_LOCKED', async () => {
  const { pairing, logPath } = openPairing()
  const { code } = pairing.issueCode({ now: T0 })
  assert.equal(pairing.pair({ code, now: new Date(T0.getTime() + 1_000) }).status, 200)
  const tg = fakeTelegram()

  const outcome = await handlePairCommand({
    message: privateMessage('/pair', APPROVER, 7),
    config,
    telegram: tg.port,
    pairing,
    now: new Date(T0.getTime() + 2_000),
  })

  assert.deepEqual(outcome, { kind: 'refused', code: 'PAIR_LOCKED' })
  assert.equal(tg.sent.length, 1)
  assert.match(tg.sent[0]?.text ?? '', /already paired/i)
  assert.equal(logRecords(logPath).at(-1)?.code, 'PAIR_LOCKED')
})

test('§8 PAIR_LOCKED a large body after pairing still gets 403 PAIR_LOCKED', async () => {
  const { pairing, logPath } = openPairing()
  const { code } = pairing.issueCode({ now: T0 })
  assert.equal(pairing.pair({ code, now: new Date(T0.getTime() + 1_000) }).status, 200)
  const before = logRecords(logPath).length

  await withServer(pairing, async (base) => {
    const res = await rawPairPost(base, JSON.stringify({ code, pad: 'x'.repeat(5_000) }))
    assert.equal(res.status, 403)
    assert.deepEqual(JSON.parse(res.body), { state: 'refused', code: 'PAIR_LOCKED' })
  })

  const records = logRecords(logPath)
  assert.equal(records.length, before + 1)
  assert.equal(records.at(-1)?.code, 'PAIR_LOCKED')
  assert.equal(records.at(-1)?.http_status, 403)
})

test('§9 BAD_PAIR_CODE a large body answers 401 and writes its refusals.log line', async () => {
  const { pairing, logPath } = openPairing()
  pairing.issueCode({ now: T0 })

  await withServer(pairing, async (base) => {
    const res = await rawPairPost(base, JSON.stringify({ code: '000000', pad: 'x'.repeat(5_000) }))
    assert.equal(res.status, 401)
    assert.deepEqual(JSON.parse(res.body), { state: 'refused', code: 'BAD_PAIR_CODE' })
  })

  const records = logRecords(logPath)
  assert.equal(records.filter((record) => record.code === 'BAD_PAIR_CODE').length, 1)
  assert.equal(records.at(-1)?.http_status, 401)
})

// ---------------------------------------------------------------- §8 pair_locked (L9)

/** The `last_event` the paired lens reads at `now`, and the payload version. */
function lensEvent(store: DecisionStore, now: Date): { event: unknown; version: string } {
  const view = buildLensView({ store, paired: true, now })
  assert.equal(view.paired, true)
  if (view.paired !== true) throw new Error('unreachable')
  return { event: view.last_event, version: view.version }
}

test('§8 pair_locked: a second POST /api/pair keeps 403 PAIR_LOCKED and sets last_event pair_locked on the paired lens', async () => {
  const { pairing, store, logPath } = openPairing()
  const { code } = pairing.issueCode({ now: T0 })
  assert.equal(pairing.pair({ code, now: new Date(T0.getTime() + 1_000) }).status, 200)
  const at = new Date(T0.getTime() + 2_000)
  const before = lensEvent(store, at)
  assert.equal(before.event, null)

  assertRefused(pairing.pair({ code: '654321', now: at }), 403, 'PAIR_LOCKED')

  const after = lensEvent(store, at)
  assert.deepEqual(after.event, { kind: 'pair_locked', at_display: clock(at.toISOString()) })
  assert.notEqual(after.version, before.version)
  assert.equal(logRecords(logPath).at(-1)?.code, 'PAIR_LOCKED')
  assert.equal(logRecords(logPath).at(-1)?.source, 'pair')
  store.close()
})

test('§8 pair_locked: a later /pair in Telegram sets last_event pair_locked and keeps the one refusal reply', async () => {
  const { pairing, store } = openPairing()
  const { code } = pairing.issueCode({ now: T0 })
  assert.equal(pairing.pair({ code, now: new Date(T0.getTime() + 1_000) }).status, 200)
  const tg = fakeTelegram()
  const at = new Date(T0.getTime() + 2_000)

  const outcome = await handlePairCommand({ message: privateMessage('/pair', APPROVER, 7), config, telegram: tg.port, pairing, now: at })

  assert.deepEqual(outcome, { kind: 'refused', code: 'PAIR_LOCKED' })
  assert.equal(tg.sent.length, 1)
  assert.deepEqual(lensEvent(store, at).event, { kind: 'pair_locked', at_display: clock(at.toISOString()) })
  store.close()
})

test('§8 pair_locked: the lens alert carries no pairing code and no device token', () => {
  const { pairing, store } = openPairing({ code: '424242', token: 'secret-device-token' })
  const { code } = pairing.issueCode({ now: T0 })
  assert.equal(pairing.pair({ code, now: new Date(T0.getTime() + 1_000) }).status, 200)
  const at = new Date(T0.getTime() + 2_000)

  pairing.pair({ code: '424242', now: at })

  const event = lensEvent(store, at).event as Record<string, unknown>
  assert.deepEqual(Object.keys(event).sort(), ['at_display', 'kind'])
  const text = JSON.stringify(event)
  assert.doesNotMatch(text, /424242/)
  assert.doesNotMatch(text, /secret-device-token/)
  store.close()
})

test('§8 pair_locked: the alert clears 3 seconds after it is set', () => {
  const { pairing, store } = openPairing()
  const { code } = pairing.issueCode({ now: T0 })
  assert.equal(pairing.pair({ code, now: new Date(T0.getTime() + 1_000) }).status, 200)
  const first = new Date(T0.getTime() + 60_000)
  pairing.pair({ code: '111111', now: first })
  assert.deepEqual(lensEvent(store, new Date(first.getTime() + 2_999)).event, { kind: 'pair_locked', at_display: clock(first.toISOString()) })
  assert.equal(lensEvent(store, new Date(first.getTime() + 3_000)).event, null)
  store.close()
})

test('§8 pair_locked from a /pair delivered 4 s late still shows for 3 s at server time', async () => {
  const { pairing, store, setNow } = openPairing()
  const { code } = pairing.issueCode({ now: T0 })
  assert.equal(pairing.pair({ code, now: new Date(T0.getTime() + 1_000) }).status, 200)
  const serverNow = new Date(T0.getTime() + 30_000)
  setNow(serverNow)
  const tg = fakeTelegram()
  const intake = createIntake({ config, store, telegram: tg.port, startedAt: T0, pairing, clock: () => serverNow })
  const sentAt = new Date(serverNow.getTime() - 4_000)
  const message = { ...privateMessage('/pair', APPROVER, 9), date: Math.floor(sentAt.getTime() / 1000) }

  await intake.handle({ update_id: 9, message })

  assert.deepEqual(lensEvent(store, serverNow).event, { kind: 'pair_locked', at_display: clock(serverNow.toISOString()) })
  assert.notEqual(lensEvent(store, new Date(serverNow.getTime() + 2_999)).event, null)
  assert.equal(lensEvent(store, new Date(serverNow.getTime() + 3_000)).event, null)
  store.close()
})

const LIVE_TERMS = { amountMinor: 215_000, currency: 'USDC', payee: 'Test Vendor C', reason: 'Booth rental' } as const

/** A paired store with one pending request, ready for a lens decision. */
function pairedWithRequest(): { pairing: Pairing; store: DecisionStore; requestId: number } {
  const { pairing, store } = openPairing()
  const { code } = pairing.issueCode({ now: T0 })
  assert.equal(pairing.pair({ code, now: new Date(T0.getTime() + 1_000) }).status, 200)
  const requestId = store.create({
    chatId: GROUP, requester: 'Test requester', requesterKind: 'human', requestMessageId: 5, terms: { ...LIVE_TERMS },
    now: new Date(T0.getTime() + 2_000), valid: true, actor: String(TEAMMATE), source: 'telegram',
  }).requestId
  return { pairing, store, requestId }
}

/** A live decision result on the lens, then a pair attempt 200 ms later: the result must stay. */
function assertLiveResultStays(action: 'hold' | 'approve', shown: 'held' | 'approved'): void {
  const { pairing, store, requestId } = pairedWithRequest()
  const decidedAt = new Date(T0.getTime() + 30_000)
  store.lensDecision({ requestId, action, termsHash: termsHash({ ...LIVE_TERMS }), approver: true, actor: String(APPROVER), now: decidedAt })
  assert.equal((lensEvent(store, decidedAt).event as { kind: string } | null)?.kind, shown)

  const attemptAt = new Date(decidedAt.getTime() + 200)
  assertRefused(pairing.pair({ code: '000000', now: attemptAt }), 403, 'PAIR_LOCKED')

  assert.equal((lensEvent(store, attemptAt).event as { kind: string } | null)?.kind, shown)
  assert.equal(store.refusals().at(-1)?.code, 'PAIR_LOCKED')
  store.close()
}

test('§8 pair_locked does not replace a live held result', () => assertLiveResultStays('hold', 'held'))

test('§8 pair_locked does not replace a live approved result', () => assertLiveResultStays('approve', 'approved'))

test("§8 pair_locked after a lens approve keeps L3 (TC58: never 'Nothing was approved.' after a real approve)", () => {
  const { pairing, store, requestId } = pairedWithRequest()
  const approvedAt = new Date(T0.getTime() + 30_000)
  store.lensDecision({ requestId, action: 'approve', termsHash: termsHash({ ...LIVE_TERMS }), approver: true, actor: String(APPROVER), now: approvedAt })
  const attemptAt = new Date(approvedAt.getTime() + 500)

  assertRefused(pairing.pair({ code: '000000', now: attemptAt }), 403, 'PAIR_LOCKED')

  const event = lensEvent(store, attemptAt).event as { kind: string; request_id?: number } | null
  assert.equal(event?.kind, 'approved')
  assert.equal(event?.request_id, requestId)
  assert.equal(store.get(requestId)?.state, 'approved')
  store.close()
})

test('§8 pair_locked does not replace a live approve_failed result', () => {
  const { pairing, store, requestId } = pairedWithRequest()
  store.read((db) => db.exec("CREATE TRIGGER fail_grant BEFORE INSERT ON grants BEGIN SELECT RAISE(ABORT, 'test store error'); END"))
  const failedAt = new Date(T0.getTime() + 30_000)
  assert.throws(() =>
    store.lensDecision({ requestId, action: 'approve', termsHash: termsHash({ ...LIVE_TERMS }), approver: true, actor: String(APPROVER), now: failedAt }),
  )
  assert.deepEqual(lensEvent(store, failedAt).event, { kind: 'approve_failed', request_id: requestId })
  const attemptAt = new Date(failedAt.getTime() + 500)

  assertRefused(pairing.pair({ code: '000000', now: attemptAt }), 403, 'PAIR_LOCKED')

  assert.deepEqual(lensEvent(store, attemptAt).event, { kind: 'approve_failed', request_id: requestId })
  store.close()
})

test('§8 pair_locked wrong pair codes every 2.5 s hide a pending card at most 5 s in 30 s', () => {
  const { pairing, store } = pairedWithRequest()
  const start = new Date(T0.getTime() + 30_000)
  const STEP_MS = 100
  let hiddenMs = 0
  for (let t = 0; t < 30_000; t += STEP_MS) {
    const now = new Date(start.getTime() + t)
    if (t % 2_500 === 0) assertRefused(pairing.pair({ code: '000000', now }), 403, 'PAIR_LOCKED')
    const view = buildLensView({ store, paired: true, now })
    if (view.paired !== true) throw new Error('unreachable')
    assert.equal(view.cards.length, 1)
    if (view.last_event?.kind === 'pair_locked') hiddenMs += STEP_MS
  }
  assert.ok(hiddenMs > 0, 'the first attempt shows the alert')
  assert.ok(hiddenMs <= 5_000, `the alert hid the pending card for ${hiddenMs} ms in 30 s`)
  store.close()
})

test('§8 pair_alert_at column is added to an older database file and its pairing row stays', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aoh-pair-alert-'))
  const dbPath = join(dir, 'decisions.db')
  const first = new DecisionStore(dbPath, { refusalsPath: join(dir, 'refusals.log') })
  const firstPairing = createPairing({ store: first, approver: String(APPROVER), generateCode: () => '123456', generateToken: () => 'old-device-token' })
  firstPairing.issueCode({ now: T0 })
  assert.equal(firstPairing.pair({ code: '123456', now: new Date(T0.getTime() + 1_000) }).status, 200)
  first.close()
  // An older file: the pairing table as it was before the alert time was stored.
  const old = new DatabaseSync(dbPath)
  old.exec('ALTER TABLE pairing DROP COLUMN pair_alert_at')
  old.close()

  const store = new DecisionStore(dbPath, { refusalsPath: join(dir, 'refusals.log') })
  const columns = store.read((db) => (db.prepare('PRAGMA table_info(pairing)').all() as { name: string }[]).map((column) => column.name))
  assert.ok(columns.includes('pair_alert_at'))
  assert.equal(store.pairedDevice()?.deviceToken, 'old-device-token')
  const pairing = createPairing({ store, approver: String(APPROVER), generateToken: () => 'second-token' })
  const at = new Date(T0.getTime() + 60_000)
  assertRefused(pairing.pair({ code: '654321', now: at }), 403, 'PAIR_LOCKED')
  assert.deepEqual(lensEvent(store, at).event, { kind: 'pair_locked', at_display: clock(at.toISOString()) })
  assert.equal(store.pairedDevice()?.deviceToken, 'old-device-token')
  store.close()
})

test('§8 pair_locked within 30 s after a lens approve shows no alert (TC58)', () => {
  const { pairing, store, requestId } = pairedWithRequest()
  const approvedAt = new Date(T0.getTime() + 30_000)
  store.lensDecision({ requestId, action: 'approve', termsHash: termsHash({ ...LIVE_TERMS }), approver: true, actor: String(APPROVER), now: approvedAt })
  const before = store.refusals().length

  for (const offset of [3_000, 10_000, 29_000]) {
    const attemptAt = new Date(approvedAt.getTime() + offset)
    assertRefused(pairing.pair({ code: '000000', now: attemptAt }), 403, 'PAIR_LOCKED')
    const event = lensEvent(store, attemptAt).event as { kind: string } | null
    assert.notEqual(event?.kind, 'pair_locked', `an alert shows ${offset} ms after the approve`)
  }
  assert.equal(store.refusals().length, before + 3)

  const later = new Date(approvedAt.getTime() + 31_000)
  assertRefused(pairing.pair({ code: '000000', now: later }), 403, 'PAIR_LOCKED')
  assert.deepEqual(lensEvent(store, later).event, { kind: 'pair_locked', at_display: clock(later.toISOString()) })
  store.close()
})

test('§8 pair_locked after an approve never hides a pending card more than 5 s in 30 s', () => {
  const { pairing, store, requestId } = pairedWithRequest()
  store.create({
    chatId: GROUP, requester: 'Test requester', requesterKind: 'human', requestMessageId: 6, terms: { ...LIVE_TERMS, payee: 'Test Vendor D' },
    now: new Date(T0.getTime() + 2_500), valid: true, actor: String(TEAMMATE), source: 'telegram',
  })
  const approvedAt = new Date(T0.getTime() + 30_000)
  store.lensDecision({ requestId, action: 'approve', termsHash: termsHash({ ...LIVE_TERMS }), approver: true, actor: String(APPROVER), now: approvedAt })
  const STEP_MS = 100
  let hiddenMs = 0
  for (let t = 0; t < 30_000; t += STEP_MS) {
    const now = new Date(approvedAt.getTime() + t)
    if (t % 2_500 === 0) assertRefused(pairing.pair({ code: '000000', now }), 403, 'PAIR_LOCKED')
    const view = buildLensView({ store, paired: true, now })
    if (view.paired !== true) throw new Error('unreachable')
    assert.equal(view.cards.length, 1)
    if (view.last_event !== null) hiddenMs += STEP_MS
  }
  assert.ok(hiddenMs <= 5_000, `the pending card was hidden for ${hiddenMs} ms in 30 s`)
  store.close()
})

test('§8 pair_locked after a backward clock step shows at most 3 s', () => {
  const { pairing, store } = pairedWithRequest()
  const at = new Date(T0.getTime() + 60_000)
  assertRefused(pairing.pair({ code: '000000', now: at }), 403, 'PAIR_LOCKED')
  // The server clock steps back one hour; read the lens every second until it passes the alert again.
  const back = new Date(at.getTime() - 3_600_000)
  let shownMs = 0
  for (let t = 0; t < 3_700_000; t += 1_000) {
    if ((lensEvent(store, new Date(back.getTime() + t)).event as { kind?: string } | null)?.kind === 'pair_locked') shownMs += 1_000
  }
  assert.ok(shownMs <= 3_000, `the alert showed for ${shownMs} ms after the clock step`)
  store.close()
})

test('§8 a /pair code lives ten minutes from server receipt', async () => {
  const { pairing, store, setNow } = openPairing()
  const sentAt = new Date(T0.getTime() + 20_000)
  const serverNow = new Date(sentAt.getTime() + 4_000)
  setNow(serverNow)
  const tg = fakeTelegram()
  const intake = createIntake({ config, store, telegram: tg.port, startedAt: T0, pairing, clock: () => serverNow })
  const message = { ...privateMessage('/pair', APPROVER, 10), date: sentAt.getTime() / 1000 }

  const outcome = await intake.handle({ update_id: 10, message })

  assert.equal(outcome.kind, 'pair_code')
  assert.equal(store.currentPairCode()?.expiresAt, new Date(serverNow.getTime() + TEN_MINUTES_MS).toISOString())
  store.close()
})

test('§8 pair_locked after an approve whose answer was lost shows no L9 (TC58)', () => {
  const { pairing, store, requestId } = pairedWithRequest()
  const approvedAt = new Date(T0.getTime() + 30_000)
  store.lensDecision({ requestId, action: 'approve', termsHash: termsHash({ ...LIVE_TERMS }), approver: true, actor: String(APPROVER), now: approvedAt })
  assert.equal(store.get(requestId)?.state, 'approved')
  assertRefused(pairing.pair({ code: '000000', now: new Date(approvedAt.getTime() + 3_500) }), 403, 'PAIR_LOCKED')

  const view = buildLensView({ store, paired: true, now: new Date(approvedAt.getTime() + 4_000) })
  if (view.paired !== true) throw new Error('unreachable')
  assert.notEqual(view.last_event?.kind, 'pair_locked')
  assert.equal(view.last_decision?.state, 'approved')
  store.close()
})

test('§8 pair_locked repeated attempts show at most one alert per 30 s and the card returns', () => {
  const { pairing, store } = pairedWithRequest()
  const start = new Date(T0.getTime() + 30_000)
  const alerts: string[] = []
  let cardShownWhileAttacked = false
  let refused = 0
  let previous: unknown = null
  for (let t = 0; t < 60_000; t += 500) {
    const now = new Date(start.getTime() + t)
    if (t % 2_500 === 0) {
      assertRefused(pairing.pair({ code: '000000', now }), 403, 'PAIR_LOCKED')
      refused += 1
    }
    const view = buildLensView({ store, paired: true, now })
    if (view.paired !== true) throw new Error('unreachable')
    const event = view.last_event
    if (event?.kind === 'pair_locked' && (previous as { kind?: string } | null)?.kind !== 'pair_locked') alerts.push(now.toISOString())
    if (event === null && view.cards.length === 1 && t < 30_000) cardShownWhileAttacked = true
    previous = event
  }

  assert.deepEqual(alerts, [start.toISOString(), new Date(start.getTime() + 30_000).toISOString()])
  assert.equal(cardShownWhileAttacked, true)
  assert.equal(store.refusals().filter((row) => row.code === 'PAIR_LOCKED').length, refused)
  store.close()
})

test('§8 pair_locked: a wrong code before pairing and a /pair from a non-approver set no lens alert', async () => {
  const { pairing, store } = openPairing()
  pairing.issueCode({ now: T0 })
  const at = new Date(T0.getTime() + 1_000)
  assertRefused(pairing.pair({ code: '000000', now: at }), 401, 'BAD_PAIR_CODE')
  const tg = fakeTelegram()
  await handlePairCommand({ message: privateMessage('/pair', TEAMMATE, 8), config, telegram: tg.port, pairing, now: at })

  assert.equal(lensEvent(store, at).event, null)
  store.close()
})

// ---------------------------------------------------------------- §9 NOT_PAIRED

test('§9 NOT_PAIRED: a missing or unknown device token is not a paired device', () => {
  const { pairing, store } = openPairing()
  assert.equal(pairing.isPaired(undefined), false)
  assert.equal(pairing.isPaired(null), false)
  assert.equal(pairing.isPaired('not-a-token'), false)
  assert.equal(pairing.device(undefined), null)
  assert.equal(pairing.device('not-a-token'), null)

  const { code } = pairing.issueCode({ now: T0 })
  const result = pairing.pair({ code, now: new Date(T0.getTime() + 1_000) })
  assert.equal(result.status, 200)
  if (result.status !== 200) return

  assert.equal(pairing.isPaired('not-a-token'), false)
  assert.equal(pairing.isPaired(result.deviceToken), true)
  assert.equal(pairing.device(result.deviceToken)?.approver, String(APPROVER))
  store.close()
})

// ---------------------------------------------------------------- Intake wiring

test('§8 pairing: the Telegram intake routes a private /pair through the pairing service', async () => {
  const { pairing, store } = openPairing()
  const requests = new DecisionStore(':memory:')
  const tg = fakeTelegram()
  const intake = createIntake({ config, store: requests, telegram: tg.port, startedAt: T0, pairing })
  const update: TgUpdate = { update_id: 1, message: privateMessage('/pair') }

  const outcome = await intake.handle(update)

  assert.equal(outcome.kind, 'pair_code')
  if (outcome.kind !== 'pair_code') return
  assert.equal(outcome.code, '123456')
  assert.equal(outcome.messageId, 1001)
  assert.equal(tg.sent.length, 1)
  assert.deepEqual(await intake.handle(update), { kind: 'ignored', why: 'duplicate update' })
  assert.equal(tg.sent.length, 1)
  requests.close()
  store.close()
})
