import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DecisionStore } from '../src/store.ts'
import { termsHash, type Terms } from '../src/terms.ts'

// The lens approve commits at once: `approving` is never stored (contract §4, §12). Two behaviour
// tests prove it: a crash inside the approve leaves the request `pending`, and a normal approve
// leaves no `approving` row. A text check of plain call forms looks for product uses of the
// store's two-step approve and timer. Made-up test data only.

const SRC = join(import.meta.dirname, '../src')
const GROUP = -100
const APPROVER = '11'
const TEAMMATE = '22'
const T0 = new Date('2026-11-28T10:00:00.000Z')
const T1 = new Date('2026-11-28T10:00:01.000Z')
const T2 = new Date('2026-11-28T10:00:02.000Z')
const TERMS: Terms = { amountMinor: 7_800_000_000, currency: 'USDC', payee: 'Test Vendor A', reason: 'Q4 hosting' }
const HASH = termsHash(TERMS)

function fileStore(): { dbPath: string; dir: string; store: DecisionStore } {
  const dir = mkdtempSync(join(tmpdir(), 'aoh-no-approving-'))
  const dbPath = join(dir, 'gate.db')
  return { dbPath, dir, store: new DecisionStore(dbPath, { refusalsPath: join(dir, 'refusals.log') }) }
}

function create(store: DecisionStore): number {
  return store.create({
    chatId: GROUP,
    requester: TEAMMATE,
    requesterKind: 'human',
    requestMessageId: 5,
    terms: TERMS,
    now: T0,
    valid: true,
    actor: TEAMMATE,
    source: 'telegram',
  }).requestId
}

function lensApprove(store: DecisionStore, requestId: number, now: Date) {
  return store.lensDecision({ requestId, action: 'approve', termsHash: HASH, approver: true, actor: APPROVER, now })
}

function approvingRows(dbPath: string): number {
  const db = new DatabaseSync(dbPath)
  try {
    return (db.prepare("SELECT count(*) AS n FROM requests WHERE state = 'approving'").get() as { n: number }).n
  } finally {
    db.close()
  }
}

// The store's two-step `approve` and `timer` must stay unused outside store.ts. This text check
// fails on any code use of the bare words `approve` or `timer` (strings and comments do not count),
// and on the quoted names in `Reflect.get(...)` or in brackets after a name. It finds plain call
// forms only. It does not find:
// - a computed key, such as `store[k](x)`
// - a regex literal that hides the code after it
// - a quoted key in destructuring, such as `const { 'approve': a } = store`
// - a non-null mark before a bracket, such as `store!['approve'](x)`
// - a Unicode escape in the name, such as `store.appr\u006fve(x)`
// - reflection through property descriptors, such as `Object.getOwnPropertyDescriptor(p, 'approve')`
// The real proof is the two behaviour tests below: a crash inside the lens approve and a normal
// lens approve both leave no `approving` row in the database.

/** The source without comments; with `blankStrings`, string text is blanked too (code in `${}` stays). Line breaks stay. */
function codeOnly(text: string, blankStrings: boolean): string {
  const lineBreaks = (part: string): string => part.replace(/[^\n]/g, '')
  const resume: number[] = []
  let out = ''
  let depth = 0
  let i = 0
  const template = (): void => {
    const start = i
    while (i < text.length && text[i] !== '`' && !(text[i] === '$' && text[i + 1] === '{')) i += text[i] === '\\' ? 2 : 1
    out += blankStrings ? `${lineBreaks(text.slice(start, i))} ` : text.slice(start, i)
    if (text[i] === '`') {
      out += '`'
      i++
    } else if (i < text.length) {
      out += '${'
      i += 2
      resume.push(depth)
      depth++
    }
  }
  while (i < text.length) {
    const c = text[i]
    if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++
      continue
    }
    if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2)
      const stop = end < 0 ? text.length : end + 2
      out += `${lineBreaks(text.slice(i, stop))} `
      i = stop
      continue
    }
    if (c === "'" || c === '"') {
      const start = i++
      while (i < text.length && text[i] !== c && text[i] !== '\n') i += text[i] === '\\' ? 2 : 1
      i++
      out += blankStrings ? `${c} ${c}` : text.slice(start, i)
      continue
    }
    if (c === '`') {
      out += '`'
      i++
      template()
      continue
    }
    if (c === '{') depth++
    if (c === '}') {
      depth--
      if (resume.at(-1) === depth) {
        resume.pop()
        out += '}'
        i++
        template()
        continue
      }
    }
    out += c
    i++
  }
  return out
}

type Allowed = { file: string; word: 'approve' | 'timer'; count: number; reason: string }

/** Today's uses that are not the store's steps. The count is exact, so one more use fails. */
const ALLOWED: Allowed[] = [
  { file: 'lensRoutes.ts', word: 'timer', count: 3, reason: 'the local setTimeout handle of the lens long poll wait' },
  { file: 'outbox.ts', word: 'timer', count: 6, reason: 'local setTimeout and setInterval handles of the send timeout and the drain loop' },
]

