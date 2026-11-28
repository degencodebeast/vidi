#!/usr/bin/env node
// One helper for the Even Hub simulator: lock, launch, input, screenshot, take, render, doctor.
//
//   node sim.mjs --self-test [--out evidence.png]   start the simulator, ping, one screenshot, lock taken and released
//   node sim.mjs doctor                              check what a run needs
//   node sim.mjs lock --owner "<who> <job>" [--wait ms]    take SIM.lock (waits while another owner holds it)
//   node sim.mjs unlock --owner "<who> <job>"        release SIM.lock (only if this owner holds it)
//   node sim.mjs input <action>                      POST /api/input (up, down, click, double_click, ...)
//   node sim.mjs shot <out.png> [--raw] [--scale 2]  one glasses frame, on black and scaled (or raw RGBA)
//   node sim.mjs take <timeline.json> <outDir>       play timeline inputs, save every new frame with its time
//   node sim.mjs render <takeDir> <out.mp4> [--clip file] [--fps 30]   lens frames over the clip, or over black
//
// Simulator facts (official docs, evenhub-simulator "Automation"): GET /api/ping answers "pong",
// GET /api/screenshot/glasses is a 576x288 RGBA PNG, POST /api/input takes {"action": ...}.
// Modes that touch a running simulator (input, shot, take) refuse to run unless the lock is held by --owner / AOH_SIM_OWNER.
// The street clip comes only from --clip or AOH_CLIP. Without one, render uses black.
import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { openSync, writeSync, closeSync, readFileSync, writeFileSync, existsSync, unlinkSync, statSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateSync, inflateSync, crc32 } from 'node:zlib'

const here = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(here, '..', '..', '..', '..')
const STALE_MS = 45 * 60_000

export const simUrl = (env = process.env) => env.SIM_URL || 'http://127.0.0.1:9898'
const sleep = ms => new Promise(r => setTimeout(r, ms))

// ---------- PNG (8-bit RGB and RGBA, not interlaced; node:zlib only) ----------

export function decodePng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG')
  let pos = 8, width = 0, height = 0, channels = 0
  const idat = []
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos), type = buf.toString('latin1', pos + 4, pos + 8), body = buf.subarray(pos + 8, pos + 8 + len)
    if (type === 'IHDR') {
      width = body.readUInt32BE(0); height = body.readUInt32BE(4)
      const depth = body[8], color = body[9], interlace = body[12]
      if (depth !== 8 || interlace !== 0 || (color !== 2 && color !== 6)) throw new Error(`unsupported PNG (depth ${depth}, colour ${color}, interlace ${interlace})`)
      channels = color === 6 ? 4 : 3
    } else if (type === 'IDAT') idat.push(body)
    else if (type === 'IEND') break
    pos += 12 + len
  }
  const raw = inflateSync(Buffer.concat(idat)), stride = width * channels, data = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)], line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1))
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? data[y * stride + x - channels] : 0
      const b = y > 0 ? data[(y - 1) * stride + x] : 0
      const c = x >= channels && y > 0 ? data[(y - 1) * stride + x - channels] : 0
      let v = line[x]
      if (filter === 1) v += a
      else if (filter === 2) v += b
      else if (filter === 3) v += (a + b) >> 1
      else if (filter === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c }
      else if (filter !== 0) throw new Error(`bad PNG filter ${filter}`)
      data[y * stride + x] = v & 255
    }
  }
  return { width, height, channels, data }
}

export function encodePng({ width, height, channels, data }) {
  const stride = width * channels, raw = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y++) data.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride)
  const chunk = (type, body) => {
    const head = Buffer.alloc(8); head.writeUInt32BE(body.length, 0); head.write(type, 4, 'latin1')
    const tail = Buffer.alloc(4); tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])), 0)
    return Buffer.concat([head, body, tail])
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = channels === 4 ? 6 : 2
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}

/** Alpha-blends an RGBA frame onto black. The simulator frame has a transparent background. */
export function compositeOnBlack(img) {
  if (img.channels === 3) return img
  const out = Buffer.alloc(img.width * img.height * 3)
  for (let i = 0, j = 0; i < img.data.length; i += 4, j += 3) {
    const a = img.data[i + 3]
    for (let c = 0; c < 3; c++) out[j + c] = Math.round((img.data[i + c] * a) / 255)
  }
  return { width: img.width, height: img.height, channels: 3, data: out }
}

