import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig } from '../backend/src/config.ts'
import type { RefusalCode, RefusalRecord } from '../backend/src/contract.ts'
import { startHttp } from '../backend/src/http.ts'
import { createIntake, type IntakeOutcome } from '../backend/src/intake.ts'
import { createPairing } from '../backend/src/pairing.ts'
import { DecisionStore } from '../backend/src/store.ts'
import { applyVoiceCommand } from '../backend/src/voiceRoute.ts'
import type { InlineKeyboardButton, TelegramPort, TgUpdate, TgUser } from '../backend/src/telegram.ts'
import { hashTerms, runConsume, runGrant, type Receipt } from './spender.ts'

// The replay: the backend wired as `backend/src/main.ts` wires it, with a fake Telegram port in
// place of the Bot API client, a store in a new temp folder, and the HTTP server on 127.0.0.1 at a
// free port. Telegram updates go straight to the intake; the lens, grant and consume calls go over
// HTTP; grant and consume go through the stand-in spender. Every request, name and amount is
// made-up test data. One PASS or FAIL line per assertion, labelled with its contract row.

/** The run's own clock starts here; every §9 `at` must fall inside the run (see `§9-at`). */
const runStartedAt = Date.now()
const dir = mkdtempSync(join(tmpdir(), 'aoh-replay-'))
const backendLog = join(dir, 'backend.log')
const refusalsPath = join(dir, 'refusals.log')
const receipts = join(dir, 'receipts.jsonl')

// The one line on stderr: where this run keeps its files. A passing run deletes the folder.
process.stderr.write(`replay: temp folder ${dir}\n`)

// The backend logs one JSON line per event on stderr; keep them in a file so the output stays
// one line per assertion.
process.stderr.write = ((chunk: string | Uint8Array): boolean => {
  appendFileSync(backendLog, chunk)
  return true
}) as typeof process.stderr.write

const GROUP = -100
const APPROVER: TgUser = { id: 11, is_bot: false, first_name: 'Approver', last_name: '(test)' }
const TEAMMATE: TgUser = { id: 22, is_bot: false, first_name: 'Test', last_name: 'requester' }
const STRANGER: TgUser = { id: 33, is_bot: false, first_name: 'Not', last_name: 'allowlisted' }
const BOT = 'aoh_replay_bot'
const TERMS_TEXT = '7,800 USDC to Test Vendor A: Q4 hosting'
const MORE_TEXT = '8,100 USDC to Test Vendor A: Q4 hosting'

// ------------------------------------------------------------------ the fake Telegram port

type Sent = { chatId: number; text: string; buttons?: InlineKeyboardButton[][] }
const sent: Sent[] = []
const telegram: TelegramPort = {
  async sendMessage(input) {
    sent.push(input)
    return { messageId: 5000 + sent.length }
  },
  async editMessageText() {},
  async answerCallbackQuery() {},
}

// ------------------------------------------------------------------ the backend

const config = loadConfig({
  TELEGRAM_BOT_TOKEN: 'replay-has-no-token',
  TELEGRAM_BOT_USERNAME: BOT,
  TELEGRAM_GROUP_CHAT_ID: String(GROUP),
  TELEGRAM_APPROVER_USER_ID: String(APPROVER.id),
  TELEGRAM_TEST_TEAMMATE_USER_ID: String(TEAMMATE.id),
})
const store = new DecisionStore(join(dir, 'aoh.sqlite'), { refusalsPath })
const pairing = createPairing({ store, approver: String(APPROVER.id) })
const intake = createIntake({ config, store, telegram, startedAt: new Date(), pairing })
const server = startHttp({
  store,
  pairing,
  approvers: config.approverUserIds.map(String),
  ...(intake.cards === undefined ? {} : { cards: intake.cards }),
  port: 0,
})
await once(server, 'listening')
const address = server.address()
assert.ok(address !== null && typeof address === 'object')
const base = `http://127.0.0.1:${address.port}`

// ------------------------------------------------------------------ drivers

let updateId = 1
let messageId = 100

/** One Telegram message into the intake, then the outbox drains (replies, card, refusal lines). */
async function say(from: TgUser, text: string, chat: 'group' | 'private' = 'group'): Promise<IntakeOutcome> {
  messageId += 1
  const update: TgUpdate = {
    update_id: updateId++,
    message: {
      message_id: messageId,
      date: Math.floor(Date.now() / 1000),
      chat: chat === 'group' ? { id: GROUP, type: 'group' } : { id: from.id, type: 'private' },
      from,
      text,
    },
  }
  const outcome = await intake.handle(update)
  await store.outbox.drain()
  return outcome
}

/** A card button tap with the given `callback_data`. */
async function tap(from: TgUser, requestId: number, data: string): Promise<IntakeOutcome> {
  const cardMessageId = store.get(requestId)?.cardMessageId ?? 0
  const update: TgUpdate = {
    update_id: updateId++,
    callback_query: {
      id: `cb-${updateId}`,
      from,
      data,
      message: { message_id: cardMessageId, date: Math.floor(Date.now() / 1000), chat: { id: GROUP, type: 'group' } },
    },
  }
  const outcome = await intake.handle(update)
  await store.outbox.drain()
  return outcome
}

