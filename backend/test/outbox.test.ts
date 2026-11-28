import { afterEach, beforeEach, mock, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Outbox, type OutboxRefusalLine, type OutboxTelegram } from '../src/outbox.ts'
import { DecisionStore } from '../src/store.ts'
import { TelegramApiError, TelegramClient } from '../src/telegram.ts'
import type { Terms } from '../src/terms.ts'

const GROUP = -100
const T0 = new Date('2026-11-27T10:00:00.000Z')
const T1 = new Date(T0.getTime() + 1_000)
const T2 = new Date(T0.getTime() + 2_000)

const USDC = (amountMinor: number, payee = 'Test Vendor A', reason = 'Q4 hosting'): Terms => ({
  amountMinor,
  currency: 'USDC',
  payee,
  reason,
})

// The sender measures how long a pass takes with its clock (default `Date.now`). Freeze it so a
// test that passes `now` by hand sees no real milliseconds pass during a send.
beforeEach(() => mock.timers.enable({ apis: ['Date'], now: T0 }))
afterEach(() => mock.timers.reset())

type Sent = { chatId: number; text: string; replyToMessageId?: number }
type Edited = { chatId: number; messageId: number; text: string }

/** A fake Telegram port whose next failure can be queued, so each retry rule is deterministic. */
function fakeTelegram() {
  const sent: Sent[] = []
  const edited: Edited[] = []
  const sendErrors: unknown[] = []
  const editErrors: unknown[] = []
  let sendAttempts = 0
  let editAttempts = 0
  const port: OutboxTelegram = {
    async sendMessage(input) {
      sendAttempts += 1
      const error = sendErrors.shift()
      if (error !== undefined) throw error
      sent.push(input)
      return { messageId: 1000 + sent.length }
    },
    async editMessageText(input) {
      editAttempts += 1
      const error = editErrors.shift()
      if (error !== undefined) throw error
      edited.push(input)
      return {}
    },
  }
  return {
    port,
    sent,
    edited,
    sendErrors,
    editErrors,
    sendAttempts: () => sendAttempts,
    editAttempts: () => editAttempts,
  }
}

function refusalInput(now: Date) {
  return {
    chatId: GROUP,
    requester: '22',
    requesterKind: 'human' as const,
    requestMessageId: 5,
    terms: USDC(24_000_000_000),
    now,
    valid: false,
    refusal: 'OVER_CAP' as const,
    actor: '22',
    source: 'telegram' as const,
  }
}

// ---------------------------------------------------------------- S4-13

test('S4-13 a failed reply send is sent on the next drain', async () => {
  const store = new DecisionStore(':memory:')
  const tg = fakeTelegram()
  tg.sendErrors.push({ status: 0, description: 'network timeout' })
  store.outbox.configure({ telegram: tg.port })

  const { claimed, ids } = store.claimUpdate(
    1,
    [
      { kind: 'telegram_send', chatId: GROUP, text: 'HELD #1 Test Vendor A: not now', replyToMessageId: 5 },
      { kind: 'telegram_edit', chatId: GROUP, messageId: 100, text: '[HELD] #1 Test Vendor A' },
    ],
    T0,
  )
  assert.equal(claimed, true)
  assert.equal(ids.length, 2)

  // The transaction's own drain tried the reply once and failed; the edit still went out.
  await store.outbox.drain(T0)
  assert.equal(tg.sent.length, 0)
  assert.equal(tg.edited.length, 1)
  assert.equal(store.outbox.status(ids[0] ?? 0), 'pending')
  assert.equal(store.outbox.attempts(ids[0] ?? 0), 1)
  assert.equal(store.outbox.status(ids[1] ?? 0), 'done')

  await store.outbox.drain(T1)
  assert.equal(tg.sent.length, 1)
  assert.equal(tg.sent[0]?.text, 'HELD #1 Test Vendor A: not now')
  assert.equal(tg.sent[0]?.replyToMessageId, 5)
  assert.equal(tg.edited.length, 1)
  assert.equal(store.outbox.status(ids[0] ?? 0), 'done')
  store.close()
})

