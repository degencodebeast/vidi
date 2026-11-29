import assert from 'node:assert/strict'
import { test } from 'node:test'
import { L0_BANNER } from '../src/lensCopy.ts'

test('L0 banner reads VIDI test data', () => {
  assert.match(L0_BANNER, /^VIDI {19}test data$/)
  assert.equal(L0_BANNER.length, 'APPROVE OR HOLD        test data'.length)
})
