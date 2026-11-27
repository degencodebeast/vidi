import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  createParakeetSpeechToText,
  parakeetArgs,
  parseParakeetTranscript,
} from '../src/parakeet.ts'
import { SpeechError } from '../src/speech.ts'

test('module 7: the parakeet adapter runs through the same interface with an injected runner', async () => {
  const seen: { wav?: Uint8Array } = {}
  let now = 5
  const speech = createParakeetSpeechToText({
    run: async (wav) => {
      seen.wav = wav
      now = 95
      return { text: ' hold ', confidence: 0.91 }
    },
    clock: () => now,
  })

  const result = await speech(new Uint8Array([0, 0, 1, 0]))

  assert.ok(seen.wav)
  assert.equal(new TextDecoder().decode(seen.wav.subarray(0, 4)), 'RIFF')
  assert.deepEqual(result, { text: 'hold', confidence: 0.91, delay_ms: 90 })
})

test('module 7: the parakeet CLI asks for a JSON transcript and uses a model when one is configured', () => {
  const withoutModel = parakeetArgs({ audioPath: '/tmp/clip.wav', outputDir: '/tmp/out' })
  assert.deepEqual(withoutModel, ['/tmp/clip.wav', '--output-format', 'json', '--output-dir', '/tmp/out'])

  const withModel = parakeetArgs({
    audioPath: '/tmp/clip.wav',
    outputDir: '/tmp/out',
    config: { model: 'mlx-community/parakeet-tdt-0.6b-v2' },
  })
  assert.deepEqual(withModel, [
    '/tmp/clip.wav',
    '--output-format',
    'json',
    '--output-dir',
    '/tmp/out',
    '--model',
    'mlx-community/parakeet-tdt-0.6b-v2',
  ])
})

test('module 7: parakeet JSON text and sentence confidence are read', () => {
  assert.deepEqual(
    parseParakeetTranscript({ text: ' Approved. ', sentences: [{ confidence: 0.9 }, { confidence: 0.7 }] }),
    { text: 'Approved.', confidence: 0.8 },
  )
  assert.deepEqual(parseParakeetTranscript({ text: '' }), { text: '', confidence: 0 })
  assert.throws(() => parseParakeetTranscript({}), SpeechError)
})

test('R3: the parakeet adapter measures each clip with the clock', async () => {
  let now = 0
  let step = 12
  const speech = createParakeetSpeechToText({
    run: async () => {
      now += step
      return { text: 'approve', confidence: 1 }
    },
    clock: () => now,
  })

  const first = await speech(new Uint8Array([0, 0]))
  step = 45
  const second = await speech(new Uint8Array([0, 0]))

  assert.equal(first.delay_ms, 12)
  assert.equal(second.delay_ms, 45)
})

test('module 7: a failed parakeet runner becomes a SpeechError', async () => {
  const speech = createParakeetSpeechToText({
    run: async () => {
      throw new SpeechError('parakeet-mlx failed')
    },
  })
  await assert.rejects(() => speech(new Uint8Array([0, 0])), SpeechError)
})