export function scaleNearest(img, k) {
  if (k === 1) return img
  const ch = img.channels, w = img.width * k, h = img.height * k, out = Buffer.alloc(w * h * ch)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const s = (Math.floor(y / k) * img.width + Math.floor(x / k)) * ch
      img.data.copy(out, (y * w + x) * ch, s, s + ch)
    }
  }
  return { width: w, height: h, channels: ch, data: out }
}

/** Pixels that show something: not transparent and not black. */
export function countLit(img) {
  let n = 0
  for (let i = 0; i < img.data.length; i += img.channels) {
    const visible = img.channels === 4 ? img.data[i + 3] > 0 : true
    if (visible && img.data[i] + img.data[i + 1] + img.data[i + 2] > 0) n++
  }
  return n
}

// ---------- cleanup on exit and on kill signals ----------

// Every lock and every child process group registers a cleanup here. Node runs no `finally` on a signal,
// so SIGINT, SIGTERM and SIGHUP run the cleanups themselves (synchronously) and exit with 128 + the signal number.
const cleanups = new Set()
const runCleanups = () => { for (const fn of [...cleanups]) { try { fn() } catch { /* keep going */ } } }
process.on('exit', runCleanups)
for (const [sig, num] of [['SIGINT', 2], ['SIGTERM', 15], ['SIGHUP', 1]]) {
  process.on(sig, () => { runCleanups(); process.exit(128 + num) })
}

// ---------- SIM.lock ----------

/** The lock sits at the root of the project checkout (shared by all worktrees). AOH_SIM_LOCK overrides. */
export function lockPath(env = process.env) {
  if (env.AOH_SIM_LOCK) return env.AOH_SIM_LOCK
  const g = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: here, encoding: 'utf8' })
  return join(g.status === 0 ? dirname(g.stdout.trim()) : ROOT, 'SIM.lock')
}

export function readLock(path) {
  if (!existsSync(path)) return null
  const text = readFileSync(path, 'utf8').trim()
  const cut = text.lastIndexOf(' ')
  const ageMs = Date.now() - statSync(path).mtimeMs
  return { owner: cut < 0 ? text : text.slice(0, cut), time: cut < 0 ? '' : text.slice(cut + 1), ageMs, stale: ageMs > STALE_MS }
}

export function releaseLock({ path, owner }) {
  const held = readLock(path)
  if (!held || held.owner !== owner) return false
  try { unlinkSync(path) } catch { return false }
  return true
}

/** Takes the lock, waiting up to waitMs while another owner holds it. Never removes another owner's lock. */
export async function acquireLock({ path, owner, waitMs = 0, pollMs = 500 }) {
  const deadline = Date.now() + waitMs
  for (;;) {
    try {
      const fd = openSync(path, 'wx')
      writeSync(fd, `${owner} ${new Date().toISOString()}\n`)
      closeSync(fd)
      break
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
      const held = readLock(path)
      if (held?.stale) throw new Error(`SIM.lock held by ${held.owner} since ${held.time} is stale (over 45 minutes). Report it; do not remove it here.`)
      if (Date.now() >= deadline) throw new Error(`SIM.lock held by ${held?.owner ?? 'unknown'} since ${held?.time ?? '?'}`)
      await sleep(pollMs)
    }
  }
  const release = () => { cleanups.delete(release); releaseLock({ path, owner }) }
  cleanups.add(release)
  return { path, owner, release, keep: () => cleanups.delete(release) }
}

export async function withLock(opts, fn) {
  const lock = await acquireLock(opts)
  try { return await fn(lock) } finally { lock.release() }
}

function requireLock(env, flags) {
  const owner = flags.owner || env.AOH_SIM_OWNER
  const held = readLock(lockPath(env))
  if (!owner || !held || held.owner !== owner) throw new Error('Take SIM.lock first: node sim.mjs lock --owner "<who> <job>", and pass the same --owner (or AOH_SIM_OWNER).')
}

// ---------- clip ----------

