import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { request as httpRequest } from 'node:http'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCardService } from '../src/card.ts'
import { loadConfig, warnSpenderSecret } from '../src/config.ts'
import { signHook } from '../src/hook.ts'
import { startHttp } from '../src/http.ts'
import { DecisionStore } from '../src/store.ts'
import { termsHash, type Terms } from '../src/terms.ts'
import { createTransferChecks, TRANSFER_EXPLORER_TX, transferNoteLine, type TransferCheck, type TransferChecks } from '../src/transferNote.ts'

const GROUP = -100
const APPROVER = '11'
const TEAMMATE = '22'
const SPENDER_SECRET = 'test-spender-secret-0123456789abcdef-never-in-a-log'
const HOOK_SECRET = 'test-hook-secret-0123456789abcdef-never-in-a-log'
const NOW = new Date('2026-11-28T10:00:00.000Z')
const NOW_S = String(Math.floor(NOW.getTime() / 1000))
const TERMS: Terms = { amountMinor: 7_800_000, currency: 'USDC', payee: 'Test Vendor A', reason: 'Q4 hosting' }
const HASH = termsHash(TERMS)
const TX = `0x${'ab'.repeat(32)}`
const TX_2 = `0x${'cd'.repeat(32)}`

type Answer = { status: number; body: Record<string, unknown> }
type PostOptions = { secret?: string; timestamp?: string; raw?: string }
type Fixture = {
  store: DecisionStore
  sent: { chatId: number; text: string; replyTo?: number }[]
  refusals: () => Record<string, unknown>[]
  post: (requestId: number | string, body: unknown, options?: PostOptions) => Promise<Answer>
  base: string
  /** A request with a sent card, approved with `grantId`; consumed unless `consume` is false. */
  request: (grantId: string, options?: { consume?: boolean }) => Promise<number>
  /** The chain checks, when the route runs with a check. `post` waits for them before it drains. */
  checks: TransferChecks | undefined
}

async function withRoute(
  t: TestContext,
  run: (fixture: Fixture) => Promise<void>,
  secret: string | null = SPENDER_SECRET,
  options: { check?: TransferCheck } = {},
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'aoh-note-'))
  const refusalsPath = join(dir, 'refusals.log')
  const store = new DecisionStore(':memory:', { refusalsPath })
  const sent: Fixture['sent'] = []
  let nextMessage = 900
  const cards = createCardService({ store, approvers: [11], botUsername: 'aoh_test_bot', clock: () => NOW })
  store.outbox.configure({
    telegram: {
      sendMessage: async ({ chatId, text, replyToMessageId }) => {
        sent.push({ chatId, text, ...(replyToMessageId === undefined ? {} : { replyTo: replyToMessageId }) })
        nextMessage += 1
        return { messageId: nextMessage, date: Math.floor(NOW.getTime() / 1000) }
      },
      editMessageText: async () => true,
    },
    onSent: cards.cardSent,
  })
  const checks = options.check === undefined ? undefined : createTransferChecks({ store, cards, check: options.check, now: () => NOW })
  const server = startHttp({
    store,
    cards,
    port: 0,
    now: () => NOW,
    ...(secret === null ? {} : { spender: { secret } }),
    ...(checks === undefined ? {} : { transferChecks: checks }),
  })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  const base = `http://127.0.0.1:${address.port}`
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    store.close()
  })
  const post: Fixture['post'] = async (requestId, body, options = {}) => {
    const raw = options.raw ?? JSON.stringify(body)
    const timestamp = options.timestamp ?? NOW_S
    const response = await fetch(`${base}/api/requests/${requestId}/transfer-note`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-aoh-timestamp': timestamp,
        'x-aoh-signature': signHook({ secret: options.secret ?? SPENDER_SECRET, timestamp, body: raw }),
      },
      body: raw,
    })
    const answer = { status: response.status, body: (await response.json()) as Record<string, unknown> }
    await checks?.idle()
    await store.outbox.drain()
    return answer
  }
  const refusals = () => {
    let text = ''
    try {
      text = readFileSync(refusalsPath, 'utf8')
    } catch {
      return []
    }
    return text.trim() === '' ? [] : text.trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>)
  }
  let attempt = 0
  const request: Fixture['request'] = async (grantId, { consume = true } = {}) => {
    const requestId = store.runQueued(NOW, (enqueue) => {
      const { requestId: id } = store.create({
        chatId: GROUP,
        requester: TEAMMATE,
        requesterKind: 'human',
        requestMessageId: 5,
        terms: TERMS,
        now: NOW,
        valid: true,
        actor: TEAMMATE,
        source: 'telegram',
      })
      cards.postCard({ requestId: id }, enqueue)
      return id
    })
    await store.outbox.drain()
    attempt += 1
    const attemptId = `attempt-${attempt}`
    store.approve({ requestId, attemptId, termsHash: HASH, version: 1, paired: true, approver: true, actor: APPROVER, source: 'lens', now: NOW })
    assert.equal(store.timer({ requestId, attemptId, grantId, now: NOW }).state, 'approved')
    if (consume) {
      const result = store.consume({ requestId, grantId, termsHash: HASH, receiptRef: `receipt-${attempt}`, now: NOW, actor: 'spender', source: 'consume' })
      assert.equal(result.state, 'consumed')
    }
    await store.outbox.drain()
    sent.length = 0
    return requestId
  }
  await run({ store, sent, refusals, post, base, request, checks })
}

// Real grants are UUIDs (the store's randomUUID); the route takes that form.
const GRANT_A = '3f1c2a7e-9b4d-4e0a-8c6f-1a2b3c4d5e6f'
const GRANT_B = '7a8b9c0d-1e2f-4a3b-9c4d-5e6f7a8b9c0d'

/** The refusal lines a test added, after the `before` count. */
function newLines(f: Fixture, before: number): Record<string, unknown>[] {
  return f.refusals().slice(before)
}

test('transfer note posts one thread line built by the backend', async (t) => {
  await withRoute(t, async (f) => {
    const id = await f.request(GRANT_A)
    const cardId = f.store.get(id)?.cardMessageId
    assert.ok(typeof cardId === 'number')
    const answer = await f.post(id, { grant_id: GRANT_A, tx_hash: TX })
    assert.equal(answer.status, 201)
    assert.deepEqual(answer.body, { state: 'noted', request_id: id, grant_id: GRANT_A })
    assert.equal(f.sent.length, 1)
    const line = `Spender reports a transfer for this approval: tx ${TX.slice(0, 10)} ${TRANSFER_EXPLORER_TX}${TX}. Not checked by GlanceGate.`
    assert.deepEqual(f.sent[0], { chatId: GROUP, text: line, replyTo: cardId })
    assert.equal(transferNoteLine(TX), line)
    assert.equal(TRANSFER_EXPLORER_TX, 'https://explorer.testnet.arc.io/tx/')
    assert.ok(!line.includes('PAID') && !line.includes('USDC'), 'no amount and no paid claim')
    assert.deepEqual(f.refusals(), [])
  })
})