/** `/request <terms>` from the teammate; returns the new request id. */
async function request(terms: string): Promise<number> {
  const outcome = await say(TEAMMATE, `/request ${terms}`)
  assert.equal(outcome.kind, 'created', `request not created: ${JSON.stringify(outcome)}`)
  return (outcome as { requestId: number }).requestId
}

type Answer = { status: number; body: Record<string, unknown> }

async function call(method: 'GET' | 'POST', path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Answer> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const parsed: unknown = await res.json().catch(() => null)
  await store.outbox.drain()
  return { status: res.status, body: typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {} }
}

let deviceToken = ''

/** The lens decision call, the only approve route (§4, §8). */
function decide(requestId: number | string, action: string, termsHash: string, token: string | null = deviceToken): Promise<Answer> {
  return call('POST', `/api/requests/${requestId}/decision`, { action, terms_hash: termsHash }, token === null ? {} : { 'x-device-token': token })
}

async function grant(requestId: number, terms: string, polls = 1): Promise<Receipt> {
  const receipt = await runGrant(requestId, terms, { base, receipts, intervalMs: 20, maxPolls: polls })
  await store.outbox.drain()
  return receipt
}

async function consume(requestId: number, again = false): Promise<Receipt> {
  const receipt = await runConsume(requestId, { base, receipts, again })
  await store.outbox.drain()
  return receipt
}

/** A raw consume with a body the spender would never send (a made-up grant id, a missing field). */
function rawConsume(requestId: number | string, body: Record<string, unknown>): Promise<Answer> {
  return call('POST', `/api/requests/${requestId}/consume`, body)
}

const fakeGrantId = (): string => randomBytes(16).toString('hex')

/** A lens approve that must commit: exactly `200 {state: approved, request_id, grant_id}` (§8, TC29). */
async function approveOnLens(requestId: number): Promise<{ grantId: string; at: Between }> {
  const { value: answer, at } = await timed(() => decide(requestId, 'approve', hashTerms(termsOf(requestId))))
  assert.equal(answer.status, 200, `approve ${JSON.stringify(answer.body)}`)
  const issued = store.grants(requestId).at(-1)
  assert.ok(issued !== undefined, 'no grant row after the approve')
  assertBody(answer.body, { state: 'approved', request_id: requestId, grant_id: issued.grant_id })
  return { grantId: issued.grant_id, at }
}

/** The current terms of a request, in the `/request` form the spender hashes. */
function termsOf(requestId: number): string {
  const row = store.get(requestId)
  assert.ok(row !== null, `no request #${requestId}`)
  return row.amountMinor === 7_800_000_000 ? TERMS_TEXT : MORE_TEXT
}

function refusals(): RefusalRecord[] {
  if (!existsSync(refusalsPath)) return []
  return readFileSync(refusalsPath, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as RefusalRecord)
}

type LineWant = {
  source: RefusalRecord['source']
  status: number
  /** The caller: a Telegram user id, the paired approver's id, `spender`, or `unknown` before auth. */
  actor: string
  /** The request the refusal is about; `null` for a refusal with no request (pair, auth, intake). */
  requestId: number | null
}

/** The refusal line for `code` written after `mark` lines, with its status, source, actor and request. */
function assertRefusalLine(code: RefusalCode, mark: number, want: LineWant): void {
  const line = refusals()
    .slice(mark)
    .find((row) => row.code === code)
  assert.ok(line !== undefined, `no ${code} line in refusals.log`)
  assert.equal(line.source, want.source, 'source')
  assert.equal(line.http_status, want.status, 'http_status')
  assert.equal(line.actor, want.actor, 'actor')
  if (want.requestId === null) assert.equal('request_id' in line, false, `request_id ${String(line.request_id)} on a line with no request`)
  else assert.equal(line.request_id, want.requestId, 'request_id')
}

/**
 * The refusal lines in the whole log for exactly this code, source and request: each field matched
 * with `===`, never a substring, so a line for another request or another source never counts.
 */
function linesFor(code: RefusalCode, source: RefusalRecord['source'], requestId: number): RefusalRecord[] {
  return refusals().filter((row) => row.code === code && row.source === source && row.request_id === requestId)
}

/** Exactly one spender line (409, actor `spender`) for this code, source and request (§5, §5a TC21). */
function assertOneSpenderLine(code: RefusalCode, source: 'grant' | 'consume', requestId: number): void {
  const lines = linesFor(code, source, requestId)
  assert.equal(lines.length, 1, `${lines.length} ${code} ${source} lines for request #${requestId}, want exactly 1`)
  const [line] = lines
  assert.equal(line?.http_status, 409, 'http_status')
  assert.equal(line?.actor, 'spender', 'actor')
}

const APPROVER_ID = String(APPROVER.id)
const TEAMMATE_ID = String(TEAMMATE.id)
/** The approver's Telegram display name; the lens takes it from the approver's own `/pair` message. */
const APPROVER_NAME = 'Approver (test)'
const lensLine = (status: number, requestId: number | null): LineWant => ({ source: 'lens', status, actor: APPROVER_ID, requestId })
const spenderLine = (source: 'grant' | 'consume', requestId: number): LineWant => ({ source, status: 409, actor: 'spender', requestId })

