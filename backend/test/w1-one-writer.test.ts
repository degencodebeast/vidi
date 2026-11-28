import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..', '..')
const WRITER = join('backend', 'src', 'store.ts')
const WRITE_SQL = /\b(INSERT|UPDATE|DELETE|REPLACE)\b/

function tsFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return tsFiles(path)
    return entry.name.endsWith('.ts') ? [path] : []
  })
}

test('§12 W1 one writer', () => {
  const files = [...tsFiles(join(ROOT, 'backend', 'src')), ...tsFiles(join(ROOT, 'scripts'))]
  assert.ok(files.length > 10, 'the guard reads the source folders')
  const hits: string[] = []
  for (const file of files) {
    const name = relative(ROOT, file)
    if (name === WRITER) continue
    readFileSync(file, 'utf8')
      .split('\n')
      .forEach((line, index) => {
        if (WRITE_SQL.test(line)) hits.push(`${name}:${index + 1}: ${line.trim()}`)
      })
  }
  assert.deepEqual(hits, [], 'only store.ts writes to SQLite')

  const store = readFileSync(join(ROOT, WRITER), 'utf8')
  assert.doesNotMatch(store, /export\s+(default\s+)?class\s+Store\b/, 'the legacy Store class is gone')
})
