import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AudioInputSource } from '@evenrealities/even_hub_sdk'
import { lensViewFrom, type LensState } from '../src/lensCopy.ts'
import { createLensVoice } from '../src/voice.ts'

const HASH = '1'.repeat(64)

function card(id: number): Record<string, unknown> {
  return {
    kind: 'human', id, amount_display: '7,800 USDC', payee: 'Test Vendor A', reason: 'Q4 hosting', requester: 'Test requester',
    created_at_display: '14:30', state: 'pending', terms_hash: HASH, payee_status: 'known', payee_last_amount_display: '2,400', cap_share_pct: 78,
    why_asked: false,
  }
}

function stateOf(cards: unknown[], over: Record<string, unknown> = {}): LensState {
  const answer = lensViewFrom({
    paired: true, queue_count: cards.length, cards, window: null, heard: null, last_event: null, last_decision: null, server_time: 't', version: 'v1', ...over,
  })
  assert.notEqual(answer, null)
  return answer as LensState
}

function frame(amplitude: number, samples = 1600): Uint8Array {
  const view = new DataView(new ArrayBuffer(samples * 2))
  for (let i = 0; i < samples; i++) view.setInt16(i * 2, i % 2 === 0 ? amplitude : -amplitude, true)
  return new Uint8Array(view.buffer)
}

type Listener = (event: unknown) => void

/** A host whose mic really closes: frames arrive only while it is open. `closeAnswer` is what `audioControl(false)` returns. */
function host(closeAnswer: boolean) {
  let listener: Listener = () => {}
  let hostOpen = false
  const bridge = {
    audioControl: async (open: boolean, _source?: AudioInputSource) => {
      hostOpen = open
      return open ? true : closeAnswer
    },
    onEvenHubEvent: (fn: Listener) => {
      listener = fn
      return () => {}
    },
  }
  return { bridge, speak: (samples: number) => hostOpen && (listener({ audioEvent: { audioPcm: frame(6800, samples) } }), true) }
}

const tick = () => new Promise(resolve => setImmediate(resolve))

for (const closeAnswer of [true, false]) {
  test(`voice a second clip after the mic reopens reaches the backend (close answers ${closeAnswer})`, async () => {
    const urls: string[] = []
    const fetchFn = (async (url: unknown) => {
      urls.push(String(url))
      return new Response('{}', { status: 200 })
    }) as unknown as typeof fetch
    const h = host(closeAnswer)
    const voice = createLensVoice({ bridge: h.bridge, backend: 'http://x', fetchFn })
    voice.sync(stateOf([card(1), card(2)]), 0)
    await tick()
    assert.equal(h.speak(32_000), true)
    await tick()
    assert.equal(urls.length, 1)
    // The hold result screen closes the mic.
    voice.sync(stateOf([card(2)], { last_event: { kind: 'held', request_id: 1, amount_display: '7,800 USDC', payee: 'Test Vendor A', decided_at_display: '14:33' } }), 0)
    await tick()
    // The next card opens it again.
    voice.sync(stateOf([card(2)]), 0)
    await tick()
    assert.equal(h.speak(32_000), true, 'the host mic is open again')
    await tick()
    assert.equal(urls.length, 2)
    assert.match(urls[1] ?? '', /request_id=2&/)
  })
}
