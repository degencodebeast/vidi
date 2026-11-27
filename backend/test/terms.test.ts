import { test } from 'node:test'
import assert from 'node:assert/strict'
import { termsHash, termsId } from '../src/terms.ts'

const base = { amountMinor: 7_800_000_000, currency: 'USDC', payee: 'Test Vendor A', reason: 'Q4 hosting' } as const

test('hash ignores payee case and extra spaces, keeps reason case', () => {
  const same = termsHash({ ...base, payee: '  test   vendor a ' })
  assert.equal(termsHash(base), same)
  assert.notEqual(termsHash(base), termsHash({ ...base, reason: 'q4 hosting' }))
})

test('any change to amount, currency, payee or reason changes the hash', () => {
  const h = termsHash(base)
  assert.notEqual(h, termsHash({ ...base, amountMinor: 9_000_000_000 }))
  assert.notEqual(h, termsHash({ ...base, currency: 'USD' }))
  assert.notEqual(h, termsHash({ ...base, payee: 'Test Vendor B' }))
})

test('terms id is the first 4 hex characters', () => {
  const h = termsHash(base)
  assert.match(h, /^[0-9a-f]{64}$/)
  assert.equal(termsId(h), h.slice(0, 4))
})
