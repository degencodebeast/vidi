import assert from 'node:assert/strict'
import { test } from 'node:test'
import { L0_BANNER } from '../src/lensCopy.ts'

test('L0 banner reads GLANCEGATE test data', () => {
  assert.match(L0_BANNER, /^GLANCEGATE\s+test data$/)
  assert.equal(L0_BANNER.length, 'APPROVE OR HOLD        test data'.length)
})