test('S4-13 a hold, its replies and its update claim commit in one transaction', async () => {
  const store = new DecisionStore(':memory:')
  const tg = fakeTelegram()
  store.outbox.configure({ telegram: tg.port })
  const created = store.create({
    chatId: GROUP,
    requester: '22',
    requesterKind: 'human',
    requestMessageId: 5,
    terms: USDC(7_800_000_000),
    now: T0,
    valid: true,
    actor: '22',
    source: 'telegram',
  })
  const id = created.requestId

  const { claimed, result } = store.runUpdate({ updateId: 9, now: T1 }, (enqueue) => {
    const held = store.hold({ requestId: id, approver: true, actor: '11', source: 'telegram', now: T1 })
    if (held.applied) {
      enqueue({ kind: 'telegram_send', chatId: GROUP, text: 'HELD #1 Test Vendor A: not now', replyToMessageId: 5 })
      enqueue({ kind: 'telegram_edit', chatId: GROUP, messageId: 100, text: '[HELD] #1 Test Vendor A' })
    }
    return held
  })
  assert.equal(claimed, true)
  assert.equal(result?.state, 'held')

  await store.outbox.drain(T1)
  assert.equal(tg.sent.length, 1)
  assert.equal(tg.edited.length, 1)

  let ran = false
  const duplicate = store.runUpdate({ updateId: 9, now: T1 }, () => {
    ran = true
    return null
  })
  assert.equal(duplicate.claimed, false)
  assert.equal(ran, false)
  store.close()
})

// ---------------------------------------------------------------- S7-06

test('S7-06 a redelivered update is dropped and its reply goes out once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aoh-outbox-dedupe-'))
  const dbPath = join(dir, 'aoh.db')
  const first = new DecisionStore(dbPath)
  const firstClaim = first.claimUpdate(
    42,
    [{ kind: 'telegram_send', chatId: GROUP, text: 'Refused: bad format.', replyToMessageId: 5 }],
    T0,
  )
  assert.equal(firstClaim.claimed, true)

  const duplicate = first.claimUpdate(
    42,
    [{ kind: 'telegram_send', chatId: GROUP, text: 'Refused: bad format.', replyToMessageId: 5 }],
    T0,
  )
  assert.equal(duplicate.claimed, false)
  assert.deepEqual(duplicate.ids, [])
  first.close()

  const tg = fakeTelegram()
  const reopened = new DecisionStore(dbPath)
  reopened.outbox.configure({ telegram: tg.port })
  assert.equal(reopened.claimUpdate(42, [], T0).claimed, false)
  await reopened.outbox.drain(T0)
  assert.equal(tg.sent.length, 1)
  assert.equal(tg.sent[0]?.text, 'Refused: bad format.')

  await reopened.outbox.drain(T1)
  assert.equal(tg.sent.length, 1)
  reopened.close()
})

// ---------------------------------------------------------------- §9

test('§9 a failed log append is written on the next drain with its refusal id', async () => {
  const lines: OutboxRefusalLine[] = []
  let fail = true
  const store = new DecisionStore(':memory:', {
    outbox: {
      appendLog: (line) => {
        if (fail) throw new Error('disk full')
        lines.push(line)
      },
    },
  })

  const refused = store.create(refusalInput(T0))
  assert.equal(refused.status, 422)
  assert.equal(refused.code, 'OVER_CAP')
  await store.outbox.drain(T0)
  assert.equal(lines.length, 0, 'the first append failed and the item stayed pending')

  fail = false
  await store.outbox.drain(T1)
  assert.equal(lines.length, 1)
  const line = lines[0]
  assert.equal(line?.code, 'OVER_CAP')
  assert.equal(typeof line?.id, 'number')
  const row = store.read((db) => db.prepare('SELECT id FROM refusals ORDER BY id LIMIT 1').get() as { id: number })
  assert.equal(line?.id, Number(row.id))
  store.close()
})

test('§9 a refusal enqueued with a later now is written after the commit', () => {
  const lines: OutboxRefusalLine[] = []
  const store = new DecisionStore(':memory:', { outbox: { appendLog: (line) => lines.push(line) } })
  const later = new Date(T0.getTime() + 5_000)

  store.runUpdate({ updateId: 1, now: T0 }, () => {
    store.recordPairRefusal({ at: later, code: 'PAIR_LOCKED', actor: '22', source: 'pair' })
  })

  assert.equal(lines.length, 1, 'the drain after the commit writes every row the transaction enqueued')
  assert.equal(lines[0]?.code, 'PAIR_LOCKED')
  assert.equal(lines[0]?.at, later.toISOString())
  store.close()
})

