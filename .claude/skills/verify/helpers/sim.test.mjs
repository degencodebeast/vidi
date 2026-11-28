// Tests for sim.mjs. Run all of them, with the live simulator test, through:
//   node .claude/skills/verify/helpers/sim.mjs --self-test
// A plain `node --test` skips the live test (it needs AOH_LIVE=1, which --self-test sets).
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, existsSync, readdirSync, statSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn, spawnSync } from 'node:child_process'
import * as sim from './sim.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const LIVE = process.env.AOH_LIVE === '1'
const tmp = () => mkdtempSync(join(tmpdir(), 'aoh-sim-test-'))

// A 2x1 RGBA image: one opaque red pixel, one fully transparent pixel.
const tinyRgba = () => ({ width: 2, height: 1, channels: 4, data: Buffer.from([255, 0, 0, 255, 0, 255, 0, 0]) })

describe('Verification-1: the helper drives the simulator and gathers evidence', () => {
  test('Verification-1: PNG encode and decode round-trip an RGBA frame', () => {
    const img = tinyRgba()
    const back = sim.decodePng(sim.encodePng(img))
    assert.equal(back.width, 2)
    assert.equal(back.height, 1)
    assert.deepEqual([...back.data], [...img.data])
  })

  test('Verification-1: a frame is composited on black and scaled', () => {
    const half = { width: 1, height: 1, channels: 4, data: Buffer.from([200, 100, 50, 128]) }
    const black = sim.compositeOnBlack(half)
    assert.equal(black.channels, 3)
    assert.deepEqual([...black.data], [100, 50, 25]) // alpha 128/255 of the colour, over black
    const out = sim.scaleNearest(sim.compositeOnBlack(tinyRgba()), 2)
    assert.equal(out.width, 4)
    assert.equal(out.height, 2)
    assert.deepEqual([...out.data.subarray(0, 6)], [255, 0, 0, 255, 0, 0]) // red, red
    assert.deepEqual([...out.data.subarray(6, 12)], [0, 0, 0, 0, 0, 0]) // transparent became black
  })

  test('Verification-1: doctor reports every check by name and fails on a missing required one', async () => {
    const r = await sim.doctor({ env: { ...process.env, AOH_SIM_BIN: '/nonexistent/simulator' } })
    const names = r.checks.map(c => c.name)
    for (const n of ['node', 'simulator', 'automation port', 'ffmpeg', 'app dependencies', 'clip', 'lock']) {
      assert.ok(names.includes(n), `doctor lacks the check "${n}"`)
    }
    assert.equal(r.checks.find(c => c.name === 'simulator').status, 'fail')
    assert.equal(r.ok, false)
  })

  test('Verification-1: the simulator URL defaults to port 9898 and SIM_URL overrides it', () => {
    assert.equal(sim.simUrl({}), 'http://127.0.0.1:9898')
    assert.equal(sim.simUrl({ SIM_URL: 'http://127.0.0.1:9999' }), 'http://127.0.0.1:9999')
  })

  test('Verification-1: the CLI rejects an unknown mode with a nonzero exit', () => {
    const r = spawnSync(process.execPath, [join(here, 'sim.mjs'), 'nonsense'], { encoding: 'utf8' })
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /usage/i)
  })

  test('Verification-1: live run: start, ping, input, one screenshot of the skeleton lens card', { skip: !LIVE && 'needs --self-test' }, async () => {
    const out = process.env.AOH_SELFTEST_OUT || join(tmp(), 'skeleton-card.png')
    const result = await sim.runLive({ out })
    assert.equal(result.ping, 'pong')
    assert.equal(result.inputStatus, 200)
    assert.equal(result.width, 576)
    assert.equal(result.height, 288)
    assert.ok(result.litPixels > 200, 'the frame must show the card, not a blank screen')
    assert.ok(result.lensFetched, 'the app must have asked the backend for the lens view')
    assert.deepEqual(result.consoleErrors, [])
    assert.ok(existsSync(out))
    const evidence = sim.decodePng(readFileSync(out))
    assert.equal(evidence.width, 1152)
    assert.equal(evidence.height, 576)
    assert.equal(sim.readLock(result.lockPath), null, 'the lock is released after the run')
    assert.equal(result.simStopped, true)
  })
})

