import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DecisionStore } from '../src/store.ts'

const OUTBOX_SOURCE = join(resolve(import.meta.dirname, '..'), 'src', 'outbox.ts')
const STRING_LITERAL = /'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g
const WRITE_SQL = /\b(INSERT|UPDATE|DELETE|REPLACE)\b/i
const T0 = new Date('2026-11-27T10:00:00.000Z')

test('§12 W1 outbox.ts holds no SQL write', () => {
  const source = readFileSync(OUTBOX_SOURCE, 'utf8')
  const hits: string[] = []
  source.split('\n').forEach((line, index) => {
    for (const literal of line.match(STRING_LITERAL) ?? []) {
      if (WRITE_SQL.test(literal)) hits.push(`outbox.ts:${index + 1}: ${literal}`)
    }
  })
  assert.deepEqual(hits, [], 'the outbox rows are written by store.ts only')
})

test('§12 W1 an outbox row still rolls back with its update', () => {
  const store = new DecisionStore(':memory:')
  let queued: number | null = null
  assert.throws(
    () =>
      store.runUpdate({ updateId: 7, now: T0 }, (enqueue) => {
        queued = enqueue({ kind: 'telegram_send', chatId: -100, text: 'HELD #1', replyToMessageId: 5 })
        throw new Error('store error')
      }),
    /store error/,
  )
  assert.notEqual(queued, null, 'the row was queued before the error')
  assert.equal(store.outbox.status(queued ?? 0), null, 'the queued outbox row rolled back')
  assert.equal(store.outbox.pending(T0), 0)

  let ran = false
  const again = store.runUpdate({ updateId: 7, now: T0 }, () => {
    ran = true
    return 'handled'
  })
  assert.equal(again.claimed, true, 'the update stays unclaimed after the rollback')
  assert.equal(ran, true)
  store.close()
})