/**
 * A time the replay caused: from just before the action to just after it. The start is cut to the
 * whole second, because a Telegram message carries its time in whole seconds.
 */
class Between {
  readonly from: number
  readonly to: number
  constructor(from: number, to: number) {
    this.from = from
    this.to = to
  }
}

/** Runs one action and returns it with the window of the time it may stamp. */
async function timed<T>(action: () => Promise<T>): Promise<{ value: T; at: Between }> {
  const from = Math.floor(Date.now() / 1000) * 1000
  const value = await action()
  return { value, at: new Between(from, Date.now()) }
}

type Shape = Record<string, unknown>

/** The body has exactly these fields (no more, no fewer), each with its value or time window. */
function assertBody(body: Record<string, unknown> | undefined, shape: Shape): void {
  assert.ok(body !== undefined, 'no body')
  assert.deepEqual(Object.keys(body).sort(), Object.keys(shape).sort(), `fields of ${JSON.stringify(body)}`)
  for (const [key, want] of Object.entries(shape)) {
    const value: unknown = body[key]
    if (want instanceof Between) {
      const ms = typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) ? Date.parse(value) : Number.NaN
      assert.ok(
        ms >= want.from && ms <= want.to,
        `${key} ${String(value)} is not between ${new Date(want.from).toISOString()} and ${new Date(want.to).toISOString()}`,
      )
    } else assert.deepEqual(value, want, `${key}`)
  }
}

function assertReceipt(receipt: Receipt, state: string, status: number): void {
  assert.equal(receipt.state, state, `state ${receipt.state} (${receipt.http_status}) ${JSON.stringify(receipt.detail ?? {})}`)
  assert.equal(receipt.http_status, status)
}

// ------------------------------------------------------------------ the check runner

let failures = 0

async function check(row: string, what: string, run: () => Promise<void> | void): Promise<void> {
  try {
    await run()
    process.stdout.write(`PASS ${row} ${what}\n`)
  } catch (error) {
    failures += 1
    const reason = error instanceof Error ? error.message.split('\n')[0] : String(error)
    process.stdout.write(`FAIL ${row} ${what}: ${reason}\n`)
  }
}

// ------------------------------------------------------------------ the replay

const TERMS = TERMS_TEXT
const HASH = hashTerms(TERMS)
const HASH_MORE = hashTerms(MORE_TEXT)

// Pairing (§8): a wrong code, the right code, then the lock.
await check('§9-BAD_PAIR_CODE', 'a wrong pair code answers 401 BAD_PAIR_CODE with one pair line', async () => {
  const outcome = await say(APPROVER, '/pair', 'private')
  assert.equal(outcome.kind, 'pair_code')
  const code = (outcome as { code: string }).code
  const mark = refusals().length
  const wrong = await call('POST', '/api/pair', { code: code === '000000' ? '111111' : '000000' })
  assert.equal(wrong.status, 401)
  assertBody(wrong.body, { state: 'refused', code: 'BAD_PAIR_CODE' })
  assertRefusalLine('BAD_PAIR_CODE', mark, { source: 'pair', status: 401, actor: 'unknown', requestId: null })
  const right = await call('POST', '/api/pair', { code })
  assert.equal(right.status, 200)
  const token = store.pairedDevice()?.deviceToken
  assert.ok(token !== undefined, 'no paired device after the right code')
  assertBody(right.body, { device_token: token })
  deviceToken = token
})

await check('§9-PAIR_LOCKED', 'a second pair attempt answers 403 PAIR_LOCKED with one pair line', async () => {
  const mark = refusals().length
  const again = await call('POST', '/api/pair', { code: '123456' })
  assert.equal(again.status, 403)
  assertBody(again.body, { state: 'refused', code: 'PAIR_LOCKED' })
  assertRefusalLine('PAIR_LOCKED', mark, { source: 'pair', status: 403, actor: 'unknown', requestId: null })
  assert.equal(store.pairedDevice()?.deviceToken, deviceToken)
})

// Intake refusals (§7, §9).
await check('§9-BAD_FORMAT', '/request in a bad form is refused BAD_FORMAT with one line', async () => {
  const mark = refusals().length
  const outcome = await say(TEAMMATE, '/request some money please')
  assert.deepEqual(outcome, { kind: 'refused', code: 'BAD_FORMAT' })
  assertRefusalLine('BAD_FORMAT', mark, { source: 'telegram', status: 422, actor: TEAMMATE_ID, requestId: null })
})

await check('§9-OVER_CAP', '/request above the 10,000 USDC cap is refused OVER_CAP with one line', async () => {
  const mark = refusals().length
  const outcome = await say(TEAMMATE, '/request 20,000 USDC to Test Vendor B: too much')
  assert.deepEqual(outcome, { kind: 'refused', code: 'OVER_CAP' })
  assertRefusalLine('OVER_CAP', mark, { source: 'telegram', status: 422, actor: TEAMMATE_ID, requestId: null })
})

await check('§9-NOT_REQUESTER', '/request from someone not on the allowlist is refused NOT_REQUESTER', async () => {
  const mark = refusals().length
  const outcome = await say(STRANGER, `/request ${TERMS}`)
  assert.deepEqual(outcome, { kind: 'refused', code: 'NOT_REQUESTER' })
  assertRefusalLine('NOT_REQUESTER', mark, { source: 'telegram', status: 403, actor: String(STRANGER.id), requestId: null })
})

