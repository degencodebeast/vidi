import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { request, type ClientRequest, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { LensPayload, LensResponse, RefusalRecord } from '../src/contract.ts'
import { loadConfig } from '../src/config.ts'
import { startHttp } from '../src/http.ts'
import { createIntake } from '../src/intake.ts'
import { parseParakeetTranscript } from '../src/parakeet.ts'
import { createPairing } from '../src/pairing.ts'
import { serverOptions } from '../src/serverOptions.ts'
import { SPEECH_LIMIT_MS, WAV_HEADER_BYTES } from '../src/speech.ts'
import type { SpeechOptions } from '../src/stt.ts'
import { DecisionStore } from '../src/store.ts'
import type { TelegramPort } from '../src/telegram.ts'
import { termsHash, type Terms } from '../src/terms.ts'
import { MAX_VOICE_BYTES } from '../src/voiceRoute.ts'

// §8 `POST /api/voice`. No test calls a real speech engine: the Parakeet adapter gets a fake runner
// that answers from the recorded transcripts below, keyed by the first byte of the clip.

const CHAT = -100
const APPROVER = '11'
const TOKEN = 'a'.repeat(64)
const VENDOR_A: Terms = { amountMinor: 7_800_000_000, currency: 'USDC', payee: 'Test Vendor A', reason: 'Q4 hosting' }
const VENDOR_A_MORE: Terms = { ...VENDOR_A, amountMinor: 8_200_000_000 }
const HASH_A = termsHash(VENDOR_A)

/** parakeet-mlx JSON output for each test clip (made-up test data in the engine's own shape). */
const TRANSCRIPTS = [
  { text: ' Hold.', sentences: [{ text: 'Hold.', confidence: 0.94 }] },
  { text: ' Approve.', sentences: [{ text: 'Approve.', confidence: 0.91 }] },
  { text: ' Approve now.', sentences: [{ text: 'Approve now.', confidence: 0.88 }] },
  { text: ' Hold payment.', sentences: [{ text: 'Hold payment.', confidence: 0.9 }] },
  { text: '  ', sentences: [] },
  { text: ' Please send it now.', sentences: [{ text: 'Please send it now.', confidence: 0.87 }] },
] as const
type Clip = 'hold' | 'approve' | 'approve now' | 'hold payment' | 'room noise' | 'bystander'
const CLIP_INDEX: Record<Clip, number> = { hold: 0, approve: 1, 'approve now': 2, 'hold payment': 3, 'room noise': 4, bystander: 5 }

/** A 0.1 s s16le clip whose first byte names its transcript. */
function clip(word: Clip, bytes = 3_200): Uint8Array {
  const pcm = new Uint8Array(bytes)
  pcm[0] = CLIP_INDEX[word]
  return pcm
}

type Engines = { parakeetRuns: number; whisperCalls: number }

/** The speech seam: a fake Parakeet runner (412 ms per clip) and a Whisper fetch that only counts. */
function fakeSpeech(engines: Engines, engine?: SpeechOptions['engine'], fail = false): SpeechOptions {
  let tick = 0
  return {
    ...(engine === undefined ? {} : { engine }),
    parakeet: {
      run: async (wav) => {
        engines.parakeetRuns += 1
        if (fail) throw new Error('parakeet-mlx failed with code 1')
        return parseParakeetTranscript(TRANSCRIPTS[wav[WAV_HEADER_BYTES] ?? 0])
      },
      clock: () => (tick++ % 2 === 0 ? 1_000 : 1_412),
    },
    whisper: {
      fetchImpl: (async () => {
        engines.whisperCalls += 1
        return new Response(JSON.stringify({ text: ' hold', segments: [{ avg_logprob: -0.1 }] }), { status: 200 })
      }) as typeof fetch,
      clock: () => 0,
    },
  }
}

type Sent = { chatId: number; text: string; replyToMessageId?: number }
type Edited = { chatId: number; messageId: number; text: string }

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
  engines: Engines
  logPath: string
  dbPath: string
  shift(ms: number): void
  now(): Date
  close(): Promise<void>
}