/** Each use of `approve` or `timer` in the source text. */
function storedStepUses(text: string): string[] {
  const words = [...codeOnly(text, true).matchAll(/(?<![\w$])(approve|timer)(?![\w$])/g)].map((m) => m[1]!)
  const kept = codeOnly(text, false)
  const quoted = [
    ...kept.matchAll(/Reflect\.\w+\([^)]*?(['"`])(approve|timer)\1/g),
    ...kept.matchAll(/[\w$)\].]\s*\[\s*(['"`])(approve|timer)\1\s*\]/g),
  ].map((m) => m[2]!)
  return [...words, ...quoted]
}

/** The words whose use count in `file` is not exactly what the allowlist explains. */
function unexplained(file: string, text: string, allowed: Allowed[] = ALLOWED): string[] {
  const found = storedStepUses(text)
  return (['approve', 'timer'] as const).filter((word) => {
    const count = found.filter((use) => use === word).length
    const allow = allowed.find((entry) => entry.file === file && entry.word === word)?.count ?? 0
    return count !== allow
  })
}

test('TC44 the stored step matcher catches each way to reach approve or timer', () => {
  const caught = [
    'store.approve({ requestId })',
    'store?.approve({ requestId })',
    "store['approve']({ requestId })",
    'store["timer"]({ requestId })',
    'store.approve.call(store, { requestId })',
    'const ok = store.approve.bind(store); ok({ requestId })',
    'const { approve } = store; approve.call(store, x)',
    'store.approve ({ requestId })',
    'const { requestId, timer: tick } = store',
    'function f({ approve }: DecisionStore, store) { return approve.call(store, input) }',
    'const { approve }: DecisionStore = store',
    "Reflect.get(store, 'approve')",
    'const line = `${store.approve(x)}`',
  ]
  for (const text of caught) assert.notDeepEqual(unexplained('sample.ts', text), [], text)
  // Words, strings and comments that are not a use of the stored steps.
  const clean = [
    "action: 'approve'",
    "type Action = 'approve' | 'hold'",
    "reduce(gate, { type: 'timer', attemptId })",
    'store.approved, approve_attempts, approver',
    'const { approver } = config',
    '// the store.approve step\n/* store.timer(x) */ const text = `approve ${n}`',
  ]
  for (const text of clean) assert.deepEqual(unexplained('sample.ts', text), [], text)
  // A local timer handle passes only through an exact allowlist entry.
  const local = 'const timer = setInterval(tick, 10); timer.unref(); clearInterval(timer)'
  const entry: Allowed = { file: 'sample.ts', word: 'timer', count: 3, reason: 'a local interval handle' }
  assert.deepEqual(unexplained('sample.ts', local), ['timer'])
  assert.deepEqual(unexplained('sample.ts', local, [entry]), [])
  assert.deepEqual(unexplained('sample.ts', `${local}; store.timer(x)`, [entry]), ['timer'])
})

test('TC44 a text check of plain call forms of the stored approve or timer', () => {
  const files = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith('.ts') && name !== 'store.ts')
  const callers = files.filter((name) => unexplained(name, readFileSync(join(SRC, name), 'utf8')).length > 0)
  assert.deepEqual(callers, [])
  // Each allowlist entry still names a real file, so a stale entry is removed.
  for (const entry of ALLOWED) assert.ok(files.includes(entry.file), entry.file)
})

test('TC44 a crash inside the lens approve leaves the request pending after restart', () => {
  const { dbPath, dir, store } = fileStore()
  const id = create(store)
  const side = new DatabaseSync(dbPath)
  side.exec("CREATE TRIGGER fail_grant BEFORE INSERT ON grants BEGIN SELECT RAISE(ABORT, 'test store error'); END")
  assert.throws(() => lensApprove(store, id, T1), /test store error/)
  store.close()
  side.exec('DROP TRIGGER fail_grant')
  side.close()

  const reopened = new DecisionStore(dbPath, { refusalsPath: join(dir, 'refusals.log') })
  try {
    assert.equal(reopened.get(id)?.state, 'pending')
    assert.deepEqual(reopened.grants(id), [])
    assert.equal(approvingRows(dbPath), 0)

    const again = lensApprove(reopened, id, T2)
    assert.equal(again.state, 'approved')
    assert.equal(reopened.grants(id).length, 1)
  } finally {
    reopened.close()
  }
})

test('TC44 a normal lens approve never leaves approving in the database', () => {
  const { dbPath, store } = fileStore()
  try {
    const id = create(store)
    assert.equal(lensApprove(store, id, T1).state, 'approved')
    assert.equal(approvingRows(dbPath), 0)
  } finally {
    store.close()
  }
})