// S4-03: Telegram has no approve route; only the lens decision call approves.
await check('S4-03', 'the card has Hold and Why only; a Telegram approve does nothing; the lens approve commits', async () => {
  const id = await request(TERMS)
  const card = sent.find((message) => message.buttons !== undefined && message.text.includes(`#${id}`))
  assert.ok(card !== undefined, 'no card was sent')
  const data = (card.buttons ?? []).flat().map((button) => button.callback_data)
  assert.deepEqual(data, [`h:${id}:1`, `w:${id}:1`])
  for (const attempt of [`a:${id}:1`, `approve:${id}:1`]) {
    const outcome = await tap(APPROVER, id, attempt)
    assert.equal(outcome.kind, 'card')
    assert.equal((outcome as { result: string }).result, 'ignored')
  }
  for (const text of [`/approve ${id}`, `/approve@${BOT} ${id}`, 'approve']) {
    const outcome = await say(APPROVER, text)
    assert.equal(outcome.kind, 'ignored', `${text} -> ${JSON.stringify(outcome)}`)
  }
  assert.equal(store.get(id)?.state, 'pending')
  assert.equal(store.grants(id).length, 0)
  assertReceipt(await grant(id, TERMS), 'pending', 202)
  await approveOnLens(id)
  assertReceipt(await grant(id, TERMS), 'granted', 200)
})

// §5 grant gate.
await check('S5-01', 'no decision yet: the spender polls 202 pending, then stops at granted after the lens approve', async () => {
  const id = await request(TERMS)
  const pending = await grant(id, TERMS)
  assertReceipt(pending, 'pending', 202)
  assertBody(pending.detail, { state: 'pending', request_id: id })
  const polling = grant(id, TERMS, 200)
  await new Promise((done) => setTimeout(done, 100))
  await approveOnLens(id)
  const receipt = await polling
  assertReceipt(receipt, 'granted', 200)
  assert.equal(receipt.spent, false)
})

let consumedId = 0
let consumedGrantId = ''
let consumedAt = ''
let repeatMark = 0
let staleGateId = 0
let staleConsumeId = 0
await check('S5-02', 'an approved hash answers 200 granted with decided_by; a repeat gives the same grant_id', async () => {
  const id = await request(TERMS)
  const approved = await approveOnLens(id)
  const first = await grant(id, TERMS)
  const second = await grant(id, TERMS)
  assertReceipt(first, 'granted', 200)
  assert.equal(first.grant_id, approved.grantId)
  assert.equal(second.grant_id, first.grant_id)
  assertBody(first.detail, { state: 'granted', request_id: id, grant_id: approved.grantId, decided_by: APPROVER_NAME, decided_at: approved.at })
  assertBody(second.detail, { ...first.detail })
  consumedId = id
  consumedGrantId = first.grant_id ?? ''
})

// §5a consume on that grant.
await check('S5a-01', 'the first consume of the granted hash answers 200 consumed and spends', async () => {
  const { value: receipt, at } = await timed(() => consume(consumedId))
  assertReceipt(receipt, 'consumed', 200)
  assert.equal(receipt.spent, true)
  assertBody(receipt.detail, { state: 'consumed', request_id: consumedId, grant_id: consumedGrantId, consumed_at: at })
  assert.equal(store.grants(consumedId)[0]?.consumed_at, receipt.detail?.consumed_at)
  consumedAt = receipt.detail?.consumed_at as string
  assert.equal(store.get(consumedId)?.state, 'consumed')
})

await check('S5a-02', 'a repeat consume answers 409 already_consumed and spends nothing', async () => {
  repeatMark = refusals().length
  const receipt = await consume(consumedId, true)
  assertReceipt(receipt, 'already_consumed', 409)
  assert.equal(receipt.spent, false)
  assertBody(receipt.detail, { state: 'already_consumed', consumed_at: consumedAt })
  assert.equal(store.grants(consumedId).filter((row) => row.consumed_at !== null).length, 1)
})

await check('§9-ALREADY_CONSUMED', 'the repeat consume writes one ALREADY_CONSUMED consume line', () => {
  assertRefusalLine('ALREADY_CONSUMED', repeatMark, spenderLine('consume', consumedId))
})

await check('S4-24', 'a hold or a lens approve after the consume is refused ALREADY_CONSUMED with one line each; nothing changes', async () => {
  const before = { request: store.get(consumedId), grants: store.grants(consumedId) }
  const mark = refusals().length
  const outcome = await say(APPROVER, `/hold ${consumedId}`)
  assert.equal((outcome as { result?: string }).result, 'refused')
  assertRefusalLine('ALREADY_CONSUMED', mark, { source: 'telegram', status: 409, actor: APPROVER_ID, requestId: consumedId })
  assert.equal(refusals().slice(mark).filter((row) => row.code === 'ALREADY_CONSUMED').length, 1)
  const lensMark = refusals().length
  const approve = await decide(consumedId, 'approve', HASH)
  assert.equal(approve.status, 409)
  assertBody(approve.body, { state: 'refused', code: 'ALREADY_CONSUMED' })
  assertRefusalLine('ALREADY_CONSUMED', lensMark, lensLine(409, consumedId))
  assert.equal(refusals().slice(lensMark).length, 1)
  assert.deepEqual({ request: store.get(consumedId), grants: store.grants(consumedId) }, before)
  assert.equal(before.grants[0]?.consumed_at, consumedAt)
  assert.equal(before.grants[0]?.revoked_at, null)
})