async function open({
  approvers = [APPROVER],
  engine,
  failSpeech = false,
  speech,
  speechLimitMs,
  warmUp,
}: {
  approvers?: string[]
  engine?: SpeechOptions['engine']
  failSpeech?: boolean
  /** Replaces the fake engines; `engines` then counts nothing. */
  speech?: SpeechOptions
  speechLimitMs?: number
  warmUp?: boolean
} = {}): Promise<Fixture> {
  const dir = mkdtempSync(join(tmpdir(), 'aoh-voice-route-'))
  const logPath = join(dir, 'refusals.log')
  let offset = 0
  const now = (): Date => new Date(Date.now() + offset)
  const dbPath = join(dir, 'aoh.sqlite')
  const store = new DecisionStore(dbPath, { refusalsPath: logPath, outbox: { clock: () => now().getTime() } })
  const telegram = fakeTelegram()
  const config = loadConfig({
    TELEGRAM_BOT_TOKEN: 'test-token',
    TELEGRAM_BOT_USERNAME: 'aoh_test_team_bot',
    TELEGRAM_GROUP_CHAT_ID: String(CHAT),
    TELEGRAM_APPROVER_USER_ID: APPROVER,
    TELEGRAM_TEST_TEAMMATE_USER_ID: '22',
  })
  const intake = createIntake({ config, store, telegram: telegram.port, startedAt: now(), clock: now })
  const pairing = createPairing({ store, approver: APPROVER, now, generateCode: () => '123456', generateToken: () => TOKEN })
  pairing.issueCode({ now: now(), approverName: 'Magic' })
  assert.equal(pairing.pair({ code: '123456' }).status, 200)
  const engines: Engines = { parakeetRuns: 0, whisperCalls: 0 }
  const server: Server = startHttp({
    store,
    pairing,
    approvers,
    ...(intake.cards === undefined ? {} : { cards: intake.cards }),
    port: 0,
    now,
    speech: speech ?? fakeSpeech(engines, engine, failSpeech),
    ...(speechLimitMs === undefined ? {} : { speechLimitMs }),
    ...(warmUp === undefined ? {} : { warmUp }),
  })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  return {
    base: `http://127.0.0.1:${address.port}`,
    telegram,
    cards: intake.cards as NonNullable<typeof intake.cards>,
    store,
    engines,
    logPath,
    dbPath,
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

/** A raw POST, so an oversize clip is sent in full and the answer is still read. */
function voice(
  fixture: Fixture,
  { requestId, hash = HASH_A, pcm, token = TOKEN }: { requestId: number | string; hash?: string; pcm: Uint8Array; token?: string | null },
): Promise<Answer> {
  const url = new URL(`${fixture.base}/api/voice?request_id=${requestId}&terms_hash=${hash}`)
  return new Promise((resolve, reject) => {
    const headers: Record<string, string | number> = { 'content-type': 'application/octet-stream', 'content-length': pcm.byteLength }
    if (token !== null) headers['x-device-token'] = token
    const req = request({ host: url.hostname, port: url.port, path: `${url.pathname}${url.search}`, method: 'POST', headers }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> }))
    })
    req.on('error', reject)
    req.end(pcm)
  })
}

function decide(fixture: Fixture, id: number, action: string, hash = HASH_A): Promise<Response> {
  return fetch(`${fixture.base}/api/requests/${id}/decision`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-device-token': TOKEN },
    body: JSON.stringify({ action, terms_hash: hash }),
  })
}

async function pairedLens(fixture: Fixture): Promise<LensPayload> {
  const res = await fetch(`${fixture.base}/api/lens`, { headers: { 'x-device-token': TOKEN } })
  const view = (await res.json()) as LensResponse
  assert.equal(view.paired, true)
  return view as LensPayload
}

async function logLines(fixture: Fixture): Promise<RefusalRecord[]> {
  await fixture.store.outbox.drain()
  if (!existsSync(fixture.logPath)) return []
  return readFileSync(fixture.logPath, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as RefusalRecord)
}

async function postCard(fixture: Fixture, id: number): Promise<number> {
  fixture.store.runQueued(fixture.now(), (enqueue) => fixture.cards.postCard({ requestId: id }, enqueue))
  await fixture.store.outbox.drain()
  const cardMessageId = fixture.store.get(id)?.cardMessageId
  assert.equal(typeof cardMessageId, 'number')
  return cardMessageId as number
}

