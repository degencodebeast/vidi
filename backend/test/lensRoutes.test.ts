import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { request, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import type { LensPayload, LensResponse, RefusalRecord } from '../src/contract.ts'
import { loadConfig } from '../src/config.ts'
import { startHttp } from '../src/http.ts'
import { createIntake } from '../src/intake.ts'
import { buildLensView } from '../src/lensView.ts'
import { createPairing, handlePairCommand, type Pairing } from '../src/pairing.ts'
import { DecisionStore } from '../src/store.ts'
import type { TelegramPort } from '../src/telegram.ts'
import { termsHash, type Terms } from '../src/terms.ts'

const CHAT = -100
const APPROVER = '11'
const TOKEN = 'a'.repeat(64)
const VENDOR_A: Terms = { amountMinor: 7_800_000_000, currency: 'USDC', payee: 'Test Vendor A', reason: 'Q4 hosting' }
const VENDOR_A_MORE: Terms = { ...VENDOR_A, amountMinor: 8_200_000_000 }
const HASH_A = termsHash(VENDOR_A)

type Sent = { chatId: number; text: string; replyToMessageId?: number }
type Edited = { chatId: number; messageId: number; text: string }

/** The fake Telegram port: records each send and edit the outbox makes; message ids start at 1001. */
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

type Fixture = {
  base: string
  telegram: ReturnType<typeof fakeTelegram>
  cards: NonNullable<ReturnType<typeof createIntake>['cards']>
  store: DecisionStore
  pairing: Pairing
  server: Server
  config: ReturnType<typeof loadConfig>
  dbPath: string
  logPath: string
  /** Moves the backend clock (decisions and lens views) by this many milliseconds. */
  shift(ms: number): void
  now(): Date
  close(): Promise<void>
}

async function open({
  approvers = [APPROVER],
  paired = true,
  lensHoldMs,
}: { approvers?: string[]; paired?: boolean; lensHoldMs?: number } = {}): Promise<Fixture> {
  const dir = mkdtempSync(join(tmpdir(), 'aoh-lens-routes-'))
  const dbPath = join(dir, 'aoh.sqlite')
  const logPath = join(dir, 'refusals.log')
  let offset = 0
  const now = (): Date => new Date(Date.now() + offset)
  const store = new DecisionStore(dbPath, { refusalsPath: logPath, outbox: { clock: () => now().getTime() } })
  const telegram = fakeTelegram()
  const config = loadConfig({
    TELEGRAM_BOT_TOKEN: 'test-token',
    TELEGRAM_BOT_USERNAME: 'aoh_test_team_bot',
    TELEGRAM_GROUP_CHAT_ID: String(CHAT),
    TELEGRAM_APPROVER_USER_ID: APPROVER,
    TELEGRAM_TEST_TEAMMATE_USER_ID: '22',
  })
  const intake = createIntake({
    config,
    store,
    telegram: telegram.port,
    startedAt: now(),
    clock: now,
  })
  const pairing = createPairing({
    store,
    approver: APPROVER,
    now,
    generateCode: () => '123456',
    generateToken: () => TOKEN,
  })
  if (paired) {
    // The display name comes from the approver's own `/pair` message (§10 names).
    pairing.issueCode({ now: now(), approverName: 'Magic' })
    const result = pairing.pair({ code: '123456' })
    assert.equal(result.status, 200)
  }
  const server = startHttp({
    store,
    pairing,
    approvers,
    ...(intake.cards === undefined ? {} : { cards: intake.cards }),
    port: 0,
    now,
    ...(lensHoldMs === undefined ? {} : { lensHoldMs }),
  })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  return {
    base: `http://127.0.0.1:${address.port}`,
    telegram,
    cards: intake.cards as NonNullable<typeof intake.cards>,
    store,
    pairing,
    server,
    config,
    dbPath,
    logPath,
    shift: (ms) => {
      offset += ms
    },
    now,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      store.close()
    },
  }
}

function createRequest(fixture: Fixture, terms: Terms = VENDOR_A): number {
  return fixture.store.create({
    chatId: CHAT,
    requester: 'Test requester',
    requesterKind: 'human',
    requestMessageId: 5,
    terms,
    now: fixture.now(),
    valid: true,
    actor: 'Test requester',
    source: 'telegram',
  }).requestId
}

type Answer = { status: number; body: Record<string, unknown> }

