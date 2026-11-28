export const SAMPLE_RATE = 16_000
export const CHANNELS = 1
export const BITS_PER_SAMPLE = 16
export const WAV_HEADER_BYTES = 44

export type Transcript = {
  text: string
  confidence: number
}

export type SpeechResult = Transcript & {
  delay_ms: number
}

/**
 * The longest one speech-to-text call may run: max(10 s, 2 x the measured cold call). A cold
 * Parakeet call on the backend laptop measured 2,151 ms (a 2 s clip, offline), so the limit is 10 s.
 */
export const SPEECH_LIMIT_MS = 10_000

export type SpeechCallOptions = {
  /** Aborted at the time limit: the engine stops its work and the call rejects. */
  signal?: AbortSignal
}

export type SpeechToText = (pcm: Uint8Array, options?: SpeechCallOptions) => Promise<SpeechResult>

export type VoiceAction = 'approve' | 'hold' | 'none'

export type Clock = () => number

export type SpeechErrorOptions = {
  status?: number
  cause?: unknown
}

export class SpeechError extends Error {
  readonly status: number | null

  constructor(message: string, options: SpeechErrorOptions = {}) {
    super(message)
    this.name = 'SpeechError'
    this.status = options.status ?? null
    if (options.cause !== undefined) this.cause = options.cause
  }
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

export function clamp01(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0
  if (value > 1) return 1
  return value
}

export const monotonicClock: Clock = () => performance.now()

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let index = 0; index < text.length; index += 1) {
    view.setUint8(offset + index, text.charCodeAt(index))
  }
}

export function pcmToWav(pcm: Uint8Array): Uint8Array {
  if (pcm.byteLength % 2 !== 0) throw new Error('PCM must hold 16-bit samples (an even number of bytes)')
  const blockAlign = CHANNELS * (BITS_PER_SAMPLE / 8)
  const byteRate = SAMPLE_RATE * blockAlign
  const header = new Uint8Array(WAV_HEADER_BYTES)
  const view = new DataView(header.buffer)
  writeAscii(view, 0, 'RIFF')
  view.setUint32(4, 36 + pcm.byteLength, true)
  writeAscii(view, 8, 'WAVE')
  writeAscii(view, 12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, CHANNELS, true)
  view.setUint32(24, SAMPLE_RATE, true)
  view.setUint32(28, byteRate, true)
  view.setUint16(32, blockAlign, true)
  view.setUint16(34, BITS_PER_SAMPLE, true)
  writeAscii(view, 36, 'data')
  view.setUint32(40, pcm.byteLength, true)
  const wav = new Uint8Array(WAV_HEADER_BYTES + pcm.byteLength)
  wav.set(header, 0)
  wav.set(pcm, WAV_HEADER_BYTES)
  return wav
}

/** The exact phrases a voice command may be, after the normalising in `matchCommand` (TC50). */
const VOICE_WORDS: ReadonlyMap<string, Exclude<VoiceAction, 'none'>> = new Map([
  ['approve', 'approve'],
  ['hold', 'hold'],
  ['hold payment', 'hold'],
])

export function matchCommand(text: string): VoiceAction {
  const normalized = text
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/^[^\p{L}\p{N}]+/u, '')
    .replace(/[^\p{L}\p{N}]+$/u, '')
    .replace(/\s+/g, ' ')
  return VOICE_WORDS.get(normalized) ?? 'none'
}

export async function measuredSpeech({
  clock,
  transcribe,
}: {
  clock: Clock
  transcribe: () => Promise<Transcript>
}): Promise<SpeechResult> {
  const startedAt = clock()
  const transcript = await transcribe()
  const delay_ms = Math.max(0, Math.round(clock() - startedAt))
  return { text: transcript.text, confidence: transcript.confidence, delay_ms }
}
