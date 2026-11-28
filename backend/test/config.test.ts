import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig } from '../src/config.ts'
import { DecisionStore } from '../src/store.ts'
import { termsHash } from '../src/terms.ts'

const BASE = {
  TELEGRAM_BOT_TOKEN: 'test-token',
  TELEGRAM_BOT_USERNAME: 'aoh_test_team_bot',
  TELEGRAM_GROUP_CHAT_ID: '-100',
  TELEGRAM_APPROVER_USER_ID: '11',
  TELEGRAM_TEST_TEAMMATE_USER_ID: '22',
}

const withCap = (value: string) => loadConfig({ ...BASE, AOH_CAP_USDC: value })

test('config demo cap lowers the USDC cap', () => {
  assert.equal(loadConfig(BASE).capMinor.USDC, 10_000_000_000, 'the default is unchanged')
  const lowered = withCap('50')
  assert.equal(lowered.capMinor.USDC, 50_000_000)
  assert.equal(lowered.capMinor.USD, 100, 'the USD cap does not change')
  assert.equal(withCap('10000').capMinor.USDC, 10_000_000_000, 'exactly the frozen cap is accepted')
  assert.equal(withCap('0.000001').capMinor.USDC, 1)
  assert.equal(withCap('50.5').capMinor.USDC, 50_500_000)
})

test('config demo cap above the frozen cap refuses to start', () => {
  for (const value of ['10000.000001', '10001', '99999999999999999999']) {
    assert.throws(() => withCap(value), /setting AOH_CAP_USDC/, value)
  }
})

test('config demo cap zero negative or malformed refuses to start', () => {
  const bad = ['0', '0.0', '0.000000', '-5', '+5', 'abc', '', '1e3', '1E3', '0x10', '0x0', '5.', '.5', '1.0000001', 'NaN', 'Infinity', '5 0']
  for (const value of bad) {
    assert.throws(() => withCap(value), /^Error: setting AOH_CAP_USDC/, JSON.stringify(value))
  }
})

test('config demo cap uses the request amount parser', () => {
  // The same minor-unit result as a request amount of the same text, with integer math only.
  assert.equal(withCap('7800').capMinor.USDC, 7_800_000_000)
  assert.equal(withCap('12.345678').capMinor.USDC, 12_345_678)
  assert.equal(withCap('0.1').capMinor.USDC, 100_000, 'no float drift')
  // Same text rules as a request amount: surrounding spaces and thousands commas are accepted.
  assert.equal(withCap(' 50 ').capMinor.USDC, 50_000_000)
  assert.equal(withCap('1,000').capMinor.USDC, 1_000_000_000)
  assert.equal(withCap('9999.999999').capMinor.USDC, 9_999_999_999)
})

test('restart with a lower cap keeps pending and approved requests above it unchanged', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aoh-cap-'))
  const path = join(dir, 'db.sqlite')
  const at = new Date('2026-11-28T10:00:00.000Z')
  const make = (store: DecisionStore, payee: string, chatId: number) =>
    store.create({
      chatId,
      requester: 'Test requester',
      requesterKind: 'human',
      terms: { amountMinor: 7_800_000_000, currency: 'USDC', payee, reason: 'Q4 hosting' },
      now: at,
      valid: true,
      actor: 'Test requester',
      source: 'telegram',
    }).requestId
  const first = new DecisionStore(path)
  const pendingId = make(first, 'Vendor P', -100)
  const approvedId = make(first, 'Vendor A', -200)
  first.lensDecision({
    requestId: approvedId,
    action: 'approve',
    termsHash: termsHash({ amountMinor: 7_800_000_000, currency: 'USDC', payee: 'Vendor A', reason: 'Q4 hosting' }),
    approver: true,
    actorName: 'Test approver',
    grantId: 'grant-1',
    actor: 'Test approver',
    now: at,
  })
  const states = [first.get(pendingId)?.state, first.get(approvedId)?.state]
  assert.deepEqual(states, ['pending', 'approved'])
  first.close()

  const lowered = withCap('50')
  assert.equal(lowered.capMinor.USDC, 50_000_000)
  const second = new DecisionStore(path)
  assert.equal(second.get(pendingId)?.state, 'pending')
  assert.equal(second.get(pendingId)?.amountMinor, 7_800_000_000)
  assert.equal(second.get(approvedId)?.state, 'approved')
  assert.equal(second.get(approvedId)?.amountMinor, 7_800_000_000)
  second.close()
  rmSync(dir, { recursive: true, force: true })
})