test('transfer note refuses a bad signature', async (t) => {
  await withRoute(t, async (f) => {
    const id = await f.request(GRANT_A)
    for (const options of [{ secret: 'wrong-secret' }, { timestamp: String(Number(NOW_S) - 301) }]) {
      const before = f.refusals().length
      const answer = await f.post(id, { grant_id: GRANT_A, tx_hash: TX }, options)
      assert.equal(answer.status, 401)
      assert.deepEqual(answer.body, { state: 'refused', code: 'BAD_SIGNATURE' })
      const lines = newLines(f, before)
      assert.equal(lines.length, 1)
      assert.equal(lines[0]?.code, 'BAD_SIGNATURE')
      assert.equal(lines[0]?.http_status, 401)
    }
    assert.equal(f.sent.length, 0)
    // A refused call made no note: a correctly signed one still goes through.
    assert.equal((await f.post(id, { grant_id: GRANT_A, tx_hash: TX })).status, 201)
  })
})

test('transfer note signed with the hook secret gets BAD_SIGNATURE', async (t) => {
  await withRoute(t, async (f) => {
    const id = await f.request(GRANT_A)
    const answer = await f.post(id, { grant_id: GRANT_A, tx_hash: TX }, { secret: HOOK_SECRET })
    assert.equal(answer.status, 401)
    assert.deepEqual(answer.body, { state: 'refused', code: 'BAD_SIGNATURE' })
    assert.equal(f.refusals().at(-1)?.code, 'BAD_SIGNATURE')
    assert.equal(f.sent.length, 0)
  })
})

test('transfer note with no spender secret set answers unavailable', async (t) => {
  await withRoute(
    t,
    async (f) => {
      const id = await f.request(GRANT_A)
      const answer = await f.post(id, { grant_id: GRANT_A, tx_hash: TX })
      assert.equal(answer.status, 503)
      assert.equal(f.sent.length, 0)
    },
    null,
  )
})

test('transfer note refuses a bad body with BAD_FORMAT', async (t) => {
  await withRoute(t, async (f) => {
    const id = await f.request(GRANT_A)
    const bodies: { name: string; body?: unknown; raw?: string }[] = [
      { name: 'an extra field', body: { grant_id: GRANT_A, tx_hash: TX, text: 'PAID 1,000,000 USDC' } },
      { name: 'an amount field', body: { grant_id: GRANT_A, tx_hash: TX, amount: '7.8' } },
      { name: 'no tx_hash', body: { grant_id: GRANT_A } },
      { name: 'a short hash', body: { grant_id: GRANT_A, tx_hash: '0xabcdef' } },
      { name: 'a hash with no 0x', body: { grant_id: GRANT_A, tx_hash: 'ab'.repeat(33) } },
      { name: 'a hash with text after it', body: { grant_id: GRANT_A, tx_hash: `${TX} <b>x</b>` } },
      { name: 'an upper-case grant id', body: { grant_id: GRANT_A.toUpperCase(), tx_hash: TX } },
      { name: 'a number hash', body: { grant_id: GRANT_A, tx_hash: 12 } },
      { name: 'not JSON', raw: '{grant_id:' },
      { name: 'an array', body: [GRANT_A, TX] },
    ]
    for (const item of bodies) {
      const before = f.refusals().length
      const answer = await f.post(id, item.body, item.raw === undefined ? {} : { raw: item.raw })
      assert.equal(answer.status, 422, item.name)
      assert.deepEqual(answer.body, { state: 'refused', code: 'BAD_FORMAT' }, item.name)
      const lines = newLines(f, before)
      assert.equal(lines.length, 1, `${item.name}: one refusal line`)
      assert.equal(lines[0]?.code, 'BAD_FORMAT', item.name)
    }
    assert.equal(f.sent.length, 0)
  })
})

test('transfer note over 4 KB is BAD_FORMAT and the socket closes', async (t) => {
  await withRoute(t, async (f) => {
    const id = await f.request(GRANT_A)
    const raw = JSON.stringify({ grant_id: GRANT_A, tx_hash: TX, pad: 'x'.repeat(5_000) })
    const answer = await f.post(id, null, { raw })
    assert.equal(answer.status, 422)
    assert.deepEqual(answer.body, { state: 'refused', code: 'BAD_FORMAT' })
    assert.equal(f.refusals().at(-1)?.code, 'BAD_FORMAT')

    // A client that keeps sending past the limit still reads the refusal, then the socket closes.
    const url = new URL(`${f.base}/api/requests/${id}/transfer-note`)
    const closed = await new Promise<{ status: number | undefined; closed: boolean }>((resolve) => {
      const req = httpRequest({ host: url.hostname, port: url.port, path: url.pathname, method: 'POST', headers: { 'content-type': 'application/json' } })
      let status: number | undefined
      req.on('response', (res) => {
        status = res.statusCode
        res.resume()
        res.on('close', () => resolve({ status, closed: true }))
      })
      req.on('error', () => resolve({ status, closed: true }))
      const timer = setInterval(() => req.write('x'.repeat(1_024)), 20)
      req.on('close', () => clearInterval(timer))
    })
    assert.equal(closed.status, 422)
    assert.equal(closed.closed, true)
    assert.equal(f.sent.length, 0)
  })
})

test('transfer note refuses a grant that is not consumed', async (t) => {
  await withRoute(t, async (f) => {
    const id = await f.request(GRANT_A, { consume: false })
    const before = f.refusals().length
    const answer = await f.post(id, { grant_id: GRANT_A, tx_hash: TX })
    assert.equal(answer.status, 409)
    assert.deepEqual(answer.body, { state: 'refused', code: 'NOTE_NOT_ALLOWED' })
    const lines = newLines(f, before)
    assert.equal(lines.length, 1)
    assert.equal(lines[0]?.code, 'NOTE_NOT_ALLOWED')
    assert.equal(lines[0]?.http_status, 409)
    assert.equal(lines[0]?.request_id, id)
    assert.equal(lines[0]?.actor, 'spender')
    assert.equal(f.sent.length, 0)
    // An unknown grant and an unknown request are refused the same way.
    assert.equal((await f.post(id, { grant_id: 'f'.repeat(32), tx_hash: TX })).body.code, 'NOTE_NOT_ALLOWED')
    assert.equal((await f.post(999, { grant_id: GRANT_A, tx_hash: TX })).body.code, 'NOTE_NOT_ALLOWED')
    assert.equal(f.sent.length, 0)
  })
})

test('transfer note refuses a grant of another request', async (t) => {
  await withRoute(t, async (f) => {
    await f.request(GRANT_A)
    const other = await f.request(GRANT_B)
    const before = f.refusals().length
    const answer = await f.post(other, { grant_id: GRANT_A, tx_hash: TX })
    assert.equal(answer.status, 409)
    assert.equal(answer.body.code, 'NOTE_NOT_ALLOWED')
    assert.equal(newLines(f, before)[0]?.code, 'NOTE_NOT_ALLOWED')
    assert.equal(f.sent.length, 0)
  })
})

test('transfer note refuses a second note for one grant', async (t) => {
  await withRoute(t, async (f) => {
    const id = await f.request(GRANT_A)
    assert.equal((await f.post(id, { grant_id: GRANT_A, tx_hash: TX })).status, 201)
    for (const hash of [TX, TX_2]) {
      const before = f.refusals().length
      const answer = await f.post(id, { grant_id: GRANT_A, tx_hash: hash })
      assert.equal(answer.status, 409)
      assert.equal(answer.body.code, 'NOTE_NOT_ALLOWED')
      assert.equal(newLines(f, before)[0]?.code, 'NOTE_NOT_ALLOWED')
    }
    assert.equal(f.sent.length, 1, 'one note line for the grant, kept for good')
  })
})