await check('S5-06', 'after the consume, the grant gate answers 409 already_consumed with consumed_at', async () => {
  const receipt = await grant(consumedId, TERMS)
  assertReceipt(receipt, 'already_consumed', 409)
  assertBody(receipt.detail, { state: 'already_consumed', consumed_at: consumedAt })
})

await check('§5-ALREADY_CONSUMED', 'the gate after the consume writes exactly one ALREADY_CONSUMED grant line for that request', () => {
  assertOneSpenderLine('ALREADY_CONSUMED', 'grant', consumedId)
})

await check('S5-03', 'a held request answers 403 held with decided_by and decided_at', async () => {
  const id = await request(TERMS)
  const { value: outcome, at } = await timed(() => say(APPROVER, `/hold ${id} not now`))
  assert.equal((outcome as { result?: string }).result, 'applied')
  const receipt = await grant(id, TERMS)
  assertReceipt(receipt, 'held', 403)
  assertBody(receipt.detail, { state: 'held', decided_by: APPROVER_NAME, decided_at: at })
})

await check('S5a-05', 'consume on a held request whose grant was never issued answers 403 held', async () => {
  const id = await request(TERMS)
  await say(APPROVER, `/hold ${id}`)
  const answer = await rawConsume(id, { grant_id: fakeGrantId(), terms_hash: HASH, receipt_ref: 'receipt-replay-held' })
  assert.equal(answer.status, 403)
  assertBody(answer.body, { state: 'held' })
})

// Approve, amend: the old grant is voided.
await check('S5-04', 'the old hash after an amend voided its approval answers 409 voided_after_edit, never the new hash', async () => {
  const id = await request(TERMS)
  await approveOnLens(id)
  assertReceipt(await grant(id, TERMS), 'granted', 200)
  const { value: amended, at } = await timed(() => say(TEAMMATE, `/amend ${id} 8,100`))
  assert.equal((amended as { result?: string }).result, 'applied')
  const receipt = await grant(id, TERMS)
  assertReceipt(receipt, 'voided_after_edit', 409)
  assertBody(receipt.detail, { state: 'voided_after_edit', voided_at: at, current_state: 'pending' })
  assert.doesNotMatch(JSON.stringify(receipt.detail), new RegExp(HASH_MORE))
})

await check('S5a-03', 'consume of the grant an amend voided answers 409 voided_after_edit and spends nothing', async () => {
  const id = await request(TERMS)
  await approveOnLens(id)
  assertReceipt(await grant(id, TERMS), 'granted', 200)
  const { at } = await timed(() => say(TEAMMATE, `/amend ${id} 8,100`))
  const mark = refusals().length
  const receipt = await consume(id)
  assertReceipt(receipt, 'voided_after_edit', 409)
  assert.equal(receipt.spent, false)
  assertBody(receipt.detail, { state: 'voided_after_edit', voided_at: at })
  assertRefusalLine('VOIDED_AFTER_EDIT', mark, spenderLine('consume', id))
})

await check('§9-VOIDED_AFTER_EDIT', 'the voided grant on the gate writes one VOIDED_AFTER_EDIT grant line', async () => {
  const id = await request(TERMS)
  await approveOnLens(id)
  await say(TEAMMATE, `/amend ${id} 8,100`)
  const mark = refusals().length
  assertReceipt(await grant(id, TERMS), 'voided_after_edit', 409)
  assertRefusalLine('VOIDED_AFTER_EDIT', mark, spenderLine('grant', id))
})

// Amend a pending request: the old hash was never approved.
await check('S5-05', 'a hash that is not current and was never approved answers 409 stale_terms, never the new hash', async () => {
  const id = await request(TERMS)
  await say(TEAMMATE, `/amend ${id} 8,100`)
  const receipt = await grant(id, TERMS)
  assertReceipt(receipt, 'stale_terms', 409)
  assertBody(receipt.detail, { state: 'stale_terms', current_state: 'pending' })
  assert.doesNotMatch(JSON.stringify(receipt.detail), new RegExp(HASH_MORE))
  staleGateId = id
})

await check('§5-STALE_TERMS', 'the stale hash on the gate writes exactly one STALE_TERMS grant line for that request', () => {
  assertOneSpenderLine('STALE_TERMS', 'grant', staleGateId)
})

await check('S5a-04', 'consume with a hash that is not current and never approved answers 409 stale_terms', async () => {
  const id = await request(TERMS)
  await say(TEAMMATE, `/amend ${id} 8,100`)
  const answer = await rawConsume(id, { grant_id: fakeGrantId(), terms_hash: HASH, receipt_ref: 'receipt-replay-stale' })
  assert.equal(answer.status, 409)
  assertBody(answer.body, { state: 'stale_terms' })
  staleConsumeId = id
})

await check('§5a-STALE_TERMS', 'consume with the stale hash writes exactly one STALE_TERMS consume line for that request', () => {
  assertOneSpenderLine('STALE_TERMS', 'consume', staleConsumeId)
})

