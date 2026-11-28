import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runPollLoop } from '../src/poll.ts'
import { TelegramApiError, TelegramClient } from '../src/telegram.ts'

type Line = { level: string; event: string; fields: Record<string, unknown> }

const apiError = (status: number, description: string): TelegramApiError =>
  new TelegramApiError({ method: 'getUpdates', status, description })

const conflict = (): TelegramApiError =>
  apiError(409, 'Conflict: terminated by other getUpdates request; make sure that only one bot instance is running')

/**
 * Runs the loop on a fake clock: each wait moves time on at once. The loop stops when the fake
 * clock passes `forMs`, or on the first fatal error.
 */
async function run({ error, forMs }: { error: () => Error; forMs: number }) {
  let clock = 0
  const waits: number[] = []
  const lines: Line[] = []
  let polls = 0
  let fatal = 0
  const stopping = new AbortController()
  await runPollLoop({
    pollOnce: async () => {
      polls += 1
      throw error()
    },
    signal: stopping.signal,
    onFatal: () => {
      fatal += 1
      stopping.abort()
    },
    now: () => clock,
    sleep: async (ms) => {
      waits.push(ms)
      clock += ms
      if (clock >= forMs) stopping.abort()
    },
    log: (level, event, fields = {}) => lines.push({ level, event, fields }),
  })
  return { waits, lines, polls, fatal }
}

test('getUpdates 409 logs poll conflict and backs off', async () => {
  const { waits, lines, polls, fatal } = await run({ error: conflict, forMs: 10 * 60_000 })

  assert.equal(fatal, 0, 'a conflict does not stop the backend: the other poller may go away')
  assert.ok(polls >= 2, 'the loop polls again after the back-off')
  // Every conflict waits exactly 30 seconds before the next poll: no tight loop, no long gap.
  assert.equal(waits.length, polls)
  for (const ms of waits) assert.equal(ms, 30_000)

  assert.ok(lines.length >= 1)
  for (const line of lines) {
    assert.equal(line.level, 'error')
    assert.equal(line.event, 'telegram.poll_conflict')
    assert.equal(line.fields.status, 409)
  }
  // One line per minute: 20 conflicts in ten minutes give 10 lines.
  assert.equal(polls, 20)
  assert.equal(lines.length, 10)
})

test('a 401, a 403 and a 404 each stop the loop after one poll', async () => {
  for (const status of [401, 403, 404]) {
    const { waits, lines, polls, fatal } = await run({ error: () => apiError(status, 'Unauthorized'), forMs: 10 * 60_000 })
    assert.equal(polls, 1, `${status}: one poll`)
    assert.equal(fatal, 1, `${status}: the backend stops`)
    assert.deepEqual(waits, [], `${status}: no wait, no retry`)
    assert.deepEqual(lines.map((line) => [line.level, line.event, line.fields.status]), [['error', 'telegram.fatal', status]])
  }
})

test('a non-Telegram error waits exactly 5_000 ms', async () => {
  for (const error of [() => new Error('fetch failed'), () => apiError(502, 'Bad Gateway')]) {
    const { waits, lines, polls, fatal } = await run({ error, forMs: 60_000 })
    assert.equal(fatal, 0)
    assert.equal(polls, 12, 'one minute of errors, one poll per 5 seconds')
    assert.equal(waits.length, polls)
    for (const ms of waits) assert.equal(ms, 5_000)
    for (const line of lines) assert.deepEqual([line.level, line.event], ['warn', 'telegram.retry'])
  }
})

