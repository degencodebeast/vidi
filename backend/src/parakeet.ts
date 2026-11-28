import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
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

export type ParakeetConfig = {
  binary: string
  model: string | null
}

export type ParakeetConfigInput = Partial<ParakeetConfig>

export type ParakeetRunner = (wav: Uint8Array, signal?: AbortSignal) => Promise<Transcript>

export type ParakeetOptions = {
  config?: ParakeetConfigInput
  run?: ParakeetRunner
  clock?: Clock
}

export const DEFAULT_PARAKEET_CONFIG: ParakeetConfig = {
  binary: 'parakeet-mlx',
  model: null,
}

function resolveConfig(input: ParakeetConfigInput = {}): ParakeetConfig {
  const config = { ...DEFAULT_PARAKEET_CONFIG }
  if (input.binary !== undefined) config.binary = input.binary
  if (input.model !== undefined) config.model = input.model
  return config
}

export function parakeetArgs({
  audioPath,
  outputDir,
  config = {},
}: {
  audioPath: string
  outputDir: string
  config?: ParakeetConfigInput
}): string[] {
  const resolved = resolveConfig(config)
  const args = [audioPath, '--output-format', 'json', '--output-dir', outputDir]
  if (resolved.model !== null) args.push('--model', resolved.model)
  return args
}

export function parseParakeetTranscript(payload: unknown): Transcript {
  if (!isObject(payload) || typeof payload.text !== 'string') {
    throw new SpeechError('parakeet-mlx returned no text')
  }
  const text = payload.text.trim()
  const sentences = Array.isArray(payload.sentences) ? payload.sentences : []
  const confidences: number[] = []
  for (const sentence of sentences) {
    if (isObject(sentence) && typeof sentence.confidence === 'number' && Number.isFinite(sentence.confidence)) {
      confidences.push(sentence.confidence)
    }
  }
  const confidence = confidences.length === 0
    ? (text ? 1 : 0)
    : clamp01(confidences.reduce((sum, value) => sum + value, 0) / confidences.length)
  return { text, confidence }
}

type ProcessResult = { code: number; stdout: string; stderr: string }

/** After SIGTERM to the engine's process group, how long it has before SIGKILL (TC18). */
const KILL_GRACE_MS = 1_000

/**
 * Runs the engine in its own process group, so a time-out can stop it and every child it started.
 * On abort: SIGTERM to the group, SIGKILL after `KILL_GRACE_MS`, and the call rejects only once the
 * engine process has exited, so no engine process is left when the caller answers.
 */
function runProcess(command: string, args: string[], signal?: AbortSignal): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new SpeechError('parakeet-mlx timed out'))
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], detached: true })
    let aborted = false
    let killTimer: ReturnType<typeof setTimeout> | undefined
    const killGroup = (killSignal: NodeJS.Signals): void => {
      if (child.pid === undefined) return
      try {
        process.kill(-child.pid, killSignal)
      } catch {
        // The group is already gone.
      }
    }
    const onAbort = (): void => {
      aborted = true
      killGroup('SIGTERM')
      killTimer = setTimeout(() => killGroup('SIGKILL'), KILL_GRACE_MS)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    const settle = (): void => {
      signal?.removeEventListener('abort', onAbort)
      clearTimeout(killTimer)
    }
    let stdout = ''
    let stderr = ''
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk
    })
    child.on('error', (error) => {
      settle()
      reject(error)
    })
    child.on('close', (code) => {
      settle()
      if (!aborted) return resolve({ code: code ?? -1, stdout, stderr })
      // A child that left the group's stdio early may still run; this reaches it too.
      killGroup('SIGKILL')
      reject(new SpeechError('parakeet-mlx timed out'))
    })
  })
}

export function createParakeetProcessRunner(config: ParakeetConfigInput = {}): ParakeetRunner {
  const resolved = resolveConfig(config)
  return async (wav: Uint8Array, signal?: AbortSignal): Promise<Transcript> => {
    const dir = mkdtempSync(join(tmpdir(), 'aoh-parakeet-'))
    try {
      const audioPath = join(dir, 'clip.wav')
      writeFileSync(audioPath, wav)
      const args = parakeetArgs({ audioPath, outputDir: dir, config: resolved })
      const result = await runProcess(resolved.binary, args, signal)
      if (result.code !== 0) {
        throw new SpeechError(`parakeet-mlx failed with code ${result.code}: ${result.stderr.trim()}`)
      }
      const transcriptPath = join(dir, 'clip.json')
      const payload: unknown = JSON.parse(readFileSync(transcriptPath, 'utf8'))
      return parseParakeetTranscript(payload)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

export function createParakeetSpeechToText(options: ParakeetOptions = {}): SpeechToText {
  const config = resolveConfig(options.config)
  const run = options.run ?? createParakeetProcessRunner(config)
  const clock = options.clock ?? monotonicClock

  return (pcm: Uint8Array, options: SpeechCallOptions = {}) =>
    measuredSpeech({
      clock,
      transcribe: async () => {
        const transcript = await run(pcmToWav(pcm), options.signal)
        return { text: transcript.text.trim(), confidence: clamp01(transcript.confidence) }
      },
    })
}