describe('Verification-2: one executable, the lock, the clip flag, black by default', () => {
  test('Verification-2: the lock is taken with owner and time, and released', async () => {
    const path = join(tmp(), 'SIM.lock')
    const lock = await sim.acquireLock({ path, owner: 'owner-a job-1' })
    const text = readFileSync(path, 'utf8').trim()
    assert.match(text, /^owner-a job-1 \d{4}-\d\d-\d\dT[\d:.]+Z$/)
    assert.equal(sim.readLock(path).owner, 'owner-a job-1')
    lock.release()
    assert.equal(existsSync(path), false)
  })

  test('Verification-2: a held lock makes the second taker wait, time out, and leave the lock alone', async () => {
    const path = join(tmp(), 'SIM.lock')
    const first = await sim.acquireLock({ path, owner: 'owner-a job-1' })
    await assert.rejects(sim.acquireLock({ path, owner: 'owner-b job-2', waitMs: 150, pollMs: 25 }), /held by owner-a job-1/)
    assert.equal(sim.readLock(path).owner, 'owner-a job-1')
    first.release()
  })

  test('Verification-2: a waiting taker gets the lock when the holder releases', async () => {
    const path = join(tmp(), 'SIM.lock')
    const first = await sim.acquireLock({ path, owner: 'owner-a job-1' })
    setTimeout(() => first.release(), 100)
    const second = await sim.acquireLock({ path, owner: 'owner-b job-2', waitMs: 2000, pollMs: 25 })
    assert.equal(sim.readLock(path).owner, 'owner-b job-2')
    second.release()
  })

  test('Verification-2: release never removes another owner\'s lock', async () => {
    const path = join(tmp(), 'SIM.lock')
    const first = await sim.acquireLock({ path, owner: 'owner-a job-1' })
    assert.equal(sim.releaseLock({ path, owner: 'owner-b job-2' }), false)
    assert.ok(existsSync(path))
    first.release()
  })

  test('Verification-2: withLock releases the lock when the run fails', async () => {
    const path = join(tmp(), 'SIM.lock')
    await assert.rejects(sim.withLock({ path, owner: 'owner-a job-1' }, async () => { throw new Error('run failed') }), /run failed/)
    assert.equal(existsSync(path), false)
  })

  test('Verification-2: a lock older than 45 minutes is reported stale and is not removed', async () => {
    const path = join(tmp(), 'SIM.lock')
    writeFileSync(path, 'owner-a job-1 2026-01-01T00:00:00.000Z\n')
    const old = new Date(Date.now() - 50 * 60_000)
    utimesSync(path, old, old)
    assert.equal(sim.readLock(path).stale, true)
    await assert.rejects(sim.acquireLock({ path, owner: 'owner-b job-2', waitMs: 50, pollMs: 25 }), /stale/)
    assert.ok(existsSync(path))
  })

  for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
    test(`Verification-2: a kill signal releases the lock and stops the simulator (${sig})`, async () => {
      const path = join(tmp(), 'SIM.lock')
      const script = `
        import * as sim from ${JSON.stringify(new URL('./sim.mjs', import.meta.url).href)}
        await sim.acquireLock({ path: ${JSON.stringify(path)}, owner: 'owner-a job-1' })
        const g = sim.startGroup('sleep', ['60'], {})
        console.log('ready ' + g.child.pid)
        setInterval(() => {}, 1000)`
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'inherit'] })
      const pid = await new Promise((res, rej) => {
        let out = ''
        child.stdout.on('data', d => { out += d; const m = /ready (\d+)/.exec(out); if (m) res(Number(m[1])) })
        child.once('exit', () => rej(new Error('child ended early')))
      })
      assert.ok(existsSync(path))
      child.kill(sig)
      const status = await new Promise(res => child.once('exit', (c, s) => res(c ?? s)))
      assert.equal(status, code)
      assert.equal(existsSync(path), false, 'the lock is gone')
      await new Promise(r => setTimeout(r, 200))
      assert.throws(() => process.kill(pid, 0), 'the stand-in child group is stopped')
    })
  }

  test('Verification-2: the clip comes only from the flag or AOH_CLIP, flag first', () => {
    assert.equal(sim.resolveClip({ flag: 'a.mp4', env: { AOH_CLIP: 'b.mp4' } }), 'a.mp4')
    assert.equal(sim.resolveClip({ env: { AOH_CLIP: 'b.mp4' } }), 'b.mp4')
    assert.equal(sim.resolveClip({ env: {} }), null)
    assert.equal(sim.resolveClip({ env: { AOH_CLIP: '' } }), null)
  })

  test('Verification-2: the self-test source never reads a clip or a clip variable', () => {
    const src = readFileSync(join(here, 'sim.mjs'), 'utf8')
    const live = src.slice(src.indexOf('export async function runLive'), src.indexOf('// END runLive'))
    assert.ok(live.length > 100)
    assert.doesNotMatch(live, /clip|AOH_CLIP/i)
  })

  const ffmpegOk = spawnSync('ffmpeg', ['-version']).status === 0
  const frames = (dir, names) => {
    const files = names.map((n, i) => {
      const f = `f${String(i).padStart(4, '0')}.png`
      writeFileSync(join(dir, f), sim.encodePng({ width: 576, height: 288, channels: 4, data: Buffer.alloc(576 * 288 * 4, n) }))
      return f
    })
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ frames: files.map((file, i) => ({ t: i * 0.5, file })), duration: 1 }))
  }

  test('Verification-2: without a clip, render makes an mp4 on black', { skip: !ffmpegOk && 'no ffmpeg' }, async () => {
    const dir = tmp()
    frames(dir, [255, 128])
    const out = join(dir, 'out.mp4')
    const r = await sim.renderTake({ takeDir: dir, out, clip: null, env: {} })
    assert.equal(r.base, 'black')
    assert.ok(existsSync(out) && statSync(out).size > 0)
  })

  test('Verification-2: with --clip, render lays the lens over the clip', { skip: !ffmpegOk && 'no ffmpeg' }, async () => {
    const dir = tmp()
    frames(dir, [255, 128])
    const clip = join(dir, 'c.mp4')
    const g = spawnSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=30:duration=1', '-pix_fmt', 'yuv420p', clip])
    assert.equal(g.status, 0)
    const out = join(dir, 'out.mp4')
    const r = await sim.renderTake({ takeDir: dir, out, clip, env: {} })
    assert.equal(r.base, 'clip')
    assert.ok(existsSync(out) && statSync(out).size > 0)
    assert.doesNotMatch(JSON.stringify(r), /c\.mp4/, 'the report never names the clip path')
  })
})

