// Tests for opening.mjs. Run: node --test .claude/skills/verify/helpers/opening.test.mjs
// The street clip is never used here. Every test makes a tiny synthetic clip in a temp folder.
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, symlinkSync, rmSync } from 'node:fs'
import { Buffer } from 'node:buffer'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import * as op from './opening.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const HELPER = join(here, 'opening.mjs')
const FRAME = join(here, '..', '..', '..', '..', 'evidence', 'input-bridge', 'lens-before-swipe.png')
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

  test('Claim rules: the scan skips the .worktrees folder of other checkouts', () => {
    const d = gitRepo()
    mkdirSync(join(d, '.worktrees', 'x'), { recursive: true })
    writeFileSync(join(d, '.worktrees', 'x', 'big.txt'), Buffer.alloc(1_500_000, 97))
    assert.deepEqual(op.scanForClips({ root: d }), [], 'a video-like file under .worktrees is not flagged')
    mkdirSync(join(d, 'other', 'x'), { recursive: true })
    writeFileSync(join(d, 'other', 'x', 'big.txt'), Buffer.alloc(1_500_000, 97))
    assert.deepEqual(op.scanForClips({ root: d }), ['other/x/big.txt'], 'the same file under another folder is flagged')
    rmSync(d, { recursive: true, force: true })
  })
  test('Claim rules: a tracked video with another name is flagged, also under .worktrees', () => {
    const d = gitRepo()
    const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(40)])
    mkdirSync(join(d, '.worktrees', 'x'), { recursive: true })
    mkdirSync(join(d, 'sub'))
    writeFileSync(join(d, '.worktrees', 'x', 'clip.bin'), mp4)
    writeFileSync(join(d, 'sub', 'clip.bin'), mp4)
    spawnSync('git', ['-C', d, 'add', '-f', '.worktrees/x/clip.bin', 'sub/clip.bin'])
    assert.deepEqual(op.scanForClips({ root: d }).sort(), ['.worktrees/x/clip.bin', 'sub/clip.bin'])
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
    assert.doesNotMatch(src, /\b(copyFile\w*|cpSync|symlinkSync|linkSync|renameSync)/)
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