// ---------------------------------------------------------------- hold (S4-13, S4-20 via voice)

test('S4-13 a voice hold on a pending request holds it, sets heard and the lens shows held from voice', async () => {
  const fixture = await open()
  try {
    const id = createRequest(fixture)
    const answer = await voice(fixture, { requestId: id, pcm: clip('hold') })

    assert.equal(answer.status, 200)
    assert.deepEqual(answer.body, {
      text: 'Hold.',
      confidence: 0.94,
      delay_ms: 412,
      action: 'hold',
      decision: { state: 'held', request_id: id },
    })
    assert.equal(fixture.store.get(id)?.state, 'held')
    const view = await pairedLens(fixture)
    assert.equal(view.heard?.text, 'Hold.')
    assert.equal(view.heard?.delay_ms, 412)
    assert.equal(view.heard?.action, 'hold')
    assert.equal(view.last_event?.kind, 'held')
    if (view.last_event?.kind === 'held') {
      assert.equal(view.last_event.request_id, id)
      assert.equal(view.last_event.source, 'voice')
    }
  } finally {
    await fixture.close()
  }
})

test('S4-13 a voice hold queues the HELD thread reply and the card edit', async () => {
  const fixture = await open()
  try {
    const id = createRequest(fixture)
    const cardMessageId = await postCard(fixture, id)
    await voice(fixture, { requestId: id, pcm: clip('hold') })
    await fixture.store.outbox.drain()

    assert.deepEqual(fixture.telegram.sent.slice(1), [
      { chatId: CHAT, text: `HELD #${id} Test Vendor A: not now`, replyToMessageId: cardMessageId },
    ])
    assert.equal(fixture.telegram.edited.length, 1)
    assert.match(fixture.telegram.edited[0]?.text ?? '', new RegExp(`^\\[HELD\\] #${id} \\| 7,800 USDC -> Test Vendor A \\| by Magic `))
  } finally {
    await fixture.close()
  }
})

test('S4-20 a voice hold after approval revokes the grant and the lens shows held before spend', async () => {
  const fixture = await open()
  try {
    const id = createRequest(fixture)
    const approve = (await (await decide(fixture, id, 'approve')).json()) as { grant_id: string }
    fixture.shift(5_000)
    const answer = await voice(fixture, { requestId: id, pcm: clip('hold') })

    assert.equal(answer.status, 200)
    assert.deepEqual(answer.body.decision, { state: 'held', request_id: id })
    const [grant] = fixture.store.grants(id)
    assert.equal(grant?.grant_id, approve.grant_id)
    assert.notEqual(grant?.revoked_at, null)
    assert.equal(fixture.store.checkGrant({ requestId: id, termsHash: HASH_A }).status, 403)
    const view = await pairedLens(fixture)
    assert.equal(view.last_event?.kind, 'held_before_spend')
    if (view.last_event?.kind === 'held_before_spend') assert.equal(view.last_event.source, 'voice')
  } finally {
    await fixture.close()
  }
})

test('TC50 a voice "hold payment" holds like "hold"', async () => {
  const fixture = await open()
  try {
    const id = createRequest(fixture)
    const answer = await voice(fixture, { requestId: id, pcm: clip('hold payment') })

    assert.equal(answer.status, 200)
    assert.equal(answer.body.text, 'Hold payment.')
    assert.equal(answer.body.action, 'hold')
    assert.deepEqual(answer.body.decision, { state: 'held', request_id: id })
    assert.equal(fixture.store.get(id)?.state, 'held')
    const view = await pairedLens(fixture)
    assert.equal(view.heard?.action, 'hold')
    if (view.last_event?.kind === 'held') assert.equal(view.last_event.source, 'voice')
    else assert.fail(`last_event ${view.last_event?.kind}`)
  } finally {
    await fixture.close()
  }
})

/** The `voice.heard` log lines written while `run` works (the log goes to stderr). */
async function heardLogs(run: () => Promise<unknown>): Promise<Array<Record<string, unknown>>> {
  const lines: string[] = []
  const original = process.stderr.write
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    lines.push(String(chunk))
    return true
  }) as typeof process.stderr.write
  try {
    await run()
  } finally {
    process.stderr.write = original
  }
  return lines
    .flatMap((chunk) => chunk.split('\n'))
    .filter((line) => line.includes('"voice.heard"'))
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