test('transfer note refuses a tx hash already used for another grant', async (t) => {
  await withRoute(t, async (f) => {
    const first = await f.request(GRANT_A)
    const second = await f.request(GRANT_B)
    assert.equal((await f.post(first, { grant_id: GRANT_A, tx_hash: TX })).status, 201)
    const before = f.refusals().length
    const answer = await f.post(second, { grant_id: GRANT_B, tx_hash: TX })
    assert.equal(answer.status, 409)
    assert.equal(answer.body.code, 'NOTE_NOT_ALLOWED')
    assert.equal(newLines(f, before)[0]?.code, 'NOTE_NOT_ALLOWED')
    // Upper-case hex is the same hash.
    assert.equal((await f.post(second, { grant_id: GRANT_B, tx_hash: TX.toUpperCase().replace('0X', '0x') })).body.code, 'NOTE_NOT_ALLOWED')
    assert.equal(f.sent.length, 1)
    // The second grant can still get a note with its own hash.
    assert.equal((await f.post(second, { grant_id: GRANT_B, tx_hash: TX_2 })).status, 201)
  })
})

test('transfer note refusals write source note', async (t) => {
  await withRoute(t, async (f) => {
    const id = await f.request(GRANT_A, { consume: false })
    await f.post(id, { grant_id: GRANT_A, tx_hash: TX }, { secret: HOOK_SECRET })
    await f.post(id, { grant_id: GRANT_A, tx_hash: TX, extra: 'x' })
    await f.post(id, { grant_id: GRANT_A, tx_hash: TX })
    const lines = f.refusals()
    assert.deepEqual(
      lines.map((line) => [line.code, line.source, line.actor, line.request_id]),
      [
        ['BAD_SIGNATURE', 'note', 'spender', id],
        ['BAD_FORMAT', 'note', 'spender', id],
        ['NOTE_NOT_ALLOWED', 'note', 'spender', id],
      ],
    )
    const rows = f.store.read((db) => db.prepare("SELECT code, source FROM refusals WHERE source = 'note' ORDER BY id").all())
    assert.equal(rows.length, 3, 'each line has its refusals row')
    // The refusal count reads the new source and code.
    const { parseRefusalsLog, countRefusals } = await import('../../scripts/refusal-count.ts')
    const count = countRefusals(parseRefusalsLog(lines.map((line) => JSON.stringify(line)).join('\n')))
    assert.equal(count.per_code.NOTE_NOT_ALLOWED, 1)
    assert.equal(count.per_code.BAD_SIGNATURE, 1)
  })
})

test('transfer note: a store made before the note source takes note refusals and keeps its rows', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const dir = mkdtempSync(join(tmpdir(), 'aoh-note-upgrade-'))
  const path = join(dir, 'old.sqlite')
  const first = new DecisionStore(path)
  first.close()
  // Put the old CHECK list back, as a database made before TC74 has it, with one old row.
  const db = new DatabaseSync(path)
  db.exec(`DROP TABLE refusals;
    CREATE TABLE refusals (
      id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, code TEXT NOT NULL, http_status INTEGER NOT NULL,
      request_id INTEGER, actor TEXT NOT NULL,
      source TEXT NOT NULL CHECK (source IN ('telegram', 'lens', 'voice', 'hook', 'grant', 'consume', 'pair')),
      terms_hash TEXT, grant_id TEXT);
    CREATE INDEX refusals_code ON refusals (code);
    INSERT INTO refusals (id, at, code, http_status, actor, source) VALUES (7, '2026-11-27T10:00:00.000Z', 'BAD_SIGNATURE', 401, 'unknown', 'hook');`)
  assert.throws(() => db.exec("INSERT INTO refusals (at, code, http_status, actor, source) VALUES ('x', 'BAD_FORMAT', 422, 'spender', 'note')"), /CHECK/)
  db.close()

  const store = new DecisionStore(path)
  store.recordNoteRefusal({ at: NOW, code: 'BAD_FORMAT', requestId: 1 })
  const rows = store.read((handle) => handle.prepare('SELECT id, code, source FROM refusals ORDER BY id').all() as { id: number; code: string; source: string }[])
  assert.deepEqual(rows.map((row) => [row.id, row.code, row.source]), [
    [7, 'BAD_SIGNATURE', 'hook'],
    [8, 'BAD_FORMAT', 'note'],
  ])
  store.close()
  // A second open finds the table current and changes nothing.
  const again = new DecisionStore(path)
  assert.equal(again.read((handle) => (handle.prepare('SELECT count(*) AS n FROM refusals').get() as { n: number }).n), 2)
  again.close()
})

test('arc transfer posts the spender note after a success receipt', async (t) => {
  const { runConsumeArc, runGrant } = await import('../../scripts/spender.ts')
  await withRoute(t, async (f) => {
    const dir = mkdtempSync(join(tmpdir(), 'aoh-note-spender-'))
    const receipts = join(dir, 'receipts.jsonl')
    const text = '7.8 USDC to Test Vendor A: Q4 hosting'
    const run = async (grantId: string, receipt: 'success' | 'reverted', tx: string) => {
      const id = await f.request(grantId, { consume: false })
      assert.equal((await runGrant(id, text, { base: f.base, receipts, maxPolls: 1 })).state, 'granted')
      const stderr: string[] = []
      const result = await runConsumeArc(id, text, { base: f.base, receipts }, {
        env: { GG_ARC_SPENDER_KEY: `0x${'1f'.repeat(32)}`, GG_ARC_PAYEE_ADDRESS: `0x${'11'.repeat(20)}`, AOH_ACTIONS_LOG: join(dir, 'ACTIONS.log') },
        clientFor: () => ({
          chainId: async () => 5042002,
          symbol: async () => 'USDC',
          decimals: async () => 6,
          transfer: async () => tx as `0x${string}`,
          waitForReceipt: async () => receipt,
        }),
        postLine: (line) => {
          stderr.push(line)
        },
        transfersPath: join(dir, 'arc-transfers.jsonl'),
        now: () => NOW,
        note: { secret: SPENDER_SECRET },
      })
      await f.store.outbox.drain()
      return { id, result, stderr }
    }

    const paid = await run(GRANT_A, 'success', TX)
    assert.equal(paid.result.arc.kind, 'paid')
    assert.deepEqual(paid.result.note, { status: 201 })
    const notes = f.sent.filter((item) => item.text.startsWith('Spender reports'))
    assert.deepEqual(notes.map((item) => item.text), [transferNoteLine(TX)], 'the backend line, once')
    assert.equal(notes[0]?.replyTo, f.store.get(paid.id)?.cardMessageId, 'in the card thread')
    assert.equal(paid.stderr.length, 1, 'the operator line stays')
    assert.match(paid.stderr[0] ?? '', /^PAID on Arc Testnet/)

  })
})