// §5 TC21: one grant line per key; a repeat poll with the same key writes nothing.
await check('§5-TC21', 'two identical refused polls write exactly one grant line (a stale hash, a voided grant)', async () => {
  const stale = await request(TERMS)
  await say(TEAMMATE, `/amend ${stale} 8,100`)
  assertReceipt(await grant(stale, TERMS), 'stale_terms', 409)
  assertReceipt(await grant(stale, TERMS), 'stale_terms', 409)
  assertOneSpenderLine('STALE_TERMS', 'grant', stale)
  const voided = await request(TERMS)
  await approveOnLens(voided)
  await say(TEAMMATE, `/amend ${voided} 8,100`)
  assertReceipt(await grant(voided, TERMS), 'voided_after_edit', 409)
  assertReceipt(await grant(voided, TERMS), 'voided_after_edit', 409)
  assertOneSpenderLine('VOIDED_AFTER_EDIT', 'grant', voided)
})

await check('§9-STALE_TERMS', 'a lens approve with a hash that is not current answers 409 STALE_TERMS with one lens line', async () => {
  const id = await request(TERMS)
  await say(TEAMMATE, `/amend ${id} 8,100`)
  const mark = refusals().length
  const answer = await decide(id, 'approve', HASH)
  assert.equal(answer.status, 409)
  assertBody(answer.body, { state: 'refused', code: 'STALE_TERMS' })
  assertRefusalLine('STALE_TERMS', mark, lensLine(409, id))
  assert.equal(store.get(id)?.state, 'pending')
})

// F1: approve (committed at once, TC29), hold, consume.
await check('S5a-06', 'approve, hold, then consume of the issued grant answers 409 held_after_approval; consumed_at stays empty', async () => {
  const id = await request(TERMS)
  await approveOnLens(id)
  assertReceipt(await grant(id, TERMS), 'granted', 200)
  const { value: held, at } = await timed(() => say(APPROVER, `/hold ${id}`))
  assert.equal((held as { result?: string }).result, 'applied')
  const mark = refusals().length
  const receipt = await consume(id)
  assertReceipt(receipt, 'held_after_approval', 409)
  assert.equal(receipt.spent, false)
  assertBody(receipt.detail, { state: 'held_after_approval', revoked_at: at })
  const [row] = store.grants(id)
  assert.equal(row?.consumed_at, null)
  assert.equal(row?.revoked_at, receipt.detail?.revoked_at)
  assertRefusalLine('HELD_AFTER_APPROVAL', mark, spenderLine('consume', id))
  assertReceipt(await grant(id, TERMS), 'held', 403)
})

await check('S5-07', 'a grant revoked by a hold, then an amend, answers 409 held_after_approval for the old hash', async () => {
  const id = await request(TERMS)
  await approveOnLens(id)
  const { at } = await timed(() => say(APPROVER, `/hold ${id}`))
  await say(TEAMMATE, `/amend ${id} 8,100`)
  const mark = refusals().length
  const receipt = await grant(id, TERMS)
  assertReceipt(receipt, 'held_after_approval', 409)
  assertBody(receipt.detail, { state: 'held_after_approval', revoked_at: at, current_state: 'pending' })
  assertRefusalLine('HELD_AFTER_APPROVAL', mark, spenderLine('grant', id))
})

await check('§9-HELD_AFTER_APPROVAL', 'held_after_approval lines name source grant and consume', () => {
  const sources = new Set(refusals().filter((row) => row.code === 'HELD_AFTER_APPROVAL').map((row) => row.source))
  assert.deepEqual([...sources].sort(), ['consume', 'grant'])
})

// Approve, then amend over the cap: the approval is voided before the request is refused.
await check('S4-18', 'approve, amend over the cap, then consume of the old grant answers 409 voided_after_edit', async () => {
  const id = await request(TERMS)
  await approveOnLens(id)
  assertReceipt(await grant(id, TERMS), 'granted', 200)
  const { at } = await timed(() => say(TEAMMATE, `/amend ${id} 20,000`))
  assert.equal(store.get(id)?.state, 'refused')
  const receipt = await consume(id)
  assertReceipt(receipt, 'voided_after_edit', 409)
  assert.equal(receipt.spent, false)
  assertBody(receipt.detail, { state: 'voided_after_edit', voided_at: at })
  assert.equal(store.grants(id)[0]?.voided_at, receipt.detail?.voided_at)
  assert.equal(store.grants(id)[0]?.consumed_at, null)
})

// Amend to over cap.
await check('S5-08', 'a request amended over the cap answers 409 refused on the gate', async () => {
  const id = await request(TERMS)
  await say(TEAMMATE, `/amend ${id} 20,000`)
  assert.equal(store.get(id)?.state, 'refused')
  const receipt = await grant(id, TERMS)
  assertReceipt(receipt, 'refused', 409)
  assertBody(receipt.detail, { state: 'refused' })
})

await check('S5a-08', 'consume on a refused request answers 409 refused', async () => {
  const id = await request(TERMS)
  await say(TEAMMATE, `/amend ${id} 20,000`)
  const answer = await rawConsume(id, { grant_id: fakeGrantId(), terms_hash: HASH, receipt_ref: 'receipt-replay-refused' })
  assert.equal(answer.status, 409)
  assertBody(answer.body, { state: 'refused' })
})

