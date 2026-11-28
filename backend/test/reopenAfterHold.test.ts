import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { renderCard, TEST_DATA_LINE } from '../src/card.ts'
import { loadConfig } from '../src/config.ts'
import type { RefusalRecord } from '../src/contract.ts'
import { startHttp } from '../src/http.ts'
import { buildLensView } from '../src/lensView.ts'
import { createIntake } from '../src/intake.ts'
import { DecisionStore } from '../src/store.ts'
import { termsHash, type Terms } from '../src/terms.ts'
import type { InlineKeyboardButton, TelegramPort, TgUpdate } from '../src/telegram.ts'

// A same-terms amend after a hold (contract §4 precedence line, §5 answer order and refusal lines,
// TC33): the old hash is current again, the old grant stays revoked, and a new approve issues a
// new grant. Made-up test data only.

const GROUP = -100
const APPROVER = '11'
const TEAMMATE = '22'
const T0 = new Date('2026-11-27T10:00:00.000Z')
const T1 = new Date('2026-11-27T10:00:01.000Z')
const T2 = new Date('2026-11-27T10:00:02.000Z')
const T3 = new Date('2026-11-27T10:00:03.000Z')
const T4 = new Date('2026-11-27T10:00:04.000Z')
const T5 = new Date('2026-11-27T10:00:05.000Z')
const T6 = new Date('2026-11-27T10:00:06.000Z')
const T7 = new Date('2026-11-27T10:00:07.000Z')
const T8 = new Date('2026-11-27T10:00:08.000Z')
const T9 = new Date('2026-11-27T10:00:09.000Z')

const GRANT_1 = 'a'.repeat(32)
const GRANT_2 = 'b'.repeat(32)

const TERMS: Terms = { amountMinor: 7_800_000_000, currency: 'USDC', payee: 'Test Vendor A', reason: 'Q4 hosting' }
const OTHER: Terms = { ...TERMS, amountMinor: 8_100_000_000 }
const HASH = termsHash(TERMS)

type Answer = { status: number; body: Record<string, unknown> }
type Fixture = { store: DecisionStore; base: string; dir: string }

async function withServer(t: TestContext, run: (fixture: Fixture) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'aoh-reopen-'))
  const store = new DecisionStore(':memory:', { refusalsPath: join(dir, 'refusals.log') })
  const server = startHttp({ store, port: 0 })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    store.close()
  })
  await run({ store, base: `http://127.0.0.1:${address.port}`, dir })
}

function create(store: DecisionStore): number {
  return store.create({
    chatId: GROUP,
    requester: TEAMMATE,
    requesterKind: 'human',
    requestMessageId: 5,
    terms: TERMS,
    now: T0,
    valid: true,
    actor: TEAMMATE,
    source: 'telegram',
  }).requestId
}

/** Approve on the given version, then the commit: one new grant for the current hash. */
function grant(store: DecisionStore, requestId: number, version: number, grantId: string, now: Date): void {
  const attemptId = `attempt-${version}`
  const approved = store.approve({
    requestId,
    attemptId,
    termsHash: HASH,
    version,
    paired: true,
    approver: true,
    actor: APPROVER,
    source: 'lens',
    now,
  })
  assert.equal(approved.state, 'approving')
  assert.equal(store.timer({ requestId, attemptId, grantId, now }).state, 'approved')
}

function hold(store: DecisionStore, requestId: number, version: number, now: Date): void {
  const held = store.hold({
    requestId,
    termsHash: HASH,
    version,
    approver: true,
    actor: APPROVER,
    actorName: 'Approver (test)',
    source: 'telegram',
    now,
  })
  assert.equal(held.state, 'held')
}

function amend(store: DecisionStore, requestId: number, terms: Terms, now: Date): void {
  const amended = store.amend({
    requestId,
    terms,
    overCap: false,
    originalRequester: true,
    actor: TEAMMATE,
    source: 'telegram',
    now,
  })
  assert.equal(amended.state, 'pending')
}

async function getGrant(base: string, requestId: number, hash: string): Promise<Answer> {
  const res = await fetch(`${base}/api/requests/${requestId}/grant?terms_hash=${hash}`)
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}

async function consume(base: string, requestId: number, body: unknown): Promise<Answer> {
  const res = await fetch(`${base}/api/requests/${requestId}/consume`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}

function logLines(dir: string): RefusalRecord[] {
  const path = join(dir, 'refusals.log')
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as RefusalRecord)
}