test('transfer note: a missing, short or hook-equal spender secret keeps the backend up, answers 503 and warns once', async (t) => {
  const env = {
    TELEGRAM_BOT_TOKEN: '1:x',
    TELEGRAM_BOT_USERNAME: 'aoh_test_bot',
    TELEGRAM_GROUP_CHAT_ID: '-100',
    TELEGRAM_APPROVER_USER_ID: '11',
    TELEGRAM_TEST_TEAMMATE_USER_ID: '22',
    AOH_HOOK_SECRET: HOOK_SECRET,
  }
  const short = 'short-spender-secret'
  const cases: { name: string; value: string | undefined; why: string | null }[] = [
    { name: 'missing', value: undefined, why: 'missing' },
    { name: 'blank', value: '   ', why: 'missing' },
    { name: 'shorter than 32 characters', value: short, why: 'too_short' },
    { name: 'the hook secret', value: HOOK_SECRET, why: 'same_as_hook' },
    { name: 'a sound secret', value: SPENDER_SECRET, why: null },
  ]
  for (const item of cases) {
    // Loading the config never throws over this setting: the backend starts.
    const config = loadConfig(item.value === undefined ? env : { ...env, GG_SPENDER_SECRET: item.value })
    assert.equal(config.spenderSecretProblem, item.why, item.name)
    assert.equal(config.spenderSecret, item.why === null ? SPENDER_SECRET : null, item.name)

    const written: string[] = []
    const stderrWrite = process.stderr.write.bind(process.stderr)
    process.stderr.write = ((chunk: unknown) => (written.push(String(chunk)), true)) as typeof process.stderr.write
    try {
      warnSpenderSecret(config)
    } finally {
      process.stderr.write = stderrWrite
    }
    if (item.why === null) {
      assert.deepEqual(written, [], `${item.name}: no warning`)
    } else {
      assert.equal(written.length, 1, `${item.name}: one warning line`)
      const line = JSON.parse(written[0] ?? '{}') as Record<string, unknown>
      assert.equal(line.level, 'warn')
      assert.equal(line.event, 'note.route_off')
      assert.equal(line.why, item.why)
      for (const secret of [short, HOOK_SECRET]) assert.ok(!(written[0] ?? '').includes(secret), `${item.name}: the warning names no value`)
    }

    // The route follows the config: off (503) for every problem, on for a sound secret.
    await withRoute(
      t,
      async (f) => {
        const id = await f.request(GRANT_A)
        const answer = await f.post(id, { grant_id: GRANT_A, tx_hash: TX }, { secret: item.value?.trim() || 'x' })
        assert.equal(answer.status, item.why === null ? 201 : 503, item.name)
      },
      config.spenderSecret,
    )
  }
})

const START_ENV = {
  TELEGRAM_BOT_TOKEN: '1:x',
  TELEGRAM_BOT_USERNAME: 'aoh_test_bot',
  TELEGRAM_GROUP_CHAT_ID: '-100',
  TELEGRAM_APPROVER_USER_ID: '11',
  TELEGRAM_TEST_TEAMMATE_USER_ID: '22',
  AOH_HOOK_SECRET: HOOK_SECRET,
}

/** Loads the config and writes the start-up warning, as main.ts does; returns the lines written. */
function startWith(value: string): { config: ReturnType<typeof loadConfig>; warnings: string[] } {
  const warnings: string[] = []
  const stderrWrite = process.stderr.write.bind(process.stderr)
  process.stderr.write = ((chunk: unknown) => (warnings.push(String(chunk)), true)) as typeof process.stderr.write
  try {
    const config = loadConfig({ ...START_ENV, GG_SPENDER_SECRET: value })
    warnSpenderSecret(config)
    return { config, warnings }
  } finally {
    process.stderr.write = stderrWrite
  }
}

async function backendStartsWithRouteOff(t: TestContext, value: string, why: string): Promise<void> {
  const { config, warnings } = startWith(value)
  assert.equal(config.spenderSecret, null)
  assert.equal(warnings.length, 1, 'one warning line')
  const line = JSON.parse(warnings[0] ?? '{}') as Record<string, unknown>
  assert.deepEqual([line.level, line.event, line.why, line.setting], ['warn', 'note.route_off', why, 'GG_SPENDER_SECRET'])
  await withRoute(
    t,
    async (f) => {
      // The rest of the backend runs: health answers, and a consume still works.
      assert.equal((await fetch(`${f.base}/api/health`)).status, 200)
      const id = await f.request(GRANT_A)
      assert.equal(f.store.grants(id)[0]?.consumed_at !== null, true)
      const answer = await f.post(id, { grant_id: GRANT_A, tx_hash: TX }, { secret: value })
      assert.equal(answer.status, 503)
      assert.equal(f.sent.length, 0)
    },
    config.spenderSecret,
  )
}

test('transfer note with a short spender secret: backend starts, route 503, one warning', async (t) => {
  await backendStartsWithRouteOff(t, 'short-spender-secret-0123', 'too_short')
})

test('transfer note with spender secret equal to hook secret: backend starts, route 503, one warning', async (t) => {
  await backendStartsWithRouteOff(t, HOOK_SECRET, 'same_as_hook')
})

test('transfer note start-up warning contains no secret value', () => {
  for (const value of ['short-spender-secret-0123', HOOK_SECRET, '   ']) {
    const { warnings } = startWith(value)
    const text = warnings.join('')
    assert.ok(text.length > 0, 'a warning was written')
    for (const secret of ['short-spender-secret-0123', HOOK_SECRET]) {
      assert.ok(!text.includes(secret), 'the warning names no value')
      assert.ok(!text.includes(secret.slice(5, 20)), 'the warning names no part of a value')
    }
  }
})

