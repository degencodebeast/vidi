import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  BITS_PER_SAMPLE,
  CHANNELS,
  SAMPLE_RATE,
  WAV_HEADER_BYTES,
  matchCommand,
  measuredSpeech,
  pcmToWav,
} from '../src/speech.ts'

function ascii(bytes: Uint8Array, start: number, length: number): string {
  return new TextDecoder().decode(bytes.subarray(start, start + length))
}

test('module 7: PCM 16 kHz s16le mono is framed as a 44-byte WAV header', () => {
  const pcm = new Uint8Array([0x01, 0x00, 0xff, 0x7f])
  const wav = pcmToWav(pcm)
  assert.equal(wav.byteLength, WAV_HEADER_BYTES + pcm.byteLength)
  assert.equal(ascii(wav, 0, 4), 'RIFF')
  assert.equal(ascii(wav, 8, 4), 'WAVE')
  assert.equal(ascii(wav, 12, 4), 'fmt ')
  assert.equal(ascii(wav, 36, 4), 'data')

  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength)
  assert.equal(view.getUint32(4, true), 36 + pcm.byteLength)
  assert.equal(view.getUint32(16, true), 16)
  assert.equal(view.getUint16(20, true), 1)
  assert.equal(view.getUint16(22, true), CHANNELS)
  assert.equal(view.getUint32(24, true), SAMPLE_RATE)
  assert.equal(view.getUint32(28, true), SAMPLE_RATE * CHANNELS * (BITS_PER_SAMPLE / 8))
  assert.equal(view.getUint16(32, true), CHANNELS * (BITS_PER_SAMPLE / 8))
  assert.equal(view.getUint16(34, true), BITS_PER_SAMPLE)
  assert.equal(view.getUint32(40, true), pcm.byteLength)
  assert.deepEqual(wav.subarray(WAV_HEADER_BYTES), pcm)
})

test('module 7: WAV framing refuses an odd byte count', () => {
  assert.throws(() => pcmToWav(new Uint8Array([1, 2, 3])), /16-bit/)
})

test('module 7: only the whole phrase "approve" or "hold" is an action', () => {
  assert.equal(matchCommand('approve'), 'approve')
  assert.equal(matchCommand('hold'), 'hold')
  assert.equal(matchCommand('  Approve. '), 'approve')
  assert.equal(matchCommand('HOLD!'), 'hold')
  assert.equal(matchCommand('“approve”'), 'approve')
  assert.equal(matchCommand('approve now'), 'none')
  assert.equal(matchCommand('holder'), 'none')
  assert.equal(matchCommand('why'), 'none')
  assert.equal(matchCommand(''), 'none')
  assert.equal(matchCommand('approve hold'), 'none')
})

test('R3: delay_ms is measured around each clip with the clock, never fixed', async () => {
  let now = 10
  const clock = (): number => now

  const first = await measuredSpeech({
    clock,
    transcribe: async () => {
      now = 58
      return { text: 'approve', confidence: 0.9 }
    },
  })

  now = 100
  const second = await measuredSpeech({
    clock,
    transcribe: async () => {
      now = 137
      return { text: 'hold', confidence: 0.8 }
    },
  })

  assert.equal(first.delay_ms, 48)
  assert.equal(second.delay_ms, 37)
  assert.notEqual(first.delay_ms, second.delay_ms)
})