/** Approve G1, hold (G1 revoked), then an amend with the same terms: version 2, hash current again. */
function reopenAfterHold(store: DecisionStore): number {
  const id = create(store)
  grant(store, id, 1, GRANT_1, T1)
  hold(store, id, 1, T2)
  amend(store, id, TERMS, T3)
  const request = store.get(id)
  assert.equal(request?.state, 'pending')
  assert.equal(request?.version, 2)
  assert.equal(request?.termsHash, HASH)
  return id
}

// ---------------------------------------------------------------- S4-19, S5-01, TC8, S5a-06

test('S4-19 a same-terms amend after a hold answers 202 with no old grant id', async (t) => {
  await withServer(t, async ({ store, base }) => {
    const id = reopenAfterHold(store)

    const answer = await getGrant(base, id, HASH)
    assert.equal(answer.status, 202)
    assert.deepEqual(answer.body, { state: 'pending', request_id: id })
    assert.ok(!JSON.stringify(answer.body).includes(GRANT_1), 'no field holds the revoked grant')
    assert.equal(store.refusals().filter((line) => line.source === 'grant').length, 0)
  })
})

test('S4-19 a new approve after the reopen answers 200 with a new grant_id', async (t) => {
  await withServer(t, async ({ store, base }) => {
    const id = reopenAfterHold(store)
    grant(store, id, 2, GRANT_2, T4)

    const first = await getGrant(base, id, HASH)
    assert.equal(first.status, 200)
    assert.equal(first.body.state, 'granted')
    assert.equal(first.body.grant_id, GRANT_2)
    // TC8: the latest grant decides; a repeat poll returns the same new grant.
    const again = await getGrant(base, id, HASH)
    assert.deepEqual(again, first)
  })
})

test('S5a-06 consume of the held grant still answers 409 held_after_approval', async (t) => {
  await withServer(t, async ({ store, base, dir }) => {
    const id = reopenAfterHold(store)

    const whilePending = await consume(base, id, { grant_id: GRANT_1, terms_hash: HASH, receipt_ref: 'receipt-1' })
    assert.deepEqual(whilePending, { status: 409, body: { state: 'held_after_approval', revoked_at: T2.toISOString() } })

    grant(store, id, 2, GRANT_2, T4)
    const afterNewApprove = await consume(base, id, { grant_id: GRANT_1, terms_hash: HASH, receipt_ref: 'receipt-1' })
    assert.deepEqual(afterNewApprove, { status: 409, body: { state: 'held_after_approval', revoked_at: T2.toISOString() } })

    // Neither consume spent anything: the old grant is unspent and the new one is still live.
    const grants = store.grants(id)
    assert.equal(grants.find((row) => row.grant_id === GRANT_1)?.consumed_at, null)
    assert.equal(grants.find((row) => row.grant_id === GRANT_2)?.consumed_at, null)
    assert.equal(store.get(id)?.state, 'approved')
    assert.equal(logLines(dir).filter((line) => line.source === 'consume' && line.code === 'HELD_AFTER_APPROVAL').length, 2)
  })
})

// ---------------------------------------------------------------- §5 refusal lines (TC21, TC33)

test('§5 two holds of two grants on one hash log two lines', async (t) => {
  await withServer(t, async ({ store, base, dir }) => {
    const id = create(store)

    // Grant 1 on the hash, held, then amended away: the old hash answers held_after_approval.
    grant(store, id, 1, GRANT_1, T1)
    hold(store, id, 1, T2)
    amend(store, id, OTHER, T3)
    const first = await getGrant(base, id, HASH)
    assert.equal(first.status, 409)
    assert.equal(first.body.state, 'held_after_approval')
    assert.equal(first.body.revoked_at, T2.toISOString())

    // Amended back to the same hash, grant 2, held, amended away again: a second grant on one hash.
    amend(store, id, TERMS, T4)
    grant(store, id, 3, GRANT_2, T5)
    hold(store, id, 3, T6)
    // While held on the current hash the answer is 403 held, which writes no line.
    assert.equal((await getGrant(base, id, HASH)).status, 403)
    amend(store, id, OTHER, T7)
    const second = await getGrant(base, id, HASH)
    assert.equal(second.status, 409)
    assert.equal(second.body.state, 'held_after_approval')
    assert.equal(second.body.revoked_at, T6.toISOString())

    // A repeat poll about the same grant writes nothing more.
    assert.equal((await getGrant(base, id, HASH)).body.state, 'held_after_approval')

    const grantLines = store.refusals().filter((line) => line.source === 'grant')
    assert.deepEqual(
      grantLines.map((line) => line.code),
      ['HELD_AFTER_APPROVAL', 'HELD_AFTER_APPROVAL'],
    )
    assert.equal(logLines(dir).filter((line) => line.source === 'grant' && line.code === 'HELD_AFTER_APPROVAL').length, 2)
  })
})