test('refusals rebuild keeps the id sequence after deleted rows', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const dir = mkdtempSync(join(tmpdir(), 'aoh-note-sequence-'))
  const path = join(dir, 'old.sqlite')
  new DecisionStore(path).close()
  // An old table (no `note` source) that once held ids 1 to 5; ids 4 and 5 were deleted.
  const db = new DatabaseSync(path)
  const current = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'refusals'").get() as { sql: string }).sql
  db.exec('DROP TABLE refusals')
  db.exec(current.replace(", 'note'", ''))
  for (let i = 1; i <= 5; i++) db.prepare("INSERT INTO refusals (at, code, http_status, actor, source) VALUES ('2026-11-27T10:00:00.000Z', 'OVER_CAP', 422, 'a', 'telegram')").run()
  db.exec('DELETE FROM refusals WHERE id > 3')
  assert.equal((db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'refusals'").get() as { seq: number }).seq, 5)
  db.close()

  const store = new DecisionStore(path)
  store.recordNoteRefusal({ at: NOW, code: 'BAD_FORMAT', requestId: 1 })
  const ids = store.read((handle) => (handle.prepare('SELECT id FROM refusals ORDER BY id').all() as { id: number }[]).map((row) => row.id))
  store.close()
  // A deleted id never comes back: the log may already hold a line with id 4 or 5.
  assert.deepEqual(ids, [1, 2, 3, 6])
})

test('transfer note accepts a grant id made by a lens approve', async (t) => {
  await withRoute(t, async (f) => {
    const requestId = f.store.runQueued(NOW, () => {
      const { requestId: id } = f.store.create({
        chatId: GROUP,
        requester: TEAMMATE,
        requesterKind: 'human',
        requestMessageId: 5,
        terms: TERMS,
        now: NOW,
        valid: true,
        actor: TEAMMATE,
        source: 'telegram',
      })
      return id
    })
    // The lens approve makes its own grant id; the test passes none.
    const approved = f.store.lensDecision({ requestId, action: 'approve', termsHash: HASH, approver: true, actor: APPROVER, now: NOW })
    assert.equal(approved.state, 'approved')
    const grantId = f.store.grants(requestId)[0]?.grant_id
    assert.ok(typeof grantId === 'string')
    assert.match(grantId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, 'a UUID')
    const consumed = f.store.consume({ requestId, grantId, termsHash: HASH, receiptRef: 'receipt-lens', now: NOW, actor: 'spender', source: 'consume' })
    assert.equal(consumed.state, 'consumed')
    const before = f.refusals().length
    const answer = await f.post(requestId, { grant_id: grantId, tx_hash: TX })
    assert.equal(answer.status, 201, JSON.stringify(answer.body))
    assert.deepEqual(newLines(f, before), [], 'no false refusal row')
    // The form check stays tight: upper case, other characters or a long id are still BAD_FORMAT.
    for (const bad of [grantId.toUpperCase(), `${grantId}/x`, 'g'.repeat(32), 'a'.repeat(65)]) {
      assert.equal((await f.post(requestId, { grant_id: bad, tx_hash: TX_2 })).status, 422, bad)
    }
  })
})

/** One `spender consume --arc` run against the fixture's backend, with a fake Arc client. */
async function arcRun(
  f: Fixture,
  grantId: string,
  client: { transfer: () => Promise<`0x${string}`>; receipt: () => Promise<'success' | 'reverted'> },
  timeoutMs = 5_000,
) {
  const { runConsumeArc, runGrant } = await import('../../scripts/spender.ts')
  const dir = mkdtempSync(join(tmpdir(), 'aoh-note-arc-'))
  const receipts = join(dir, 'receipts.jsonl')
  const text = '7.8 USDC to Test Vendor A: Q4 hosting'
  const id = await f.request(grantId, { consume: false })
  assert.equal((await runGrant(id, text, { base: f.base, receipts, maxPolls: 1 })).state, 'granted')
  const terminal: string[] = []
  const result = await runConsumeArc(id, text, { base: f.base, receipts }, {
    env: { GG_ARC_SPENDER_KEY: `0x${'1f'.repeat(32)}`, GG_ARC_PAYEE_ADDRESS: `0x${'11'.repeat(20)}`, AOH_ACTIONS_LOG: join(dir, 'ACTIONS.log') },
    clientFor: () => ({
      chainId: async () => 5042002,
      symbol: async () => 'USDC',
      decimals: async () => 6,
      transfer: client.transfer,
      waitForReceipt: client.receipt,
    }),
    postLine: (line) => {
      terminal.push(line)
    },
    transfersPath: join(dir, 'arc-transfers.jsonl'),
    now: () => NOW,
    timeoutMs,
    note: { secret: SPENDER_SECRET },
  })
  await f.store.outbox.drain()
  return { id, result, terminal, notes: f.sent.filter((item) => item.text.startsWith('Spender reports')) }
}

test('arc transfer posts the spender note when the receipt times out or reverts', async (t) => {
  await withRoute(t, async (f) => {
    const reverted = await arcRun(f, GRANT_A, { transfer: async () => TX as `0x${string}`, receipt: async () => 'reverted' })
    assert.equal(reverted.result.arc.kind, 'unknown')
    assert.deepEqual(reverted.result.note, { status: 201 })
    assert.deepEqual(reverted.notes.map((item) => item.text), [transferNoteLine(TX)], 'the normal note, with the link')
    assert.match(reverted.terminal[0] ?? '', /^Transfer result unknown\. Check the explorer\./)

    f.sent.length = 0
    const timedOut = await arcRun(f, GRANT_B, { transfer: async () => TX_2 as `0x${string}`, receipt: () => new Promise(() => {}) }, 30)
    assert.equal(timedOut.result.arc.kind, 'unknown')
    assert.deepEqual(timedOut.result.note, { status: 201 })
    assert.deepEqual(timedOut.notes.map((item) => item.text), [transferNoteLine(TX_2)])
  })
})

test('arc transfer posts no note when the send fails before a hash', async (t) => {
  await withRoute(t, async (f) => {
    const failed = await arcRun(f, GRANT_A, { transfer: async () => Promise.reject(new Error('nonce too low')), receipt: async () => 'success' })
    assert.equal(failed.result.arc.kind, 'unknown')
    assert.equal(failed.result.note, undefined, 'no hash, no note')
    assert.deepEqual(failed.notes, [])
    assert.deepEqual(failed.terminal, ['Transfer result unknown. Check the explorer.'], 'the terminal line only')
  })
})

test('transfer note with a 16-digit request id writes no rounded refusal row', async (t) => {
  await withRoute(t, async (f) => {
    // 9007199254740993 is not a safe integer: Number() would round it to 9007199254740992.
    const id = '9007199254740993'
    const signed = await f.post(id, { grant_id: GRANT_A, tx_hash: TX })
    assert.equal(signed.status, 404)
    assert.deepEqual(signed.body, { state: 'unknown' })
    const unsigned = await f.post(id, { grant_id: GRANT_A, tx_hash: TX }, { secret: 'not-the-spender-secret' })
    assert.equal(unsigned.status, 404)
    assert.deepEqual(unsigned.body, { state: 'unknown' })
    // Like the gate routes: an unknown id is never asked of the store and writes no record.
    assert.deepEqual(f.refusals(), [], 'no refusals.log line')
    assert.equal(f.store.read((db) => (db.prepare('SELECT count(*) AS n FROM refusals').get() as { n: number }).n), 0, 'no refusals row')
    assert.equal(f.sent.length, 0)
  })
})

// The backend's check of the reported transfer on Arc Testnet (§9 TC83). Every test uses a fake
// JSON-RPC answer through the transport's fetch, so no test touches the network.

const SPENDER_ADDRESS = `0x${'51'.repeat(20)}`
const PAYEE_ADDRESS = `0x${'b2'.repeat(20)}`
const OTHER_ADDRESS = `0x${'c3'.repeat(20)}`
const USDC_TOKEN = '0x3600000000000000000000000000000000000000'
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
/** TERMS is 7.8 USDC: 7,800,000 token units at 6 decimals. */
const APPROVED_UNITS = 7_800_000n
const word = (hex: string): string => `0x${hex.replace(/^0x/, '').padStart(64, '0')}`

function transferLog({ token = USDC_TOKEN, from = SPENDER_ADDRESS, to = PAYEE_ADDRESS, value = APPROVED_UNITS } = {}) {
  return {
    address: token,
    topics: [TRANSFER_TOPIC, word(from), word(to)],
    data: word(value.toString(16)),
    blockHash: word('99'),
    blockNumber: '0x10',
    logIndex: '0x0',
    removed: false,
    transactionHash: TX,
    transactionIndex: '0x0',
  }
}

function receiptOf({ status = '0x1', logs = [transferLog()] }: { status?: string; logs?: unknown[] } = {}) {
  return {
    blockHash: word('99'),
    blockNumber: '0x10',
    contractAddress: null,
    cumulativeGasUsed: '0x5208',
    effectiveGasPrice: '0x1',
    from: SPENDER_ADDRESS,
    gasUsed: '0x5208',
    logs,
    logsBloom: `0x${'0'.repeat(512)}`,
    status,
    to: USDC_TOKEN,
    transactionHash: TX,
    transactionIndex: '0x0',
    type: '0x2',
  }
}

type FakeRpc = {
  chainId?: number
  decimals?: number
  /** The receipt answer; null is "no receipt yet". */
  receipt?: unknown
  /** Every call waits for this first. */
  gate?: Promise<void>
  /** Never answers (until the transport aborts). */
  hang?: boolean
  /** The block's time in seconds (default: the consume time, NOW). */
  blockTime?: number
  /** The block answer instead of a block with `blockTime`; null is "no such block". */
  block?: unknown
  /** Only the block read never answers. */
  blockHang?: boolean
  /** The receipt and the block reads each wait this long. */
  slowMs?: number
  calls: string[]
}

function blockOf(seconds: number) {
  return {
    baseFeePerGas: '0x1',
    difficulty: '0x0',
    extraData: '0x',
    gasLimit: '0x1c9c380',
    gasUsed: '0x5208',
    hash: word('99'),
    logsBloom: `0x${'0'.repeat(512)}`,
    miner: OTHER_ADDRESS,
    mixHash: word('0'),
    nonce: '0x0000000000000000',
    number: '0x10',
    parentHash: word('98'),
    receiptsRoot: word('97'),
    sha3Uncles: word('96'),
    size: '0x100',
    stateRoot: word('95'),
    timestamp: `0x${seconds.toString(16)}`,
    totalDifficulty: '0x0',
    transactions: [TX],
    transactionsRoot: word('94'),
    uncles: [],
  }
}

function fakeRpcFetch(rpc: FakeRpc): typeof fetch {
  return (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { id: number; method: string; params: unknown[] }
    rpc.calls.push(body.method)
    if (rpc.gate !== undefined) await rpc.gate
    if (rpc.slowMs !== undefined && (body.method === 'eth_getTransactionReceipt' || body.method === 'eth_getBlockByNumber')) {
      await new Promise((resolve) => setTimeout(resolve, rpc.slowMs))
    }
    if (rpc.hang === true || (rpc.blockHang === true && body.method === 'eth_getBlockByNumber')) {
      return new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))))
    }
    const result =
      body.method === 'eth_chainId'
        ? `0x${(rpc.chainId ?? 5042002).toString(16)}`
        : body.method === 'eth_call'
          ? word((rpc.decimals ?? 6).toString(16))
          : body.method === 'eth_getTransactionReceipt'
            ? rpc.receipt === undefined
              ? receiptOf()
              : rpc.receipt
            : body.method === 'eth_getBlockByNumber'
              ? rpc.block === undefined
                ? blockOf(rpc.blockTime ?? Number(NOW_S))
                : rpc.block
              : null
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }), { headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
}