describe('F15: no private path in a public file', () => {
  // Patterns are built from pieces so this file does not match itself.
  const bad = [
    ['/Us', 'ers/'], ['/ho', 'me/'], ['~', '/.config'], ['.scr', 'atch'], ['pov', '-street'], ['world', '-view'],
    ['even', '-realities'], ['wayf', 'inder'], ['K0', '2'], ['k0', '2'], ['/priv', 'ate/'],
  ].map(p => p.join(''))

  // A dotfile reference such as a quoted or path-embedded dotenv name; `process.env` alone is fine. Built from pieces.
  const dotenvRef = new RegExp(['[\'"`/]\\.', 'env\\b'].join(''))
  const walk = dir => readdirSync(dir, { withFileTypes: true }).flatMap(e => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]))

  test('F15: the helper folder holds no private path, ticket id or workspace name', () => {
    const root = join(here, '..')
    for (const file of walk(root)) {
      if (/\.(png|jpe?g|gif|webp|ico|mp4|mov|webm|mp3|wav|sqlite|db|zip|gz|woff2?|ttf|pdf)$/i.test(file)) continue
      const text = readFileSync(file, 'utf8')
      for (const b of bad) {
        assert.ok(!text.includes(b), `${relative(root, file)} contains "${b}"`)
      }
      if (/\.(mjs|js)$/.test(file)) assert.doesNotMatch(text, dotenvRef, `${relative(root, file)} names a dotenv file`)
    }
  })

  test('F15: the diff of the branch adds no private path', () => {
    const base = process.env.AOH_DIFF_BASE
    if (!base) return // the committer sets AOH_DIFF_BASE; the folder scan above runs everywhere
    const diff = spawnSync('git', ['diff', `${base}..HEAD`], { cwd: here, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    assert.equal(diff.status, 0)
    const added = diff.stdout.split('\n').filter(l => l.startsWith('+') && !l.startsWith('+++')).join('\n')
    const names = diff.stdout.split('\n').filter(l => l.startsWith('+++ ') || l.startsWith('diff --git')).join('\n')
    for (const b of bad) {
      assert.ok(!added.includes(b), `the diff adds "${b}"`)
      assert.ok(!names.includes(b), `a diff path contains "${b}"`)
    }
    const log = spawnSync('git', ['log', '--format=%B', `${base}..HEAD`], { cwd: here, encoding: 'utf8' }).stdout
    for (const b of bad) assert.ok(!log.includes(b), `a commit message contains "${b}"`)
  })

  test('F15: the helper reads the clip only from the flag or AOH_CLIP', () => {
    const src = readFileSync(join(here, 'sim.mjs'), 'utf8')
    assert.match(src, /AOH_CLIP/)
    assert.match(src, /--clip/)
  })
})

