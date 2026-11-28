import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig } from '../src/config.ts'
import { createIntake } from '../src/intake.ts'
import { signHook, HOOK_PATH } from '../src/hook.ts'
import { startHttp } from '../src/http.ts'
import { buildLensView } from '../src/lensView.ts'
import { DecisionStore } from '../src/store.ts'
import { termsHash, type Terms } from '../src/terms.ts'
import type { TelegramPort, TgUpdate } from '../src/telegram.ts'

/** The demo cap (AOH_CAP_USDC) lowers the per-request USDC cap at /request, amend and the hook only. */

const GROUP = -100
const APPROVER = 11
const TEAMMATE = 22
const T0 = new Date('2026-11-28T10:00:00.000Z')
const T1 = new Date('2026-11-28T10:00:10.000Z')
const BASE = {
  TELEGRAM_BOT_TOKEN: 'test-token',
  TELEGRAM_BOT_USERNAME: 'aoh_test_team_bot',
  TELEGRAM_GROUP_CHAT_ID: String(GROUP),
  TELEGRAM_APPROVER_USER_ID: String(APPROVER),
  TELEGRAM_TEST_TEAMMATE_USER_ID: String(TEAMMATE),
}
const lowered = loadConfig({ ...BASE, AOH_CAP_USDC: '50' })
const terms: Terms = { amountMinor: 7_800_000_000, currency: 'USDC', payee: 'Test Vendor A', reason: 'Q4 hosting' }

const port: TelegramPort = {
  async sendMessage() {
    return { messageId: 1 }
  },
  async editMessageText() {},
  async answerCallbackQuery() {},
}
let nextId = 1
const say = (fromId: number, text: string): TgUpdate => ({
  update_id: nextId,
  message: { message_id: nextId++, date: T0.getTime() / 1000 + 10, chat: { id: GROUP, type: 'group' }, from: { id: fromId, is_bot: false, first_name: 'M' }, text },
})

test('demo cap 50 refuses a 60 USDC /request and a 60 USDC amend with OVER_CAP, and accepts 12 USDC', async () => {
  const store = new DecisionStore(':memory:')
  const intake = createIntake({ config: lowered, store, telegram: port, startedAt: T0 })
  assert.deepEqual(await intake.handle(say(TEAMMATE, '/request 60 USDC to Test Vendor A: Q4 hosting')), { kind: 'refused', code: 'OVER_CAP' })
  assert.equal((await intake.handle(say(TEAMMATE, '/request 12 USDC to Test Vendor A: Q4 hosting'))).kind, 'created')
  const amend = await intake.handle(say(TEAMMATE, '/amend 1 60'))
  assert.deepEqual(amend, { kind: 'amend', source: 'command', result: 'refused' })
  assert.equal(store.get(1)?.state, 'refused')
  store.close()
})

test('demo cap 50: the hook answers 422 OVER_CAP for a signed 60 USDC post and takes 12 USDC', async (t: TestContext) => {
  const store = new DecisionStore(':memory:')
  const secret = 'x'.repeat(40)
  const now = new Date('2026-11-28T10:00:00.000Z')
  const server = startHttp({
    store,
    port: 0,
    now: () => now,
    hook: { secret, requesters: ['claude-agent'], capMinor: { USDC: 50_000_000, USD: 100 }, chatId: () => GROUP },
  })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    store.close()
  })
  const stamp = String(Math.floor(now.getTime() / 1000))
  const post = async (amount: string, key: string) => {
    const raw = JSON.stringify({ request_key: key, requester: 'claude-agent', amount, currency: 'USDC', payee: 'Northwind Hosting', reason: 'December renewal' })
    const response = await fetch(`http://127.0.0.1:${address.port}${HOOK_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-aoh-timestamp': stamp, 'x-aoh-signature': signHook({ secret, timestamp: stamp, body: raw }) },
      body: raw,
    })
    return { status: response.status, body: await response.json() }
  }
  assert.deepEqual(await post('60', 'k-60'), { status: 422, body: { state: 'refused', code: 'OVER_CAP' } })
  assert.equal((await post('12', 'k-12')).status, 201)
})

test('restart with a lower cap keeps pending and approved requests above it unchanged', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aoh-cap-'))
  const path = join(dir, 'db.sqlite')
  try {
    // First run, under the default cap: one approved 7,800 USDC request and one pending.
    const first = new DecisionStore(path)
    const before = createIntake({ config: loadConfig(BASE), store: first, telegram: port, startedAt: T0 })
    assert.equal((await before.handle(say(TEAMMATE, '/request 7,800 USDC to Test Vendor A: Q4 hosting'))).kind, 'created')
    const hash = termsHash(terms)
    first.approve({ requestId: 1, attemptId: 'a1', termsHash: hash, version: 1, paired: true, approver: true, actor: 'Magic', source: 'lens', now: T1 })
    assert.equal(first.timer({ requestId: 1, attemptId: 'a1', grantId: 'grant-1', now: new Date(T1.getTime() + 3_000) }).state, 'approved')
    await first.outbox.drain()
    first.close()

    // Restart with the demo cap through the real config and store path.
    const restarted = new DecisionStore(path, { capMinor: lowered.capMinor })
    createIntake({ config: lowered, store: restarted, telegram: port, startedAt: T0 })
    assert.equal(restarted.get(1)?.state, 'approved')
    assert.equal(restarted.get(1)?.amountMinor, 7_800_000_000)
    assert.equal(restarted.checkGrant({ requestId: 1, termsHash: hash }).state, 'granted')
    const consumed = restarted.consume({ requestId: 1, grantId: 'grant-1', termsHash: hash, receiptRef: 'r1', now: new Date(T1.getTime() + 5_000), actor: 'runner', source: 'consume' })
    assert.equal(consumed.state, 'consumed')
    assert.equal(restarted.get(1)?.state, 'consumed')

    // A new request above the lowered cap is refused; the old one stays as it was.
    const after = createIntake({ config: lowered, store: restarted, telegram: port, startedAt: T0 })
    assert.deepEqual(await after.handle(say(TEAMMATE, '/request 7,800 USDC to Test Vendor B: Q4 hosting')), { kind: 'refused', code: 'OVER_CAP' })
    assert.equal(restarted.get(1)?.state, 'consumed')
    assert.equal(buildLensView({ store: restarted, paired: true, now: T1 }).paired, true)
    restarted.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