// ---------------------------------------------------------------- TC23

test('TC23 stop after commit before drain, restart, line and reply appear once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aoh-outbox-restart-'))
  const dbPath = join(dir, 'aoh.db')
  const logPath = join(dir, 'refusals.log')

  // Committed but never drained: no port and no log path on this handle.
  const first = new DecisionStore(dbPath)
  first.create(refusalInput(T0))
  first.claimUpdate(7, [{ kind: 'telegram_send', chatId: GROUP, text: 'Refused: over the cap.', replyToMessageId: 5 }], T0)
  first.close()

  const tg = fakeTelegram()
  const second = new DecisionStore(dbPath, { refusalsPath: logPath, outbox: { telegram: tg.port } })
  await second.outbox.drain(T0)

  const log = readFileSync(logPath, 'utf8').trim()
  assert.equal(log.split('\n').filter((line) => line.trim() !== '').length, 1)
  const line = JSON.parse(log) as { id: number; code: string }
  assert.equal(line.code, 'OVER_CAP')
  assert.equal(tg.sent.length, 1)
  assert.equal(tg.sent[0]?.text, 'Refused: over the cap.')

  const row = second.read((db) => db.prepare('SELECT id FROM refusals ORDER BY id LIMIT 1').get() as { id: number })
  assert.equal(line.id, Number(row.id))

  await second.outbox.drain(T1)
  assert.equal(readFileSync(logPath, 'utf8').trim().split('\n').filter((text) => text.trim() !== '').length, 1)
  assert.equal(tg.sent.length, 1)
  second.close()
})

test('TC23 429 waits for retry_after', async () => {
  const db = new DatabaseSync(':memory:')
  const tg = fakeTelegram()
  tg.sendErrors.push({ status: 429, description: 'Too Many Requests', retry_after: 5 })
  const outbox = new Outbox(db, { telegram: tg.port })
  const id = outbox.enqueue({ kind: 'telegram_send', chatId: GROUP, text: 'HELD #1', replyToMessageId: 5 }, T0)

  await outbox.drain(T0)
  assert.equal(tg.sendAttempts(), 1)
  assert.equal(tg.sent.length, 0)
  assert.equal(outbox.status(id), 'pending')

  await outbox.drain(new Date(T0.getTime() + 4_000))
  assert.equal(tg.sendAttempts(), 1, 'no retry before retry_after')

  await outbox.drain(new Date(T0.getTime() + 5_000))
  assert.equal(tg.sendAttempts(), 2)
  assert.equal(tg.sent.length, 1)
  assert.equal(outbox.status(id), 'done')
  db.close()
})

test('TC23 a TelegramApiError 429 waits for retry_after', async () => {
  const db = new DatabaseSync(':memory:')
  const tg = fakeTelegram()
  tg.sendErrors.push(
    new TelegramApiError({
      method: 'sendMessage',
      status: 429,
      description: 'Too Many Requests: retry after 30',
      parameters: { retry_after: 30 },
    }),
  )
  const outbox = new Outbox(db, { telegram: tg.port })
  const id = outbox.enqueue({ kind: 'telegram_send', chatId: GROUP, text: 'HELD #1', replyToMessageId: 5 }, T0)

  await outbox.drain(T0)
  assert.equal(tg.sendAttempts(), 1)

  await outbox.drain(new Date(T0.getTime() + 29_000))
  assert.equal(tg.sendAttempts(), 1, 'no retry before retry_after')

  await outbox.drain(new Date(T0.getTime() + 30_000))
  assert.equal(tg.sendAttempts(), 2)
  assert.equal(outbox.status(id), 'done')
  db.close()
})