const ARC_ENV = { GG_ARC_SPENDER_ADDRESS: SPENDER_ADDRESS, GG_ARC_PAYEE_ADDRESS: PAYEE_ADDRESS }

async function arcCheckWith(rpc: FakeRpc, timeoutMs = 2_000): Promise<TransferCheck> {
  const { arcCheckFromEnv } = await import('../src/arcCheck.ts')
  const check = arcCheckFromEnv(ARC_ENV, { fetchFn: fakeRpcFetch(rpc), timeoutMs })
  assert.ok(check !== undefined, 'the check is on with both addresses set')
  return check
}

const checkedLine = (hash: string) =>
  `Checked on Arc testnet: 7.8 USDC sent to the payee address. tx ${hash.slice(0, 10)} ${TRANSFER_EXPLORER_TX}${hash}`
const mismatchLine = (hash: string) => `Transfer does not match this approval: tx ${hash.slice(0, 10)} ${TRANSFER_EXPLORER_TX}${hash}.`

/** One consumed request, one note, the check run: the thread lines and refusal lines it added. */
async function noteWithRpc(t: TestContext, rpc: FakeRpc, timeoutMs?: number) {
  const check = await arcCheckWith(rpc, timeoutMs)
  let out: { id: number; status: number; lines: string[]; refusals: Record<string, unknown>[] } | undefined
  await withRoute(
    t,
    async (f) => {
      const id = await f.request(GRANT_A)
      const before = f.refusals().length
      const answer = await f.post(id, { grant_id: GRANT_A, tx_hash: TX })
      out = { id, status: answer.status, lines: f.sent.map((item) => item.text), refusals: newLines(f, before) }
    },
    SPENDER_SECRET,
    { check },
  )
  assert.ok(out !== undefined)
  return out
}

function assertMismatch(out: { id: number; status: number; lines: string[]; refusals: Record<string, unknown>[] }): void {
  assert.equal(out.status, 201, 'the route answers as today')
  assert.deepEqual(out.lines, [mismatchLine(TX)])
  assert.equal(out.refusals.length, 1)
  assert.deepEqual(
    [out.refusals[0]?.code, out.refusals[0]?.source, out.refusals[0]?.actor, out.refusals[0]?.request_id],
    ['TRANSFER_MISMATCH', 'note', 'spender', out.id],
  )
}

test('matching receipt posts checked line with amount', async (t) => {
  const rpc: FakeRpc = { calls: [] }
  const out = await noteWithRpc(t, rpc)
  assert.equal(out.status, 201)
  assert.deepEqual(out.lines, [checkedLine(TX)])
  assert.deepEqual(out.refusals, [])
  assert.equal(rpc.calls.filter((call) => call === 'eth_getTransactionReceipt').length, 1, 'one receipt read, no retry')
})

test('wrong amount posts mismatch and one refusal line', async (t) => {
  const out = await noteWithRpc(t, { calls: [], receipt: receiptOf({ logs: [transferLog({ value: APPROVED_UNITS + 1n })] }) })
  assertMismatch(out)
})

test('wrong payee address posts mismatch', async (t) => {
  assertMismatch(await noteWithRpc(t, { calls: [], receipt: receiptOf({ logs: [transferLog({ to: OTHER_ADDRESS })] }) }))
  // A transfer from another sender is no match either.
  assertMismatch(await noteWithRpc(t, { calls: [], receipt: receiptOf({ logs: [transferLog({ from: OTHER_ADDRESS })] }) }))
})

test('wrong token posts mismatch', async (t) => {
  assertMismatch(await noteWithRpc(t, { calls: [], receipt: receiptOf({ logs: [transferLog({ token: OTHER_ADDRESS })] }) }))
  // No Transfer log at all is no match.
  assertMismatch(await noteWithRpc(t, { calls: [], receipt: receiptOf({ logs: [] }) }))
})

test('failed receipt posts mismatch', async (t) => {
  assertMismatch(await noteWithRpc(t, { calls: [], receipt: receiptOf({ status: '0x0' }) }))
})

test('rpc timeout posts the not checked line', async (t) => {
  const started = Date.now()
  const out = await noteWithRpc(t, { calls: [], hang: true }, 50)
  assert.ok(Date.now() - started < 1_500, 'the check gives up at its time limit')
  assert.equal(out.status, 201)
  assert.deepEqual(out.lines, [transferNoteLine(TX)])
  assert.deepEqual(out.refusals, [])
  // No receipt yet, a wrong chain and an RPC error are not checked either.
  for (const rpc of [
    { calls: [], receipt: null },
    { calls: [], chainId: 1 },
    { calls: [], receipt: { not: 'a receipt' } },
  ] satisfies FakeRpc[]) {
    const other = await noteWithRpc(t, rpc)
    assert.deepEqual(other.lines, [transferNoteLine(TX)], JSON.stringify(rpc))
    assert.deepEqual(other.refusals, [])
  }
})

