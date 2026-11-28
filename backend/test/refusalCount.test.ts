import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  countRefusals,
  countRefusalsFromFile,
  formatRefusalCount,
  parseRefusalsLog,
} from '../../scripts/refusal-count.ts'

const SCRIPT = fileURLToPath(new URL('../../scripts/refusal-count.ts', import.meta.url))

/** A fixture log in the §9 JSON Lines shape: `{at, code, http_status, request_id?, actor, source}`. */
const FIXTURE = [
  { at: '2026-11-27T10:00:00.000Z', code: 'OVER_CAP', http_status: 422, request_id: 12, actor: '22', source: 'telegram' },
  { at: '2026-11-27T10:00:01.000Z', code: 'OVER_CAP', http_status: 422, request_id: 13, actor: '22', source: 'telegram' },
  { at: '2026-11-27T10:00:02.000Z', code: 'NOT_APPROVER', http_status: 403, request_id: 12, actor: '22', source: 'telegram' },
  { at: '2026-11-27T10:00:03.000Z', code: 'STALE_TERMS', http_status: 409, request_id: 12, actor: '11', source: 'lens' },
  { at: '2026-11-27T10:00:04.000Z', code: 'STALE_TERMS', http_status: 409, actor: 'spender', source: 'grant' },
  { at: '2026-11-27T10:00:05.000Z', code: 'STALE_TERMS', http_status: 409, request_id: 14, actor: 'spender', source: 'consume' },
]

function fixtureLog(lines: readonly object[] = FIXTURE): string {
  return `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`
}

function tempLog(text: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'aoh-refusal-count-'))
  const path = join(dir, 'refusals.log')
  writeFileSync(path, text)
  return path
}

test('§9 refusals.log: the total is the number of refusal lines', () => {
  const records = parseRefusalsLog(fixtureLog())
  assert.equal(records.length, 6)
  assert.equal(countRefusals(records).total, 6)
  assert.equal(countRefusalsFromFile(tempLog(fixtureLog())).total, 6)
})

test('§9 refusals.log: the count is grouped per code', () => {
  const count = countRefusals(parseRefusalsLog(fixtureLog()))
  assert.deepEqual(count.per_code, { OVER_CAP: 2, NOT_APPROVER: 1, STALE_TERMS: 3 })
})

test('§9 refusals.log: each line is one object with at, code, http_status, actor and a source', () => {
  const records = parseRefusalsLog(fixtureLog())
  const sources = new Set(['telegram', 'lens', 'voice', 'hook', 'grant', 'consume', 'pair', 'note'])
  for (const record of records) {
    assert.equal(typeof record.at, 'string')
    assert.equal(typeof record.code, 'string')
    assert.equal(typeof record.http_status, 'number')
    assert.equal(typeof record.actor, 'string')
    assert.ok(sources.has(record.source), `unexpected source ${record.source}`)
  }
  assert.equal(records[0]?.request_id, 12)
  assert.equal(records[4]?.request_id, undefined)
})

test('§9 refusals.log: an empty log counts zero', () => {
  assert.equal(countRefusals(parseRefusalsLog('\n')).total, 0)
  assert.equal(formatRefusalCount({ total: 0, per_code: {} }), 'refusals: 0 total (none)')
})

test('§9 refusals.log: the video line prints the total and each code once, in contract order', () => {
  const count = countRefusals(parseRefusalsLog(fixtureLog()))
  assert.equal(formatRefusalCount(count), 'refusals: 6 total (OVER_CAP 2, NOT_APPROVER 1, STALE_TERMS 3)')
})

test('§9 refusals.log: the script reads the log file given on the command line and prints one line', () => {
  const path = tempLog(fixtureLog())
  const stdout = execFileSync(process.execPath, [SCRIPT, path], { encoding: 'utf8' })
  assert.equal(stdout, 'refusals: 6 total (OVER_CAP 2, NOT_APPROVER 1, STALE_TERMS 3)\n')
})

test('§9 refusals.log: a line that is not a refusal is an error, so the count never undercounts', () => {
  assert.throws(() => parseRefusalsLog('{"at":"2026-11-27T10:00:00.000Z","code":"NOT_A_CODE"}\n'), /line 1/)
})