/** The street clip comes only from the --clip flag or AOH_CLIP. Never from a path in the repo. */
export function resolveClip({ flag, env = process.env }) {
  return flag || env.AOH_CLIP || null
}

// ---------- simulator HTTP ----------

export async function ping(env = process.env) {
  try { return (await (await fetch(simUrl(env) + '/api/ping', { signal: AbortSignal.timeout(1500) })).text()).trim() } catch { return null }
}

export async function glassesFrame(env = process.env) {
  const r = await fetch(simUrl(env) + '/api/screenshot/glasses', { signal: AbortSignal.timeout(5000) })
  if (!r.ok) throw new Error(`screenshot answered ${r.status}`)
  return Buffer.from(await r.arrayBuffer())
}

export async function sendInput(action, env = process.env) {
  const r = await fetch(simUrl(env) + '/api/input', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action }) })
  return r.status
}

// ---------- doctor ----------

const appDir = () => join(ROOT, 'app')

export async function doctor({ env = process.env } = {}) {
  const checks = []
  const add = (name, status, detail) => checks.push({ name, status, detail })
  const major = Number(process.versions.node.split('.')[0])
  add('node', major >= 24 ? 'ok' : 'fail', `v${process.versions.node} (needs 24 or newer)`)
  const bin = env.AOH_SIM_BIN || 'evenhub-simulator'
  const v = spawnSync(bin, ['--version'], { encoding: 'utf8' })
  add('simulator', v.status === 0 ? 'ok' : 'fail', v.status === 0 ? v.stdout.trim() : `cannot run "${bin}"`)
  const p = await ping(env)
  add('automation port', 'ok', p === 'pong' ? `a simulator answers at ${simUrl(env)}` : `no simulator at ${simUrl(env)} (free to start one)`)
  add('ffmpeg', spawnSync('ffmpeg', ['-version']).status === 0 ? 'ok' : 'warn', 'needed only for render')
  const vite = join(appDir(), 'node_modules', '.bin', 'vite')
  add('app dependencies', existsSync(vite) ? 'ok' : 'warn', existsSync(vite) ? 'app dev server found' : 'app/node_modules is missing; the live self-test needs it')
  add('clip', 'ok', resolveClip({ env }) ? 'AOH_CLIP is set' : 'not set; render uses black')
  const held = readLock(lockPath(env))
  add('lock', 'ok', held ? `held by ${held.owner} since ${held.time}${held.stale ? ' (stale)' : ''}` : 'free')
  return { checks, ok: !checks.some(c => c.status === 'fail') }
}

// ---------- launch, take, render ----------

export function startGroup(cmd, args, opts) {
  const child = spawn(cmd, args, { stdio: 'ignore', detached: true, ...opts })
  child.on('error', () => {})
  const exited = new Promise(r => child.once('exit', r))
  const killGroup = () => { try { process.kill(-child.pid, 'SIGKILL') } catch { /* gone */ } }
  cleanups.add(killGroup)
  return {
    child,
    async stop() {
      if (child.exitCode === null && child.signalCode === null) {
        try { process.kill(-child.pid, 'SIGTERM') } catch { /* already gone */ }
        await Promise.race([exited, sleep(4000)])
      }
      killGroup()
      cleanups.delete(killGroup)
    },
  }
}

async function waitFor(fn, ms, what) {
  const end = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await sleep(250)
  }
}

export async function takeFrames({ timeline, outDir, env = process.env }) {
  mkdirSync(outDir, { recursive: true })
  if ((await ping(env)) !== 'pong') throw new Error(`simulator not reachable at ${simUrl(env)}`)
  const t0 = performance.now(), now = () => (performance.now() - t0) / 1000
  for (const e of timeline.events.filter(e => e.input)) setTimeout(() => { void sendInput(e.input, env) }, e.t * 1000)
  const frames = []
  let last = null
  while (now() < timeline.duration) {
    const t = now(), buf = await glassesFrame(env)
    if (!last || !buf.equals(last)) {
      const file = `f${String(frames.length).padStart(4, '0')}.png`
      writeFileSync(join(outDir, file), buf); frames.push({ t: +t.toFixed(3), file }); last = buf
    }
    await sleep(40)
  }
  writeFileSync(join(outDir, 'manifest.json'), JSON.stringify({ frames, duration: timeline.duration }, null, 1))
  return { frames: frames.length }
}