test('TC23 a permanent 400 marks the item failed and is not retried', async () => {
  const db = new DatabaseSync(':memory:')
  const tg = fakeTelegram()
  tg.editErrors.push({ status: 400, description: 'Bad Request: message to edit not found' })
  const outbox = new Outbox(db, { telegram: tg.port })
  const id = outbox.enqueue({ kind: 'telegram_edit', chatId: GROUP, messageId: 100, text: '[HELD] #1' }, T0)

  await outbox.drain(T0)
  assert.equal(outbox.status(id), 'failed')
  assert.equal(tg.editAttempts(), 1)
  assert.match(outbox.lastError(id) ?? '', /message to edit not found/)

  await outbox.drain(T1)
  assert.equal(tg.editAttempts(), 1)
  assert.equal(outbox.status(id), 'failed')
  db.close()
})

test('TC23 a 403 marks the item failed and is not retried', async () => {
  const db = new DatabaseSync(':memory:')
  const tg = fakeTelegram()
  tg.sendErrors.push({ status: 403, description: 'Forbidden: bot was blocked by the user' })
  const outbox = new Outbox(db, { telegram: tg.port })
  const id = outbox.enqueue({ kind: 'telegram_send', chatId: GROUP, text: 'HELD #1', replyToMessageId: 5 }, T0)

  await outbox.drain(T0)
  assert.equal(outbox.status(id), 'failed')
  assert.equal(tg.sendAttempts(), 1)

  await outbox.drain(T1)
  assert.equal(tg.sendAttempts(), 1)
  assert.equal(outbox.status(id), 'failed')
  db.close()
})

test('TC23 a timeout is retried and the reply is sent once the send succeeds', async () => {
  const db = new DatabaseSync(':memory:')
  const tg = fakeTelegram()
  tg.sendErrors.push(new Error('socket hang up'))
  const outbox = new Outbox(db, { telegram: tg.port })
  const id = outbox.enqueue({ kind: 'telegram_send', chatId: GROUP, text: 'HELD #1', replyToMessageId: 5 }, T0)

  await outbox.drain(T0)
  assert.equal(tg.sendAttempts(), 1)
  assert.equal(tg.sent.length, 0)
  assert.equal(outbox.status(id), 'pending')
  assert.equal(outbox.attempts(id), 1)

  await outbox.drain(T0)
  assert.equal(tg.sendAttempts(), 1, 'no retry before the backoff')

  await outbox.drain(T1)
  assert.equal(tg.sendAttempts(), 2)
  assert.equal(tg.sent.length, 1)
  assert.equal(tg.sent[0]?.text, 'HELD #1')
  assert.equal(outbox.status(id), 'done')
  db.close()
})

test('TC23 a hung send times out and later items still go out', async () => {
  // The default 45 s send timeout, on fake timers.
  mock.timers.reset()
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 })
  const drainAfterTimeout = async (now?: Date): Promise<void> => {
    const pass = outbox.drain(now)
    await settle()
    mock.timers.tick(45_000)
    await pass
  }
  const db = new DatabaseSync(':memory:')
  const sent: string[] = []
  let hang = true
  const port: OutboxTelegram = {
    async sendMessage(input) {
      if (input.text === 'first' && hang) return new Promise(() => {})
      sent.push(input.text)
      return { messageId: sent.length }
    },
    async editMessageText() {
      return {}
    },
  }
  const outbox = new Outbox(db, { telegram: port })
  const first = outbox.enqueue({ kind: 'telegram_send', chatId: GROUP, text: 'first' }, T0)
  outbox.enqueue({ kind: 'telegram_send', chatId: GROUP, text: 'second' }, T0)

  await drainAfterTimeout(T0)
  assert.deepEqual(sent, ['second'])
  assert.equal(outbox.status(first), 'pending')
  assert.equal(outbox.attempts(first), 1, 'a timeout is an unknown result')
  assert.match(outbox.lastError(first) ?? '', /timed out/)

  outbox.enqueue({ kind: 'telegram_send', chatId: GROUP, text: 'third' }, T0)
  await outbox.drain(T0)
  assert.deepEqual(sent, ['second', 'third'], 'a later drain is not blocked')

  hang = false
  mock.timers.tick(1_000)
  await outbox.drain()
  assert.deepEqual(sent, ['second', 'third', 'first'])
  assert.equal(outbox.status(first), 'done')
  db.close()
})