test('missing settings post the not checked line', async (t) => {
  const { arcCheckFromEnv } = await import('../src/arcCheck.ts')
  const rpc: FakeRpc = { calls: [] }
  const fetchFn = fakeRpcFetch(rpc)
  for (const env of [
    {},
    { GG_ARC_SPENDER_ADDRESS: SPENDER_ADDRESS },
    { GG_ARC_PAYEE_ADDRESS: PAYEE_ADDRESS },
    { ...ARC_ENV, GG_ARC_PAYEE_ADDRESS: 'not-an-address' },
    { ...ARC_ENV, GG_ARC_RPC_URL: 'ftp://rpc.example' },
  ]) {
    const check = arcCheckFromEnv(env, { fetchFn })
    assert.equal(check, undefined, JSON.stringify(env))
    await withRoute(t, async (f) => {
      const id = await f.request(GRANT_A)
      assert.equal((await f.post(id, { grant_id: GRANT_A, tx_hash: TX })).status, 201)
      assert.deepEqual(
        f.sent.map((item) => item.text),
        [transferNoteLine(TX)],
      )
      assert.deepEqual(f.refusals(), [])
    })
  }
  assert.deepEqual(rpc.calls, [], 'no chain read without settings')
})

test('decimals other than 6 fail closed to not checked', async (t) => {
  // An 18-decimal token with the amount scaled to 18 decimals still is not checked.
  const scaled = receiptOf({ logs: [transferLog({ value: APPROVED_UNITS * 10n ** 12n })] })
  for (const rpc of [{ calls: [], decimals: 18, receipt: scaled }, { calls: [], decimals: 18 }] satisfies FakeRpc[]) {
    const out = await noteWithRpc(t, rpc)
    assert.deepEqual(out.lines, [transferNoteLine(TX)])
    assert.deepEqual(out.refusals, [])
  }
})

test('one line per grant after a repeat note', async (t) => {
  const check = await arcCheckWith({ calls: [] })
  await withRoute(
    t,
    async (f) => {
      const id = await f.request(GRANT_A)
      assert.equal((await f.post(id, { grant_id: GRANT_A, tx_hash: TX })).status, 201)
      for (const hash of [TX, TX_2]) {
        const answer = await f.post(id, { grant_id: GRANT_A, tx_hash: hash })
        assert.equal(answer.status, 409)
        assert.equal(answer.body.code, 'NOTE_NOT_ALLOWED')
      }
      assert.deepEqual(
        f.sent.map((item) => item.text),
        [checkedLine(TX)],
        'one line for the grant, kept for good',
      )
    },
    SPENDER_SECRET,
    { check },
  )
})

test('route answer does not wait for the chain read', async (t) => {
  let release: () => void = () => undefined
  const rpc: FakeRpc = { calls: [], gate: new Promise<void>((resolve) => (release = resolve)) }
  const check = await arcCheckWith(rpc)
  await withRoute(
    t,
    async (f) => {
      const id = await f.request(GRANT_A)
      const raw = JSON.stringify({ grant_id: GRANT_A, tx_hash: TX })
      const response = await fetch(`${f.base}/api/requests/${id}/transfer-note`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-aoh-timestamp': NOW_S,
          'x-aoh-signature': signHook({ secret: SPENDER_SECRET, timestamp: NOW_S, body: raw }),
        },
        body: raw,
      })
      assert.equal(response.status, 201, 'answered while the chain read still waits')
      assert.deepEqual(await response.json(), { state: 'noted', request_id: id, grant_id: GRANT_A })
      await f.store.outbox.drain()
      assert.equal(f.sent.length, 0, 'no line before the check ends')
      release()
      await f.checks?.idle()
      await f.store.outbox.drain()
      assert.deepEqual(
        f.sent.map((item) => item.text),
        [checkedLine(TX)],
      )
    },
    SPENDER_SECRET,
    { check },
  )
})

/** A file store with one consumed grant whose note committed and whose check did not end. */
function storeWithPendingNote() {
  const dir = mkdtempSync(join(tmpdir(), 'aoh-note-restart-'))
  const dbPath = join(dir, 'gg.sqlite')
  const open = () => {
    const store = new DecisionStore(dbPath, { refusalsPath: join(dir, 'refusals.log') })
    const cards = createCardService({ store, approvers: [11], botUsername: 'aoh_test_bot', clock: () => NOW })
    const replies = () =>
      store
        .read((db) => db.prepare("SELECT payload FROM outbox WHERE kind = 'telegram_send'").all() as { payload: string }[])
        .map((row) => (JSON.parse(row.payload) as { text: string }).text)
        .filter((text) => text.includes(TX.slice(0, 10)))
    return { store, cards, replies }
  }
  const first = open()
  const { store } = first
  const requestId = store.runQueued(NOW, () => {
    const { requestId: id } = store.create({
      chatId: GROUP,
      requester: TEAMMATE,
      requesterKind: 'human',
      requestMessageId: 5,
      terms: TERMS,
      now: NOW,
      valid: true,
      actor: TEAMMATE,
      source: 'telegram',
    })
    return id
  })
  store.approve({ requestId, attemptId: 'attempt-r', termsHash: HASH, version: 1, paired: true, approver: true, actor: APPROVER, source: 'lens', now: NOW })
  store.timer({ requestId, attemptId: 'attempt-r', grantId: GRANT_A, now: NOW })
  store.consume({ requestId, grantId: GRANT_A, termsHash: HASH, receiptRef: 'receipt-r', now: NOW, actor: 'spender', source: 'consume' })
  // The process stopped after the note committed and before its check ended.
  assert.equal(store.addTransferNote({ requestId, grantId: GRANT_A, txHash: TX, now: NOW }), 'noted')
  return { ...first, requestId, open }
}

const receiptCalls = (rpc: FakeRpc) => rpc.calls.filter((call) => call === 'eth_getTransactionReceipt').length

test('a note still waiting for its check at a restart gets its one line', async () => {
  const { store, cards, replies } = storeWithPendingNote()
  assert.deepEqual(replies(), [])
  const checks = createTransferChecks({ store, cards, check: await arcCheckWith({ calls: [] }), now: () => NOW })
  checks.resume()
  checks.resume()
  await checks.idle()
  checks.resume()
  await checks.idle()
  assert.deepEqual(replies(), [checkedLine(TX)], 'one line, once')
  store.close()
})