describe('Claim rules: review findings on the clip and output guard', () => {
  const REPO = join(here, '..', '..', '..', '..')

  test('Claim rules: an ffmpeg failure never prints the clip path, even with spaces or other extensions', { skip: !ffmpegOk && 'no ffmpeg' }, () => {
    for (const name of ['bad clip.webm', 'bad.m4v', 'bad.avi', 'no-extension', 'odd name.xyz']) {
      const d = join(tmp(), 'a folder with spaces'), clip = join(d, name)
      mkdirSync(d)
      writeFileSync(clip, 'this is not a video')
      const r = run(['--clip', clip, '--frames', FRAME, '--out', join(tmp(), 'o.mp4'), '--duration', '1'])
      assert.equal(r.status, 1, name)
      const text = r.stdout + r.stderr
      assert.match(text, /ffmpeg failed/)
      for (const part of [clip, d, name, 'a folder with spaces']) assert.ok(!text.includes(part), `"${part}" leaked for ${name}: ${text}`)
    }
  })

  test('Claim rules: a stray argument is never echoed', () => {
    const secret = join(tmp(), 'street-secret-name.mp4')
    for (const args of [[secret], ['--clip', secret, secret], ['--check', secret], [`--${secret}`, 'x']]) {
      const r = run(args)
      assert.notEqual(r.status, 0)
      assert.ok(!(r.stdout + r.stderr).includes('street-secret-name'), `echoed for ${args.join(' ')}`)
    }
  })

  test('Claim rules: a case-variant out path into the repo is refused', { skip: !ffmpegOk && 'no ffmpeg' }, () => {
    const variant = join(REPO.toLowerCase(), 'evidence', 'case-variant-out.mp4')
    if (!existsSync(join(REPO.toLowerCase(), 'evidence'))) return // a case-sensitive disk cannot reach the repo by a case variant
    const d = tmp()
    const r = run(['--clip', synthClip(d), '--frames', FRAME, '--out', variant, '--duration', '1'])
    assert.equal(r.status, 1)
    assert.match(r.stderr, /inside the repo/i)
    assert.ok(!existsSync(join(REPO, 'evidence', 'case-variant-out.mp4')))
  })

  test('Claim rules: a dangling link into the repo is refused', { skip: !ffmpegOk && 'no ffmpeg' }, () => {
    const d = tmp(), clip = synthClip(d)
    const fileLink = join(d, 'out-link.mp4'), dirLink = join(d, 'dir-link')
    symlinkSync(join(REPO, 'evidence', 'dangling-target.mp4'), fileLink)
    symlinkSync(join(REPO, 'evidence', 'dangling-dir'), dirLink)
    for (const out of [fileLink, join(dirLink, 'o.mp4')]) {
      const r = run(['--clip', clip, '--frames', FRAME, '--out', out, '--duration', '1'])
      assert.equal(r.status, 1)
      assert.match(r.stderr, /inside the repo/i)
    }
    assert.ok(!existsSync(join(REPO, 'evidence', 'dangling-target.mp4')))
    assert.ok(!existsSync(join(REPO, 'evidence', 'dangling-dir')))
  })

  test('Claim rules: the check finds a video by content, whatever its name', () => {
    const d = gitRepo()
    const pad = (...b) => Buffer.concat([Buffer.from(b), Buffer.alloc(400)])
    const files = {
      'a-notes.txt': Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(400)]),
      'b.dat': pad(0x1a, 0x45, 0xdf, 0xa3),
      'c.bin': Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('AVI LIST'), Buffer.alloc(400)]),
      'd.bin': pad(0, 0, 1, 0xba),
      'e.bin': (() => { const b = Buffer.alloc(600); for (const o of [0, 188, 376]) b[o] = 0x47; return b })(),
      'f.thing': Buffer.alloc(1_100_000, 1),
      'g.gif': Buffer.from('GIF89a'),
      'h.mpeg': Buffer.from('x'),
    }
    const innocent = { 'src.ts': Buffer.from('export const x = 1\n'), 'text.txt': Buffer.from('hello'), 'big-tracked.json': Buffer.alloc(1_100_000, 0x20) }
    for (const [n, b] of Object.entries({ ...files, ...innocent })) writeFileSync(join(d, n), b)
    spawnSync('git', ['-C', d, 'add', 'a-notes.txt', 'big-tracked.json', 'src.ts', 'text.txt'])
    const found = op.scanForClips({ root: d }).sort()
    assert.deepEqual(found, ['a-notes.txt', 'b.dat', 'c.bin', 'd.bin', 'e.bin', 'f.thing', 'g.gif', 'h.mpeg'])
  })
})