test('TC23 ten unknown results mark the item failed', async () => {
  const db = new DatabaseSync(':memory:')
  const tg = fakeTelegram()
  for (let tryNumber = 0; tryNumber < 10; tryNumber += 1) {
    tg.sendErrors.push({ status: 500, description: 'Internal Server Error' })
  }
  const outbox = new Outbox(db, { telegram: tg.port })
  const id = outbox.enqueue({ kind: 'telegram_send', chatId: GROUP, text: 'HELD #1', replyToMessageId: 5 }, T0)

  let now = T0
  for (let tryNumber = 1; tryNumber <= 10; tryNumber += 1) {
    await outbox.drain(now)
    now = new Date(now.getTime() + 61_000)
  }

  assert.equal(tg.sendAttempts(), 10)
  assert.equal(tg.sent.length, 0)
  assert.equal(outbox.status(id), 'failed')
  assert.equal(outbox.attempts(id), 10)
  assert.match(outbox.lastError(id) ?? '', /Internal Server Error/)

  await outbox.drain(now)
  assert.equal(tg.sendAttempts(), 10, 'a failed item is never retried')
  assert.equal(outbox.status(id), 'failed')
  db.close()
})

test('TC23 a 429 does not use an unknown-result try', async () => {
  const db = new DatabaseSync(':memory:')
  const tg = fakeTelegram()
  for (let tryNumber = 0; tryNumber < 9; tryNumber += 1) {
    tg.sendErrors.push({ status: 429, description: 'Too Many Requests', retry_after: 1 })
  }
  tg.sendErrors.push({ status: 500, description: 'Internal Server Error' })
  const outbox = new Outbox(db, { telegram: tg.port })
  const id = outbox.enqueue({ kind: 'telegram_send', chatId: GROUP, text: 'HELD #1', replyToMessageId: 5 }, T0)

  let now = T0
  for (let tryNumber = 1; tryNumber <= 10; tryNumber += 1) {
    await outbox.drain(now)
    now = new Date(now.getTime() + 61_000)
  }

  assert.equal(tg.sendAttempts(), 10)
  assert.equal(outbox.status(id), 'pending', 'one unknown result is retried, not the end of the item')

  await outbox.drain(now)
  assert.equal(tg.sent.length, 1)
  assert.equal(outbox.status(id), 'done')
  db.close()
})

test('TC23 message is not modified counts as done', async () => {
  const db = new DatabaseSync(':memory:')
  const tg = fakeTelegram()
  tg.editErrors.push({ status: 400, description: 'Bad Request: message is not modified' })
  const outbox = new Outbox(db, { telegram: tg.port })
  const id = outbox.enqueue({ kind: 'telegram_edit', chatId: GROUP, messageId: 100, text: '[HELD] #1' }, T0)

  await outbox.drain(T0)
  assert.equal(outbox.status(id), 'done')
  assert.equal(tg.editAttempts(), 1)
  assert.equal(tg.edited.length, 0)

  await outbox.drain(T2)
  assert.equal(tg.editAttempts(), 1)
  assert.equal(outbox.status(id), 'done')
  db.close()
})

test('TC23 429 waits for retry_after counted from the answer', async () => {
  // The 429 answers 5 s after the request, with retry_after 3: the retry is due 3 s after the answer.
  let clock = T0.getTime()
  const starts: number[] = []
  const port: OutboxTelegram = {
    async sendMessage() {
      starts.push(clock - T0.getTime())
      clock += 5_000
      if (starts.length === 1) throw { status: 429, description: 'Too Many Requests: retry after 3', retry_after: 3 }
      return { messageId: 7 }
    },
    async editMessageText() {
      return {}
    },
  }
  const db = new DatabaseSync(':memory:')
  const outbox = new Outbox(db, { telegram: port, clock: () => clock })
  const id = outbox.enqueue({ kind: 'telegram_send', chatId: GROUP, text: 'HELD #1', replyToMessageId: 5 }, T0)

  await outbox.drain()
  assert.equal(clock - T0.getTime(), 5_000, 'the 429 answer came at 5 s')
  assert.equal(outbox.status(id), 'pending')

  clock = T0.getTime() + 7_999
  await outbox.drain()
  assert.deepEqual(starts, [0], 'no retry until 3 s after the 429 answer')

  clock = T0.getTime() + 8_000
  await outbox.drain()
  assert.deepEqual(starts, [0, 8_000])
  assert.equal(outbox.status(id), 'done')
  db.close()
})

