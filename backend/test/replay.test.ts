import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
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
]

type Run = { code: number | null; stdout: string; stderr: string }

function runReplay(): Promise<Run> {
  return new Promise((resolve, reject) => {
    // No keys and no `.env`: the child gets only PATH and HOME.
    const child = spawn('bash', ['scripts/replay.sh'], {
      cwd: ROOT,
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