await check('S5-09', 'a request that does not exist answers 404 unknown on the gate', async () => {
  const receipt = await grant(999_999, TERMS)
  assertReceipt(receipt, 'unknown', 404)
  assertBody(receipt.detail, { state: 'unknown' })
})

await check('S5-10', 'a missing terms_hash or a bad route parameter answers 400 bad_request on the gate', async () => {
  const id = await request(TERMS)
  for (const path of [`/api/requests/${id}/grant`, `/api/requests/abc/grant?terms_hash=${HASH}`, `/api/requests/${id}/grant?terms_hash=NOT-HEX`]) {
    const answer = await call('GET', path)
    assert.equal(answer.status, 400, path)
    assertBody(answer.body, { state: 'bad_request' })
  }
})

await check('S5a-09', 'a missing body field or a bad route parameter answers 400 bad_request on consume', async () => {
  const id = await request(TERMS)
  const full = { grant_id: fakeGrantId(), terms_hash: HASH, receipt_ref: 'receipt-replay-bad' }
  for (const field of ['grant_id', 'terms_hash', 'receipt_ref'] as const) {
    const { [field]: _dropped, ...rest } = full
    const answer = await rawConsume(id, rest)
    assert.equal(answer.status, 400, `without ${field}`)
    assertBody(answer.body, { state: 'bad_request' })
  }
  const answer = await rawConsume('abc', full)
  assert.equal(answer.status, 400)
  assertBody(answer.body, { state: 'bad_request' })
})

await check('S5a-10', 'consume while pending (no grant yet) or for no such request answers 404 unknown', async () => {
  const id = await request(TERMS)
  const pending = await rawConsume(id, { grant_id: fakeGrantId(), terms_hash: HASH, receipt_ref: 'receipt-replay-pending' })
  assert.equal(pending.status, 404)
  assertBody(pending.body, { state: 'unknown' })
  const missing = await rawConsume(999_999, { grant_id: fakeGrantId(), terms_hash: HASH, receipt_ref: 'receipt-replay-missing' })
  assert.equal(missing.status, 404)
  assertBody(missing.body, { state: 'unknown' })
  assert.equal((await consume(id)).state, 'no_grant')
  // No grant row for this grant id on an approved request with the current hash: no such grant.
  await approveOnLens(id)
  const madeUp = await rawConsume(id, { grant_id: fakeGrantId(), terms_hash: HASH, receipt_ref: 'receipt-replay-made-up' })
  assert.equal(madeUp.status, 404)
  assertBody(madeUp.body, { state: 'unknown' })
  assert.equal(store.get(id)?.state, 'approved')
})

// The approve window is cut (TC29, WINDOW_MS 0): no route stores `approving`. The store's own
// approve step still has it, so these two lines set it through the store, not a route.
await check('S5a-07', 'approving (set in the store; no route reaches it after the window cut): consume answers 409 approving', async () => {
  const id = await request(TERMS)
  const approving = store.approve({
    requestId: id,
    attemptId: 'replay-attempt',
    termsHash: HASH,
    version: 1,
    paired: true,
    approver: true,
    actor: String(APPROVER.id),
    source: 'lens',
    now: new Date(),
  })
  assert.equal(approving.state, 'approving')
  const answer = await rawConsume(id, { grant_id: fakeGrantId(), terms_hash: HASH, receipt_ref: 'receipt-replay-approving' })
  assert.equal(answer.status, 409)
  assertBody(answer.body, { state: 'approving' })
  await check('S5-01', 'approving (set in the store): the gate still answers 202 pending, no grant yet', async () => {
    assertReceipt(await grant(id, TERMS), 'pending', 202)
    assert.equal(store.grants(id).length, 0)
  })
})

// Decision refusals (§4, §9).
await check('§9-NOT_PAIRED', 'a lens decision with no device token answers 401 NOT_PAIRED with one lens line', async () => {
  const id = await request(TERMS)
  const mark = refusals().length
  const answer = await decide(id, 'approve', HASH, null)
  assert.equal(answer.status, 401)
  assertBody(answer.body, { state: 'refused', code: 'NOT_PAIRED' })
  assertRefusalLine('NOT_PAIRED', mark, { source: 'lens', status: 401, actor: 'unknown', requestId: null })
  // A made-up token is unpaired too, never a session.
  const unknownMark = refusals().length
  const unknown = await decide(id, 'approve', HASH, randomBytes(32).toString('hex'))
  assert.equal(unknown.status, 401)
  assertBody(unknown.body, { state: 'refused', code: 'NOT_PAIRED' })
  assertRefusalLine('NOT_PAIRED', unknownMark, { source: 'lens', status: 401, actor: 'unknown', requestId: null })
  assert.equal(store.get(id)?.state, 'pending')
  assert.equal(store.grants(id).length, 0)
})

await check('§9-ALREADY_DECIDED', 'a second approve on an approved request answers 409 ALREADY_DECIDED with one lens line', async () => {
  const id = await request(TERMS)
  await approveOnLens(id)
  const before = store.grants(id)
  const mark = refusals().length
  const answer = await decide(id, 'approve', HASH)
  assert.equal(answer.status, 409)
  assertBody(answer.body, { state: 'refused', code: 'ALREADY_DECIDED' })
  assertRefusalLine('ALREADY_DECIDED', mark, lensLine(409, id))
  assert.deepEqual(store.grants(id), before)
})

