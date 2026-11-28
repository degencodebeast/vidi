// Tests for opening.mjs. Run: node --test .claude/skills/verify/helpers/opening.test.mjs
// The street clip is never used here. Every test makes a tiny synthetic clip in a temp folder.
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, symlinkSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import * as op from './opening.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const HELPER = join(here, 'opening.mjs')
const FRAME = join(here, '..', '..', '..', '..', 'evidence', 'k20', 'lens-before-swipe.png')
const ffmpegOk = spawnSync('ffmpeg', ['-version']).status === 0
const tmp = () => mkdtempSync(join(tmpdir(), 'aoh-opening-test-'))
const synthClip = (dir, source = 'testsrc=size=640x360:rate=30:duration=2') => {
  const clip = join(dir, 'synthetic-street.mp4')
  const g = spawnSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', source, '-pix_fmt', 'yuv420p', clip])
  assert.equal(g.status, 0, 'the synthetic clip is made')
  return clip
}
const run = args => spawnSync('node', [HELPER, ...args], { encoding: 'utf8' })
const probe = file => JSON.parse(spawnSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file], { encoding: 'utf8' }).stdout)
const gitRepo = () => {
  const d = tmp()
  spawnSync('git', ['-C', d, 'init', '-q'])
  return d
}

describe('Video plan opening: the street clip, the lens frames, the label and the caption', { skip: !ffmpegOk && 'no ffmpeg' }, () => {
  test('Video plan opening: the helper writes the opening file from a clip and lens frames', () => {
    const d = tmp(), out = join(d, 'opening.mp4')
    const r = run(['--clip', synthClip(d), '--frames', FRAME, '--out', out, '--duration', '3', '--arrive', '1'])
    assert.equal(r.status, 0, r.stderr)
    assert.ok(existsSync(out))
    const v = probe(out).streams.find(s => s.codec_type === 'video')
    assert.equal(v.width, 1920)
    assert.equal(v.height, 1080)
    assert.ok(Math.abs(Number(probe(out).format.duration) - 3) < 0.3)
  })

  test('Video plan opening: the label "Simulated lens view" is on the first frame and the check finds it', async () => {
    const d = tmp(), out = join(d, 'opening.mp4')
    assert.equal(op.LABEL, 'Simulated lens view')
    assert.equal(run(['--clip', synthClip(d), '--frames', FRAME, '--out', out, '--duration', '2', '--arrive', '1']).status, 0)
    const c = run(['--check', '--out', out])
    assert.equal(c.status, 0, c.stdout + c.stderr)
    assert.match(c.stdout, /label/i)
  })

  test('Video plan opening: the check fails when the label is missing', () => {
    const d = tmp(), out = join(d, 'plain.mp4')
    spawnSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=1920x1080:rate=30:duration=1', '-pix_fmt', 'yuv420p', out])
    const c = run(['--check', '--out', out])
    assert.equal(c.status, 1)
    assert.match(c.stdout + c.stderr, /label/i)
  })

  test('Video plan opening: the check fails when there is no output file', () => {
    const c = run(['--check', '--out', join(tmp(), 'missing.mp4')])
    assert.equal(c.status, 1)
    assert.match(c.stdout + c.stderr, /output/i)
  })

  test('Video plan opening: the lens card shows only after the arrive time', async () => {
    const d = tmp(), out = join(d, 'opening.mp4')
    assert.equal(run(['--clip', synthClip(d, 'color=c=black:size=640x360:rate=30:duration=2'), '--frames', FRAME, '--out', out, '--duration', '3', '--arrive', '1.5']).status, 0)
    const before = await op.frameAt(out, 0.5), after = await op.frameAt(out, 2.5)
    assert.ok(op.lensLit(after) > op.lensLit(before) + 500, 'lit lens pixels appear after the arrive time')
  })

  test('Video plan opening: the caption is the one-line pain and is drawn on the frame', async () => {
    const d = tmp(), out = join(d, 'opening.mp4')
    assert.match(op.CAPTION, /agent/i)
    assert.match(op.CAPTION, /desk/i)
    assert.ok(!op.CAPTION.includes('\n'))
    assert.equal(run(['--clip', synthClip(d), '--frames', FRAME, '--out', out, '--duration', '2', '--arrive', '1']).status, 0)
    assert.ok(op.captionShown(await op.frameAt(out, 1.5)))
  })
})

