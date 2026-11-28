import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AudioInputSource } from '@evenrealities/even_hub_sdk'
import { lensViewFrom, type LensState } from '../src/lensCopy.ts'
import { CLIP_BYTES, RMS_START, createClipCapture, createLensVoice, micWanted, rms, uploadClip } from '../src/voice.ts'

const HASH = '1'.repeat(64)

function card(id: number, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: 'human', id, amount_display: '7,800 USDC', payee: 'Test Vendor A', reason: 'Q4 hosting', requester: 'Test requester',
    created_at_display: '14:30', state: 'pending', terms_hash: HASH, payee_status: 'known', payee_last_amount_display: '2,400', cap_share_pct: 78,
    why_asked: false, ...over,
  }
}

function stateOf(cards: unknown[], over: Record<string, unknown> = {}): LensState {
  const answer = lensViewFrom({
    paired: true, queue_count: cards.length, cards, window: null, heard: null, last_event: null, last_decision: null, server_time: 't', version: 'v1', ...over,
  })
  assert.notEqual(answer, null)
  return answer as LensState
}

/** A frame of 1,600 samples (100 ms) at a constant amplitude: its RMS is that amplitude. */
function frame(amplitude: number, samples = 1600): Uint8Array {
  const view = new DataView(new ArrayBuffer(samples * 2))
  for (let i = 0; i < samples; i++) view.setInt16(i * 2, i % 2 === 0 ? amplitude : -amplitude, true)
  return new Uint8Array(view.buffer)
}

const HELD_RESULT = { text: 'approve', confidence: 0.9, delay_ms: 400, action: 'none', decision: null }

test('R2: the mic is wanted on L1, L5 and L7 only', () => {
  assert.equal(micWanted(stateOf([card(1)]), 0), true) // L1
  assert.equal(micWanted(stateOf([card(1, { kind: 'agent' })]), 0), true) // L1 of an agent card
  assert.equal(micWanted(stateOf([card(1, { voided: { amount_old_display: '7,800 USDC', amount_new_display: '9,000 USDC', delta_display: '+1,200' } })]), 0), true) // L5
  assert.equal(micWanted(stateOf([card(1, { why_asked: true })]), 0), true) // L7
})

test('D1: the mic is closed on L0, L3, L4, L6, L10 and L11', () => {
  assert.equal(micWanted(stateOf([]), 0), false) // L0
  const event = (over: Record<string, unknown>) => stateOf([card(1)], { last_event: over })
  const common = { request_id: 1, amount_display: '7,800 USDC', payee: 'Test Vendor A', decided_at_display: '14:31' }
  assert.equal(micWanted(event({ kind: 'approved', ...common, queue_count: 0 }), 0), false) // L3
  assert.equal(micWanted(event({ kind: 'held', ...common }), 0), false) // L4
  assert.equal(micWanted(event({ kind: 'approve_failed', request_id: 1 }), 0), false) // L6
  assert.equal(micWanted({ kind: 'unpaired', version: 'v' } as LensState, 0), false) // L10
  assert.equal(micWanted({ kind: 'down' }, 0), false) // L11
})

test('R2: the capture starts at the first frame above 1,000 RMS and sends 2 seconds', () => {
  assert.equal(RMS_START, 1000)
  assert.equal(CLIP_BYTES, 64_000)
  assert.ok(Math.abs(rms(frame(6800)) - 6800) < 1)
  const capture = createClipCapture()
  assert.equal(capture.feed(frame(60)), null) // at rest
  assert.equal(capture.feed(frame(1000)), null) // not above
  let clip: Uint8Array | null = null
  for (let i = 0; i < 20 && clip === null; i++) clip = capture.feed(frame(6800))
  assert.notEqual(clip, null)
  assert.equal(clip?.byteLength, CLIP_BYTES)
})

test('R2: one clip at a time: no new clip while one is captured or sent', () => {
  const capture = createClipCapture()
  assert.equal(capture.feed(frame(6800)), null)
  assert.equal(capture.busy(), true)
  let clip: Uint8Array | null = null
  for (let i = 0; i < 25 && clip === null; i++) clip = capture.feed(frame(6800))
  assert.notEqual(clip, null)
  assert.equal(capture.busy(), true) // sending
  for (let i = 0; i < 30; i++) assert.equal(capture.feed(frame(6800)), null)
  capture.release()
  assert.equal(capture.busy(), false)
  assert.equal(capture.feed(frame(6800)), null)
  assert.equal(capture.busy(), true)
})

test('R2: closing the mic drops a half clip', () => {
  const capture = createClipCapture()
  capture.feed(frame(6800))
  capture.reset()
  assert.equal(capture.busy(), false)
})