// ---------------------------------------------------------------- quiet mic and logging

test('empty speech sets no heard slot', async () => {
  const fixture = await open()
  try {
    const id = createRequest(fixture)
    const before = await pairedLens(fixture)
    const logs = await heardLogs(async () => {
      const answer = await voice(fixture, { requestId: id, pcm: clip('room noise') })
      assert.equal(answer.status, 200)
      assert.equal(answer.body.text, '')
      assert.equal(answer.body.action, 'none')
      assert.equal(answer.body.decision, null)
    })
    assert.equal((await pairedLens(fixture)).heard, null)
    assert.deepEqual(storedSignals(fixture), [])
    assert.equal(fixture.store.get(id)?.state, 'pending')
    assert.equal((await pairedLens(fixture)).version, before.version)
    assert.deepEqual(logs.map((line) => [line.level, line.chars, line.action]), [['info', 0, 'none']])
    assert.equal(typeof logs[0]?.delay_ms, 'number')
  } finally {
    await fixture.close()
  }
})

test('unmatched speech still shows heard', async () => {
  const fixture = await open()
  try {
    const id = createRequest(fixture)
    const logs = await heardLogs(async () => {
      await voice(fixture, { requestId: id, pcm: clip('approve now') })
    })
    const heard = (await pairedLens(fixture)).heard
    assert.equal(heard?.text, '')
    assert.equal(heard?.action, 'none')
    assert.equal(fixture.store.get(id)?.state, 'pending')
    assert.deepEqual(logs.map((line) => [line.chars, line.action]), [[12, 'none']])
    assert.equal(JSON.stringify(logs).includes('Approve now'), false)
  } finally {
    await fixture.close()
  }
})

test('spoken hold still holds', async () => {
  const fixture = await open()
  try {
    const id = createRequest(fixture)
    const logs = await heardLogs(async () => {
      const answer = await voice(fixture, { requestId: id, pcm: clip('hold') })
      assert.equal(answer.body.action, 'hold')
    })
    assert.equal(fixture.store.get(id)?.state, 'held')
    const heard = (await pairedLens(fixture)).heard
    assert.equal(heard?.action, 'hold')
    assert.equal(heard?.text, 'Hold.')
    const stored = storedSignals(fixture).find((row) => row.slot === 'heard')
    assert.equal((JSON.parse(String(stored?.payload)) as { text: string }).text, 'Hold.')
    assert.deepEqual(logs.map((line) => [line.chars, line.action, line.delay_ms]), [[5, 'hold', 412]])
  } finally {
    await fixture.close()
  }
})

/** Every stored lens slot row, read from the database file as another reader would. */
function storedSignals(fixture: Fixture): Array<Record<string, unknown>> {
  const db = new DatabaseSync(fixture.dbPath, { readOnly: true })
  try {
    return db.prepare('SELECT * FROM lens_signals').all() as Array<Record<string, unknown>>
  } finally {
    db.close()
  }
}

// ---------------------------------------------------------------- words that are not a hold

test('speech that is not a hold leaves none of its words in the database, the lens poll or the voice answer', async () => {
  const fixture = await open()
  try {
    const id = createRequest(fixture)
    const answer = await voice(fixture, { requestId: id, pcm: clip('bystander') })

    assert.equal(answer.status, 200)
    assert.deepEqual(answer.body, { text: '', confidence: 0.87, delay_ms: 412, action: 'none', decision: null })
    const view = await pairedLens(fixture)
    assert.deepEqual(view.heard === null ? null : { ...view.heard, expires_at: 'x' }, { text: '', delay_ms: 412, action: 'none', expires_at: 'x' })
    const rows = storedSignals(fixture)
    assert.equal(rows.length, 1)
    for (const text of [JSON.stringify(answer.body), JSON.stringify(view), JSON.stringify(rows)]) {
      assert.equal(/please|send it/i.test(text), false, text)
    }
    assert.equal(fixture.store.get(id)?.state, 'pending')
  } finally {
    await fixture.close()
  }
})

// ---------------------------------------------------------------- approve and other words (TC29)