describe('Claim rules: the street clip never enters the repo', () => {
  test('Claim rules: the scan finds a clip file that is tracked, untracked or linked, and skips node_modules', () => {
    const d = gitRepo()
    assert.deepEqual(op.scanForClips({ root: d }), [])
    mkdirSync(join(d, 'node_modules', 'x'), { recursive: true })
    writeFileSync(join(d, 'node_modules', 'x', 'ok.mp4'), 'x')
    assert.deepEqual(op.scanForClips({ root: d }), [], 'node_modules is skipped')
    writeFileSync(join(d, 'a.mp4'), 'x')
    mkdirSync(join(d, 'sub'))
    writeFileSync(join(d, 'sub', 'b.MOV'), 'x')
    spawnSync('git', ['-C', d, 'add', '-f', 'sub/b.MOV'])
    symlinkSync(join(tmp(), 'elsewhere.mkv'), join(d, 'c.mkv'))
    const found = op.scanForClips({ root: d }).sort()
    assert.deepEqual(found, ['a.mp4', 'c.mkv', 'sub/b.MOV'])
    rmSync(d, { recursive: true, force: true })
  })

  test('Claim rules: --out inside the repo is refused and nothing is written', { skip: !ffmpegOk && 'no ffmpeg' }, () => {
    const d = tmp(), clip = synthClip(d), inside = join(here, 'should-not-exist.mp4')
    const r = run(['--clip', clip, '--frames', FRAME, '--out', inside, '--duration', '1'])
    assert.equal(r.status, 1)
    assert.match(r.stderr, /inside the repo/i)
    assert.ok(!existsSync(inside))
    const viaDots = run(['--clip', clip, '--frames', FRAME, '--out', join(here, '..', '..', '..', '..', 'evidence', 'x', '..', 'y.mp4'), '--duration', '1'])
    assert.equal(viaDots.status, 1)
  })

  test('Claim rules: a clip path inside the repo is refused', { skip: !ffmpegOk && 'no ffmpeg' }, () => {
    const d = tmp()
    const r = run(['--clip', join(here, 'sim.mjs'), '--frames', FRAME, '--out', join(d, 'o.mp4'), '--duration', '1'])
    assert.equal(r.status, 1)
    assert.match(r.stderr, /inside the repo/i)
    assert.ok(!existsSync(join(d, 'o.mp4')))
  })

  test('Claim rules: --out through a link into the repo is refused', { skip: !ffmpegOk && 'no ffmpeg' }, () => {
    const d = tmp(), link = join(d, 'into-repo')
    symlinkSync(join(here, '..', '..', '..', '..', 'evidence'), link)
    const r = run(['--clip', synthClip(d), '--frames', FRAME, '--out', join(link, 'o.mp4'), '--duration', '1'])
    assert.equal(r.status, 1)
    assert.ok(!existsSync(join(here, '..', '..', '..', '..', 'evidence', 'o.mp4')))
  })

  test('Claim rules: the helper source never copies, links or moves a file and names no private path', () => {
    const src = readFileSync(HELPER, 'utf8')
    assert.doesNotMatch(src, /copyFile|cpSync|symlinkSync|linkSync|renameSync/)
    // Built from pieces so this file does not match its own folder scan.
    for (const bad of [['/Us', 'ers/'], ['.scr', 'atch'], ['even', '-realities'], ['pex', 'els']].map(p => p.join(''))) assert.ok(!src.toLowerCase().includes(bad.toLowerCase()), `the helper names "${bad}"`)
  })

  test('Claim rules: --check fails when a clip file is in the repo', { skip: !ffmpegOk && 'no ffmpeg' }, () => {
    const d = tmp(), out = join(d, 'opening.mp4')
    assert.equal(run(['--clip', synthClip(d), '--frames', FRAME, '--out', out, '--duration', '2', '--arrive', '1']).status, 0)
    const planted = join(here, 'planted.mp4')
    writeFileSync(planted, 'x')
    try {
      const c = run(['--check', '--out', out])
      assert.equal(c.status, 1)
      assert.match(c.stdout + c.stderr, /clip/i)
    } finally { rmSync(planted, { force: true }) }
  })

  test('Claim rules: the report never prints the clip path', { skip: !ffmpegOk && 'no ffmpeg' }, () => {
    const d = tmp(), clip = synthClip(d), out = join(d, 'opening.mp4')
    const r = run(['--clip', clip, '--frames', FRAME, '--out', out, '--duration', '1', '--arrive', '0.5'])
    assert.equal(r.status, 0, r.stderr)
    assert.doesNotMatch(r.stdout + r.stderr, /synthetic-street/)
  })
})
