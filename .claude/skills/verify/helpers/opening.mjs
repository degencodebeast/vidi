#!/usr/bin/env node
// Makes the video opening: a street clip, this week's lens frames over it, a label and a one-line caption.
//
//   node opening.mjs --clip <street.mp4> --frames <lens.png | takeDir> --out <opening.mp4> [--duration 12] [--arrive 2]
//   node opening.mjs --check --out <opening.mp4>
//
// The clip comes only from --clip, at run time. The helper reads it in place: it never copies, links or moves it,
// it refuses a clip or an output path inside the repo, and its reports never print the clip path.
// --check: the output exists, the label "Simulated lens view" is drawn on it, and no video file is in the repo.
// Text is drawn from a built-in 5x7 bitmap font, because this ffmpeg build has no drawtext filter.
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, readdirSync, lstatSync, readlinkSync, realpathSync, existsSync, rmSync, openSync, readSync, closeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve, isAbsolute, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { decodePng, encodePng } from './sim.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(here, '..', '..', '..', '..')

export const LABEL = 'Simulated lens view'
export const CAPTION = 'An agent wants to spend. You are away from the desk.'
const W = 1920, H = 1080, LENS_W = 1152, LENS_H = 576
const LABEL_BOX = { x: 48, y: 48, scale: 5, pad: 16 }
const CAPTION_BOX = { scale: 4, pad: 20, bottom: 80 }
// No ".ts": that is TypeScript here. A transport stream is found by its content instead.
const VIDEO_EXT = /\.(mp4|mov|mkv|m4v|webm|avi|mpg|mpeg|ogv|flv|wmv|3gp|gif)$/i
const BIG_UNTRACKED = 1_000_000

// ---------- bitmap text ----------

const G = {
  A: '01110 10001 10001 11111 10001 10001 10001', B: '11110 10001 10001 11110 10001 10001 11110',
  C: '01110 10001 10000 10000 10000 10001 01110', D: '11110 10001 10001 10001 10001 10001 11110',
  E: '11111 10000 10000 11110 10000 10000 11111', F: '11111 10000 10000 11110 10000 10000 10000',
  G: '01110 10001 10000 10111 10001 10001 01111', H: '10001 10001 10001 11111 10001 10001 10001',
  I: '01110 00100 00100 00100 00100 00100 01110', J: '00111 00010 00010 00010 00010 10010 01100',
  K: '10001 10010 10100 11000 10100 10010 10001', L: '10000 10000 10000 10000 10000 10000 11111',
  M: '10001 11011 10101 10101 10001 10001 10001', N: '10001 11001 10101 10011 10001 10001 10001',
  O: '01110 10001 10001 10001 10001 10001 01110', P: '11110 10001 10001 11110 10000 10000 10000',
  Q: '01110 10001 10001 10001 10101 10010 01101', R: '11110 10001 10001 11110 10100 10010 10001',
  S: '01111 10000 10000 01110 00001 00001 11110', T: '11111 00100 00100 00100 00100 00100 00100',
  U: '10001 10001 10001 10001 10001 10001 01110', V: '10001 10001 10001 10001 10001 01010 00100',
  W: '10001 10001 10001 10101 10101 11011 10001', X: '10001 10001 01010 00100 01010 10001 10001',
  Y: '10001 10001 01010 00100 00100 00100 00100', Z: '11111 00001 00010 00100 01000 10000 11111',
  0: '01110 10001 10011 10101 11001 10001 01110', 1: '00100 01100 00100 00100 00100 00100 01110',
  2: '01110 10001 00001 00010 00100 01000 11111', 3: '11110 00001 00001 01110 00001 00001 11110',
  4: '00010 00110 01010 10010 11111 00010 00010', 5: '11111 10000 11110 00001 00001 10001 01110',
  6: '00110 01000 10000 11110 10001 10001 01110', 7: '11111 00001 00010 00100 01000 01000 01000',
  8: '01110 10001 10001 01110 10001 10001 01110', 9: '01110 10001 10001 01111 00001 00010 01100',
  '.': '00000 00000 00000 00000 00000 01100 01100', ',': '00000 00000 00000 00000 01100 00100 01000',
  ':': '00000 01100 01100 00000 01100 01100 00000', '!': '00100 00100 00100 00100 00100 00000 00100',
  '?': '01110 10001 00001 00010 00100 00000 00100', '-': '00000 00000 00000 11111 00000 00000 00000',
  "'": '00100 00100 01000 00000 00000 00000 00000', '#': '01010 01010 11111 01010 11111 01010 01010',
  '>': '10000 01000 00100 00010 00100 01000 10000', '/': '00001 00001 00010 00100 01000 10000 10000',
  ' ': '00000 00000 00000 00000 00000 00000 00000',
}