test('a stop during a poll wait ends the loop and the backend exits 0', async () => {
  // In process, on real timers: a stop during the 30 second wait ends the loop at once.
  const stopping = new AbortController()
  const started = Date.now()
  setTimeout(() => stopping.abort(), 50)
  await runPollLoop({ pollOnce: async () => Promise.reject(conflict()), signal: stopping.signal, onFatal: () => stopping.abort(), log: () => {} })
  assert.ok(Date.now() - started < 2_000, 'the loop did not wait out the back-off')

  // A child process with the shape of main.ts: a listening server, the loop, and a stop on
  // SIGTERM. Both the 30 second wait (409) and the 5 second wait (a plain error) end with exit 0.
  const dir = mkdtempSync(join(tmpdir(), 'aoh-stop-'))
  const poll = fileURLToPath(new URL('../src/poll.ts', import.meta.url))
  const telegram = fileURLToPath(new URL('../src/telegram.ts', import.meta.url))
  const script = join(dir, 'stop.ts')
  writeFileSync(
    script,
    `import { createServer } from 'node:http'
import { runPollLoop } from ${JSON.stringify(poll)}
import { TelegramApiError } from ${JSON.stringify(telegram)}
const server = createServer().listen(0, '127.0.0.1')
const stopping = new AbortController()
const stop = () => { stopping.abort(); server.close() }
process.on('SIGTERM', stop)
const error = process.argv[2] === '409' ? new TelegramApiError({ method: 'getUpdates', status: 409, description: 'Conflict' }) : new Error('fetch failed')
let polls = 0
await runPollLoop({
  pollOnce: async () => {
    polls += 1
    if (polls === 1) setTimeout(() => process.kill(process.pid, 'SIGTERM'), 200)
    throw error
  },
  signal: stopping.signal,
  onFatal: stop,
  log: () => {},
})
console.log('backend.stopped')
`,
  )
  try {
    for (const kind of ['409', 'plain']) {
      const begun = Date.now()
      const child = spawnSync(process.execPath, [script, kind], { encoding: 'utf8', timeout: 20_000 })
      assert.equal(child.status, 0, `${kind}: exit code ${child.status}, stderr ${child.stderr}`)
      assert.equal(child.stdout.trim(), 'backend.stopped', kind)
      assert.ok(Date.now() - begun < 4_000, `${kind}: the stop did not wait out the back-off`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a stop ends an open getUpdates poll at once and keeps the offset', async (t) => {
  // A fake Bot API: each getUpdates holds 25 seconds unless its signal aborts; it would then
  // answer one update, which must never reach the offset.
  const bodies: { offset?: number }[] = []
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)) as { offset?: number })
    await new Promise((resolve, reject) => {
      const wait = setTimeout(resolve, 25_000)
      init.signal?.addEventListener('abort', () => {
        clearTimeout(wait)
        reject(init.signal?.reason)
      }, { once: true })
    })
    return new Response(JSON.stringify({ ok: true, result: [{ update_id: 99 }] }), { status: 200 })
  })
  const telegram = new TelegramClient('123:fake-test-token')
  const cursor: { offset: number | undefined } = { offset: 7 }
  const handled: number[] = []
  const lines: string[] = []
  const stopping = new AbortController()
  setTimeout(() => stopping.abort(), 100)
  const started = Date.now()
  await runPollLoop({
    // The shape of the poll in main.ts: the offset moves only after the updates are handled.
    pollOnce: async () => {
      const updates = await telegram.getUpdates({ offset: cursor.offset, timeoutSeconds: 25, signal: stopping.signal })
      for (const update of updates) handled.push(update.update_id)
      cursor.offset = (updates.at(-1)?.update_id ?? (cursor.offset ?? 0) - 1) + 1
    },
    signal: stopping.signal,
    onFatal: () => stopping.abort(),
    log: (_level, event) => lines.push(event),
  })
  assert.ok(Date.now() - started < 2_000, 'the stop did not wait for the open poll')
  assert.deepEqual(bodies, [{ offset: 7, timeout: 25, allowed_updates: ['message', 'edited_message', 'callback_query'] }])
  assert.deepEqual(handled, [], 'no update from the stopped poll is handled')
  assert.equal(cursor.offset, 7, 'the offset does not move')
  assert.deepEqual(lines, [], 'a stopped poll is not an error: no retry line')
})

test('a hung getUpdates still ends at its time limit when the stop never comes', async (t) => {
  // A fake Bot API that never answers; only an abort of the call's signal ends it.
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    await new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
    })
    return new Response('{}')
  })
  // The real limit is 40 seconds; the test sets 100 ms.
  const telegram = new TelegramClient('123:fake-test-token', { callTimeoutMs: 100 })
  const neverStops = new AbortController().signal
  const started = Date.now()
  const call = telegram.getUpdates({ offset: undefined, timeoutSeconds: 25, signal: neverStops })
  const outcome = await Promise.race([
    call.then(() => 'answered', (error: unknown) => error),
    new Promise((resolve) => setTimeout(() => resolve('still open after 2 s'), 2_000)),
  ])
  assert.ok(outcome instanceof TelegramApiError, String(outcome))
  assert.equal(outcome.status, 0)
  assert.match(outcome.message, /network TimeoutError/)
  assert.ok(Date.now() - started < 2_000)
})