test('TC23 each unknown-result wait counts from the failure', async () => {
  // Each try hangs until the 45 s send timeout. The sender polls every second.
  let clock = T0.getTime()
  const starts: number[] = []
  const failures: number[] = []
  const port: OutboxTelegram = {
    async sendMessage() {
      starts.push(clock)
      clock += 45_000
      failures.push(clock)
      throw new Error('telegram send timed out after 45000 ms')
    },
    async editMessageText() {
      return {}
    },
  }
  const db = new DatabaseSync(':memory:')
  const outbox = new Outbox(db, { telegram: port, clock: () => clock })
  const id = outbox.enqueue({ kind: 'telegram_send', chatId: GROUP, text: 'HELD #1', replyToMessageId: 5 }, T0)

  const end = T0.getTime() + 20 * 60_000
  while (clock < end && outbox.status(id) === 'pending') {
    await outbox.drain()
    clock += 1_000
  }

  assert.equal(starts.length, 10)
  assert.equal(outbox.status(id), 'failed')
  assert.equal(outbox.attempts(id), 10)
  const waits = starts.slice(1).map((start, index) => (start - (failures[index] ?? 0)) / 1_000)
  assert.deepEqual(waits, [1, 2, 4, 8, 16, 32, 60, 60, 60])
  db.close()
})

/** Let chained promises and fake-timer callbacks settle. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await new Promise<void>((resolve) => setImmediate(resolve))
}

test('TC23 a lagging drain now still waits for retry_after', async () => {
  // Intake passes the Telegram message time as the transaction `now`, which can lag the clock by
  // up to 60 s. That `now` only picks due rows: the 429 wait counts from the clock.
  mock.timers.reset()
  mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: T0 })
  const sends: number[] = []
  const realFetch = globalThis.fetch
  globalThis.fetch = (async () => {
    sends.push((Date.now() - T0.getTime()) / 1_000)
    if (sends.length === 1) {
      return new Response(
        JSON.stringify({
          ok: false,
          error_code: 429,
          description: 'Too Many Requests: retry after 30',
          parameters: { retry_after: 30 },
        }),
        { status: 429 },
      )
    }
    return new Response(JSON.stringify({ ok: true, result: { message_id: 7 } }), { status: 200 })
  }) as typeof fetch
  const client = new TelegramClient('TEST_TOKEN')
  const port: OutboxTelegram = {
    sendMessage: (input) => client.sendMessage(input),
    async editMessageText() {
      return {}
    },
  }
  const store = new DecisionStore(':memory:', { outbox: { telegram: port } })
  const stop = store.outbox.start()
  try {
    await settle()
    const lagging = new Date(T0.getTime() - 60_000)
    store.runUpdate({ updateId: 1, now: lagging, outbox: [{ kind: 'telegram_send', chatId: GROUP, text: 'HELD #1' }] }, () => null)
    await settle()
    for (let second = 1; second <= 40 && sends.length < 2; second += 1) {
      mock.timers.tick(1_000)
      await settle()
    }
    assert.deepEqual(sends, [0, 30], 'the retry goes out 30 s after the 429 answer')
  } finally {
    stop()
    globalThis.fetch = realFetch
    store.close()
  }
})

test('TC23 a send that answers at 15 s is sent once', async () => {
  // The outbox timeout is above the client abort, so a slow send is never retried while it runs.
  mock.timers.reset()
  mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: T0 })
  let calls = 0
  const port: OutboxTelegram = {
    sendMessage() {
      calls += 1
      return new Promise((resolve) => setTimeout(() => resolve({ messageId: 7 }), 15_000))
    },
    async editMessageText() {
      return {}
    },
  }
  const db = new DatabaseSync(':memory:')
  const outbox = new Outbox(db, { telegram: port })
  const id = outbox.enqueue({ kind: 'telegram_send', chatId: GROUP, text: 'HELD #1', replyToMessageId: 5 }, T0)

  const first = outbox.drain()
  for (let second = 1; second <= 60; second += 1) {
    mock.timers.tick(1_000)
    await settle()
    void outbox.drain()
  }
  await first
  await settle()
  assert.equal(calls, 1, 'one send, no retry while it runs')
  assert.equal(outbox.status(id), 'done')
  db.close()
})
