import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DecisionStore } from '../src/store.ts'
import { termsHash, type Terms } from '../src/terms.ts'

// §8 approve_failed: the lens says "not approved" only when the approve really left the request
// pending with no live grant. Made-up test data only.

const GROUP = -100
const APPROVER = '11'
const TEAMMATE = '22'
const T0 = new Date('2026-11-28T10:00:00.000Z')
const T1 = new Date('2026-11-28T10:00:01.000Z')
const T2 = new Date('2026-11-28T10:00:02.000Z')
const TERMS: Terms = { amountMinor: 7_800_000_000, currency: 'USDC', payee: 'Test Vendor A', reason: 'Q4 hosting' }
const HASH = termsHash(TERMS)

test('failed duplicate approve does not show not approved while a grant is live', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aoh-approve-failed-'))
  const dbPath = join(dir, 'gate.db')
  const store = new DecisionStore(dbPath, { refusalsPath: join(dir, 'refusals.log') })
  const side = new DatabaseSync(dbPath)
  try {
    const id = store.create({
      chatId: GROUP,
      requester: TEAMMATE,
      requesterKind: 'human',
      requestMessageId: 5,
      terms: TERMS,
      now: T0,
      valid: true,
      actor: TEAMMATE,
      source: 'telegram',
    }).requestId
    const approve = (now: Date) => store.lensDecision({ requestId: id, action: 'approve', termsHash: HASH, approver: true, actor: APPROVER, now })
    assert.equal(approve(T1).state, 'approved')

    // The second approve is refused ALREADY_DECIDED, and the refusal row write fails.
    side.exec("CREATE TRIGGER fail_refusal BEFORE INSERT ON refusals BEGIN SELECT RAISE(ABORT, 'test store error'); END")
    assert.throws(() => approve(T2), /test store error/)
    side.exec('DROP TRIGGER fail_refusal')

    // The first approve's grant is live, so the lens must not say "not approved".
    assert.equal(store.checkGrant({ requestId: id, termsHash: HASH }).status, 200)
    assert.notEqual(store.lensSignals(T2).lastEvent?.kind, 'approve_failed')
  } finally {
    side.close()
    store.close()
  }
})