test('§5 STALE_TERMS from GET /grant keeps one line per hash', async (t) => {
  await withServer(t, async ({ store, base }) => {
    const id = create(store)
    const never = termsHash(OTHER)
    assert.equal((await getGrant(base, id, never)).body.state, 'stale_terms')
    assert.equal((await getGrant(base, id, never)).body.state, 'stale_terms')
    const third = 'f'.repeat(64)
    assert.equal((await getGrant(base, id, third)).body.state, 'stale_terms')
    const lines = store.refusals().filter((line) => line.source === 'grant' && line.code === 'STALE_TERMS')
    assert.equal(lines.length, 2)
  })
})

// ---------------------------------------------------------------- S4-19 card

const TG_APPROVER = Number(APPROVER)
const TG_TEAMMATE = Number(TEAMMATE)
const config = loadConfig({
  TELEGRAM_BOT_TOKEN: 'test-token',
  TELEGRAM_BOT_USERNAME: 'aoh_test_team_bot',
  TELEGRAM_GROUP_CHAT_ID: String(GROUP),
  TELEGRAM_APPROVER_USER_ID: APPROVER,
  TELEGRAM_TEST_TEAMMATE_USER_ID: TEAMMATE,
})

type Edited = { chatId: number; messageId: number; text: string; buttons?: InlineKeyboardButton[][] }

let nextUpdateId = 500

function say(fromId: number, body: string, messageId: number): TgUpdate {
  return {
    update_id: nextUpdateId++,
    message: {
      message_id: messageId,
      date: T1.getTime() / 1000,
      chat: { id: GROUP, type: 'group' },
      from: { id: fromId, is_bot: false, first_name: fromId === TG_APPROVER ? 'Approver (test)' : 'Teammate (test)' },
      text: body,
    },
  }
}

