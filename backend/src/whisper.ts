import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  type Clock,
  type SpeechCallOptions,
  type SpeechToText,
  type Transcript,
  SpeechError,
  clamp01,
  isObject,
  measuredSpeech,
  monotonicClock,
  pcmToWav,
} from './speech.ts'

export type WhisperConfig = {
  binary: string
  model: string
  host: string
  port: number
  language: string
}

export type WhisperConfigInput = Partial<WhisperConfig>

export type WhisperOptions = {
  config?: WhisperConfigInput
  fetchImpl?: typeof fetch
  clock?: Clock
}

export const DEFAULT_WHISPER_CONFIG: WhisperConfig = {
  binary: '/opt/homebrew/bin/whisper-server',
  model: join(homedir(), 'Library', 'Caches', 'whisper.cpp', 'ggml-large-v3-turbo-q5_0.bin'),
  host: '127.0.0.1',
  port: 8080,
  language: 'en',
}

function resolveConfig(input: WhisperConfigInput = {}): WhisperConfig {
  const config = { ...DEFAULT_WHISPER_CONFIG }
  if (input.binary !== undefined) config.binary = input.binary
  if (input.model !== undefined) config.model = input.model
  if (input.host !== undefined) config.host = input.host
  if (input.port !== undefined) config.port = input.port
  if (input.language !== undefined) config.language = input.language
  return config
}

export function whisperServerArgs(input: WhisperConfigInput = {}): string[] {
  const config = resolveConfig(input)
  return ['-m', config.model, '--host', config.host, '--port', String(config.port), '-l', config.language, '-nt']
}

export function whisperServerCommand(input: WhisperConfigInput = {}): { binary: string; args: string[] } {
  const config = resolveConfig(input)
  return { binary: config.binary, args: whisperServerArgs(config) }
}

export function whisperInferenceUrl(input: WhisperConfigInput = {}): string {
  const config = resolveConfig(input)
  return `http://${config.host}:${config.port}/inference`
}

export function parseWhisperTranscript(payload: unknown): Transcript {
  if (!isObject(payload) || typeof payload.text !== 'string') {
    throw new SpeechError('whisper-server returned no text')
  }
  const segments = Array.isArray(payload.segments) ? payload.segments : []
  const logprobs: number[] = []
  for (const segment of segments) {
    if (isObject(segment) && typeof segment.avg_logprob === 'number' && Number.isFinite(segment.avg_logprob)) {
      logprobs.push(segment.avg_logprob)
    }
  }
  const confidence = logprobs.length === 0
    ? 0
    : clamp01(Math.exp(logprobs.reduce((sum, value) => sum + value, 0) / logprobs.length))
  return { text: payload.text.trim(), confidence }
}

function buildFormData({ wav, language }: { wav: Uint8Array; language: string }): FormData {
  const form = new FormData()
  form.append('file', new Blob([wav.slice().buffer], { type: 'audio/wav' }), 'clip.wav')
  form.append('response_format', 'verbose_json')
  form.append('temperature', '0.0')
  form.append('language', language)
  return form
}

export function createWhisperSpeechToText(options: WhisperOptions = {}): SpeechToText {
  const config = resolveConfig(options.config)
  const doFetch = options.fetchImpl ?? globalThis.fetch
  const clock = options.clock ?? monotonicClock

  return (pcm: Uint8Array, options: SpeechCallOptions = {}) =>
    measuredSpeech({
      clock,
      transcribe: async () => {
        const form = buildFormData({ wav: pcmToWav(pcm), language: config.language })
        let response: Response
        try {
          // The time limit aborts the HTTP call to whisper-server (TC18).
          response = await doFetch(whisperInferenceUrl(config), {
            method: 'POST',
            body: form,
            ...(options.signal === undefined ? {} : { signal: options.signal }),
          })
        } catch (error) {
          throw new SpeechError(
            `whisper-server request failed: ${error instanceof Error ? error.message : 'unknown'}`,
            { status: 0, cause: error },
          )
        }
        if (!response.ok) {
          throw new SpeechError(`whisper-server answered ${response.status}`, { status: response.status })
        }
        const payload: unknown = await response.json().catch(() => null)
        return parseWhisperTranscript(payload)
      },
    })
}
