import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// The judge pack: JUDGE.md, the README proof table, and evidence names that say what they show.
// Named after the rule each one proves (replay, proof table, hold after approval, voice, file names).

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8')
const tracked = (): string[] =>
  execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' })
    .split('\0')
    .filter((path) => path !== '' && existsSync(join(ROOT, path)))

const TICKET_ID = /\b[KNBT]\d{2}[a-z]?\b/i

/** The backtick-quoted paths in the Proof file column of the README table. */
function proofFiles(table: string): string[] {
  return [...table.matchAll(/`((?:evidence|scripts)\/[^`\s]+)`/g)].map((match) => match[1] as string)
}

function proofTable(): string {
  const readme = read('README.md')
  const start = readme.indexOf('| Claim | What runs | Proof file |')
  assert.ok(start >= 0, 'README has no "| Claim | What runs | Proof file |" table')
  const rest = readme.slice(start)
  const end = rest.indexOf('\n\n')
  return end < 0 ? rest : rest.slice(0, end)
}

test('judge pack no public path names a ticket', () => {
  for (const path of tracked()) {
    for (const part of path.split('/')) assert.doesNotMatch(part, TICKET_ID, `${path} names a ticket`)
  }
  for (const file of ['README.md', 'JUDGE.md', 'evidence/README.md']) {
    const text = read(file)
    assert.doesNotMatch(text, TICKET_ID, `${file} names a ticket id`)
    assert.doesNotMatch(text, /\bticket\b/i, `${file} says ticket`)
  }
})

test('Q6: JUDGE.md gives the one-command replay and the test commands, with what each prints', () => {
  const judge = read('JUDGE.md')
  assert.match(judge, /bash scripts\/replay\.sh/)
  assert.match(judge, /PASS \(1 not checked by replay\)/)
  assert.match(judge, /no keys/i)
  assert.match(judge, /node --test 'backend\/test\/\*\*\/\*\.test\.ts'/)
  assert.match(judge, /node --test 'app\/test\/\*\*\/\*\.test\.ts'/)
  assert.match(judge, /node scripts\/refusal-count\.ts/)
})

test('Q7: the README proof table names the five claims and every proof file exists', () => {
  const table = proofTable()
  for (const claim of [
    /only the paired lens can approve/i,
    /any change voids/i,
    /hold works until the spend/i,
    /one spend per grant/i,
    /refusal count/i,
  ]) {
    assert.match(table, claim)
  }
  const files = proofFiles(table)
  assert.ok(files.length >= 5, 'the table names too few proof files')
  const known = new Set(tracked())
  for (const file of files) assert.ok(known.has(file), `${file} is not a tracked file`)
})

test('R4: hold after approval is proved by the replay row S5a-06 and named in the proof table and JUDGE.md', () => {
  assert.match(read('scripts/replay.ts'), /check\('S5a-06'/)
  assert.match(proofTable(), /S5a-06/)
  assert.match(read('JUDGE.md'), /held_after_approval/)
})

test('R5: voice is labelled "voice: recognised text only" in JUDGE.md and checked by the replay', () => {
  assert.match(read('JUDGE.md'), /voice: recognised text only/)
  assert.match(read('scripts/replay.ts'), /check\('§8-voice'/)
})

test('F12: evidence files are named in evidence/README.md, and JSON files carry endpoint, status and state', () => {
  const files = tracked().filter((path) => path.startsWith('evidence/') && path !== 'evidence/README.md')
  const readme = read('evidence/README.md')
  for (const file of files) {
    assert.ok(readme.includes(`\`${file.slice('evidence/'.length)}\``), `${file} has no row in evidence/README.md`)
    if (file.endsWith('.json')) assert.match(file, /^evidence\/(grant|consume)-\d{3}-[a-z_]+\.json$/, file)
  }
  for (const named of readme.matchAll(/\|\s*`([^`\s]+\.[a-z]+)`\s*\|/g)) {
    assert.ok(existsSync(join(ROOT, 'evidence', named[1] as string)), `evidence/README.md names a missing file ${named[1]}`)
  }
})
