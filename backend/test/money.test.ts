import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseAmount, formatAmount } from '../src/money.ts'

test('parses whole, grouped and decimal amounts into minor units', () => {
  assert.deepEqual(parseAmount({ text: '7800', currency: 'USDC' }), { ok: true, minor: 7_800_000_000 })
  assert.deepEqual(parseAmount({ text: '7,800', currency: 'USDC' }), { ok: true, minor: 7_800_000_000 })
  assert.deepEqual(parseAmount({ text: '7800.50', currency: 'USD' }), { ok: true, minor: 780_050 })
  assert.deepEqual(parseAmount({ text: '0.08', currency: 'USD' }), { ok: true, minor: 8 })
})

test('refuses more decimals than the currency scale, and malformed groups', () => {
  assert.equal(parseAmount({ text: '0.001', currency: 'USD' }).ok, false)
  assert.equal(parseAmount({ text: '78,00', currency: 'USDC' }).ok, false)
  assert.equal(parseAmount({ text: '-5', currency: 'USD' }).ok, false)
  assert.equal(parseAmount({ text: '0', currency: 'USD' }).ok, false)
})

test('formats minor units with separators and trims trailing zero decimals', () => {
  assert.equal(formatAmount({ minor: 7_800_000_000, currency: 'USDC' }), '7,800 USDC')
  assert.equal(formatAmount({ minor: 780_050, currency: 'USD' }), 'USD 7,800.50')
  assert.equal(formatAmount({ minor: 8, currency: 'USD' }), 'USD 0.08')
})