test('TC29 a voice approve sets heard with action none and decides nothing', async () => {
  const fixture = await open()
  try {
    const id = createRequest(fixture)
    const answer = await voice(fixture, { requestId: id, pcm: clip('approve') })

    assert.equal(answer.status, 200)
    assert.deepEqual(answer.body, { text: '', confidence: 0.91, delay_ms: 412, action: 'none', decision: null })
    assert.equal(fixture.store.get(id)?.state, 'pending')
    assert.equal(fixture.store.grants(id).length, 0)
    const view = await pairedLens(fixture)
    assert.deepEqual(view.heard === null ? null : { ...view.heard, expires_at: 'x' }, {
      text: '',
      delay_ms: 412,
      action: 'none',
      expires_at: 'x',
    })
    assert.equal(view.last_event, null)
    const rows = storedSignals(fixture)
    assert.deepEqual(rows.map((row) => row.slot), ['heard'])
    assert.equal(JSON.stringify(rows).toLowerCase().includes('approve'), false)
    assert.deepEqual(await logLines(fixture), [])
  } finally {
    await fixture.close()
  }
})

test('§8 voice words other than an exact command set heard none and decide nothing', async () => {
  const fixture = await open()
  try {
    const id = createRequest(fixture)
    const answer = await voice(fixture, { requestId: id, pcm: clip('approve now') })

    assert.equal(answer.status, 200)
    assert.equal(answer.body.action, 'none')
    assert.equal(answer.body.decision, null)
    assert.equal(fixture.store.get(id)?.state, 'pending')
    assert.equal((await pairedLens(fixture)).heard?.text, '')
  } finally {
    await fixture.close()
  }
})

// ---------------------------------------------------------------- §12 W2, W3

test('W2 a voice hold with a hash that is not current is refused STALE_TERMS and the request stays pending', async () => {
  const fixture = await open()
  try {
    const id = createRequest(fixture)
    const answer = await voice(fixture, { requestId: id, hash: termsHash(VENDOR_A_MORE), pcm: clip('hold') })

    assert.equal(answer.status, 200)
    assert.equal(answer.body.action, 'hold')
    assert.deepEqual(answer.body.decision, { state: 'refused', code: 'STALE_TERMS' })
    assert.equal(fixture.store.get(id)?.state, 'pending')
    const lines = await logLines(fixture)
    assert.deepEqual(
      lines.map((line) => [line.code, line.request_id, line.source]),
      [['STALE_TERMS', id, 'voice']],
    )
  } finally {
    await fixture.close()
  }
})

test('W3 a voice approve opens no approve attempt and issues no grant', async () => {
  const fixture = await open()
  try {
    const id = createRequest(fixture)
    for (let round = 0; round < 2; round += 1) {
      const answer = await voice(fixture, { requestId: id, pcm: clip('approve') })
      assert.equal(answer.status, 200)
      assert.equal(answer.body.decision, null)
    }

    assert.equal(fixture.store.attempts(id).length, 0)
    assert.equal(fixture.store.grants(id).length, 0)
    assert.equal(fixture.store.checkGrant({ requestId: id, termsHash: HASH_A }).state, 'pending')
  } finally {
    await fixture.close()
  }
})

test('S4-26 a voice hold from a paired token that is not the allowlisted approver is refused NOT_APPROVER', async () => {
  const fixture = await open({ approvers: ['99'] })
  try {
    const id = createRequest(fixture)
    const answer = await voice(fixture, { requestId: id, pcm: clip('hold') })

    assert.equal(answer.status, 200)
    assert.deepEqual(answer.body.decision, { state: 'refused', code: 'NOT_APPROVER' })
    assert.equal(fixture.store.get(id)?.state, 'pending')
    const lines = await logLines(fixture)
    assert.deepEqual(lines.map((line) => [line.code, line.source]), [['NOT_APPROVER', 'voice']])
  } finally {
    await fixture.close()
  }
})

// ---------------------------------------------------------------- errors: 401, 400, 413

