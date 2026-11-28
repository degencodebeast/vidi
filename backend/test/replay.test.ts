import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// The one-command check: `bash scripts/replay.sh` runs the backend with the fake Telegram port and
// no keys, drives it through the stand-in spender, and prints one PASS or FAIL line per row.

const ROOT = fileURLToPath(new URL('../..', import.meta.url))

const ROWS = [
  'S4-03',
  'S4-18',
  'S4-24',
  ...Array.from({ length: 10 }, (_, i) => `S5-${String(i + 1).padStart(2, '0')}`),
  ...Array.from({ length: 10 }, (_, i) => `S5a-${String(i + 1).padStart(2, '0')}`),
  // §9: every refusal code the core can produce today. BAD_SIGNATURE and DUPLICATE_REQUEST_KEY need
  // the agent hook route, and APPROVE_BUSY needs the approve window; neither is in the core yet.
  ...[
    'OVER_CAP',
    'NOT_APPROVER',
    'NOT_REQUESTER',
    'NOT_ORIGINAL_REQUESTER',
    'ALREADY_DECIDED',
    'STALE_TERMS',
    'BAD_FORMAT',
    'ALREADY_CONSUMED',
    'PAIR_LOCKED',
    'NOT_PAIRED',
    'BAD_PAIR_CODE',
    'VOIDED_AFTER_EDIT',
    'HELD_AFTER_APPROVAL',
  ].map((code) => `§9-${code}`),
  // The refusal lines the gate and consume write (§5, §5a TC21), and the time on every line (§9).
  '§5-STALE_TERMS',
  '§5-ALREADY_CONSUMED',
  '§5a-STALE_TERMS',
  '§5-TC21',
  // §8 voice: recognised text into the decision module, in process (no speech engine).
  '§8-voice',
  '§9-at',
]

type Run = { code: number | null; stdout: string; stderr: string }

