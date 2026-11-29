import { AudioInputSource } from '@evenrealities/even_hub_sdk'
import { drawnTarget, type Target } from './input.ts'
import type { LensState } from './lensCopy.ts'
import { shownCard } from './screens.ts'

/**
 * Voice on the lens (contract section 8). The mic is open only on a card screen (L1, L5, L7) and
 * closed on every other screen (R2, D1). The first frame above RMS 1,000 starts a 2-second clip, which
 * goes to `POST /api/voice`. The lens only sends the clip: voice is hold-only (TC29), the backend
 * decides, and the lens never turns a voice answer into an approve.
 */

/** The mic probe measured about 60 at rest and about 6,800 for speech. */
export const RMS_START = 1000
/** 2 seconds of 16 kHz s16le mono PCM. */
export const CLIP_BYTES = 2 * 16_000 * 2

/** The screen rule: `shownCard` is the card of L1, L5 and L7, and `null` on every other screen. */
export function micWanted(state: LensState, index: number): boolean {
  return shownCard(state, index) !== null
}

/** Root mean square of 16-bit little-endian samples. */
export function rms(pcm: Uint8Array): number {
  const samples = pcm.byteLength >> 1
  if (samples === 0) return 0
  const view = new DataView(pcm.buffer, pcm.byteOffset, samples * 2)
  let sum = 0
  for (let i = 0; i < samples; i++) {
    const sample = view.getInt16(i * 2, true)
    sum += sample * sample
  }
  return Math.sqrt(sum / samples)
}

export type ClipCapture = {
  /** Feed one audio frame. Returns the finished clip once, else `null`. */
  feed(frame: Uint8Array): Uint8Array | null
  /** A clip is being captured or sent: every frame is ignored. */
  busy(): boolean
  /** The clip generation now: a clip's upload keeps it and passes it to `release`. */
  generation(): number
  /** The finished clip was sent (or failed): the next loud frame may start a new one. A stale generation does nothing. */
  release(generation?: number): void
  /** Drops a half clip (the mic closed) and ends the current generation. */
  reset(): void
}

/** One clip at a time. Idle, then capturing from the first loud frame, then sending until `release`. */
export function createClipCapture(): ClipCapture {
  let phase: 'idle' | 'capturing' | 'sending' = 'idle'
  let chunks: Uint8Array[] = []
  let size = 0
  let generation = 0
  return {
    feed(frame) {
      if (phase === 'sending') return null
      if (phase === 'idle') {
        if (rms(frame) <= RMS_START) return null
        phase = 'capturing'
      }
      chunks.push(frame)
      size += frame.byteLength
      if (size < CLIP_BYTES) return null
      const clip = new Uint8Array(CLIP_BYTES)
      let at = 0
      for (const chunk of chunks) {
        const part = chunk.subarray(0, Math.min(chunk.byteLength, CLIP_BYTES - at))
        clip.set(part, at)
        at += part.byteLength
        if (at >= CLIP_BYTES) break
      }
      chunks = []
      size = 0
      phase = 'sending'
      return clip
    },
    busy: () => phase !== 'idle',
    generation: () => generation,
    release(forGeneration = generation) {
      if (forGeneration === generation) phase = 'idle'
    },
    reset() {
      generation++
      phase = 'idle'
      chunks = []
      size = 0
    },
  }
}

const VOICE_TIMEOUT_MS = 15_000

/**
 * `POST /api/voice?request_id=&terms_hash=` with the raw clip. `fetchFn` is the lens fetch, so the device
 * token header is on it. The answer is not read: `heard` and any hold arrive through the long poll (TC29).
 * Returns the HTTP status, or `'failed'` when the backend is out of reach.
 */
export async function uploadClip(input: { backend: string; fetchFn: typeof fetch; target: Target; pcm: Uint8Array }): Promise<number | 'failed'> {
  const { backend, fetchFn, target, pcm } = input
  const query = `request_id=${target.requestId}&terms_hash=${encodeURIComponent(target.termsHash)}`
  try {
    const response = await fetchFn(`${backend}/api/voice?${query}`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: pcm as BodyInit,
      signal: AbortSignal.timeout(VOICE_TIMEOUT_MS),
    })
    return response.status
  } catch {
    return 'failed'
  }
}

/** The part of the SDK bridge the voice uses, so a test can pass a plain object. */
export type VoiceBridge = {
  audioControl(isOpen: boolean, source?: AudioInputSource): Promise<boolean>
  onEvenHubEvent(listener: (event: { audioEvent?: { audioPcm: Uint8Array } }) => void): unknown
}

export type LensVoice = {
  /** Call after each state or swipe change: opens or closes the mic by the screen rule. */
  sync(state: LensState, index: number, micMuted?: boolean): void
  /** The app is exiting: closes the mic and keeps it closed. */
  close(): void
}

/** Wires the mic to the screen rule and the clip capture. The clip goes with the card that was drawn when it started. */
export function createLensVoice(input: { bridge: VoiceBridge; backend: string; fetchFn: typeof fetch }): LensVoice {
  const { bridge, backend, fetchFn } = input
  const capture = createClipCapture()
  let open = false
  let closed = false
  let micCalls = 0
  let target: Target | null = null
  /** The card drawn at the first loud frame; a swipe during the clip does not change it. */
  let clipTarget: Target | null = null
  bridge.onEvenHubEvent(event => {
    const pcm = event.audioEvent?.audioPcm
    if (!open || target === null || pcm === undefined) return
    if (!capture.busy()) clipTarget = target
    const clip = capture.feed(pcm)
    if (clip === null || clipTarget === null) return
    const generation = capture.generation()
    void uploadClip({ backend, fetchFn, target: clipTarget, pcm: clip }).finally(() => capture.release(generation))
  })
  /** Sets the mic; if the host refuses or fails, the mic counts as unchanged so the next sync retries. */
  function setMic(wanted: boolean): void {
    open = wanted
    if (!wanted) capture.reset()
    const call = ++micCalls
    // Only the latest call may undo: a late failure of an old call must not change a newer state.
    // A close is never undone: the lens already ignores frames, and undoing it would keep the mic
    // "open" in our flag, so the next card would never ask the host to open it again.
    const undo = () => {
      if (wanted && call === micCalls && open === wanted) open = !wanted
    }
    bridge.audioControl(wanted, wanted ? AudioInputSource.Glasses : undefined).then(ok => ok || undo(), undo)
  }
  return {
    sync(state, index, micMuted = false) {
      target = drawnTarget(state, index)
      if (closed) return
      const wanted = micWanted(state, index) && !micMuted
      if (wanted !== open) setMic(wanted)
    },
    close() {
      closed = true
      if (open) setMic(false)
    },
  }
}