test('R2: the clip goes to POST /api/voice with the card ids and the device token', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = []
  const fetchFn = (async (url: unknown, init: RequestInit = {}) => {
    calls.push({ url: String(url), init })
    return new Response(JSON.stringify(HELD_RESULT), { status: 200 })
  }) as unknown as typeof fetch
  const pcm = frame(6800, 32_000)
  const status = await uploadClip({ backend: 'http://127.0.0.1:8787', fetchFn, target: { requestId: 12, termsHash: HASH }, pcm })
  assert.equal(status, 200)
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.url, `http://127.0.0.1:8787/api/voice?request_id=12&terms_hash=${HASH}`)
  assert.equal(calls[0]?.init.method, 'POST')
  assert.equal(new Headers(calls[0]?.init.headers).get('content-type'), 'application/octet-stream')
  assert.equal((calls[0]?.init.body as Uint8Array).byteLength, 64_000)
})

test('R2: the upload goes through the token wrapper, so X-Device-Token is sent', async () => {
  const { authedFetch } = await import('../src/pairing.ts')
  const seen: Headers[] = []
  const inner = (async (_url: unknown, init: RequestInit = {}) => {
    seen.push(new Headers(init.headers))
    return new Response('{}', { status: 200 })
  }) as unknown as typeof fetch
  await uploadClip({ backend: 'http://x', fetchFn: authedFetch(inner, () => 'tok'), target: { requestId: 1, termsHash: HASH }, pcm: frame(6800) })
  assert.equal(seen[0]?.get('x-device-token'), 'tok')
})

test('R2: an unreachable backend answers failed and never throws', async () => {
  const fetchFn = (async () => {
    throw new Error('down')
  }) as unknown as typeof fetch
  assert.equal(await uploadClip({ backend: 'http://x', fetchFn, target: { requestId: 1, termsHash: HASH }, pcm: frame(6800) }), 'failed')
})

test('TC29: voice sends the clip only and never a decision, even when the answer says approve', async () => {
  const urls: string[] = []
  const fetchFn = (async (url: unknown) => {
    urls.push(String(url))
    return new Response(JSON.stringify({ ...HELD_RESULT, action: 'approve', decision: { state: 'approved' } }), { status: 200 })
  }) as unknown as typeof fetch
  const status = await uploadClip({ backend: 'http://x', fetchFn, target: { requestId: 1, termsHash: HASH }, pcm: frame(6800) })
  assert.equal(status, 200)
  assert.deepEqual(urls.map(u => new URL(u).pathname), ['/api/voice'])
})

type Listener = (event: unknown) => void
function fakeBridge() {
  const opens: Array<[boolean, AudioInputSource | undefined]> = []
  let listener: Listener = () => {}
  return {
    opens,
    emit: (event: unknown) => listener(event),
    bridge: {
      audioControl: async (open: boolean, source?: AudioInputSource) => {
        opens.push([open, source])
        return true
      },
      onEvenHubEvent: (fn: Listener) => {
        listener = fn
        return () => {}
      },
    },
  }
}

test('D1: the lens opens the glasses mic on a card screen and closes it on a result screen', async () => {
  const fake = fakeBridge()
  const voice = createLensVoice({ bridge: fake.bridge, backend: 'http://x', fetchFn: (async () => new Response('{}')) as unknown as typeof fetch })
  voice.sync(stateOf([card(1)]), 0)
  voice.sync(stateOf([card(1)]), 0) // no second open
  voice.sync(stateOf([card(1)], { last_event: { kind: 'approve_failed', request_id: 1 } }), 0)
  voice.sync({ kind: 'down' }, 0)
  assert.deepEqual(fake.opens, [[true, AudioInputSource.Glasses], [false, undefined]])
})

