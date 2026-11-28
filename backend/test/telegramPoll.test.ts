import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runPollLoop } from '../src/poll.ts'
import { TelegramApiError } from '../src/telegram.ts'

type Line = { level: string; event: string; fields: Record<string, unknown> }

const conflict = (): TelegramApiError =>
  new TelegramApiError({
    method: 'getUpdates',
    status: 409,
    description: 'Conflict: terminated by other getUpdates request; make sure that only one bot instance is running',
  })

test('getUpdates 409 logs poll conflict and backs off', async () => {
  // A fake clock: each wait moves time on, so ten minutes of conflicts run at once.
  let clock = 0
  const waits: number[] = []
  const lines: Line[] = []
  let polls = 0
  let stopped = false
  await runPollLoop({
    pollOnce: async () => {
      polls += 1
      throw conflict()
    },
    isRunning: () => clock < 10 * 60_000,
    onFatal: () => {
      stopped = true
    },
    now: () => clock,
    sleep: async (ms) => {
      waits.push(ms)
      clock += ms
    },
    log: (level, event, fields = {}) => lines.push({ level, event, fields }),
  })

  assert.equal(stopped, false, 'a conflict does not stop the backend: the other poller may go away')
  assert.ok(polls >= 2, 'the loop polls again after the back-off')
  assert.equal(waits.length, polls, 'every conflict waits before the next poll: no tight loop')
  for (const ms of waits) assert.ok(ms >= 30_000, `a back-off of ${ms} ms is too short`)

  assert.ok(lines.length >= 1)
  for (const line of lines) {
    assert.equal(line.level, 'error')
    assert.equal(line.event, 'telegram.poll_conflict')
    assert.equal(line.fields.status, 409)
  }
  // At most one line per minute: ten minutes of conflicts give at most ten lines.
  assert.ok(lines.length <= 10, `${lines.length} lines in ten minutes`)
  assert.ok(lines.length < polls, 'not one line per poll')
})
