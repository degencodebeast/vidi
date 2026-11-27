import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseRequestCommand } from '../src/requestCommand.ts'

test('parses the documented /request form', () => {
  const r = parseRequestCommand({ text: '/request 7,800 USDC to Test Vendor A: Q4 hosting', botUsername: 'aoh_test_team_bot' })
  assert.deepEqual(r, { kind: 'terms', terms: { amountMinor: 7_800_000_000, currency: 'USDC', payee: 'Test Vendor A', reason: 'Q4 hosting' } })
})

test('accepts the @bot suffix and lower-case currency', () => {
  const r = parseRequestCommand({ text: '/request@aoh_test_team_bot 0.08 usd to Apify: page check', botUsername: 'aoh_test_team_bot' })
  assert.equal(r.kind, 'terms')
})

test('ignores other commands and commands for other bots', () => {
  assert.deepEqual(parseRequestCommand({ text: 'hello', botUsername: 'aoh_test_team_bot' }), { kind: 'not_a_request' })
  assert.deepEqual(parseRequestCommand({ text: '/request@other_bot 1 USD to X: y', botUsername: 'aoh_test_team_bot' }), { kind: 'not_a_request' })
})

test('reports a bad format for a malformed request', () => {
  assert.equal(parseRequestCommand({ text: '/request 7800 EUR to X: y', botUsername: 'aoh_test_team_bot' }).kind, 'bad_format')
  assert.equal(parseRequestCommand({ text: '/request 7800 USDC Test Vendor A', botUsername: 'aoh_test_team_bot' }).kind, 'bad_format')
})

test('§7: an empty payee containing a colon in the reason is bad format, but a valid payee keeps a reason colon', () => {
  assert.deepEqual(parseRequestCommand({ text: '/request 100 USDC to  : Q4: hosting', botUsername: 'aoh_test_team_bot' }), { kind: 'bad_format' })
  assert.deepEqual(parseRequestCommand({ text: '/request 100 USDC to : 14:30 invoice', botUsername: 'aoh_test_team_bot' }), { kind: 'bad_format' })
  assert.deepEqual(parseRequestCommand({ text: '/request 100 USDC to Vendor A: 14:30 invoice', botUsername: 'aoh_test_team_bot' }), {
    kind: 'terms',
    terms: { amountMinor: 100_000_000, currency: 'USDC', payee: 'Vendor A', reason: '14:30 invoice' },
  })
})