function runFfmpeg(args) {
  return new Promise((res, rej) => {
    const p = spawn('ffmpeg', ['-loglevel', 'error', '-y', ...args], { stdio: ['ignore', 'ignore', 'pipe'] })
    let err = ''
    p.stderr.on('data', d => { err += d })
    p.on('error', rej)
    p.on('close', code => (code === 0 ? res() : rej(new Error(`ffmpeg failed: ${err.trim().split('\n').slice(-3).join(' | ')}`))))
  })
}

/** Lens frames (transparent background) centred over the clip, or over black when there is no clip. */
export async function renderTake({ takeDir, out, clip, fps = 30 }) {
  const m = JSON.parse(readFileSync(join(takeDir, 'manifest.json'), 'utf8'))
  if (!m.frames.length) throw new Error('the take has no frames')
  const list = join(mkdtempSync(join(tmpdir(), 'aoh-render-')), 'frames.txt')
  const end = m.duration ?? m.frames.at(-1).t + 0.5
  const lines = m.frames.map((f, i) => `file '${join(resolve(takeDir), f.file)}'\nduration ${Math.max(0.04, (m.frames[i + 1]?.t ?? end) - f.t).toFixed(3)}`)
  lines.push(`file '${join(resolve(takeDir), m.frames.at(-1).file)}'`)
  writeFileSync(list, lines.join('\n') + '\n')
  const base = clip ? ['-stream_loop', '-1', '-i', clip] : ['-f', 'lavfi', '-i', `color=c=black:s=1920x1080:r=${fps}`]
  const graph = '[0:v]scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080,setsar=1[bg];[1:v]scale=1152:576:flags=neighbor,format=rgba[g];[bg][g]overlay=(W-w)/2:(H-h)/2:shortest=1,format=yuv420p'
  try {
    await runFfmpeg([...base, '-f', 'concat', '-safe', '0', '-i', list, '-filter_complex', graph, '-r', String(fps), '-c:v', 'libx264', '-crf', '18', '-movflags', '+faststart', out])
  } finally { rmSync(dirname(list), { recursive: true, force: true }) }
  return { base: clip ? 'clip' : 'black', out, frames: m.frames.length }
}

// ---------- live self-test ----------

/** Stand-in lens bodies (contract section 8). Test data only. Default: three pending cards. */
const CARD = { state: 'pending', terms_hash: 'a'.repeat(64), why_asked: false }
const STUB_BODIES = {
  three: {
    paired: true, queue_count: 3, window: null, heard: null, last_event: null, last_decision: null, server_time: '2026-11-28T14:30:00Z', version: 'stub-three',
    cards: [
      { ...CARD, kind: 'human', id: 12, amount_display: '7,800 USDC', payee: 'Test Vendor A', reason: 'Q4 hosting', requester: 'Test requester', created_at_display: '14:30', payee_status: 'known', payee_last_amount_display: '2,400', cap_share_pct: 78 },
      { ...CARD, kind: 'human', id: 13, amount_display: '2,150 USDC', payee: 'Test Vendor C', reason: 'Booth rental', requester: 'Test requester', created_at_display: '14:31', payee_status: 'new', cap_share_pct: 22 },
      { ...CARD, kind: 'agent', id: 15, amount_display: '0.10 USD', payee: 'Test Vendor B', reason: 'page check budget', requester: 'pagelog-stand-in', created_at_display: '14:33', payee_status: 'known', payee_last_amount_display: '0.05', cap_share_pct: 10 },
    ],
  },
  // An agent card with a 40-grapheme payee and a long reason, to see the line fit at the real font.
  agent: {
    paired: true, queue_count: 1, window: null, heard: null, last_event: null, last_decision: null, server_time: '2026-11-28T14:33:00Z', version: 'stub-agent',
    cards: [{ ...CARD, kind: 'agent', id: 15, amount_display: 'USD 0.10', payee: 'Northwind Page Monitoring Services Group', reason: 'Renew the page check budget for the weekly price watch', requester: 'pagelog-stand-in', created_at_display: '14:33', payee_status: 'known', payee_last_amount_display: 'USD 0.05', cap_share_pct: 10 }],
  },
  idle: { paired: true, queue_count: 0, cards: [], window: null, heard: null, last_event: null, last_decision: { request_id: 12, state: 'approved', decided_at_display: '14:32' }, server_time: '2026-11-28T14:30:00Z', version: 'stub-idle' },
  unpaired: { paired: false, version: 'stub-unpaired' },
  // L4: the held request has left the queue; the result screen reads only the event's own fields.
  held: {
    paired: true, queue_count: 1, window: null, heard: null, server_time: '2026-11-28T14:33:00Z', version: 'stub-held',
    last_event: { kind: 'held', request_id: 13, amount_display: '2,150 USDC', payee: 'Test Vendor C', decided_at_display: '14:33' },
    last_decision: { request_id: 13, state: 'held', decided_at_display: '14:33' },
    cards: [{ ...CARD, kind: 'human', id: 12, amount_display: '7,800 USDC', payee: 'Test Vendor A', reason: 'Q4 hosting', requester: 'Test requester', created_at_display: '14:30', payee_status: 'known', payee_last_amount_display: '2,400', cap_share_pct: 78 }],
  },
  // L7: a card with why_asked true and the teammate's reply.
  why: {
    paired: true, queue_count: 1, window: null, heard: null, last_event: null, last_decision: null, server_time: '2026-11-28T14:32:00Z', version: 'stub-why',
    cards: [{ ...CARD, kind: 'human', id: 13, amount_display: '2,150 USDC', payee: 'Test Vendor C', reason: 'Booth rental', requester: 'Test requester', created_at_display: '14:31', payee_status: 'new', cap_share_pct: 22, why_asked: true, teammate_reply: 'New vendor, quote attached' }],
  },
}
export const STUB_NAMES = Object.keys(STUB_BODIES)