function runReplay(root = ROOT): Promise<Run> {
  return new Promise((resolve, reject) => {
    // No keys and no `.env`: the child gets only PATH and HOME.
    const child = spawn('bash', ['scripts/replay.sh'], {
      cwd: root,
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')))
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')))
    const timer = setTimeout(() => child.kill('SIGKILL'), 60_000)
    child.on('error', reject)
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
  })
}

const run = runReplay()

test('replay.sh exits 0 and prints no FAIL line', async () => {
  const { code, stdout, stderr } = await run
  assert.equal(code, 0, `exit ${code}\n${stdout}\n${stderr}`)
  assert.doesNotMatch(stdout, /^FAIL /m)
})

test('a passing replay deletes its temp folder and prints no path', async () => {
  const { code, stdout, stderr } = await run
  assert.equal(code, 0)
  const dir = /^replay: temp folder (.+)$/m.exec(stderr)?.[1]
  assert.ok(dir !== undefined, 'the replay did not name its temp folder')
  assert.equal(existsSync(dir), false, `${dir} is still there`)
  assert.equal(stdout.includes(dir), false)
})

for (const row of ROWS) {
  test(`${row} has a PASS line in the replay`, async () => {
    const { stdout } = await run
    const lines = stdout.split('\n').filter((line) => line.split(' ')[1] === row)
    assert.ok(lines.length > 0, `no line for ${row}`)
    for (const line of lines) assert.match(line, /^PASS /, line)
  })
}

// Proof the other way: each of the five checks fails when the backend loses the fact it checks.
// Every mutation runs on a copy of the backend and the scripts in a new temp folder; the real
// backend is never changed. Each one must exit non-zero with a FAIL line named after its row.

/** `reason`: the FAIL line must also name this cause, when one row has more than one cause. */
type Mutation = { row: string; what: string; file: string; from: string; to: string; reason?: RegExp }

const MUTATIONS: Mutation[] = [
  {
    row: '§5-STALE_TERMS',
    what: 'the gate writes no STALE_TERMS line',
    file: 'backend/src/grantRoutes.ts',
    from: "case 'stale_terms':\n      return 'STALE_TERMS'",
    to: "case 'stale_terms':\n      return null",
  },
  {
    row: '§5-ALREADY_CONSUMED',
    what: 'the gate writes no ALREADY_CONSUMED line',
    file: 'backend/src/grantRoutes.ts',
    from: "case 'already_consumed':\n      return 'ALREADY_CONSUMED'",
    to: "case 'already_consumed':\n      return null",
  },
  {
    row: '§5a-STALE_TERMS',
    what: 'consume writes no STALE_TERMS line',
    file: 'backend/src/store.ts',
    from: "case 'stale_terms':\n      return 'STALE_TERMS'",
    to: "case 'stale_terms':\n      return null",
  },
  {
    row: '§5-TC21',
    what: 'a repeat grant poll writes a second line',
    file: 'backend/src/store.ts',
    from: 'if (seen !== undefined) return',
    to: 'if (seen !== undefined && Math.random() > 2) return',
  },
  {
    row: '§9-at',
    what: "a grant line's at is not ISO",
    file: 'backend/src/store.ts',
    from: "{ at: at.toISOString(), code, request_id: requestId, actor, source: 'grant' }",
    to: "{ at: at.toUTCString(), code, request_id: requestId, actor, source: 'grant' }",
    reason: /is not ISO/,
  },
  {
    row: '§9-at',
    what: "a grant line's at is outside the run",
    file: 'backend/src/grantRoutes.ts',
    from: "at: new Date(),\n      actor: 'spender'",
    to: "at: new Date(Date.now() - 60_000),\n      actor: 'spender'",
    reason: /is not between/,
  },
  {
    row: '§9-at',
    // Every grant line keeps the first grant line's time: inside the run and ISO, but older than
    // the lens and consume lines written between two grant lines.
    what: "a grant line's at is before the line above it",
    file: 'backend/src/grantRoutes.ts',
    from: "at: new Date(),\n      actor: 'spender'",
    to: "at: new Date(((globalThis as { firstGrantAt?: number }).firstGrantAt ??= Date.now())),\n      actor: 'spender'",
    reason: /is before the line above it/,
  },
]

/** A copy of what the replay runs, with one exact text change; the change must apply exactly once. */
function mutatedCopy(mutation: Mutation): string {
  const copy = mkdtempSync(join(tmpdir(), 'aoh-replay-mutant-'))
  for (const part of ['backend/src', 'scripts', 'package.json']) cpSync(join(ROOT, part), join(copy, part), { recursive: true })
  const path = join(copy, mutation.file)
  const source = readFileSync(path, 'utf8')
  assert.equal(source.split(mutation.from).length - 1, 1, `the text to change is not in ${mutation.file} exactly once`)
  writeFileSync(path, source.replace(mutation.from, mutation.to))
  return copy
}

for (const mutation of MUTATIONS) {
  test(`${mutation.row} fails when ${mutation.what}`, async () => {
    const copy = mutatedCopy(mutation)
    try {
      const { code, stdout, stderr } = await runReplay(copy)
      assert.notEqual(code, 0, `exit ${code}\n${stdout}`)
      const fail = stdout.split('\n').find((line) => line.startsWith(`FAIL ${mutation.row} `))
      assert.ok(fail !== undefined, `no FAIL ${mutation.row} line\n${stdout}`)
      if (mutation.reason !== undefined) assert.match(fail, mutation.reason)
      assert.match(stdout.trimEnd().split('\n').at(-1) ?? '', /^\d+ FAIL /)
      assert.doesNotMatch(stdout, /^PASS \(\d+ not checked by replay\)$/m)
      const kept = /^replay: temp folder (.+)$/m.exec(stderr)?.[1]
      if (kept !== undefined) rmSync(kept, { recursive: true, force: true })
    } finally {
      rmSync(copy, { recursive: true, force: true })
    }
  })
}