async function decide(
  fixture: Fixture,
  id: number | string,
  body: unknown,
  token: string | null = TOKEN,
): Promise<Answer> {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (token !== null) headers['x-device-token'] = token
  const res = await fetch(`${fixture.base}/api/requests/${id}/decision`, {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}

async function lens(fixture: Fixture, { token = TOKEN, after }: { token?: string | null; after?: string } = {}): Promise<LensResponse> {
  const headers: Record<string, string> = {}
  if (token !== null) headers['x-device-token'] = token
  const query = after === undefined ? '' : `?after=${after}`
  const res = await fetch(`${fixture.base}/api/lens${query}`, { headers })
  assert.equal(res.status, 200)
  return (await res.json()) as LensResponse
}

async function pairedLens(fixture: Fixture, after?: string): Promise<LensPayload> {
  const view = await lens(fixture, after === undefined ? {} : { after })
  assert.equal(view.paired, true)
  return view as LensPayload
}

/** The committed `refusals.log` lines, after the outbox has drained. */
async function logLines(fixture: Fixture): Promise<RefusalRecord[]> {
  await fixture.store.outbox.drain()
  if (!existsSync(fixture.logPath)) return []
  return readFileSync(fixture.logPath, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as RefusalRecord)
}

/** A raw POST so an oversize body is sent in full; `fetch` may reset before the server answers. */
function rawPost(base: string, path: string, body: string, token: string | null): Promise<{ status: number | string; body: string }> {
  const url = new URL(`${base}${path}`)
  return new Promise((resolve) => {
    const headers: Record<string, string | number> = {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(body),
    }
    if (token !== null) headers['x-device-token'] = token
    const req = request({ host: url.hostname, port: url.port, path: url.pathname, method: 'POST', headers }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', (error: NodeJS.ErrnoException) => resolve({ status: error.code ?? 'error', body: '' }))
    req.end(body)
  })
}

/** Posts the request's card through the outbox, as the intake does, and waits until it is sent. */
async function postCard(fixture: Fixture, id: number): Promise<number> {
  fixture.store.runQueued(fixture.now(), (enqueue) => fixture.cards.postCard({ requestId: id }, enqueue))
  await fixture.store.outbox.drain()
  const cardMessageId = fixture.store.get(id)?.cardMessageId
  assert.equal(typeof cardMessageId, 'number')
  return cardMessageId as number
}

// ---------------------------------------------------------------- approve (TC29: commits at once)

test('S4-03 a lens approve commits at once and the grant answers 200', async () => {
  const fixture = await open()
  try {
    const id = createRequest(fixture)
    const answer = await decide(fixture, id, { action: 'approve', terms_hash: HASH_A })

    assert.equal(answer.status, 200)
    assert.equal(answer.body.state, 'approved')
    assert.equal(answer.body.request_id, id)
    assert.equal(typeof answer.body.grant_id, 'string')
    assert.equal(fixture.store.get(id)?.state, 'approved')

    const gate = fixture.store.checkGrant({ requestId: id, termsHash: HASH_A })
    assert.equal(gate.status, 200)
    assert.equal(gate.state, 'granted')
    assert.equal(gate.grantId, answer.body.grant_id)

    const view = await pairedLens(fixture)
    assert.equal(view.queue_count, 0)
    assert.equal(view.window, null)
    assert.equal(view.last_event?.kind, 'approved')
    assert.equal(view.last_decision?.state, 'approved')
  } finally {
    await fixture.close()
  }
})

test('S4-35 a store error on the approve leaves pending, no grant, approve_failed', async () => {
  const fixture = await open()
  try {
    const id = createRequest(fixture)
    const side = new DatabaseSync(fixture.dbPath)
    side.exec("CREATE TRIGGER fail_grant BEFORE INSERT ON grants BEGIN SELECT RAISE(ABORT, 'test store error'); END")

    const failed = await decide(fixture, id, { action: 'approve', terms_hash: HASH_A })
    assert.equal(failed.status, 503)
    assert.deepEqual(failed.body, { state: 'unavailable' })
    assert.equal(fixture.store.get(id)?.state, 'pending')
    assert.deepEqual(fixture.store.grants(id), [])
    assert.equal(fixture.store.checkGrant({ requestId: id, termsHash: HASH_A }).status, 202)

    const view = await pairedLens(fixture)
    assert.deepEqual(view.last_event, { kind: 'approve_failed', request_id: id })
    assert.equal(view.cards[0]?.id, id)
    assert.equal(view.cards[0]?.state, 'pending')

    // The approver taps again once the store works: the request approves.
    side.exec('DROP TRIGGER fail_grant')
    side.close()
    const retried = await decide(fixture, id, { action: 'approve', terms_hash: HASH_A })
    assert.equal(retried.status, 200)
    assert.equal(retried.body.state, 'approved')
  } finally {
    await fixture.close()
  }
})

test('S4-12 a second approve right after the first answers 409 ALREADY_DECIDED and keeps the one grant', async () => {
  const fixture = await open()
  try {
    const id = createRequest(fixture)
    const first = await decide(fixture, id, { action: 'approve', terms_hash: HASH_A })
    const second = await decide(fixture, id, { action: 'approve', terms_hash: HASH_A })

    assert.equal(first.status, 200)
    assert.equal(second.status, 409)
    assert.deepEqual(second.body, { state: 'refused', code: 'ALREADY_DECIDED' })
    assert.equal(fixture.store.grants(id).length, 1)
    assert.equal(fixture.store.checkGrant({ requestId: id, termsHash: HASH_A }).grantId, first.body.grant_id)
  } finally {
    await fixture.close()
  }
})

test('S4-22 an approve on an approved request answers 409 ALREADY_DECIDED with its own refusal line', async () => {
  const fixture = await open()
  try {
    const id = createRequest(fixture)
    await decide(fixture, id, { action: 'approve', terms_hash: HASH_A })
    fixture.shift(10_000)
    const again = await decide(fixture, id, { action: 'approve', terms_hash: HASH_A })

    assert.equal(again.status, 409)
    assert.deepEqual(again.body, { state: 'refused', code: 'ALREADY_DECIDED' })
    assert.equal(fixture.store.get(id)?.state, 'approved')
    const lines = await logLines(fixture)
    assert.deepEqual(
      lines.map((line) => [line.code, line.http_status, line.request_id, line.source]),
      [['ALREADY_DECIDED', 409, id, 'lens']],
    )
    const view = await pairedLens(fixture)
    assert.equal(view.last_event?.kind, 'refused')
    if (view.last_event?.kind === 'refused') {
      assert.equal(view.last_event.code, 'ALREADY_DECIDED')
      assert.equal(view.last_event.request_id, id)
      assert.equal(view.last_event.fields.state, 'approved')
    }
  } finally {
    await fixture.close()
  }
})

test('S4-21 an approve on a held request answers 409 ALREADY_DECIDED and stays held', async () => {
  const fixture = await open()
  try {
    const id = createRequest(fixture)
    await decide(fixture, id, { action: 'hold', terms_hash: HASH_A })
    const approve = await decide(fixture, id, { action: 'approve', terms_hash: HASH_A })

    assert.equal(approve.status, 409)
    assert.deepEqual(approve.body, { state: 'refused', code: 'ALREADY_DECIDED' })
    assert.equal(fixture.store.get(id)?.state, 'held')
    assert.deepEqual(fixture.store.grants(id), [])
  } finally {
    await fixture.close()
  }
})

test('S4-28 an approve with a hash that is not current answers 409 STALE_TERMS and the lens keeps the current terms', async () => {
  const fixture = await open()
  try {
    const id = createRequest(fixture)
    fixture.store.amend({
      requestId: id,
      terms: VENDOR_A_MORE,
      overCap: false,
      originalRequester: true,
      actor: 'Test requester',
      source: 'telegram',
      now: fixture.now(),
    })
    const stale = await decide(fixture, id, { action: 'approve', terms_hash: HASH_A })

    assert.equal(stale.status, 409)
    assert.deepEqual(stale.body, { state: 'refused', code: 'STALE_TERMS' })
    assert.equal(fixture.store.get(id)?.state, 'pending')
    assert.deepEqual(fixture.store.grants(id), [])
    const view = await pairedLens(fixture)
    assert.equal(view.cards[0]?.terms_hash, termsHash(VENDOR_A_MORE))
    assert.equal(view.cards[0]?.amount_display, '8,200 USDC')
  } finally {
    await fixture.close()
  }
})

// ---------------------------------------------------------------- hold, why, cancel

test('S4-13 a lens hold on a pending request holds it at once and the lens shows held', async () => {
  const fixture = await open()
  try {
    const id = createRequest(fixture)
    const hold = await decide(fixture, id, { action: 'hold', terms_hash: HASH_A })

    assert.equal(hold.status, 200)
    assert.deepEqual(hold.body, { state: 'held', request_id: id })
    assert.equal(fixture.store.get(id)?.state, 'held')
    assert.equal(fixture.store.checkGrant({ requestId: id, termsHash: HASH_A }).state, 'held')
    const view = await pairedLens(fixture)
    assert.equal(view.queue_count, 0)
    assert.equal(view.last_event?.kind, 'held')
    if (view.last_event?.kind === 'held') {
      assert.equal(view.last_event.request_id, id)
      assert.equal(view.last_event.amount_display, '7,800 USDC')
      assert.equal(view.last_event.payee, 'Test Vendor A')
    }
  } finally {
    await fixture.close()
  }
})

test('S4-13 a lens hold queues the HELD thread reply and the card edit', async () => {
  const fixture = await open()
  try {
    const id = createRequest(fixture)
    const cardMessageId = await postCard(fixture, id)
    const hold = await decide(fixture, id, { action: 'hold', terms_hash: HASH_A })
    assert.equal(hold.status, 200)
    await fixture.store.outbox.drain()

    assert.deepEqual(fixture.telegram.sent.slice(1), [
      { chatId: CHAT, text: `HELD #${id} Test Vendor A: not now`, replyToMessageId: cardMessageId },
    ])
    assert.equal(fixture.telegram.edited.length, 1)
    assert.equal(fixture.telegram.edited[0]?.messageId, cardMessageId)
    assert.match(fixture.telegram.edited[0]?.text ?? '', new RegExp(`^\\[HELD\\] #${id} \\| 7,800 USDC -> Test Vendor A \\| by Magic `))

    // A why from the lens posts "Why?" in the thread and edits no card (S4-30).
    const other = createRequest(fixture, VENDOR_A_MORE)
    await postCard(fixture, other)
    await decide(fixture, other, { action: 'why', terms_hash: termsHash(VENDOR_A_MORE) })
    await fixture.store.outbox.drain()
    assert.equal(fixture.telegram.sent.length, 4)
    assert.equal(fixture.telegram.sent.at(-1)?.text, 'Why is this needed? Reply to this message. (asked from the glasses)')
    assert.equal(fixture.telegram.edited.length, 1)
  } finally {
    await fixture.close()
  }
})

test('S4-20 a lens hold after approval edits the card to held before spend', async () => {
  const fixture = await open()
  try {
    const id = createRequest(fixture)
    const cardMessageId = await postCard(fixture, id)
    await decide(fixture, id, { action: 'approve', terms_hash: HASH_A })
    await fixture.store.outbox.drain()
    assert.match(fixture.telegram.edited[0]?.text ?? '', new RegExp(`^\\[APPROVED\\] #${id} \\| 7,800 USDC -> Test Vendor A \\| by Magic `))

    fixture.shift(5_000)
    await decide(fixture, id, { action: 'hold', terms_hash: HASH_A })
    await fixture.store.outbox.drain()
    assert.deepEqual(fixture.telegram.sent.at(-1), {
      chatId: CHAT,
      text: `HELD #${id} Test Vendor A: not now`,
      replyToMessageId: cardMessageId,
    })
    assert.equal(fixture.telegram.edited.length, 2)
    assert.equal(fixture.telegram.edited[1]?.messageId, cardMessageId)
    assert.match(fixture.telegram.edited[1]?.text ?? '', new RegExp(`^\\[HELD BEFORE SPEND\\] #${id} \\| 7,800 USDC \\| approval withdrawn `))
  } finally {
    await fixture.close()
  }
})

test('S4-07 a hold right after a lens approve finds approved, not approving, and the grant never spends', async () => {
  const fixture = await open()
  try {
    const id = createRequest(fixture)
    const approve = await decide(fixture, id, { action: 'approve', terms_hash: HASH_A })
    assert.equal(approve.body.state, 'approved')
    const hold = await decide(fixture, id, { action: 'hold', terms_hash: HASH_A })

    assert.equal(hold.status, 200)
    assert.equal(hold.body.state, 'held')
    assert.equal(fixture.store.attempts(id).length, 0)
    const consume = fixture.store.consume({
      requestId: id,
      grantId: String(approve.body.grant_id),
      termsHash: HASH_A,
      receiptRef: 'test-receipt',
      now: fixture.now(),
      actor: 'runner',
      source: 'consume',
    })
    assert.equal(consume.state, 'held_after_approval')
  } finally {
    await fixture.close()
  }
})

test('S4-20 a lens hold after approval revokes the grant and the lens shows held before spend', async () => {
  const fixture = await open()
  try {
    const id = createRequest(fixture)
    const approve = await decide(fixture, id, { action: 'approve', terms_hash: HASH_A })
    fixture.shift(5_000)
    const hold = await decide(fixture, id, { action: 'hold', terms_hash: HASH_A })

    assert.equal(hold.status, 200)
    assert.deepEqual(hold.body, { state: 'held', request_id: id })
    const [grant] = fixture.store.grants(id)
    assert.equal(grant?.grant_id, approve.body.grant_id)
    assert.notEqual(grant?.revoked_at, null)
    assert.equal(grant?.consumed_at, null)
    assert.equal(fixture.store.checkGrant({ requestId: id, termsHash: HASH_A }).status, 403)
    const view = await pairedLens(fixture)
    assert.equal(view.last_event?.kind, 'held_before_spend')
  } finally {
    await fixture.close()
  }
})

test('S4-30 a lens why leaves the state unchanged and sets why_asked on the card', async () => {
  const fixture = await open()
  try {
    const id = createRequest(fixture)
    const why = await decide(fixture, id, { action: 'why', terms_hash: HASH_A })

    assert.equal(why.status, 200)
    assert.deepEqual(why.body, { state: 'pending', request_id: id })
    assert.equal(fixture.store.get(id)?.state, 'pending')
    const view = await pairedLens(fixture)
    assert.equal(view.cards[0]?.why_asked, true)
    assert.equal(view.last_event, null)

    await decide(fixture, id, { action: 'approve', terms_hash: HASH_A })
    const whyApproved = await decide(fixture, id, { action: 'why', terms_hash: HASH_A })
    assert.equal(whyApproved.status, 200)
    assert.equal(whyApproved.body.state, 'approved')
    assert.equal(fixture.store.get(id)?.state, 'approved')
    assert.deepEqual(await logLines(fixture), [])
  } finally {
    await fixture.close()
  }
})

test('S4-30 a lens why posts Why? asked from the glasses', async () => {
  const fixture = await open()
  try {
    const id = createRequest(fixture)
    const cardMessageId = await postCard(fixture, id)

    const why = await decide(fixture, id, { action: 'why', terms_hash: HASH_A })
    await fixture.store.outbox.drain()

    assert.equal(why.status, 200)
    assert.deepEqual(fixture.telegram.sent.slice(1), [
      { chatId: CHAT, text: 'Why is this needed? Reply to this message. (asked from the glasses)', replyToMessageId: cardMessageId },
    ])
    assert.equal(fixture.telegram.edited.length, 0)
    // The post's message id is kept, so the requester's reply to it reaches the lens (§10).
    assert.equal(fixture.store.whyMessage({ chatId: CHAT, messageId: 1002 })?.requestId, id)

    // A refused lens why (stale terms) posts nothing.
    await decide(fixture, id, { action: 'why', terms_hash: termsHash(VENDOR_A_MORE) })
    await fixture.store.outbox.drain()
    assert.equal(fixture.telegram.sent.length, 2)
  } finally {
    await fixture.close()
  }
})

test('S4-31 a lens why on a consumed request is refused ALREADY_CONSUMED and posts no Why?', async () => {
  const fixture = await open()
  try {
    const id = createRequest(fixture)
    await postCard(fixture, id)
    const approve = await decide(fixture, id, { action: 'approve', terms_hash: HASH_A })
    const consume = fixture.store.consume({
      requestId: id,
      grantId: String(approve.body.grant_id),
      termsHash: HASH_A,
      receiptRef: 'test-receipt',
      now: fixture.now(),
      actor: 'runner',
      source: 'consume',
    })
    assert.equal(consume.state, 'consumed')
    await fixture.store.outbox.drain()
    const sends = fixture.telegram.sent.length
    const refusals = fixture.store.refusals().length

    const why = await decide(fixture, id, { action: 'why', terms_hash: HASH_A })
    await fixture.store.outbox.drain()

    assert.equal(why.body.code, 'ALREADY_CONSUMED')
    assert.equal(fixture.store.get(id)?.state, 'consumed')
    assert.equal(fixture.store.get(id)?.whyAsked, false)
    assert.equal(fixture.telegram.sent.length, sends)
    assert.equal(fixture.telegram.sent.some((row) => row.text.startsWith('Why is this needed?')), false)
    assert.equal(fixture.store.refusals().length, refusals + 1)
    assert.equal(fixture.store.refusals().at(-1)?.code, 'ALREADY_CONSUMED')
  } finally {
    await fixture.close()
  }
})

test('S4-32 a cancel after an approve answers 200 and writes nothing', async () => {
  const fixture = await open()
  try {
    const id = createRequest(fixture)
    await decide(fixture, id, { action: 'approve', terms_hash: HASH_A })
    const before = {
      request: fixture.store.get(id),
      grants: fixture.store.grants(id),
      attempts: fixture.store.attempts(id),
      refusals: fixture.store.refusals(),
      lens: { ...(await pairedLens(fixture)), server_time: '' },
    }
    const cancel = await decide(fixture, id, { action: 'cancel', terms_hash: HASH_A })

    assert.equal(cancel.status, 200)
    assert.deepEqual(cancel.body, { state: 'approved' })
    assert.deepEqual(fixture.store.get(id), before.request)
    assert.deepEqual(fixture.store.grants(id), before.grants)
    assert.deepEqual(fixture.store.attempts(id), before.attempts)
    assert.deepEqual(fixture.store.refusals(), before.refusals)
    assert.deepEqual({ ...(await pairedLens(fixture)), server_time: '' }, before.lens)

    // A cancel on a pending request with any hash answers the same way.
    const other = createRequest(fixture, VENDOR_A_MORE)
    const pendingCancel = await decide(fixture, other, { action: 'cancel', terms_hash: HASH_A })
    assert.equal(pendingCancel.status, 200)
    assert.deepEqual(pendingCancel.body, { state: 'pending' })
    assert.equal(fixture.store.get(other)?.state, 'pending')
    assert.deepEqual(await logLines(fixture), [])
  } finally {
    await fixture.close()
  }
})

// ---------------------------------------------------------------- §8 auth by route, §9 codes

test('S4-26 a paired token that is not the allowlisted approver gets 403 NOT_APPROVER for hold, why and approve', async () => {
  const fixture = await open({ approvers: ['99'] })
  try {
    const id = createRequest(fixture)
    for (const action of ['hold', 'why', 'approve'] as const) {
      const answer = await decide(fixture, id, { action, terms_hash: HASH_A })
      assert.equal(answer.status, 403, action)
      assert.deepEqual(answer.body, { state: 'refused', code: 'NOT_APPROVER' }, action)
    }
    assert.equal(fixture.store.get(id)?.state, 'pending')
    assert.equal(fixture.store.get(id)?.whyAsked, false)
    const lines = await logLines(fixture)
    assert.deepEqual(
      lines.map((line) => [line.code, line.http_status, line.request_id, line.source]),
      [
        ['NOT_APPROVER', 403, id, 'lens'],
        ['NOT_APPROVER', 403, id, 'lens'],
        ['NOT_APPROVER', 403, id, 'lens'],
      ],
    )
  } finally {
    await fixture.close()
  }
})

test('§9 NOT_PAIRED every decision action with no token answers 401 before any lookup', async () => {
  const fixture = await open()
  try {
    const id = createRequest(fixture)
    for (const action of ['approve', 'hold', 'why', 'cancel'] as const) {
      const answer = await decide(fixture, id, { action, terms_hash: HASH_A }, null)
      assert.equal(answer.status, 401, action)
      assert.deepEqual(answer.body, { state: 'refused', code: 'NOT_PAIRED' }, action)
    }
    assert.equal(fixture.store.get(id)?.state, 'pending')

    const unknownRequest = await decide(fixture, 999, { action: 'hold', terms_hash: HASH_A }, null)
    assert.equal(unknownRequest.status, 401)
    const badBody = await decide(fixture, id, '{not json', null)
    assert.equal(badBody.status, 401)
    const badParam = await decide(fixture, 'abc', { action: 'hold', terms_hash: HASH_A }, null)
    assert.equal(badParam.status, 401)
    const unknownToken = await decide(fixture, id, { action: 'approve', terms_hash: HASH_A }, 'b'.repeat(64))
    assert.equal(unknownToken.status, 401)
    assert.deepEqual(unknownToken.body, { state: 'refused', code: 'NOT_PAIRED' })
    assert.equal(fixture.store.get(id)?.state, 'pending')
  } finally {
    await fixture.close()
  }
})

test('§9 NOT_PAIRED one call writes one refusals.log line', async () => {
  const fixture = await open()
  try {
    const id = createRequest(fixture)
    const answer = await decide(fixture, id, { action: 'approve', terms_hash: HASH_A }, null)
    assert.equal(answer.status, 401)
    const lines = await logLines(fixture)
    assert.equal(lines.length, 1)
    assert.equal(lines[0]?.code, 'NOT_PAIRED')
    assert.equal(lines[0]?.http_status, 401)
    assert.equal(lines[0]?.source, 'lens')
    assert.equal(lines[0]?.request_id, undefined)
  } finally {
    await fixture.close()
  }
})

test('§8 auth a decision with a token but a bad route parameter or body answers 400 bad_request', async () => {
  const fixture = await open()
  try {
    const id = createRequest(fixture)
    const cases: [number | string, unknown][] = [
      ['abc', { action: 'hold', terms_hash: HASH_A }],
      [id, '{not json'],
      [id, { action: 'ask', terms_hash: HASH_A }],
      [id, { action: 'approve' }],
      [id, { action: 'approve', terms_hash: HASH_A.toUpperCase() }],
      [id, ['approve']],
    ]
    for (const [param, body] of cases) {
      const answer = await decide(fixture, param, body)
      assert.equal(answer.status, 400, JSON.stringify(body))
      assert.deepEqual(answer.body, { state: 'bad_request' })
    }
    assert.equal(fixture.store.get(id)?.state, 'pending')
    assert.deepEqual(await logLines(fixture), [])
  } finally {
    await fixture.close()
  }
})

test('§8 auth an oversize decision body answers 400 bad_request, never a socket reset', async () => {
  const fixture = await open()
  try {
    const id = createRequest(fixture)
    const huge = JSON.stringify({ action: 'approve', terms_hash: HASH_A, pad: 'x'.repeat(200_000) })
    const answer = await rawPost(fixture.base, `/api/requests/${id}/decision`, huge, TOKEN)
    assert.equal(answer.status, 400)
    assert.deepEqual(JSON.parse(answer.body), { state: 'bad_request' })
    assert.equal(fixture.store.get(id)?.state, 'pending')
  } finally {
    await fixture.close()
  }
})

test('§8 auth an unknown request id with a token answers 404 unknown', async () => {
  const fixture = await open()
  try {
    const answer = await decide(fixture, 999, { action: 'approve', terms_hash: HASH_A })
    assert.equal(answer.status, 404)
    assert.deepEqual(answer.body, { state: 'unknown' })
  } finally {
    await fixture.close()
  }
})

test('§8 auth every OPTIONS preflight answers 204 with CORS for content-type and x-device-token, no token', async () => {
  const fixture = await open()
  try {
    for (const path of ['/api/lens', '/api/requests/1/decision', '/api/pair', '/anything']) {
      const res = await fetch(`${fixture.base}${path}`, {
        method: 'OPTIONS',
        headers: { origin: 'http://lens.test', 'access-control-request-headers': 'content-type, x-device-token' },
      })
      assert.equal(res.status, 204, path)
      assert.equal(res.headers.get('access-control-allow-origin'), '*')
      assert.equal(res.headers.get('access-control-allow-headers'), 'content-type, x-device-token')
      assert.match(res.headers.get('access-control-allow-methods') ?? '', /POST/)
    }
    const decision = await decide(fixture, 999, { action: 'hold', terms_hash: HASH_A })
    assert.equal(decision.status, 404)
    assert.equal(fixture.store.refusals().length, 0)
  } finally {
    await fixture.close()
  }
})

// ---------------------------------------------------------------- GET /api/lens

test('§8 auth GET /api/lens with no token or an unknown token answers 200 {paired: false, version} only', async () => {
  const fixture = await open()
  try {
    createRequest(fixture)
    const none = await lens(fixture, { token: null })
    const unknown = await lens(fixture, { token: 'b'.repeat(64) })
    for (const view of [none, unknown]) {
      assert.deepEqual(Object.keys(view).sort(), ['paired', 'version'])
      assert.equal(view.paired, false)
      assert.equal(typeof view.version, 'string')
    }
    // The walking skeleton payload is gone.
    assert.equal('pending_count' in none, false)
    assert.equal('card' in none, false)

    const paired = await pairedLens(fixture)
    assert.equal(paired.queue_count, 1)
    assert.equal(paired.cards[0]?.payee, 'Test Vendor A')
  } finally {
    await fixture.close()
  }
})

test('§8 window is always null', async () => {
  const fixture = await open()
  try {
    const id = createRequest(fixture)
    assert.equal((await pairedLens(fixture)).window, null)
    await decide(fixture, id, { action: 'approve', terms_hash: HASH_A })
    assert.equal((await pairedLens(fixture)).window, null)
    fixture.shift(1_000)
    assert.equal((await pairedLens(fixture)).window, null)

    // Even an `approving` request (reachable only through the reducer's own command) draws no window.
    const other = createRequest(fixture, VENDOR_A_MORE)
    fixture.store.approve({
      requestId: other,
      attemptId: 'attempt-direct',
      termsHash: termsHash(VENDOR_A_MORE),
      paired: true,
      approver: true,
      actor: APPROVER,
      source: 'lens',
      now: fixture.now(),
    })
    const view = buildLensView({ store: fixture.store, paired: true, now: fixture.now() })
    assert.equal(view.paired, true)
    if (view.paired) assert.equal(view.window, null)
  } finally {
    await fixture.close()
  }
})

test('§8 last_event expires at read time and the long poll returns at expires_at', async () => {
  const fixture = await open()
  try {
    const id = createRequest(fixture)
    const decidedAt = fixture.now()
    await decide(fixture, id, { action: 'hold', terms_hash: HASH_A })

    // Read time: shown before the 3-second expiry, null at it and after it.
    const before = buildLensView({ store: fixture.store, paired: true, now: new Date(decidedAt.getTime() + 2_000) })
    const atExpiry = buildLensView({ store: fixture.store, paired: true, now: new Date(decidedAt.getTime() + 3_100) })
    assert.equal(before.paired && before.last_event?.kind, 'held')
    assert.equal(atExpiry.paired && atExpiry.last_event, null)
    assert.notEqual(before.version, atExpiry.version)

    // Long poll: an unchanged view answers when the event expires, not after the 20 s hold.
    fixture.shift(2_600)
    const current = await pairedLens(fixture)
    assert.equal(current.last_event?.kind, 'held')
    const started = Date.now()
    const next = await pairedLens(fixture, current.version)
    const waited = Date.now() - started
    assert.equal(next.last_event, null)
    assert.notEqual(next.version, current.version)
    assert.ok(waited < 2_000, `the poll waited ${waited} ms`)
  } finally {
    await fixture.close()
  }
})

test('§8 heard expires at read time like last_event', async () => {
  const fixture = await open()
  try {
    createRequest(fixture)
    const at = fixture.now()
    fixture.store.setHeard({ heard: { text: 'hold', delay_ms: 420, action: 'hold' }, now: at })
    const shown = buildLensView({ store: fixture.store, paired: true, now: new Date(at.getTime() + 1_000) })
    const gone = buildLensView({ store: fixture.store, paired: true, now: new Date(at.getTime() + 3_000) })
    assert.equal(shown.paired, true)
    if (shown.paired) {
      assert.deepEqual(shown.heard, {
        text: 'hold',
        delay_ms: 420,
        action: 'hold',
        expires_at: new Date(at.getTime() + 3_000).toISOString(),
      })
    }
    assert.equal(gone.paired && gone.heard, null)
  } finally {
    await fixture.close()
  }
})

test('§8 long poll answers on a version change before the hold ends', async () => {
  const fixture = await open()
  try {
    const current = await pairedLens(fixture)
    const started = Date.now()
    const poll = pairedLens(fixture, current.version)
    setTimeout(() => createRequest(fixture), 100)
    const next = await poll
    assert.equal(next.queue_count, 1)
    assert.ok(Date.now() - started < 2_000)
  } finally {
    await fixture.close()
  }
})

// ---------------------------------------------------------------- no approve path outside the lens route

test('§4 Telegram has no approve route: only the lens decision route calls the approve command', () => {
  const src = fileURLToPath(new URL('../src/', import.meta.url))
  const callers = readdirSync(src)
    .filter((name) => name.endsWith('.ts') && name !== 'store.ts')
    .filter((name) => /\.(approve|lensDecision)\(/.test(readFileSync(join(src, name), 'utf8')))
  // The seed approves its own labelled test history through the same store command; it is no chat path.
  // Voice is hold-only (TC29): it makes the lens decision call with a hold and nothing else.
  assert.deepEqual(callers, ['lensRoutes.ts', 'seedKnownPayee.ts', 'voiceRoute.ts'])
  const voiceActions = readFileSync(join(src, 'voiceRoute.ts'), 'utf8').match(/action: '[a-z]+'/g) ?? []
  assert.deepEqual([...new Set(voiceActions)], ["action: 'hold'"])
  for (const name of ['telegram.ts', 'intake.ts']) {
    const text = readFileSync(join(src, name), 'utf8')
    assert.doesNotMatch(text, /approve(?!r)/i, name)
  }
})

// ---------------------------------------------------------------- names and shutdown

test('§8 the lens already-decided screen shows the approver display name', async () => {
  const fixture = await open()
  try {
    const approved = createRequest(fixture)
    await decide(fixture, approved, { action: 'approve', terms_hash: HASH_A })
    assert.equal(fixture.store.grants(approved)[0]?.decided_by, 'Magic')
    await decide(fixture, approved, { action: 'approve', terms_hash: HASH_A })
    const first = await pairedLens(fixture)
    assert.equal(first.last_event?.kind, 'refused')
    if (first.last_event?.kind === 'refused') {
      assert.equal(first.last_event.fields.state, 'approved')
      assert.equal(first.last_event.fields.decided_by, 'Magic')
    }

    const held = createRequest(fixture, VENDOR_A_MORE)
    const heldHash = termsHash(VENDOR_A_MORE)
    await decide(fixture, held, { action: 'hold', terms_hash: heldHash })
    await decide(fixture, held, { action: 'approve', terms_hash: heldHash })
    const second = await pairedLens(fixture)
    assert.equal(second.last_event?.kind, 'refused')
    if (second.last_event?.kind === 'refused') {
      assert.equal(second.last_event.fields.state, 'held')
      assert.equal(second.last_event.fields.decided_by, 'Magic')
    }
  } finally {
    await fixture.close()
  }
})

test("S4-13 a lens hold card shows the paired approver's display name", async () => {
  // Pairs as "Magic" through the approver's own /pair message, then holds from the lens.
  const fixture = await open({ paired: false })
  try {
    await handlePairCommand({
      message: {
        message_id: 1,
        date: Math.floor(fixture.now().getTime() / 1000),
        chat: { id: Number(APPROVER), type: 'private' },
        from: { id: Number(APPROVER), is_bot: false, first_name: 'Magic' },
        text: '/pair',
      },
      config: fixture.config,
      telegram: fixture.telegram.port,
      pairing: fixture.pairing,
      now: fixture.now(),
    })
    assert.equal(fixture.pairing.pair({ code: '123456' }).status, 200)
    const id = createRequest(fixture)
    const cardMessageId = await postCard(fixture, id)
    const hold = await decide(fixture, id, { action: 'hold', terms_hash: HASH_A })
    assert.equal(hold.status, 200)
    await fixture.store.outbox.drain()

    const edit = fixture.telegram.edited.find((row) => row.messageId === cardMessageId)
    assert.match(edit?.text ?? '', new RegExp(`^\\[HELD\\] #${id} \\| 7,800 USDC -> Test Vendor A \\| by Magic `))
    assert.equal(fixture.store.get(id)?.heldBy, 'Magic')
  } finally {
    await fixture.close()
  }
})

test('§8 the paired device keeps the display name from the approver /pair message', async () => {
  const fixture = await open({ paired: false })
  try {
    const outcome = await handlePairCommand({
      message: {
        message_id: 1,
        date: Math.floor(fixture.now().getTime() / 1000),
        chat: { id: Number(APPROVER), type: 'private' },
        from: { id: Number(APPROVER), is_bot: false, first_name: 'Magic' },
        text: '/pair',
      },
      config: fixture.config,
      telegram: fixture.telegram.port,
      pairing: fixture.pairing,
      now: fixture.now(),
    })
    assert.equal(outcome.kind, 'code')
    const paired = fixture.pairing.pair({ code: '123456' })
    assert.equal(paired.status, 200)
    assert.equal(fixture.pairing.device(TOKEN)?.approverName, 'Magic')
  } finally {
    await fixture.close()
  }
})

test('§8 an open long poll at shutdown does not crash the process', async () => {
  const fixture = await open()
  const crashes: unknown[] = []
  const onCrash = (error: unknown): void => {
    crashes.push(error)
  }
  process.on('uncaughtException', onCrash)
  try {
    const current = await pairedLens(fixture)
    const poll = fetch(`${fixture.base}/api/lens?after=${current.version}`, { headers: { 'x-device-token': TOKEN } }).then(
      async (res) => ({ status: res.status, body: (await res.json()) as unknown }),
      (error: unknown) => ({ status: 0, body: String(error) }),
    )
    await new Promise((resolve) => setTimeout(resolve, 100))
    // The order main.ts stop() uses: stop accepting, then close the store under the open poll.
    const closed = new Promise<void>((resolve) => fixture.server.close(() => resolve()))
    fixture.store.close()
    const answer = await poll
    await closed
    await new Promise((resolve) => setTimeout(resolve, 600))
    assert.deepEqual(answer, { status: 503, body: { state: 'unavailable' } })
    assert.deepEqual(crashes, [])
  } finally {
    process.off('uncaughtException', onCrash)
  }
})

// ---------------------------------------------------------------- review fixes

/** A raw request with any method and an exact target, so the client never normalises the path. */
function rawRequest(
  base: string,
  method: string,
  path: string,
  { token = null, body }: { token?: string | null; body?: string } = {},
): Promise<{ status: number; body: string }> {
  const url = new URL(base)
  return new Promise((resolve, reject) => {
    const headers: Record<string, string | number> = {}
    if (body !== undefined) {
      headers['content-type'] = 'application/json'
      headers['content-length'] = Buffer.byteLength(body)
    }
    if (token !== null) headers['x-device-token'] = token
    const req = request({ host: url.hostname, port: url.port, method, path, headers }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    req.end(body)
  })
}

test('§8 an empty after answers the view at once', async () => {
  const fixture = await open()
  try {
    createRequest(fixture)
    for (const token of [null, TOKEN]) {
      const started = Date.now()
      const answer = await rawRequest(fixture.base, 'GET', '/api/lens?after=', { token })
      assert.equal(answer.status, 200, String(token))
      assert.ok(Date.now() - started < 1_000)
      const view = JSON.parse(answer.body) as LensResponse
      if (token === null) {
        assert.deepEqual(Object.keys(view).sort(), ['paired', 'version'])
        assert.equal(view.paired, false)
      } else {
        assert.equal(view.paired, true)
        if (view.paired) assert.equal(view.queue_count, 1)
      }
    }
  } finally {
    await fixture.close()
  }
})

test('S4-34 a 20-digit id on the decision route answers 404 unknown', async () => {
  const fixture = await open()
  try {
    for (const id of ['12345678901234567890', '9007199254740993', '1234567890123456']) {
      const answer = await decide(fixture, id, { action: 'hold', terms_hash: HASH_A })
      assert.equal(answer.status, 404, id)
      assert.deepEqual(answer.body, { state: 'unknown' }, id)
    }
    // Without a token the token check still comes first.
    const unpaired = await decide(fixture, '12345678901234567890', { action: 'hold', terms_hash: HASH_A }, null)
    assert.equal(unpaired.status, 401)
  } finally {
    await fixture.close()
  }
})

test('W5 a backslash dot segment answers 400 on every route', async () => {
  const fixture = await open()
  try {
    const id = createRequest(fixture)
    const decisionBody = JSON.stringify({ action: 'hold', terms_hash: HASH_A })
    const cases: [string, string, string | undefined][] = [
      ['GET', '/api/x\\..\\health', undefined],
      ['GET', '/api/x\\..\\lens', undefined],
      ['GET', '/api\\lens', undefined],
      ['POST', '/api/x\\..\\pair', '{"code":"123456"}'],
      ['POST', `/api/requests/${id}\\decision`, decisionBody],
      ['POST', `/api/x\\..\\requests/${id}/decision`, decisionBody],
      ['GET', `/api/x\\..\\requests/${id}/grant?terms_hash=${HASH_A}`, undefined],
    ]
    for (const [method, path, body] of cases) {
      const answer = await rawRequest(fixture.base, method, path, { token: TOKEN, ...(body === undefined ? {} : { body }) })
      assert.deepEqual({ method, path, status: answer.status, body: JSON.parse(answer.body) as unknown }, {
        method,
        path,
        status: 400,
        body: { state: 'bad_request' },
      })
    }
    assert.equal(fixture.store.get(id)?.state, 'pending')
    assert.deepEqual(await logLines(fixture), [])
  } finally {
    await fixture.close()
  }
})