await check('§9-NOT_APPROVER', '/hold from the teammate is refused NOT_APPROVER and the request stays pending', async () => {
  const id = await request(TERMS)
  const mark = refusals().length
  const outcome = await say(TEAMMATE, `/hold ${id}`)
  assert.equal((outcome as { result?: string }).result, 'refused')
  assertRefusalLine('NOT_APPROVER', mark, { source: 'telegram', status: 403, actor: TEAMMATE_ID, requestId: id })
  assert.equal(store.get(id)?.state, 'pending')
})

await check('§9-NOT_ORIGINAL_REQUESTER', '/amend from someone other than the requester is refused NOT_ORIGINAL_REQUESTER', async () => {
  const id = await request(TERMS)
  const mark = refusals().length
  const outcome = await say(APPROVER, `/amend ${id} 8,100`)
  assert.equal((outcome as { result?: string }).result, 'refused')
  assertRefusalLine('NOT_ORIGINAL_REQUESTER', mark, { source: 'telegram', status: 403, actor: APPROVER_ID, requestId: id })
  assert.equal(store.get(id)?.termsHash, HASH)
})

// §8 voice, in process: recognised text goes straight into the voice command, so no speech engine
// runs and the replay opens no test endpoint. The text stands for what speech-to-text returned.
await check('§8-voice', 'voice: recognised text only: "hold" holds through the decision module from voice; "approve" decides nothing (TC29)', async () => {
  const caller = { approver: true, actor: APPROVER_ID, actorName: 'Approver (test)' }
  const id = await request(TERMS)
  const approve = applyVoiceCommand({ store, ...(intake.cards === undefined ? {} : { cards: intake.cards }), caller, requestId: id, termsHash: HASH, speech: { text: 'approve', confidence: 1, delay_ms: 0 }, now: new Date() })
  assert.equal(approve.action, 'none')
  assert.equal(approve.decision, null)
  assert.equal(store.get(id)?.state, 'pending')
  assert.equal(store.grants(id).length, 0)
  const hold = applyVoiceCommand({ store, ...(intake.cards === undefined ? {} : { cards: intake.cards }), caller, requestId: id, termsHash: HASH, speech: { text: 'hold', confidence: 1, delay_ms: 0 }, now: new Date() })
  await store.outbox.drain()
  assert.equal(hold.action, 'hold')
  assert.deepEqual(hold.decision, { state: 'held', request_id: id })
  assert.equal(store.get(id)?.state, 'held')
  const signals = store.lensSignals(new Date())
  assert.equal(signals.heard?.action, 'hold')
  assert.equal(signals.lastEvent?.kind === 'held' ? signals.lastEvent.source : null, 'voice')
})

// §9 `at` on every line, after every other row has written its lines.
const ISO_MS = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/
const wholeSecond = (ms: number): number => Math.floor(ms / 1000) * 1000
/**
 * The stated tolerance. The backend and the replay share one clock, so a line has none: it is
 * stamped no earlier than the run start or the line above it, and no later than this check. The
 * one exception is a `telegram` line: it carries the Telegram message's time, which is whole
 * seconds, so it is compared with the run start and the line above cut to the whole second.
 */
await check('§9-at', "every refusal line has an ISO 'at' inside the run, never before the line above (telegram: to the whole second)", () => {
  const lines = refusals()
  const until = Date.now()
  assert.ok(lines.length > 0, 'no refusal lines')
  let previous = runStartedAt
  for (const [index, line] of lines.entries()) {
    const where = `line ${index + 1} (${line.code} ${line.source})`
    assert.match(String(line.at), ISO_MS, `${where} at ${String(line.at)} is not ISO`)
    const ms = Date.parse(line.at)
    const cut = line.source === 'telegram' ? wholeSecond : (value: number): number => value
    assert.ok(ms >= cut(runStartedAt) && ms <= until, `${where} at ${line.at} is not between ${new Date(cut(runStartedAt)).toISOString()} and ${new Date(until).toISOString()}`)
    assert.ok(ms >= cut(previous), `${where} at ${line.at} is before the line above it (${new Date(previous).toISOString()})`)
    previous = ms
  }
})

// A fact this replay does not check; the run never ends with a bare ALL PASS while one remains.
const NOT_CHECKED = ['NOT CHECKED HERE: strict time order across a Telegram line (no test covers this; see README Known limits)']
for (const line of NOT_CHECKED) process.stdout.write(`${line}\n`)

// ------------------------------------------------------------------ stop the backend

server.closeAllConnections()
await new Promise<void>((done) => server.close(() => done()))
store.close()
if (failures === 0) {
  rmSync(dir, { recursive: true, force: true })
  process.stdout.write(`PASS (${NOT_CHECKED.length} not checked by replay)\n`)
} else {
  // Keep the store, the backend log, refusals.log and the receipts for a failed run.
  process.stdout.write(`${failures} FAIL (store, logs and receipts kept in ${dir})\n`)
}
process.exit(failures === 0 ? 0 : 1)
