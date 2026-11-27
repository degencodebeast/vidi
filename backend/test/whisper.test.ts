import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_WHISPER_CONFIG,
  createWhisperSpeechToText,
  parseWhisperTranscript,
  whisperInferenceUrl,
  whisperServerCommand,
  whisperServerArgs,
} from '../src/whisper.ts'
import { SpeechError } from '../src/speech.ts'

function transcriptResponse({ text, logprob }: { text: string; logprob?: number }): Response {
  return new Response(JSON.stringify({
    text,
    segments: logprob === undefined ? [] : [{ avg_logprob: logprob }],
  }), { status: 200, headers: { 'content-type': 'application/json' } })
}

test('module 7: the whisper-server command points at the default binary, model, host and port', () => {
  assert.equal(DEFAULT_WHISPER_CONFIG.binary, '/opt/homebrew/bin/whisper-server')
  assert.ok(DEFAULT_WHISPER_CONFIG.model.endsWith('/Library/Caches/whisper.cpp/ggml-large-v3-turbo-q5_0.bin'))

  const command = whisperServerCommand()
  assert.equal(command.binary, '/opt/homebrew/bin/whisper-server')
  assert.deepEqual(command.args.slice(0, 2), ['-m', DEFAULT_WHISPER_CONFIG.model])
  assert.deepEqual(command.args.slice(2, 6), ['--host', '127.0.0.1', '--port', '8080'])
  assert.equal(whisperInferenceUrl(), 'http://127.0.0.1:8080/inference')
})

test('module 7: the whisper-server host, port and model are configurable', () => {
  const config = { binary: '/usr/local/bin/whisper-server', model: '/tmp/model.bin', host: '0.0.0.0', port: 9001 }
  const command = whisperServerCommand(config)
  assert.equal(command.binary, '/usr/local/bin/whisper-server')
  assert.deepEqual(command.args.slice(0, 2), ['-m', '/tmp/model.bin'])
  assert.deepEqual(command.args.slice(2, 6), ['--host', '0.0.0.0', '--port', '9001'])
  assert.equal(whisperInferenceUrl(config), 'http://0.0.0.0:9001/inference')
  assert.deepEqual(whisperServerArgs(config), command.args)
})

test('module 7: the whisper adapter POSTs a WAV clip and reads text and confidence', async () => {
  const seen: { url?: string; body?: FormData } = {}
  const fakeFetch: typeof fetch = async (input, init) => {
    seen.url = String(input)
    seen.body = init?.body as FormData
    return transcriptResponse({ text: '  Approve.\n', logprob: Math.log(0.8) })
  }

  const speech = createWhisperSpeechToText({ fetchImpl: fakeFetch })
  const result = await speech(new Uint8Array([0, 0, 1, 0]))

  assert.equal(seen.url, 'http://127.0.0.1:8080/inference')
  assert.ok(seen.body)
  const file = seen.body.get('file')
  assert.ok(file instanceof Blob)
  const wav = new Uint8Array(await file.arrayBuffer())
  assert.equal(new TextDecoder().decode(wav.subarray(0, 4)), 'RIFF')
  assert.equal(seen.body.get('response_format'), 'verbose_json')
  assert.equal(result.text, 'Approve.')
  assert.ok(Math.abs(result.confidence - 0.8) < 1e-9)
})

test('R3: the whisper adapter measures a different delay for each clip', async () => {
  let now = 200
  let step = 25
  const clock = (): number => {
    const value = now
    now += step
    return value
  }
  const speech = createWhisperSpeechToText({
    fetchImpl: async () => transcriptResponse({ text: 'approve', logprob: 0 }),
    clock,
  })

  const first = await speech(new Uint8Array([0, 0]))
  now = 1_000
  step = 60
  const second = await speech(new Uint8Array([0, 0]))

  assert.equal(first.delay_ms, 25)
  assert.equal(second.delay_ms, 60)
})

test('module 7: the whisper adapter turns a failed request into a SpeechError', async () => {
  const speech = createWhisperSpeechToText({
    fetchImpl: async () => new Response('bad', { status: 500 }),
  })
  await assert.rejects(
    () => speech(new Uint8Array([0, 0])),
    (error: unknown) => error instanceof SpeechError && error.status === 500,
  )
})

test('module 7: a whisper response without text is a SpeechError', () => {
  assert.throws(() => parseWhisperTranscript({ segments: [] }), SpeechError)
})