test('§9 NOT_PAIRED a voice call with no token or an unknown token answers 401 before speech, one line each', async () => {
  const fixture = await open()
  try {
    const id = createRequest(fixture)
    for (const token of [null, 'b'.repeat(64)]) {
      const answer = await voice(fixture, { requestId: id, pcm: clip('hold'), token })
      assert.equal(answer.status, 401)
      assert.deepEqual(answer.body, { state: 'refused', code: 'NOT_PAIRED' })
    }
    assert.equal(fixture.engines.parakeetRuns, 0)
    assert.equal(fixture.store.get(id)?.state, 'pending')
    const lines = await logLines(fixture)
    assert.deepEqual(lines.map((line) => [line.code, line.http_status, line.source]), [
      ['NOT_PAIRED', 401, 'voice'],
      ['NOT_PAIRED', 401, 'voice'],
    ])
  } finally {
    await fixture.close()
  }
})

test('§8 voice a bad request_id, terms_hash or clip answers 400 bad_request before speech', async () => {
  const fixture = await open()
  try {
    const id = createRequest(fixture)
    const bad = [
      { requestId: 'abc', pcm: clip('hold') },
      { requestId: '', pcm: clip('hold') },
      { requestId: id, hash: 'ABC', pcm: clip('hold') },
      { requestId: id, hash: HASH_A.slice(1), pcm: clip('hold') },
      { requestId: id, pcm: new Uint8Array(0) },
      { requestId: id, pcm: new Uint8Array(3) },
    ]
    for (const input of bad) {
      const answer = await voice(fixture, input)
      assert.equal(answer.status, 400, JSON.stringify({ ...input, pcm: input.pcm.byteLength }))
      assert.deepEqual(answer.body, { state: 'bad_request' })
    }
    assert.equal(fixture.engines.parakeetRuns, 0)
    assert.equal((await pairedLens(fixture)).heard, null)
  } finally {
    await fixture.close()
  }
})

test('§8 voice a clip above 96,000 bytes answers 413 too_long before speech; 96,000 bytes is accepted', async () => {
  const fixture = await open()
  try {
    const id = createRequest(fixture)
    assert.equal(MAX_VOICE_BYTES, 96_000)
    const tooLong = await voice(fixture, { requestId: id, pcm: clip('hold', MAX_VOICE_BYTES + 2) })
    assert.equal(tooLong.status, 413)
    assert.deepEqual(tooLong.body, { state: 'too_long' })
    assert.equal(fixture.engines.parakeetRuns, 0)
    assert.equal(fixture.store.get(id)?.state, 'pending')

    const atLimit = await voice(fixture, { requestId: id, pcm: clip('hold', MAX_VOICE_BYTES) })
    assert.equal(atLimit.status, 200)
    assert.equal(fixture.store.get(id)?.state, 'held')
  } finally {
    await fixture.close()
  }
})

test('§8 voice an unknown request answers 200 with decision unknown', async () => {
  const fixture = await open()
  try {
    for (const requestId of [999, '12345678901234567890']) {
      const answer = await voice(fixture, { requestId, pcm: clip('hold') })
      assert.equal(answer.status, 200)
      assert.deepEqual(answer.body.decision, { state: 'unknown' })
    }
  } finally {
    await fixture.close()
  }
})

test('§8 voice a speech-to-text failure answers 503 and sets no heard and no decision', async () => {
  const fixture = await open({ failSpeech: true })
  try {
    const id = createRequest(fixture)
    const answer = await voice(fixture, { requestId: id, pcm: clip('hold') })

    assert.equal(answer.status, 503)
    assert.deepEqual(answer.body, { state: 'unavailable' })
    assert.equal(fixture.store.get(id)?.state, 'pending')
    assert.equal((await pairedLens(fixture)).heard, null)
  } finally {
    await fixture.close()
  }
})

// ---------------------------------------------------------------- engine choice (TC36)

test('§8 voice uses parakeet by default', async () => {
  const fixture = await open()
  try {
    const id = createRequest(fixture)
    await voice(fixture, { requestId: id, pcm: clip('hold') })
    assert.equal(fixture.engines.parakeetRuns, 1)
    assert.equal(fixture.engines.whisperCalls, 0)
  } finally {
    await fixture.close()
  }
})

