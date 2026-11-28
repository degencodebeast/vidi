import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))

test('pack app.json follows the Even Hub rules', () => {
  const app = JSON.parse(readFileSync(join(ROOT, 'app/app.json'), 'utf8'))
  assert.match(app.package_id, /^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$/)
  assert.ok(!app.package_id.includes('-'))
  assert.ok(app.name.length <= 20)
  assert.equal(app.edition, '202601')
  assert.ok(Array.isArray(app.permissions))
  for (const p of app.permissions) {
    assert.equal(typeof p, 'object')
    assert.notEqual(p, null)
    assert.ok(!Array.isArray(p))
  }
  const hosts = app.permissions.flatMap((p: { whitelist?: string[] }) => p.whitelist ?? [])
  assert.deepEqual(hosts, ['http://localhost:8787'])
})

test('pack script refuses an output path inside the repo', () => {
  const target = join(ROOT, 'inside-repo-test.ehpk')
  const r = spawnSync('bash', [join(ROOT, 'scripts/pack.sh'), target], { encoding: 'utf8' })
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /inside the repository/)
  assert.equal(existsSync(target), false)
  rmSync(target, { force: true })
})