/**
 * The stand-in body after a lens decision (made-up data only): approve gives the L3 result, hold gives L4,
 * why marks the card as asked (L7). The decided card leaves the queue for approve and hold.
 */
export function afterDecision(payload, id, action, n) {
  const card = payload.cards.find(c => c.id === id)
  if (!card) return payload
  const rest = payload.cards.filter(c => c.id !== id)
  const at = '14:34', version = `stub-decided-${n}`
  if (action === 'why') return { ...payload, version, cards: payload.cards.map(c => (c.id === id ? { ...c, why_asked: true } : c)) }
  const state = action === 'approve' ? 'approved' : 'held'
  const event = action === 'approve'
    ? { kind: 'approved', request_id: id, amount_display: card.amount_display, payee: card.payee, decided_at_display: at, queue_count: rest.length }
    : { kind: 'held', request_id: id, amount_display: card.amount_display, payee: card.payee, decided_at_display: at }
  return { ...payload, version, cards: rest, queue_count: rest.length, last_event: event, last_decision: { request_id: id, state, decided_at_display: at } }
}

/**
 * Serves `GET /api/lens` and `POST /api/requests/:id/decision {action, terms_hash}` with made-up data.
 * A decision with a terms_hash that matches a card moves the body to the matching result (no auth, no real backend).
 * `state.decisions` records each call, so a run can show what the lens sent.
 */