test('§8 voice the speech setting picks whisper as the fallback', async () => {
  const fixture = await open({ engine: 'whisper' })
  try {
    const id = createRequest(fixture)
    const answer = await voice(fixture, { requestId: id, pcm: clip('hold') })
    assert.equal(answer.body.action, 'hold')
    assert.equal(fixture.engines.whisperCalls, 1)
    assert.equal(fixture.engines.parakeetRuns, 0)

    const env = {
      TELEGRAM_BOT_TOKEN: 't',
      TELEGRAM_BOT_USERNAME: 'b',
      TELEGRAM_GROUP_CHAT_ID: '-1',
      TELEGRAM_APPROVER_USER_ID: '1',
      TELEGRAM_TEST_TEAMMATE_USER_ID: '2',
    }
    assert.equal(loadConfig(env).speechEngine, 'parakeet')
    assert.equal(loadConfig({ ...env, AOH_SPEECH_ENGINE: 'whisper' }).speechEngine, 'whisper')
    assert.throws(() => loadConfig({ ...env, AOH_SPEECH_ENGINE: 'other' }), /AOH_SPEECH_ENGINE/)
  } finally {
    await fixture.close()
  }
})

// ---------------------------------------------------------------- engine limits (TC18)

/** True while a process with this pid exists (a zombie counts until it is reaped). */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function until(check: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (check()) return true
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  return check()
}

/** A gate the fake engine waits on, so a test can hold one speech call open. */
function gate() {
  let open = (): void => {}
  const opened = new Promise<void>((resolve) => {
    open = resolve
  })
  return { opened, open }
}

test('TC18 after a hang and a time-out no engine process remains', async () => {
  // The limit is max(10 s, 2 x the measured cold call); the test injects a short one.
  assert.equal(SPEECH_LIMIT_MS, 10_000)
  const dir = mkdtempSync(join(tmpdir(), 'aoh-voice-hang-'))
  const pids = join(dir, 'pids')
  const script = join(dir, 'hang.sh')
  // A stand-in engine that hangs: it ignores SIGTERM (so the 1 s SIGKILL must follow) and starts a
  // child that sleeps in the same process group. It writes both pids before it hangs.
  writeFileSync(script, `#!/bin/sh\ntrap '' TERM\nsleep 60 &\necho "$$ $!" > '${pids}'\nwait\nwait\n`)
  chmodSync(script, 0o755)
  // 2 s, not less: macOS checks a newly written script on its first run, which can take a moment.
  const fixture = await open({ speech: { parakeet: { config: { binary: script } } }, speechLimitMs: 2_000 })
  try {
    const id = createRequest(fixture)
    const startedAt = Date.now()
    const answer = await voice(fixture, { requestId: id, pcm: clip('hold') })
    const took = Date.now() - startedAt

    assert.equal(answer.status, 503)
    assert.deepEqual(answer.body, { state: 'unavailable' })
    // The limit, then 1 s from SIGTERM to SIGKILL, then a margin: never the 60 s the engine sleeps.
    assert.ok(took < 2_000 + 1_000 + 2_000, `the answer took ${took} ms`)
    assert.equal(fixture.store.get(id)?.state, 'pending')
    assert.equal((await pairedLens(fixture)).heard, null)
    assert.ok(existsSync(pids), 'the stand-in engine never started')
    const [shell, sleeper] = readFileSync(pids, 'utf8').trim().split(' ').map(Number)
    assert.ok(Number.isInteger(shell) && Number.isInteger(sleeper))
    assert.equal(await until(() => !alive(shell as number) && !alive(sleeper as number), 3_000), true, `pids ${shell} ${sleeper} still run`)
  } finally {
    await fixture.close()
  }
})

test('TC18 a second voice call during a running one answers 503 at once', async () => {
  const held = gate()
  let runs = 0
  const fixture = await open({
    speech: {
      parakeet: {
        run: async () => {
          runs += 1
          if (runs === 1) await held.opened
          return parseParakeetTranscript(TRANSCRIPTS[0])
        },
        clock: () => 0,
      },
    },
  })
  try {
    const id = createRequest(fixture)
    const first = voice(fixture, { requestId: id, pcm: clip('hold') })
    assert.equal(await until(() => runs === 1, 2_000), true)

    const startedAt = Date.now()
    const second = await voice(fixture, { requestId: id, pcm: clip('hold') })
    assert.equal(second.status, 503)
    assert.deepEqual(second.body, { state: 'unavailable' })
    assert.ok(Date.now() - startedAt < 1_000, 'the second call waited')
    assert.equal(runs, 1)
    assert.equal(fixture.store.get(id)?.state, 'pending')

    held.open()
    assert.equal((await first).status, 200)
    assert.equal(fixture.store.get(id)?.state, 'held')
    // The engine is free again once the first call ends.
    const third = await voice(fixture, { requestId: id, pcm: clip('approve') })
    assert.equal(third.status, 200)
    assert.equal(runs, 2)
  } finally {
    await fixture.close()
  }
})

