import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..', '..', '..', '..')
const read = (path) => readFileSync(path, 'utf8')

// One row per scene: `| name | `file.md` | proved |`.
const readme = read(join(HERE, 'README.md'))
const rows = readme
  .split('\n')
  .filter((line) => /^\|.*`[^`]+\.md`/.test(line))
  .map((line) => ({ line, file: line.match(/`([^`]+\.md)`/)[1] }))
const files = rows.map((row) => row.file)

const SPEC_SCENES = [
  'street-opening.md',
  'queue-layout-b.md',
  'approve-tap-voice-cancel.md',
  'hold-by-voice.md',
  'hold-after-approval.md',
  'void-after-amend.md',
  'double-consume.md',
  'pair-locked.md',
  'audit-thread.md',
  'card-buttons.md',
  'why-teammate-reply.md',
  'refusals.md',
  'agent-request-hook.md',
]
const BOUNDARY_CHECKS = ['telegram-backend.md', 'backend-lens.md', 'backend-spender.md', 'voice-lens.md']
const H2 = ['Trigger', 'Screen', 'Evidence', 'How to check']

test('feature map: the README lists every scene of the spec Verification list', () => {
  for (const file of SPEC_SCENES) assert.ok(files.includes(file), `README has no row for ${file}`)
})

test('feature map: the README lists one file for each of the four boundary checks', () => {
  for (const file of BOUNDARY_CHECKS) assert.ok(files.includes(file), `README has no row for ${file}`)
})

test('feature map: every scene in the README has its file', () => {
  assert.ok(files.length >= SPEC_SCENES.length + BOUNDARY_CHECKS.length)
  for (const file of files) assert.ok(existsSync(join(HERE, file)), `${file} is listed and missing`)
})

test('feature map: every feature file is listed in the README', () => {
  const onDisk = readdirSync(HERE).filter((name) => name.endsWith('.md') && name !== 'README.md')
  for (const name of onDisk) assert.ok(files.includes(name), `${name} is not listed in the README`)
})

test('feature map: each file has exactly the four H2s, in order', () => {
  for (const file of files) {
    const h2 = read(join(HERE, file))
      .split('\n')
      .filter((line) => line.startsWith('## '))
      .map((line) => line.slice(3).trim())
    assert.deepEqual(h2, H2, `${file} has the wrong H2s`)
  }
})

test('feature map: every evidence path named in a file exists', () => {
  let named = 0
  for (const file of files) {
    for (const [, path] of read(join(HERE, file)).matchAll(/`(evidence\/[^`\s]+)`/g)) {
      named += 1
      assert.ok(existsSync(join(ROOT, path)), `${file} names ${path}, which does not exist`)
    }
  }
  assert.ok(named > 0)
})

test('feature map: every test file named exists and holds the named test', () => {
  let named = 0
  for (const file of files) {
    for (const [, path, name] of read(join(HERE, file)).matchAll(/`((?:app|backend)\/test\/[^`\s]+\.test\.ts)`: `([^`]+)`/g)) {
      named += 1
      assert.ok(existsSync(join(ROOT, path)), `${file} names ${path}, which does not exist`)
      assert.ok(read(join(ROOT, path)).includes(name), `${file}: ${path} has no test named "${name}"`)
    }
    for (const [, path] of read(join(HERE, file)).matchAll(/`((?:app|backend)\/test\/[^`\s]+|scripts\/[^`\s]+)`/g)) {
      assert.ok(existsSync(join(ROOT, path)), `${file} names ${path}, which does not exist`)
    }
  }
  assert.ok(named > 0)
})

test('feature map: the lens-copy screens L0, L8, L10 and L11 are named as unit tests on the lens copy', () => {
  const text = files.map((file) => read(join(HERE, file))).join('\n')
  for (const screen of ['L0', 'L8', 'L10', 'L11']) {
    assert.match(text, new RegExp(`${screen}[^\\n]*unit test`, 'i'), `no unit test is named for ${screen}`)
  }
})

test('feature map: the known limit on shadow timers is recorded', () => {
  assert.match(readme, /shadow timers do not fire in the simulator/i)
})

test('feature map: no file names a ticket', () => {
  for (const file of ['README.md', ...files]) {
    assert.doesNotMatch(read(join(HERE, file)), /\b[KNBT]\d{1,2}[a-z]?\b|\bticket\b/i, `${file} names a ticket`)
  }
})