/** A text box: white text on black, scale times bigger. lit[y*w+x] is 1 where a text pixel is. */
export function textBitmap(text, { scale, pad }) {
  const chars = [...text.toUpperCase()]
  const cells = chars.length * 6 - 1
  const w = cells * scale + pad * 2, h = 7 * scale + pad * 2
  const lit = new Uint8Array(w * h)
  chars.forEach((ch, i) => {
    const rows = G[ch]?.split(' ')
    if (!rows) throw new Error(`no glyph for "${ch}"`)
    rows.forEach((row, ry) => [...row].forEach((bit, rx) => {
      if (bit !== '1') return
      for (let dy = 0; dy < scale; dy++) for (let dx = 0; dx < scale; dx++) lit[(pad + ry * scale + dy) * w + pad + (i * 6 + rx) * scale + dx] = 1
    }))
  })
  return { w, h, lit }
}

export function textPng(text, opts) {
  const { w, h, lit } = textBitmap(text, opts)
  const data = Buffer.alloc(w * h * 3)
  for (let i = 0; i < lit.length; i++) if (lit[i]) data.fill(255, i * 3, i * 3 + 3)
  return encodePng({ width: w, height: h, channels: 3, data })
}

const labelBitmap = () => textBitmap(LABEL, LABEL_BOX)
const captionBitmap = () => textBitmap(CAPTION, CAPTION_BOX)
const captionPos = bm => ({ x: Math.round((W - bm.w) / 2), y: H - bm.h - CAPTION_BOX.bottom })

// ---------- frames read back from a finished video ----------

const luma = (img, x, y) => {
  const i = (y * img.width + x) * img.channels
  return (img.data[i] * 299 + img.data[i + 1] * 587 + img.data[i + 2] * 114) / 1000
}

