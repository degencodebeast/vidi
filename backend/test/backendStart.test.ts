import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { connect } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { DecisionStore } from '../src/store.ts'
import { termsHash, type Terms } from '../src/terms.ts'

// The real backend start (backend/src/main.ts) in a child process, with a fake fetch preloaded,
// scratch settings and a scratch database: no network, no keys, no .env.
const MAIN = fileURLToPath(new URL('../src/main.ts', import.meta.url))
const FAKE_FETCH = fileURLToPath(new URL('./fixtures/fakeTelegramFetch.mjs', import.meta.url))

type Backend = {
  dir: string
  dbPath: string
  stderr: () => string
  started: number
  stop: () => void
  kill: () => void
  exited: Promise<{ code: number | null; at: number }>
}

function scratch(): { dir: string; dbPath: string } {
  const dir = mkdtempSync(join(tmpdir(), 'aoh-start-'))
  return { dir, dbPath: join(dir, 'gg.sqlite') }
}

function startBackend({ dir, dbPath, getUpdates }: { dir: string; dbPath: string; getUpdates: '409' | 'hold' }): Backend {
  const child = spawn(process.execPath, ['--import', FAKE_FETCH, MAIN], {
    cwd: dir,
    env: {
      PATH: process.env.PATH ?? '',
      HOME: dir,
      TELEGRAM_BOT_TOKEN: '123:fake-test-token',
      TELEGRAM_BOT_USERNAME: 'aoh_test_team_bot',
      TELEGRAM_GROUP_CHAT_ID: '-100',
      TELEGRAM_APPROVER_USER_ID: '11',
      TELEGRAM_TEST_TEAMMATE_USER_ID: '22',
      AOH_PORT: '0',
      AOH_DB_PATH: dbPath,
      AOH_REFUSALS_LOG: join(dir, 'refusals.log'),
      AOH_SPEECH_ENGINE: 'whisper',
      AOH_WHISPER_BINARY: '/nonexistent/whisper-server',
      AOH_WHISPER_MODEL: '/nonexistent/model.bin',
      FAKE_GET_UPDATES: getUpdates,
      FAKE_HOLD_MS: '25000',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let err = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) => {
    err += chunk
  })
  const exited = new Promise<{ code: number | null; at: number }>((resolve) => {
    child.on('exit', (code) => resolve({ code, at: Date.now() }))
  })
  return {
    dir,
    dbPath,
    stderr: () => err,
    started: Date.now(),
    stop: () => child.kill('SIGTERM'),
    kill: () => child.kill('SIGKILL'),
    exited,
  }
}

async function waitFor(what: string, ready: () => boolean, ms: number): Promise<void> {
  const end = Date.now() + ms
  while (!ready()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

/** Sends SIGTERM and waits up to `ms` for the exit. A child still running then is killed. */
async function finish(backend: Backend, ms: number): Promise<{ code: number | null; tookMs: number }> {
  const stopAt = Date.now()
  backend.stop()
  const result = await Promise.race([backend.exited, new Promise<null>((resolve) => setTimeout(() => resolve(null), ms))])
  if (result === null) {
    backend.kill()
    return { code: null, tookMs: Date.now() - stopAt }
  }
  return { code: result.code, tookMs: result.at - stopAt }
}

const events = (stderr: string): string[] =>
  stderr
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => {
      try {
        const parsed = JSON.parse(line) as { event?: string; fake?: string }
        return parsed.event ?? `fake:${parsed.fake}`
      } catch {
        return ''
      }
    })

test('the real backend start exits 0 on a stop and logs backend.stopped', async () => {
  const { dir, dbPath } = scratch()
  const backend = startBackend({ dir, dbPath, getUpdates: '409' })
  try {
    // A stop during the 30 second conflict wait.
    await waitFor('the poll conflict line', () => events(backend.stderr()).includes('telegram.poll_conflict'), 10_000)
    const { code, tookMs } = await finish(backend, 5_000)
    assert.equal(code, 0, `exit code ${code}\n${backend.stderr()}`)
    assert.ok(tookMs < 5_000, `the stop took ${tookMs} ms`)
    // A clean stop: the store is closed (stop() logs it after the close), then the loop ends.
    const seen = events(backend.stderr())
    assert.deepEqual(seen.slice(-3), ['backend.stopping', 'backend.store_closed', 'backend.stopped'])
    assert.equal(seen.filter((event) => event === 'backend.store_closed').length, 1, 'the store closes once')
  } finally {
    backend.kill()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a stop during an open getUpdates poll exits 0 at once', async () => {
  const { dir, dbPath } = scratch()
  const backend = startBackend({ dir, dbPath, getUpdates: 'hold' })
  try {
    // The fake holds each poll for 25 seconds; the stop comes 3 seconds in.
    await waitFor('the first poll', () => events(backend.stderr()).includes('fake:getUpdates'), 10_000)
    await new Promise((resolve) => setTimeout(resolve, 3_000))
    const { code, tookMs } = await finish(backend, 5_000)
    assert.equal(code, 0, `exit code ${code}\n${backend.stderr()}`)
    assert.ok(tookMs < 5_000, `the stop took ${tookMs} ms`)
    const seen = events(backend.stderr())
    assert.deepEqual(seen.slice(-3), ['backend.stopping', 'backend.store_closed', 'backend.stopped'])
    assert.equal(seen.includes('telegram.retry'), false, 'a stopped poll is not an error to retry')
  } finally {
    backend.kill()
    rmSync(dir, { recursive: true, force: true })
  }
})

/** The bound port, from the backend's listening line. */
function listeningPort(stderr: string): number | undefined {
  for (const line of stderr.split('\n')) {
    if (!line.includes('"http.listening"')) continue
    const port = (JSON.parse(line) as { port?: unknown }).port
    if (typeof port === 'number' && port > 0) return port
  }
  return undefined
}

test('a stop ends a slow request within the drain limit', async () => {
  const { dir, dbPath } = scratch()
  const backend = startBackend({ dir, dbPath, getUpdates: 'hold' })
  try {
    await waitFor('the bound port', () => listeningPort(backend.stderr()) !== undefined, 10_000)
    // A pair request whose body never ends: one byte every 3 seconds of a 100-byte body.
    const socket = connect(listeningPort(backend.stderr()) ?? 0, '127.0.0.1')
    socket.on('error', () => {})
    socket.write('POST /api/pair HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{')
    const drip = setInterval(() => socket.write(' '), 3_000)
    try {
      await new Promise((resolve) => setTimeout(resolve, 500))
      const { code, tookMs } = await finish(backend, 8_000)
      assert.equal(code, 0, `exit code ${code}\n${backend.stderr()}`)
      assert.ok(tookMs < 8_000, `the stop took ${tookMs} ms`)
      const seen = events(backend.stderr())
      assert.deepEqual(seen.slice(-3), ['backend.stopping', 'backend.store_closed', 'backend.stopped'])
    } finally {
      clearInterval(drip)
      socket.destroy()
    }
  } finally {
    backend.kill()
    rmSync(dir, { recursive: true, force: true })
  }
})

const TERMS: Terms = { amountMinor: 7_800_000, currency: 'USDC', payee: 'Test Vendor A', reason: 'Q4 hosting' }
const TX = `0x${'ab'.repeat(32)}`
const NOW = new Date('2026-11-28T10:00:00.000Z')

/** One consumed grant whose transfer note committed and whose check never ended. */
function seedWaitingNote(dbPath: string, dir: string): void {
  const store = new DecisionStore(dbPath, { refusalsPath: join(dir, 'refusals.log') })
  try {
    const requestId = store.runQueued(NOW, () => {
      const { requestId: id } = store.create({
        chatId: -100,
        requester: '22',
        requesterKind: 'human',
        requestMessageId: 5,
        terms: TERMS,
        now: NOW,
        valid: true,
        actor: '22',
        source: 'telegram',
      })
      return id
    })
    const hash = termsHash(TERMS)
    store.approve({ requestId, attemptId: 'attempt-s', termsHash: hash, version: 1, paired: true, approver: true, actor: '11', source: 'lens', now: NOW })
    store.timer({ requestId, attemptId: 'attempt-s', grantId: 'grant-s', now: NOW })
    store.consume({ requestId, grantId: 'grant-s', termsHash: hash, receiptRef: 'receipt-s', now: NOW, actor: 'spender', source: 'consume' })
    assert.equal(store.addTransferNote({ requestId, grantId: 'grant-s', txHash: TX, now: NOW }), 'noted')
    assert.equal(store.pendingTransferNotes().length, 1)
  } finally {
    store.close()
  }
}

/** The queued Telegram lines that name the seeded transaction. */
function noteLines(dbPath: string): string[] {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const rows = db.prepare("SELECT payload FROM outbox WHERE kind = 'telegram_send'").all() as { payload: string }[]
    return rows.map((row) => (JSON.parse(row.payload) as { text: string }).text).filter((text) => text.includes(TX.slice(0, 10)))
  } finally {
    db.close()
  }
}

test('the real backend start checks a waiting transfer note at start', async () => {
  const { dir, dbPath } = scratch()
  seedWaitingNote(dbPath, dir)
  assert.deepEqual(noteLines(dbPath), [])
  const backend = startBackend({ dir, dbPath, getUpdates: 'hold' })
  try {
    await waitFor('the note line', () => noteLines(dbPath).length > 0, 8_000)
    const { code } = await finish(backend, 5_000)
    assert.equal(code, 0, `exit code ${code}\n${backend.stderr()}`)
    // With no chain check set up, the note gets its one "Not checked" line, once.
    const lines = noteLines(dbPath)
    assert.equal(lines.length, 1, lines.join('\n'))
    assert.match(lines[0] ?? '', /not checked/i)
    const after = new DecisionStore(dbPath, { refusalsPath: join(dir, 'refusals.log') })
    try {
      assert.deepEqual(after.pendingTransferNotes(), [], 'the result is recorded')
    } finally {
      after.close()
    }
  } finally {
    backend.kill()
    rmSync(dir, { recursive: true, force: true })
  }
})