test('the start check runs once per start with the same limit and no retry', async () => {
  // No receipt yet: one receipt read, then the result is recorded and nothing asks again.
  const first = storeWithPendingNote()
  const rpc: FakeRpc = { calls: [], receipt: null }
  const checks = createTransferChecks({ store: first.store, cards: first.cards, check: await arcCheckWith(rpc), now: () => NOW })
  checks.resume()
  await checks.idle()
  checks.resume()
  await checks.idle()
  assert.equal(receiptCalls(rpc), 1, 'one read, no retry')
  assert.deepEqual(first.replies(), [transferNoteLine(TX)])
  assert.deepEqual(first.store.pendingTransferNotes(), [], 'the not checked result is recorded')
  first.store.close()
  // The next start finds no note without a result, so it reads nothing.
  const again = first.open()
  const later: FakeRpc = { calls: [] }
  const next = createTransferChecks({ store: again.store, cards: again.cards, check: await arcCheckWith(later), now: () => NOW })
  next.resume()
  await next.idle()
  assert.deepEqual(later.calls, [])
  assert.deepEqual(again.replies(), [transferNoteLine(TX)])
  again.store.close()

  // A hung RPC: the start check gives up at the same limit as a route check, once.
  const hung = storeWithPendingNote()
  const slow: FakeRpc = { calls: [], hang: true }
  const timed = createTransferChecks({ store: hung.store, cards: hung.cards, check: await arcCheckWith(slow, 50), now: () => NOW })
  const started = Date.now()
  timed.resume()
  timed.resume()
  await timed.idle()
  assert.ok(Date.now() - started < 1_500, 'the start check keeps the time limit')
  const callsAfterLimit = slow.calls.length
  timed.resume()
  await timed.idle()
  assert.equal(slow.calls.length, callsAfterLimit, 'no second try in this start')
  assert.deepEqual(hung.replies(), [transferNoteLine(TX)])
  hung.store.close()
})

test('a stop after the line is queued posts no second line at start', async () => {
  const first = storeWithPendingNote()
  // The line and the done mark are one transaction: a step that queues the line and then fails
  // leaves neither the line nor the mark, so the note stays pending and no line is half posted.
  let pendingInside = -1
  assert.throws(
    () =>
      first.store.finishTransferNote({
        grantId: GRANT_A,
        mismatch: false,
        now: NOW,
        post: (enqueue) => {
          first.cards.reply({ requestId: first.requestId, text: checkedLine(TX) }, enqueue)
          pendingInside = first.store.pendingTransferNotes().length
          throw new Error('stop inside the step')
        },
      }),
    /stop inside the step/,
  )
  assert.equal(pendingInside, 0, 'the mark is set in the same step that queues the line')
  assert.equal(first.store.pendingTransferNotes().length, 1)
  assert.deepEqual(first.replies(), [])
  const checks = createTransferChecks({ store: first.store, cards: first.cards, check: await arcCheckWith({ calls: [] }), now: () => NOW })
  checks.resume()
  await checks.idle()
  assert.deepEqual(first.replies(), [checkedLine(TX)])
  // The process stops with the line queued and not sent yet.
  first.store.close()
  const again = first.open()
  const rpc: FakeRpc = { calls: [] }
  const next = createTransferChecks({ store: again.store, cards: again.cards, check: await arcCheckWith(rpc), now: () => NOW })
  next.resume()
  await next.idle()
  assert.deepEqual(rpc.calls, [], 'no check again')
  assert.deepEqual(again.replies(), [checkedLine(TX)], 'one line per grant, kept for good')
  again.store.close()
})

test('transfer before the consume posts mismatch', async (t) => {
  // An older transfer of the same amount, spender to payee, a day before this spend.
  assertMismatch(await noteWithRpc(t, { calls: [], blockTime: Number(NOW_S) - 86_400 }))
  // At the edge: 120 s of clock drift before the consume still matches; 121 s does not.
  const edge = await noteWithRpc(t, { calls: [], blockTime: Number(NOW_S) - 120 })
  assert.deepEqual(edge.lines, [checkedLine(TX)])
  assert.deepEqual(edge.refusals, [])
  assertMismatch(await noteWithRpc(t, { calls: [], blockTime: Number(NOW_S) - 121 }))
  // A block after the consume matches.
  assert.deepEqual((await noteWithRpc(t, { calls: [], blockTime: Number(NOW_S) + 30 })).lines, [checkedLine(TX)])
})

test('block read failure posts not checked', async (t) => {
  for (const rpc of [
    { calls: [], block: null },
    { calls: [], block: { not: 'a block' } },
    { calls: [], blockHang: true },
  ] satisfies FakeRpc[]) {
    const started = Date.now()
    const out = await noteWithRpc(t, rpc, 100)
    assert.ok(Date.now() - started < 1_500, 'one time limit for the whole check')
    assert.equal(out.status, 201)
    assert.deepEqual(out.lines, [transferNoteLine(TX)], JSON.stringify(rpc))
    assert.deepEqual(out.refusals, [])
    assert.equal(rpc.calls.filter((call) => call === 'eth_getBlockByNumber').length, 1, 'one block read, no retry')
  }
  // Each read fits the limit alone, but not both: the receipt and the block share one 10 s budget.
  const shared = await noteWithRpc(t, { calls: [], slowMs: 120 }, 200)
  assert.deepEqual(shared.lines, [transferNoteLine(TX)])
  assert.deepEqual(shared.refusals, [])
  // The same reads with room for both match.
  assert.deepEqual((await noteWithRpc(t, { calls: [], slowMs: 20 }, 1_000)).lines, [checkedLine(TX)])
})

test('an upgrade stopped half way posts no second line for an old note', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  // An old store: a consumed grant whose note posted its TC72 line with the note, as before TC83.
  const first = storeWithPendingNote()
  first.store.read((db) => db.prepare('DELETE FROM transfer_notes').run())
  assert.equal(
    first.store.addTransferNote({
      requestId: first.requestId,
      grantId: GRANT_A,
      txHash: TX,
      now: NOW,
      post: (enqueue) => first.cards.reply({ requestId: first.requestId, text: transferNoteLine(TX) }, enqueue),
    }),
    'noted',
  )
  assert.deepEqual(first.replies(), [transferNoteLine(TX)])
  const dbPath = first.store.read((db) => (db.prepare('PRAGMA database_list').get() as { file: string }).file)
  first.store.close()
  const side = new DatabaseSync(dbPath)
  side.exec(`
    CREATE TABLE old_notes (grant_id TEXT PRIMARY KEY, request_id INTEGER NOT NULL, tx_hash TEXT NOT NULL UNIQUE, noted_at TEXT NOT NULL);
    INSERT INTO old_notes SELECT grant_id, request_id, tx_hash, noted_at FROM transfer_notes;
    DROP TABLE transfer_notes;
    ALTER TABLE old_notes RENAME TO transfer_notes;
  `)
  // The upgrade stops after it adds the column and before it marks the old notes done.
  side.exec("CREATE TRIGGER stop_upgrade BEFORE UPDATE ON transfer_notes BEGIN SELECT RAISE(ABORT, 'stopped half way'); END")
  assert.throws(() => first.open(), /stopped half way/)
  side.exec('DROP TRIGGER stop_upgrade')
  side.close()
  // The next start finishes the upgrade; the old note keeps its one line.
  const again = first.open()
  const rpc: FakeRpc = { calls: [] }
  const checks = createTransferChecks({ store: again.store, cards: again.cards, check: await arcCheckWith(rpc), now: () => NOW })
  checks.resume()
  await checks.idle()
  assert.deepEqual(rpc.calls, [], 'no check for a note that has its line')
  assert.deepEqual(again.replies(), [transferNoteLine(TX)], 'one line per grant, kept for good')
  assert.deepEqual(again.store.pendingTransferNotes(), [])
  again.store.close()
})