describe('Claim rules: dot-dot after a link', () => {
  const REPO = join(here, '..', '..', '..', '..')
  const raw = (...parts) => parts.join('/') // path.join would remove the ".." as text; the helper must see it

  test('Claim rules: a link followed by .. into the repo is refused', { skip: !ffmpegOk && 'no ffmpeg' }, () => {
    const d = tmp(), clip = synthClip(d)
    symlinkSync(join(REPO, 'app', 'src'), join(d, 'lnk'))
    // lnk/.. is the repo's app folder, so lnk/../test is app/test.
    const out = raw(d, 'lnk', '..', 'test', 'dd-out.mp4')
    assert.equal(op.isInsideRepo(out), true)
    const r = run(['--clip', clip, '--frames', FRAME, '--out', out, '--duration', '1'])
    assert.equal(r.status, 1)
    assert.match(r.stderr, /inside the repo/i)
    assert.ok(!existsSync(join(REPO, 'app', 'test', 'dd-out.mp4')))
    // a clip reached the same way is refused too
    const c = run(['--clip', raw(d, 'lnk', '..', 'package.json'), '--frames', FRAME, '--out', join(tmp(), 'o.mp4'), '--duration', '1'])
    assert.equal(c.status, 1)
    assert.match(c.stderr, /inside the repo/i)
  })

  test('Claim rules: .. after a dangling link and after a chain of links is refused', { skip: !ffmpegOk && 'no ffmpeg' }, () => {
    const d = tmp(), clip = synthClip(d)
    symlinkSync(join(REPO, 'evidence', 'no-such-dir'), join(d, 'dangling'))
    symlinkSync(join(REPO, 'app', 'src'), join(d, 'a'))
    symlinkSync('a/../test', join(d, 'b')) // a relative link: d/a/../test is the repo's app/test
    for (const out of [raw(d, 'dangling', '..', 'dd-out.mp4'), raw(d, 'b', 'dd-out.mp4'), raw(d, 'b', '..', 'src', '..', 'dd-out.mp4')]) {
      assert.equal(op.isInsideRepo(out), true, out)
      const r = run(['--clip', clip, '--frames', FRAME, '--out', out, '--duration', '1'])
      assert.equal(r.status, 1, out)
    }
    for (const dir of ['evidence', join('app', 'test'), 'app']) assert.ok(!existsSync(join(REPO, dir, 'dd-out.mp4')), dir)
  })

  test('Claim rules: a path outside the repo stays allowed, with .. and links', () => {
    const d = tmp(), other = tmp()
    mkdirSync(join(d, 'x'))
    symlinkSync(other, join(d, 'out-link'))
    assert.equal(op.isInsideRepo(`${d}/x/../o.mp4`), false)
    assert.equal(op.isInsideRepo(`${d}/out-link/../o.mp4`), false)
    assert.equal(op.isInsideRepo(`${d}/out-link/sub/./o.mp4`), false)
  })
})

describe('Claim rules: no metadata from the clip', { skip: !ffmpegOk && 'no ffmpeg' }, () => {
  test('Claim rules: the opening carries no metadata from the clip', () => {
    const d = tmp(), clip = join(d, 'tagged.mp4'), out = join(d, 'opening.mp4')
    const values = ['/x/home-clip/clip.mov', 'secret comment text', '+06.5244+003.3792/', '2001-02-03T04:05:06.000000Z', 'secret stream title', 'secret handler']
    const g = spawnSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=30:duration=2', '-pix_fmt', 'yuv420p',
      '-metadata', `title=${values[0]}`, '-metadata', `comment=${values[1]}`, '-metadata', `location=${values[2]}`, '-metadata', `creation_time=${values[3]}`,
      '-metadata:s:v:0', `title=${values[4]}`, '-metadata:s:v:0', `handler_name=${values[5]}`, clip])
    assert.equal(g.status, 0)
    const tagged = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format_tags:stream_tags', '-of', 'json', clip], { encoding: 'utf8' }).stdout
    assert.ok(tagged.includes(values[2]), 'the synthetic clip really carries a location tag')
    assert.equal(run(['--clip', clip, '--frames', FRAME, '--out', out, '--duration', '1', '--arrive', '0.5']).status, 0)
    const raw = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format_tags:stream_tags', '-show_chapters', '-of', 'json', out], { encoding: 'utf8' }).stdout
    for (const v of values) assert.ok(!raw.includes(v), `"${v}" is in the output tags: ${raw}`)
    assert.doesNotMatch(raw, /location|creation_time/i)
    const tags = JSON.parse(raw)
    const all = [tags.format?.tags ?? {}, ...(tags.streams ?? []).map(s => s.tags ?? {})].flatMap(t => Object.values(t))
    for (const v of all) assert.ok(!/[\\/]/.test(String(v)), `a tag value holds a path: ${v}`)
    assert.equal(tags.format.tags.comment, op.LABEL)
    assert.deepEqual(tags.chapters, [])
  })
})