export async function frameAt(file, t) {
  const dir = mkdtempSync(join(tmpdir(), 'aoh-opening-frame-'))
  try {
    await runFfmpeg(['-ss', String(t), '-i', file, '-frames:v', '1', join(dir, 'f.png')])
    return decodePng(readFileSync(join(dir, 'f.png')))
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

/** True when white text pixels are bright and the box around them is dark, at the box position. */
function textShown(img, bm, x0, y0) {
  let on = 0, nOn = 0, off = 0, nOff = 0
  for (let y = 0; y < bm.h; y++) for (let x = 0; x < bm.w; x++) {
    const l = luma(img, x0 + x, y0 + y)
    if (bm.lit[y * bm.w + x]) { on += l; nOn++ } else { off += l; nOff++ }
  }
  return nOn > 0 && on / nOn > 180 && off / nOff < 70
}

export const labelShown = img => textShown(img, labelBitmap(), LABEL_BOX.x, LABEL_BOX.y)
export const captionShown = img => { const bm = captionBitmap(), p = captionPos(bm); return textShown(img, bm, p.x, p.y) }

/** Bright, saturated pixels inside the lens area: the lens text is green or white on black. */
export function lensLit(img) {
  const x0 = (W - LENS_W) / 2, y0 = (H - LENS_H) / 2
  let n = 0
  for (let y = y0; y < y0 + LENS_H; y++) for (let x = x0; x < x0 + LENS_W; x++) if (luma(img, x, y) > 120) n++
  return n
}

// ---------- the repo guard ----------

function git(args, cwd) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' })
  return r.status === 0 ? r.stdout.trim() : null
}

/** The checkout this helper lives in, and the main checkout when this is a worktree. */
export function repoRoots(root = ROOT) {
  const roots = new Set([realpathSync.native(root)])
  const top = git(['rev-parse', '--show-toplevel'], root)
  if (top) roots.add(realpathSync.native(top))
  const common = git(['rev-parse', '--path-format=absolute', '--git-common-dir'], root)
  if (common) roots.add(realpathSync.native(basename(common) === '.git' ? dirname(common) : common))
  return [...roots]
}

/**
 * Where a path really lands, even when it does not exist yet. The raw parts are walked in order, the way the OS does it:
 * a link (one that points nowhere too) is followed from where it sits, ".." goes up from the real folder reached so far,
 * and "." does nothing. The path is never tidied as text first, because "link/.." is not the folder that holds the link.
 * The existing part gets its true letter case from the disk.
 */
export function realTarget(p) {
  const queue = (isAbsolute(p) ? p : process.cwd() + sep + p).split(sep)
  let cur = sep, steps = 0
  const missing = []
  while (queue.length) {
    const part = queue.shift()
    if (part === '' || part === '.') continue
    if (part === '..') { if (missing.length) missing.pop(); else cur = dirname(cur); continue }
    if (missing.length) { missing.push(part); continue }
    const next = join(cur, part)
    let st
    try { st = lstatSync(next) } catch { missing.push(part); continue }
    if (st.isSymbolicLink()) {
      if (++steps > 40) throw new Error('too many links in a path')
      const target = readlinkSync(next)
      if (isAbsolute(target)) cur = sep
      queue.unshift(...target.split(sep))
    } else cur = next
  }
  return join(realpathSync.native(cur), ...missing)
}

export function isInsideRepo(p, roots = repoRoots()) {
  const real = realTarget(p)
  return roots.some(r => real === r || real.startsWith(r + sep))
}

/** True when the first bytes are a video container header: MP4/MOV, Matroska/WebM, AVI, MPEG program stream, MPEG transport stream. */
export function hasVideoHeader(head) {
  if (head.length >= 8 && head.toString('latin1', 4, 8) === 'ftyp') return true
  if (head.length >= 4 && head.readUInt32BE(0) === 0x1a45dfa3) return true
  if (head.length >= 12 && head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'AVI ') return true
  if (head.length >= 4 && head.readUInt32BE(0) === 0x000001ba) return true
  return head.length > 376 && head[0] === 0x47 && head[188] === 0x47 && head[376] === 0x47
}

function headOf(file) {
  const fd = openSync(file, 'r')
  try {
    const buf = Buffer.alloc(400), n = readSync(fd, buf, 0, 400, 0)
    return buf.subarray(0, n)
  } finally { closeSync(fd) }
}

/**
 * Video files in the repo, by name or by content: tracked by git, or anywhere in the worktree (symlinks included),
 * outside node_modules, .git and the top-level .worktrees folder (other checkouts). A file with a video header is flagged whatever its name, and so is any
 * untracked file over 1 MB.
 */
export function scanForClips({ root = ROOT } = {}) {
  const found = new Set()
  const tracked = git(['ls-files', '-z'], root)
  const trackedSet = new Set(tracked ? tracked.split('\0').filter(Boolean) : [])
  for (const f of trackedSet) {
    if (VIDEO_EXT.test(f)) { found.add(f); continue }
    try {
      const full = join(root, f)
      if (lstatSync(full).isFile() && hasVideoHeader(headOf(full))) found.add(f)
    } catch { /* a tracked file that is gone from disk has no content to check */ }
  }
  const walk = dir => {
    for (const name of readdirSync(dir)) {
      if (name === 'node_modules' || name === '.git' || (dir === root && name === '.worktrees')) continue
      const full = join(dir, name), st = lstatSync(full), rel = relative(root, full)
      if (st.isSymbolicLink()) {
        let target = ''
        try { target = realpathSync(full) } catch { target = full }
        if (VIDEO_EXT.test(name) || VIDEO_EXT.test(target)) found.add(rel)
      } else if (st.isDirectory()) walk(full)
      else if (st.isFile()) {
        if (VIDEO_EXT.test(name)) found.add(rel)
        else if (hasVideoHeader(headOf(full)) || (st.size > BIG_UNTRACKED && !trackedSet.has(rel.split(sep).join('/')))) found.add(rel)
      }
    }
  }
  walk(root)
  return [...found]
}

// ---------- compose ----------

/** Takes every secret string, and then any absolute path, out of a message. */
export function scrub(text, secrets = []) {
  let out = text
  for (const sec of [...new Set(secrets)].filter(x => x && x.length > 1).sort((a, b) => b.length - a.length)) out = out.split(sec).join('<clip>')
  return out.replaceAll(/(?:\/[^\s|:]*)+/g, '<path>')
}

function runFfmpeg(args, secrets = []) {
  return new Promise((res, rej) => {
    const p = spawn('ffmpeg', ['-loglevel', 'error', '-y', ...args], { stdio: ['ignore', 'ignore', 'pipe'] })
    let err = ''
    p.stderr.on('data', d => { err += d })
    p.on('error', rej)
    p.on('close', code => (code === 0 ? res() : rej(new Error(`ffmpeg failed: ${scrub(err.trim().split('\n').slice(-3).join(' | '), secrets)}`))))
  })
}

/** The lens frames as an ffmpeg input: one PNG held, or a take folder (manifest.json from sim.mjs take) played in time. */
function lensInput(frames, tempDir, fps) {
  if (!existsSync(join(frames, 'manifest.json'))) return ['-loop', '1', '-framerate', String(fps), '-i', frames]
  const m = JSON.parse(readFileSync(join(frames, 'manifest.json'), 'utf8'))
  if (!m.frames.length) throw new Error('the take has no frames')
  const end = m.duration ?? m.frames.at(-1).t + 0.5
  const lines = m.frames.map((f, i) => `file '${join(resolve(frames), f.file)}'\nduration ${Math.max(0.04, (m.frames[i + 1]?.t ?? end) - f.t).toFixed(3)}`)
  lines.push(`file '${join(resolve(frames), m.frames.at(-1).file)}'`)
  const list = join(tempDir, 'frames.txt')
  writeFileSync(list, lines.join('\n') + '\n')
  return ['-f', 'concat', '-safe', '0', '-i', list]
}

export async function composeOpening({ clip, frames, out, duration = 12, arrive = 2, fps = 30 }) {
  if (!clip) throw new Error('pass --clip <street clip>')
  if (!frames) throw new Error('pass --frames <lens png or take folder>')
  if (!out) throw new Error('pass --out <opening file>')
  const roots = repoRoots()
  if (isInsideRepo(out, roots)) throw new Error('refused: --out is inside the repo; write the opening outside it')
  if (isInsideRepo(clip, roots)) throw new Error('refused: the clip path is inside the repo; keep the clip outside it')
  if (!existsSync(clip)) throw new Error('the clip file does not exist')
  const temp = mkdtempSync(join(tmpdir(), 'aoh-opening-'))
  try {
    const label = join(temp, 'label.png'), caption = join(temp, 'caption.png')
    writeFileSync(label, textPng(LABEL, LABEL_BOX))
    writeFileSync(caption, textPng(CAPTION, CAPTION_BOX))
    const cp = captionPos(captionBitmap())
    const graph = [
      `[0:v]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},setsar=1,fps=${fps},format=rgba[bg]`,
      // The glasses show black as clear: key black out so the street stays visible around the lens text.
      `[1:v]scale=${LENS_W}:${LENS_H}:flags=neighbor,format=rgba,colorkey=0x000000:0.08:0.0[g]`,
      `[bg][g]overlay=(W-w)/2:(H-h)/2:enable='gte(t,${arrive})'[a]`,
      `[a][2:v]overlay=${LABEL_BOX.x}:${LABEL_BOX.y}[b]`,
      `[b][3:v]overlay=${cp.x}:${cp.y},format=yuv420p`,
    ].join(';')
    mkdirSync(dirname(resolve(out)), { recursive: true })
    await runFfmpeg(['-stream_loop', '-1', '-i', clip, ...lensInput(frames, temp, fps), '-i', label, '-i', caption, '-filter_complex', graph,
      '-t', String(duration), '-r', String(fps), '-c:v', 'libx264', '-crf', '18', '-an', '-map_metadata', '-1', '-map_metadata:s:v', '-1', '-map_chapters', '-1', '-metadata', `comment=${LABEL}`, '-movflags', '+faststart', out], [clip, resolve(clip), realTarget(clip), basename(clip), dirname(resolve(clip))])
  } finally { rmSync(temp, { recursive: true, force: true }) }
  return { out, duration }
}

// ---------- check ----------

export async function checkOpening({ out, root = ROOT }) {
  const results = []
  const add = (name, ok, detail) => results.push({ name, ok, detail })
  const exists = !!out && existsSync(out)
  add('output file', exists, exists ? 'exists' : 'no output file at --out')
  if (exists) {
    try {
      const img = await frameAt(out, 0.3)
      add('label', labelShown(img), labelShown(img) ? `"${LABEL}" is drawn on the first frame` : `"${LABEL}" is not on the first frame`)
    } catch (e) { add('label', false, `cannot read a frame: ${e.message}`) }
  } else add('label', false, 'no output file to read')
  const clips = scanForClips({ root })
  add('no clip in the repo', clips.length === 0, clips.length ? `video files in the repo: ${clips.join(', ')}` : 'no video file is tracked or present in the repo')
  return { results, ok: results.every(r => r.ok) }
}

// ---------- command line ----------

const USAGE = 'usage: opening.mjs --clip <file> --frames <png|takeDir> --out <file> [--duration 12] [--arrive 2]\n       opening.mjs --check --out <file>'

const KNOWN = new Set(['check', 'clip', 'frames', 'out', 'duration', 'arrive'])

// Messages here never carry an argument value: a clip path passed by mistake must not reach the screen.
function parseFlags(argv) {
  const flags = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) throw new Error('an argument has no option name before it')
    const key = a.slice(2), next = argv[i + 1]
    if (!KNOWN.has(key)) throw new Error('an option is not known')
    if (key === 'check') flags.check = true
    else if (next === undefined || next.startsWith('--')) throw new Error(`--${key} needs a value`)
    else { flags[key] = next; i++ }
  }
  return flags
}

export async function main(argv, env = process.env) {
  let flags
  try { flags = parseFlags(argv) } catch (e) { console.error(`error: ${e.message}\n${USAGE}`); return 2 }
  const out = flags.out ?? env.AOH_OPENING_OUT
  if (flags.check) {
    const r = await checkOpening({ out })
    for (const c of r.results) console.log(`${c.ok ? 'ok  ' : 'FAIL'} ${c.name}: ${c.detail}`)
    return r.ok ? 0 : 1
  }
  if (!flags.clip && !flags.frames && !flags.out) { console.error(USAGE); return 2 }
  try {
    const r = await composeOpening({ clip: flags.clip ?? env.AOH_CLIP, frames: flags.frames, out, duration: Number(flags.duration ?? 12), arrive: Number(flags.arrive ?? 2) })
    console.log(`opening written: ${r.duration} s -> ${r.out}`)
    return 0
  } catch (e) { console.error(`error: ${e.message}`); return 1 }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2), process.env).then(c => process.exit(c), e => { console.error(`error: ${e.message}`); process.exit(1) })
}
