import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createSpeechToText } from '../src/stt.ts'
import { matchCommand } from '../src/speech.ts'

test('module 7: the engine choice sits behind one interface, so callers do not change', async () => {
  const speech = createSpeechToText({
    engine: 'parakeet',
    parakeet: {
      run: async () => ({ text: 'hold', confidence: 0.9 }),
      clock: () => 0,
    },
  })

  const result = await speech(new Uint8Array([0, 0]))

  assert.equal(result.text, 'hold')
  assert.equal(matchCommand(result.text), 'hold')
  assert.equal(result.delay_ms, 0)
})