export function startStubBackend(port, name = 'three') {
  let payload = STUB_BODIES[name]
  if (!payload) throw new Error(`unknown stand-in body "${name}"; use one of ${STUB_NAMES.join(', ')}`)
  const state = { lensFetched: false, decisions: [] }
  const waiters = new Set()
  let n = 0
  const server = createServer((req, res) => {
    const u = new URL(req.url, 'http://x')
    res.setHeader('access-control-allow-origin', '*')
    res.setHeader('access-control-allow-headers', 'content-type, x-device-token')
    if (req.method === 'OPTIONS') { res.writeHead(204).end(); return }
    const decision = /^\/api\/requests\/(\d+)\/decision$/.exec(u.pathname)
    if (req.method === 'POST' && decision) {
      let raw = ''
      req.on('data', c => { raw += c })
      req.on('end', () => {
        let body = null
        try { body = JSON.parse(raw) } catch { /* answered below */ }
        const id = Number(decision[1]), card = payload.cards.find(c => c.id === id)
        if (!body || !['approve', 'hold', 'why'].includes(body.action) || !card) { res.writeHead(400, { 'content-type': 'application/json' }).end('{"state":"bad_request"}'); return }
        if (body.terms_hash !== card.terms_hash) { res.writeHead(409, { 'content-type': 'application/json' }).end('{"state":"refused","code":"STALE_TERMS"}'); return }
        state.decisions.push({ request_id: id, action: body.action })
        payload = afterDecision(payload, id, body.action, ++n)
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ state: body.action === 'approve' ? 'approved' : body.action === 'hold' ? 'held' : 'pending', request_id: id }))
        for (const w of [...waiters]) w()
      })
      return
    }
    if (u.pathname !== '/api/lens') { res.writeHead(404).end(); return }
    state.lensFetched = true
    const send = () => { if (!res.writableEnded) res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(payload)) }
    if (u.searchParams.get('after') === payload.version) {
      const t = setTimeout(send, 20_000)
      const wake = () => { clearTimeout(t); waiters.delete(wake); send() }
      waiters.add(wake)
      res.on('close', () => { clearTimeout(t); waiters.delete(wake) })
    } else send()
  })
  const sockets = new Set()
  server.on('connection', s => { sockets.add(s); s.on('close', () => sockets.delete(s)) })
  return new Promise((res, rej) => {
    server.once('error', rej)
    server.listen(port, '127.0.0.1', () => res({ state, close: () => { for (const s of sockets) s.destroy(); server.close() } }))
  })
}

/** Starts the stand-in backend, the app dev server and the simulator under SIM.lock, captures the skeleton card, cleans up. */
export async function runLive({ out, env = process.env }) {
  const path = lockPath(env)
  const owner = env.AOH_SIM_OWNER || 'self-test self-test-run'
  const stubPort = Number(env.AOH_STUB_PORT || 8799), appPort = Number(env.AOH_APP_PORT || 5180)
  const result = { lockPath: path, simStopped: false }
  await withLock({ path, owner, waitMs: Number(env.AOH_LOCK_WAIT_MS ?? 600_000) }, async () => {
    if ((await ping(env)) !== null) throw new Error(`a simulator already answers at ${simUrl(env)}; stop it first (one simulator only)`)
    const vite = join(appDir(), 'node_modules', '.bin', 'vite')
    if (!existsSync(vite)) throw new Error('app dev server not found: app/node_modules is missing')
    const stub = await startStubBackend(stubPort, env.AOH_STUB_BODY || 'three')
    const app = startGroup(vite, ['--port', String(appPort), '--strictPort', '--host', '127.0.0.1'], { cwd: appDir(), env: { ...env, VITE_AOH_BACKEND_URL: `http://127.0.0.1:${stubPort}` } })
    let simulator = null
    try {
      await waitFor(async () => { try { return (await fetch(`http://127.0.0.1:${appPort}/`)).ok } catch { return false } }, 30_000, 'the app dev server')
      const port = new URL(simUrl(env)).port || '9898'
      simulator = startGroup(env.AOH_SIM_BIN || 'evenhub-simulator', ['--automation-port', port, `http://127.0.0.1:${appPort}`])
      result.ping = await waitFor(async () => ((await ping(env)) === 'pong' ? 'pong' : null), 30_000, 'the simulator to answer ping')
      await waitFor(() => stub.state.lensFetched, 30_000, 'the app to ask for the lens view')
      let prev = null, frame = null
      await waitFor(async () => { // two equal frames in a row, with something on screen
        const buf = await glassesFrame(env)
        const settled = prev && buf.equals(prev) && countLit(decodePng(buf)) > 0
        prev = buf; frame = buf
        if (!settled) await sleep(400)
        return settled
      }, 30_000, 'a steady frame')
      result.inputStatus = await sendInput('up', env)
      const img = decodePng(frame)
      result.width = img.width; result.height = img.height; result.litPixels = countLit(img)
      mkdirSync(dirname(resolve(out)), { recursive: true })
      writeFileSync(out, encodePng(scaleNearest(compositeOnBlack(img), 2)))
      result.lensFetched = stub.state.lensFetched
      const consoleBody = await (await fetch(simUrl(env) + '/api/console')).json().catch(() => [])
      const entries = Array.isArray(consoleBody) ? consoleBody : consoleBody.entries ?? consoleBody.messages ?? []
      result.consoleErrors = entries.filter(e => /^\[(uncaught|unhandledrejection|fetch)\]/.test(String(e.message ?? e.text ?? '')) || e.level === 'error')
    } finally {
      await simulator?.stop()
      await app.stop()
      stub.close()
      result.simStopped = (await ping(env)) === null
    }
  })
  return result
}
// END runLive

