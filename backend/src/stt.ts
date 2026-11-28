import type { SpeechToText } from './speech.ts'
import { createParakeetSpeechToText, type ParakeetOptions } from './parakeet.ts'
import { createWhisperSpeechToText, type WhisperOptions } from './whisper.ts'

export const SPEECH_ENGINES = ['whisper', 'parakeet'] as const
export type SpeechEngine = (typeof SPEECH_ENGINES)[number]

export type SpeechOptions = {
  engine?: SpeechEngine
  whisper?: WhisperOptions
  parakeet?: ParakeetOptions
}

export function createSpeechToText(options: SpeechOptions = {}): SpeechToText {
  // TC36: Parakeet is the default for its word accuracy; Whisper is the fallback.
  const engine = options.engine ?? 'parakeet'
  if (engine === 'parakeet') return createParakeetSpeechToText(options.parakeet)
  return createWhisperSpeechToText(options.whisper)
}