test('TC18 the backend runs one silent warm-up call at start', async () => {
  const held = gate()
  const clips: Uint8Array[] = []
  const fixture = await open({
    warmUp: true,
    speech: {
      parakeet: {
        run: async (wav) => {
          clips.push(wav)
          await held.opened
          return { text: '', confidence: 0 }
        },
        clock: () => 0,
      },
    },
  })
  try {
    // The server is up while the warm-up call still runs: start-up never waits for it.
    assert.equal((await fetch(`${fixture.base}/api/health`)).status, 200)
    assert.equal(clips.length, 1)
    const pcm = clips[0]?.subarray(WAV_HEADER_BYTES) ?? new Uint8Array(0)
    assert.ok(pcm.byteLength > 0)
    assert.ok(pcm.every((byte) => byte === 0), 'the warm-up clip is not silent')
    held.open()
    // The warm-up sets no heard slot.
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal((await pairedLens(fixture)).heard, null)
  } finally {
    await fixture.close()
  }

  // A failed warm-up logs and the backend keeps serving.
  const failing = await open({ warmUp: true, speech: { parakeet: { run: async () => Promise.reject(new Error('engine missing')) } } })
  try {
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal((await fetch(`${failing.base}/api/health`)).status, 200)
  } finally {
    await failing.close()
  }
  // The real backend asks for the warm-up; tests never run the real engine. main.ts starts the
  // server with the options that serverOptions builds, and those ask for the warm-up.
  const main = readFileSync(fileURLToPath(new URL('../src/main.ts', import.meta.url)), 'utf8')
  assert.match(main, /startHttp\(\s*serverOptions\(/)
  const env = { TELEGRAM_BOT_TOKEN: 't', TELEGRAM_BOT_USERNAME: 'b', TELEGRAM_GROUP_CHAT_ID: '-1', TELEGRAM_APPROVER_USER_ID: '1', TELEGRAM_TEST_TEAMMATE_USER_ID: '2' }
  const store = new DecisionStore(':memory:', { refusalsPath: join(mkdtempSync(join(tmpdir(), 'aoh-warm-')), 'refusals.log') })
  try {
    assert.equal(serverOptions({ config: loadConfig(env), store, chatId: () => -1 }).warmUp, true)
  } finally {
    store.close()
  }
})

test('§4 EO a voice call with no token answers 401 before the body is read', async () => {
  const fixture = await open()
  let req: ClientRequest | undefined
  try {
    const id = createRequest(fixture)
    const url = new URL(fixture.base)
    // The client promises a full clip but sends only part of it and waits: the answer must come.
    const answer = await new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
      req = request(
        {
          host: url.hostname,
          port: url.port,
          path: `/api/voice?request_id=${id}&terms_hash=${HASH_A}`,
          method: 'POST',
          headers: { 'content-type': 'application/octet-stream', 'content-length': MAX_VOICE_BYTES },
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (chunk: Buffer) => chunks.push(chunk))
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> }))
        },
      )
      req.on('error', () => {})
      req.write(new Uint8Array(1_000))
      setTimeout(() => reject(new Error('no answer before the body ended')), 1_500)
    })
    assert.equal(answer.status, 401)
    assert.deepEqual(answer.body, { state: 'refused', code: 'NOT_PAIRED' })
    assert.equal(fixture.engines.parakeetRuns, 0)
    const lines = await logLines(fixture)
    assert.deepEqual(lines.map((line) => [line.code, line.source]), [['NOT_PAIRED', 'voice']])
  } finally {
    req?.destroy()
    await fixture.close()
  }
})