// ---------- CLI ----------

function parseArgs(argv) {
  const flags = {}, rest = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--self-test' || a === '--raw') flags[a.slice(2)] = true
    else if (a.startsWith('--')) flags[a.slice(2)] = argv[++i]
    else rest.push(a)
  }
  return { flags, rest }
}

const USAGE = 'usage: sim.mjs --self-test [--out png] | stub [--port n] [--body three|idle|unpaired|held|why|agent] | doctor | lock|unlock --owner "<who> <job>" | input <action> | shot <png> | take <timeline.json> <dir> | render <dir> <mp4> [--clip file]'

async function main(argv, env) {
  const { flags, rest } = parseArgs(argv)
  if (flags['self-test']) {
    const out = resolve(flags.out || join(ROOT, 'evidence', 'raw', 'skeleton-card.png'))
    const r = spawnSync(process.execPath, ['--test', join(here, 'sim.test.mjs')], { stdio: 'inherit', env: { ...env, AOH_LIVE: '1', AOH_SELFTEST_OUT: out } })
    return r.status ?? 1
  }
  const mode = rest[0]
  if (mode === 'doctor') {
    const r = await doctor({ env })
    for (const c of r.checks) console.log(`${c.status.toUpperCase().padEnd(4)} ${c.name}: ${c.detail}`)
    return r.ok ? 0 : 1
  }
  if (mode === 'lock' || mode === 'unlock') {
    const owner = flags.owner || env.AOH_SIM_OWNER
    if (!owner) throw new Error('pass --owner "<who> <job>"')
    const path = lockPath(env)
    if (mode === 'lock') {
      const l = await acquireLock({ path, owner, waitMs: Number(flags.wait ?? 600_000) })
      l.keep() // the lock stays after this command ends; `unlock` releases it
      console.log(`lock taken: ${readFileSync(l.path, 'utf8').trim()}`)
      return 0
    }
    console.log(releaseLock({ path, owner }) ? 'lock released' : 'no lock of this owner to release')
    return 0
  }
  if (mode === 'stub') { // serves made-up lens data on 127.0.0.1 until stopped: sim.mjs stub [--port 8787] [--body three|idle|unpaired|held|why|agent]
    const port = Number(flags.port ?? 8787), name = flags.body ?? 'three'
    await startStubBackend(port, name)
    console.log(`stand-in lens "${name}" on 127.0.0.1:${port}`)
    await new Promise(() => {})
  }
  if (mode === 'input') { requireLock(env, flags); const s = await sendInput(rest[1], env); console.log(`input ${rest[1]}: ${s}`); return s === 200 ? 0 : 1 }
  if (mode === 'shot') {
    requireLock(env, flags)
    const img = decodePng(await glassesFrame(env))
    writeFileSync(rest[1], flags.raw ? encodePng(img) : encodePng(scaleNearest(compositeOnBlack(img), Number(flags.scale ?? 2))))
    console.log(`saved ${rest[1]}`)
    return 0
  }
  if (mode === 'take') { requireLock(env, flags); const r = await takeFrames({ timeline: JSON.parse(readFileSync(rest[1], 'utf8')), outDir: rest[2], env }); console.log(`${r.frames} distinct frames`); return 0 }
  if (mode === 'render') {
    const clip = resolveClip({ flag: flags.clip, env })
    const r = await renderTake({ takeDir: rest[1], out: rest[2], clip, fps: Number(flags.fps ?? 30) })
    console.log(`${r.frames} frames over ${r.base} -> ${r.out}`)
    return 0
  }
  console.error(USAGE)
  return 2
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2), process.env).then(c => process.exit(c), e => { console.error(`error: ${e.message}`); process.exit(1) })
}
