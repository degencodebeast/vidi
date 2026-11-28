import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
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
  // The local backend for local runs, and the one hosted backend over https.
  assert.deepEqual(hosts, ['http://localhost:8787', 'https://glancegate.169.58.102.224.sslip.io'])
})

test('pack script refuses an output path inside the repo', () => {
  const target = join(ROOT, 'inside-repo-test.ehpk')
  const r = spawnSync('bash', [join(ROOT, 'scripts/pack.sh'), target], { encoding: 'utf8' })
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /inside the repository/)
  assert.equal(existsSync(target), false)
  rmSync(target, { force: true })
})

// A fake repo in a temp folder: the real script copy, a fake SDK package, a fake evenhub and a fake npm.
function fakeRepo(opts: { buildFails?: boolean } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'pack-test-'))
  const repo = join(base, 'repo')
  const outside = join(base, 'outside')
  mkdirSync(join(repo, 'scripts'), { recursive: true })
  mkdirSync(outside)
  cpSync(join(ROOT, 'scripts/pack.sh'), join(repo, 'scripts/pack.sh'))
  const sdkDir = join(repo, 'app/node_modules/@evenrealities/even_hub_sdk')
  mkdirSync(sdkDir, { recursive: true })
  writeFileSync(join(sdkDir, 'package.json'), JSON.stringify({ version: '9.8.7' }))
  const bin = join(repo, 'app/node_modules/.bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(
    join(bin, 'evenhub'),
    '#!/bin/sh\necho "$@" > "' + join(base, 'evenhub-args') + '"\nwhile [ $# -gt 0 ]; do if [ "$1" = -o ]; then : > "$2"; fi; shift; done\n',
  )
  chmodSync(join(bin, 'evenhub'), 0o755)
  const fakeBin = join(base, 'fakebin')
  mkdirSync(fakeBin)
  writeFileSync(join(fakeBin, 'npm'), opts.buildFails ? '#!/bin/sh\nexit 1\n' : '#!/bin/sh\nexit 0\n')
  chmodSync(join(fakeBin, 'npm'), 0o755)
  const run = (...args: string[]) =>
    spawnSync('bash', [join(repo, 'scripts/pack.sh'), ...args], {
      encoding: 'utf8',
      cwd: base,
      env: { ...process.env, PATH: fakeBin + ':' + process.env.PATH },
    })
  return { base, repo, outside, run, evenhubArgs: join(base, 'evenhub-args'), done: () => rmSync(base, { recursive: true, force: true }) }
}

test('pack script needs exactly one non-empty argument', () => {
  const f = fakeRepo()
  try {
    for (const args of [[], ['a.ehpk', 'b.ehpk'], ['']]) {
      const r = f.run(...args)
      assert.equal(r.status, 2)
      assert.match(r.stderr, /usage/)
    }
  } finally {
    f.done()
  }
})

test('pack script refuses a path inside the repo and makes no folder first', () => {
  const f = fakeRepo()
  try {
    const r = f.run(join(f.repo, 'newdir/deep/x.ehpk'))
    assert.equal(r.status, 2)
    assert.match(r.stderr, /inside the repository/)
    assert.equal(existsSync(join(f.repo, 'newdir')), false)
  } finally {
    f.done()
  }
})

test('pack script refuses an inside path written through ..', () => {
  const f = fakeRepo()
  try {
    const r = f.run(f.outside + '/../repo/x.ehpk')
    assert.equal(r.status, 2)
    assert.match(r.stderr, /inside the repository/)
    assert.equal(existsSync(join(f.repo, 'x.ehpk')), false)
  } finally {
    f.done()
  }
})

test('pack script refuses a .. after a folder that does not exist yet', () => {
  const f = fakeRepo()
  try {
    const r = f.run(f.outside + '/nope/../../repo/newdir/x.ehpk')
    assert.equal(r.status, 2)
    assert.equal(existsSync(join(f.repo, 'newdir')), false)
    assert.equal(existsSync(join(f.outside, 'nope')), false)
  } finally {
    f.done()
  }
})

test('pack script refuses a folder that is a symlink into the repo', () => {
  const f = fakeRepo()
  try {
    symlinkSync(f.repo, join(f.outside, 'link'))
    const r = f.run(join(f.outside, 'link', 'sub', 'x.ehpk'))
    assert.equal(r.status, 2)
    assert.match(r.stderr, /inside the repository/)
    assert.equal(existsSync(join(f.repo, 'sub')), false)
  } finally {
    f.done()
  }
})

test('pack script refuses an output file that is a symlink', () => {
  const f = fakeRepo()
  try {
    const inside = join(f.repo, 'target.ehpk')
    symlinkSync(inside, join(f.outside, 'x.ehpk'))
    const r = f.run(join(f.outside, 'x.ehpk'))
    assert.equal(r.status, 2)
    assert.match(r.stderr, /symbolic link/)
    assert.equal(existsSync(inside), false)
  } finally {
    f.done()
  }
})

test('pack script leaves no file when the build fails', () => {
  const f = fakeRepo({ buildFails: true })
  try {
    const out = join(f.outside, 'x.ehpk')
    const r = f.run(out)
    assert.equal(r.status, 1)
    assert.equal(existsSync(out), false)
  } finally {
    f.done()
  }
})

test('pack script passes the SDK version from the installed package and writes outside the repo', () => {
  const f = fakeRepo()
  try {
    const out = join(f.outside, 'new dir', "it's.ehpk")
    const r = f.run(out)
    assert.equal(r.status, 0, r.stderr)
    assert.ok(existsSync(out))
    assert.match(readFileSync(f.evenhubArgs, 'utf8'), /--sdk-ver 9\.8\.7/)
  } finally {
    f.done()
  }
})