describe('stand-in backend: lens decisions move the made-up body', () => {
  const post = (port, id, body) => fetch(`http://127.0.0.1:${port}/api/requests/${id}/decision`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const lens = async port => (await fetch(`http://127.0.0.1:${port}/api/lens`)).json()
  const HASH = 'a'.repeat(64)

  test('approve gives the approved result and takes the card out of the queue', async () => {
    const stub = await sim.startStubBackend(18791, 'three')
    try {
      assert.equal((await post(18791, 12, { action: 'approve', terms_hash: HASH })).status, 200)
      const body = await lens(18791)
      assert.equal(body.last_event.kind, 'approved')
      assert.equal(body.last_event.request_id, 12)
      assert.deepEqual(body.cards.map(c => c.id), [13, 15])
      assert.deepEqual(stub.state.decisions, [{ request_id: 12, action: 'approve' }])
    } finally { stub.close() }
  })

  test('hold gives the held result; why marks the card; a wrong hash or an unknown card changes nothing', async () => {
    const stub = await sim.startStubBackend(18792, 'three')
    try {
      assert.equal((await post(18792, 12, { action: 'hold', terms_hash: 'b'.repeat(64) })).status, 409)
      assert.equal((await post(18792, 99, { action: 'hold', terms_hash: HASH })).status, 400)
      assert.equal((await post(18792, 12, { action: 'cancel', terms_hash: HASH })).status, 400)
      assert.equal((await lens(18792)).last_event, null)
      assert.equal((await post(18792, 13, { action: 'why', terms_hash: HASH })).status, 200)
      assert.equal((await lens(18792)).cards.find(c => c.id === 13).why_asked, true)
      assert.equal((await post(18792, 13, { action: 'hold', terms_hash: HASH })).status, 200)
      assert.equal((await lens(18792)).last_event.kind, 'held')
    } finally { stub.close() }
  })
})