test('S4-19 the card shows "Asked again after your hold."', async () => {
  const nowMs = T9.getTime() + 60_000
  const store = new DecisionStore(':memory:', { outbox: { clock: () => nowMs } })
  const edited: Edited[] = []
  const port: TelegramPort = {
    async sendMessage() {
      return { messageId: 1000 + edited.length }
    },
    async editMessageText(input) {
      edited.push(input)
    },
    async answerCallbackQuery() {},
  }
  const intake = createIntake({ config, store, telegram: port, startedAt: T0, clock: () => new Date(nowMs) })
  async function deliver(update: TgUpdate): Promise<void> {
    await intake.handle(update)
    await store.outbox.drain()
  }
  const lastCard = (): string => edited.at(-1)?.text ?? ''
  const LINE = 'Asked again after your hold.'

  await deliver(say(TG_TEAMMATE, '/request 7,800 USDC to Test Vendor A: Q4 hosting', 10))
  grant(store, 1, 1, GRANT_1, T1)
  await deliver(say(TG_APPROVER, '/hold 1 not this week', 11))
  assert.equal(store.get(1)?.state, 'held')
  assert.ok(!lastCard().includes(LINE))

  await deliver(say(TG_TEAMMATE, '/amend 1 7800', 12))
  assert.equal(store.get(1)?.state, 'pending')
  const card = lastCard().split('\n')
  assert.match(card[0] ?? '', /^\[PENDING\] #1 \| 7,800 USDC -> Test Vendor A \| Q4 hosting \| from Teammate \(test\) \d\d:\d\d \| terms #[0-9a-f]{4}$/)
  assert.deepEqual(card.slice(1), [LINE, TEST_DATA_LINE])

  // An amend that changes the terms after the hold keeps the line under the changed card.
  await deliver(say(TG_TEAMMATE, '/amend 1 8100', 13))
  assert.match(lastCard(), /^\[PENDING, CHANGED\] #1 .*\nAsked again after your hold\.\nTest data\. No real payments\.$/)

  // A new decision ends the reopen: approve, then an amend voids it, and the pending card has no line.
  const approved = store.approve({
    requestId: 1,
    attemptId: 'attempt-3',
    termsHash: termsHash(OTHER),
    version: 3,
    paired: true,
    approver: true,
    actor: APPROVER,
    source: 'lens',
    now: T8,
  })
  assert.equal(approved.state, 'approving')
  assert.equal(store.timer({ requestId: 1, attemptId: 'attempt-3', grantId: GRANT_2, now: T8 }).state, 'approved')
  amend(store, 1, TERMS, T9)
  const voided = renderCard({ request: store.get(1)!, grants: store.grants(1), versions: store.versions(1) })
  assert.match(voided, /^\[VOIDED: /)
  assert.ok(!voided.includes(LINE))

  // A request that was never held shows no such line.
  await deliver(say(TG_TEAMMATE, '/request 7,800 USDC to Test Vendor A: Q4 hosting', 20))
  const fresh = renderCard({ request: store.get(2)!, grants: store.grants(2), versions: store.versions(2) })
  assert.ok(!fresh.includes(LINE))
  store.close()
})

// ---------------------------------------------------------------- S4-19 lens card (§8)

function lensCards(store: DecisionStore, now: Date) {
  const view = buildLensView({ store, paired: true, now })
  assert.equal(view.paired, true)
  return view.paired ? view.cards : []
}

test('S4-19 the lens card carries asked_again_after_hold', () => {
  const store = new DecisionStore(':memory:')
  const id = create(store)
  // A plain pending card has no such field.
  assert.equal('asked_again_after_hold' in (lensCards(store, T1)[0] ?? {}), false)

  grant(store, id, 1, GRANT_1, T1)
  hold(store, id, 1, T2)
  amend(store, id, TERMS, T3)
  const reopened = lensCards(store, T4)
  assert.equal(reopened.length, 1)
  assert.equal(reopened[0]?.asked_again_after_hold, true)

  // The next decision ends it: approve, then an amend voids it, and the field is gone.
  grant(store, id, 2, GRANT_2, T4)
  amend(store, id, OTHER, T5)
  const voided = lensCards(store, T6)[0]
  assert.notEqual(voided?.voided, undefined)
  assert.equal('asked_again_after_hold' in (voided ?? {}), false)
  store.close()
})

// ---------------------------------------------------------------- §5 refusal lines after the upgrade

/**
 * A file database in the shape from before the grant-keyed lines: one HELD_AFTER_APPROVAL `grant`
 * line for grant 1, with no grant_id column. Returns the paths; the store is closed.
 */
function oldDatabase(): { dbPath: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'aoh-upgrade-'))
  const dbPath = join(dir, 'gate.db')
  const store = new DecisionStore(dbPath, { refusalsPath: join(dir, 'refusals.log') })
  const id = create(store)
  grant(store, id, 1, GRANT_1, T1)
  hold(store, id, 1, T2)
  amend(store, id, OTHER, T3)
  store.close()

  const db = new DatabaseSync(dbPath)
  db.exec('ALTER TABLE refusals DROP COLUMN grant_id')
  db.prepare(
    `INSERT INTO refusals (at, code, http_status, request_id, actor, source, terms_hash)
     VALUES (?, 'HELD_AFTER_APPROVAL', 409, ?, 'spender', 'grant', ?)`,
  ).run(T4.toISOString(), id, HASH)
  db.close()
  return { dbPath, dir }
}

async function withFileServer(
  t: TestContext,
  dbPath: string,
  dir: string,
  run: (fixture: Fixture) => Promise<void>,
): Promise<void> {
  const store = new DecisionStore(dbPath, { refusalsPath: join(dir, 'refusals.log') })
  const server = startHttp({ store, port: 0 })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    store.close()
  })
  await run({ store, base: `http://127.0.0.1:${address.port}`, dir })
}

const grantLineCount = (store: DecisionStore): number =>
  store.refusals().filter((line) => line.source === 'grant' && line.code === 'HELD_AFTER_APPROVAL').length

test('§5 an old refusal line without grant_id is not written again after the upgrade', async (t) => {
  const { dbPath, dir } = oldDatabase()
  await withFileServer(t, dbPath, dir, async ({ store, base }) => {
    assert.equal(grantLineCount(store), 1)
    for (let poll = 0; poll < 2; poll += 1) {
      const answer = await getGrant(base, 1, HASH)
      assert.equal(answer.status, 409)
      assert.equal(answer.body.state, 'held_after_approval')
    }
    assert.equal(grantLineCount(store), 1)
    assert.equal(logLines(dir).filter((line) => line.source === 'grant').length, 0)
  })
})

test('§5 a second grant on the same hash still logs its own line after the upgrade', async (t) => {
  const { dbPath, dir } = oldDatabase()
  await withFileServer(t, dbPath, dir, async ({ store, base }) => {
    amend(store, 1, TERMS, T5)
    grant(store, 1, 3, GRANT_2, T6)
    hold(store, 1, 3, T7)
    amend(store, 1, OTHER, T8)

    const answer = await getGrant(base, 1, HASH)
    assert.equal(answer.body.state, 'held_after_approval')
    assert.equal(answer.body.revoked_at, T7.toISOString())
    assert.equal((await getGrant(base, 1, HASH)).body.state, 'held_after_approval')
    assert.equal(grantLineCount(store), 2)
    assert.equal(logLines(dir).filter((line) => line.source === 'grant' && line.code === 'HELD_AFTER_APPROVAL').length, 1)
  })
})