test('R2: a loud frame on a card screen uploads one clip for that card', async () => {
  const fake = fakeBridge()
  const calls: string[] = []
  const fetchFn = (async (url: unknown) => {
    calls.push(String(url))
    return new Response(JSON.stringify(HELD_RESULT), { status: 200 })
  }) as unknown as typeof fetch
  const voice = createLensVoice({ bridge: fake.bridge, backend: 'http://x', fetchFn })
  voice.sync(stateOf([card(7)]), 0)
  for (let i = 0; i < 30; i++) fake.emit({ audioEvent: { audioPcm: frame(6800) } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.length, 1)
  assert.match(calls[0] ?? '', /request_id=7&terms_hash=/)
})

test('D1: frames that arrive with the mic closed start no clip', async () => {
  const fake = fakeBridge()
  let count = 0
  const fetchFn = (async () => {
    count++
    return new Response('{}')
  }) as unknown as typeof fetch
  const voice = createLensVoice({ bridge: fake.bridge, backend: 'http://x', fetchFn })
  voice.sync({ kind: 'down' }, 0)
  for (let i = 0; i < 30; i++) fake.emit({ audioEvent: { audioPcm: frame(6800) } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(count, 0)
})

test('R2: a late release from an old upload never mixes clips or changes the target', async () => {
  const fake = fakeBridge()
  const urls: string[] = []
  const bodies: number[] = []
  let releaseFirst: () => void = () => {}
  const fetchFn = (async (url: unknown, init: RequestInit = {}) => {
    urls.push(String(url))
    bodies.push((init.body as Uint8Array).byteLength)
    if (urls.length === 1) await new Promise<void>(resolve => (releaseFirst = resolve))
    return new Response('{}', { status: 200 })
  }) as unknown as typeof fetch
  const voice = createLensVoice({ bridge: fake.bridge, backend: 'http://x', fetchFn })
  const tick = () => new Promise(resolve => setImmediate(resolve))
  voice.sync(stateOf([card(1)]), 0)
  fake.emit({ audioEvent: { audioPcm: frame(6800, 32_000) } }) // 64,000 bytes: clip 1 starts, hangs
  voice.sync(stateOf([]), 0) // L0: mic closes
  voice.sync(stateOf([card(2)]), 0)
  fake.emit({ audioEvent: { audioPcm: frame(6800, 16_000) } }) // half a clip under card 2
  releaseFirst() // the old upload ends late
  await tick()
  voice.sync(stateOf([card(1)]), 0)
  fake.emit({ audioEvent: { audioPcm: frame(6800, 16_000) } })
  await tick()
  // The one clip after the late release is card 2's own two halves, sent once, whole, for card 2.
  assert.equal(urls.length, 2)
  assert.deepEqual(bodies, [64_000, 64_000])
  assert.match(urls[1] ?? '', /request_id=2&/)
  voice.sync(stateOf([card(1)]), 0)
  fake.emit({ audioEvent: { audioPcm: frame(6800, 32_000) } })
  await tick()
  assert.equal(urls.length, 3)
  assert.match(urls[2] ?? '', /request_id=1&/)
})

test('D1: close() shuts the mic and later syncs do not reopen it', async () => {
  const fake = fakeBridge()
  const voice = createLensVoice({ bridge: fake.bridge, backend: 'http://x', fetchFn: (async () => new Response('{}')) as unknown as typeof fetch })
  voice.sync(stateOf([card(1)]), 0)
  voice.close()
  voice.sync(stateOf([card(1)]), 0)
  assert.deepEqual(fake.opens, [[true, AudioInputSource.Glasses], [false, undefined]])
})

test('D1: a failed mic open is retried by the next sync', async () => {
  const opens: boolean[] = []
  let answer: boolean | 'reject' = false
  const bridge = {
    audioControl: async (open: boolean) => {
      opens.push(open)
      if (answer === 'reject') throw new Error('no')
      return answer
    },
    onEvenHubEvent: () => () => {},
  }
  const voice = createLensVoice({ bridge, backend: 'http://x', fetchFn: (async () => new Response('{}')) as unknown as typeof fetch })
  const view = stateOf([card(1)])
  voice.sync(view, 0)
  await new Promise(resolve => setImmediate(resolve))
  answer = 'reject'
  voice.sync(view, 0)
  await new Promise(resolve => setImmediate(resolve))
  answer = true
  voice.sync(view, 0)
  await new Promise(resolve => setImmediate(resolve))
  voice.sync(view, 0)
  assert.deepEqual(opens, [true, true, true])
})

test('D1: a late failure of an old mic call never undoes a newer one', async () => {
  const rejects: Array<(error: Error) => void> = []
  let calls = 0
  const bridge = {
    audioControl: (_open: boolean) =>
      calls++ === 0 ? new Promise<boolean>((_resolve, reject) => rejects.push(reject)) : Promise.resolve(true),
    onEvenHubEvent: (fn: Listener) => {
      listener = fn
      return () => {}
    },
  }
  let listener: Listener = () => {}
  let uploads = 0
  const fetchFn = (async () => {
    uploads++
    return new Response('{}')
  }) as unknown as typeof fetch
  const voice = createLensVoice({ bridge, backend: 'http://x', fetchFn })
  const tick = () => new Promise(resolve => setImmediate(resolve))
  voice.sync(stateOf([card(1)]), 0) // open A (hangs)
  voice.sync(stateOf([]), 0) // close B
  voice.sync(stateOf([card(1)]), 0) // open C
  await tick()
  rejects[0]?.(new Error('late'))
  await tick()
  listener({ audioEvent: { audioPcm: frame(6800, 32_000) } })
  await tick()
  assert.equal(uploads, 1)
})
