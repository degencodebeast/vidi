import { test } from 'node:test'
import assert from 'node:assert/strict'
import { clock } from '../src/copy.ts'
import { buildLensView, lensPayloadVersion } from '../src/lensView.ts'
import { DecisionStore } from '../src/store.ts'
import { termsHash, type Terms } from '../src/terms.ts'

const CHAT = -100
const T0 = new Date('2026-11-27T14:30:00.000Z')

const VENDOR_A: Terms = { amountMinor: 7_800_000_000, currency: 'USDC', payee: 'Test Vendor A', reason: 'Q4 hosting' }

/** Seconds after T0, so every test keeps a fixed clock. */
const at = (seconds: number): Date => new Date(T0.getTime() + seconds * 1_000)

type CreateOptions = {
  terms?: Terms
  requester?: string
  requesterName?: string
  kind?: 'human' | 'agent'
  now?: Date
}

function create(store: DecisionStore, options: CreateOptions = {}): number {
  const terms = options.terms ?? VENDOR_A
  const requester = options.requester ?? 'Test requester'
  return store.create({
    chatId: CHAT,
    requester,
    ...(options.requesterName === undefined ? {} : { requesterName: options.requesterName }),
    requesterKind: options.kind ?? 'human',
    requestMessageId: 5,
    terms,
    now: options.now ?? T0,
    valid: true,
    actor: requester,
    source: 'telegram',
  }).requestId
}

/** Starts the approve window (S4-03) and returns the live attempt id. */
function approve(store: DecisionStore, requestId: number, terms: Terms = VENDOR_A, now: Date = at(5)): string {
  const attemptId = `attempt-${requestId}-${now.getTime()}`
  store.approve({
    requestId,
    attemptId,
    termsHash: termsHash(terms),
    paired: true,
    approver: true,
    actor: 'Magic',
    source: 'lens',
    now,
  })
  return attemptId
}

/** Fires the live attempt's timer (S4-04), issuing a grant. */
function commit(store: DecisionStore, requestId: number, attemptId: string, now: Date = at(7)): void {
  store.timer({ requestId, attemptId, grantId: `grant-${requestId}`, now })
}

function unpaired(store: DecisionStore): void {
  const view = buildLensView({ store, paired: false, now: T0 })
  assert.equal(view.paired, false)
}

test('§8 paired: an unpaired lens gets only paired false and a version', () => {
  const store = new DecisionStore(':memory:')
  create(store)
  const view = buildLensView({ store, paired: false, now: T0 })
  assert.deepEqual(Object.keys(view).sort(), ['paired', 'version'])
  unpaired(store)
  if (!view.paired) assert.match(view.version, /^[0-9a-f]{16}$/)
  store.close()
})

test('§8 queue_count: counts the pending and approving cards only', () => {
  const store = new DecisionStore(':memory:')
  create(store, { now: at(0) })
  create(store, { now: at(1) })
  const approving = create(store, { now: at(2) })
  approve(store, approving, VENDOR_A, at(2))
  const held = create(store, { now: at(3) })
  store.hold({ requestId: held, approver: true, actor: 'Magic', source: 'lens', now: at(4) })
  const approved = create(store, { now: at(5) })
  const attempt = approve(store, approved, VENDOR_A, at(6))
  commit(store, approved, attempt, at(8))

  const view = buildLensView({ store, paired: true, now: at(9) })
  assert.equal(view.paired, true)
  if (!view.paired) return
  assert.equal(view.queue_count, 3)
  assert.deepEqual(
    view.cards.map((card) => card.id),
    [1, 2, 3],
  )
  assert.deepEqual(
    view.cards.map((card) => card.state),
    ['pending', 'pending', 'approving'],
  )
  store.close()
})

test('§8 cards: pending and approving cards carry the exact terms, oldest first', () => {
  const store = new DecisionStore(':memory:')
  const first = create(store, { now: at(0) })
  const second = create(store, {
    terms: { amountMinor: 2_150_000_000, currency: 'USDC', payee: 'Test Vendor C', reason: 'Conference booth' },
    now: at(10),
  })

  const view = buildLensView({ store, paired: true, now: at(20) })
  assert.equal(view.paired, true)
  if (!view.paired) return
  assert.deepEqual(
    view.cards.map((card) => card.id),
    [first, second],
  )

  const card = view.cards[0]
  assert.ok(card)
  assert.equal(card.kind, 'human')
  assert.equal(card.id, first)
  assert.equal(card.amount_display, '7,800 USDC')
  assert.equal(card.payee, 'Test Vendor A')
  assert.equal(card.reason, 'Q4 hosting')
  assert.equal(card.requester, 'Test requester')
  assert.equal(card.created_at_display, clock(at(0).toISOString()))
  assert.equal(card.state, 'pending')
  assert.equal(card.terms_hash, termsHash(VENDOR_A))
  assert.equal(card.payee_status, 'new')
  assert.equal(card.cap_share_pct, 78)
  assert.equal(card.why_asked, false)
  assert.ok(!('teammate_reply' in card))
  assert.ok(!('voided' in card))
  store.close()
})

test('§8 cards: an agent request carries kind agent', () => {
  const store = new DecisionStore(':memory:')
  const id = create(store, {
    terms: { amountMinor: 10, currency: 'USD', payee: 'Pagelog', reason: 'Raise my cap to USD 0.10?' },
    requester: 'pagelog-stand-in',
    kind: 'agent',
  })
  const view = buildLensView({ store, paired: true, now: T0 })
  assert.equal(view.paired, true)
  if (!view.paired) return
  assert.equal(view.cards[0]?.id, id)
  assert.equal(view.cards[0]?.kind, 'agent')
  assert.equal(view.cards[0]?.requester, 'pagelog-stand-in')
  store.close()
})

test('§8 cards why_asked (L7): the flag follows the store and the teammate reply is optional', () => {
  const store = new DecisionStore(':memory:')
  const id = create(store)
  store.why({ requestId: id, approver: true, actor: 'Magic', source: 'lens', now: at(5) })

  const waiting = buildLensView({ store, paired: true, now: at(6) })
  assert.equal(waiting.paired, true)
  if (!waiting.paired) return
  assert.equal(waiting.cards[0]?.why_asked, true)
  assert.ok(!('teammate_reply' in (waiting.cards[0] ?? {})))

  store.setTeammateReply({ requestId: id, reply: 'New vendor, quote attached' })
  const answered = buildLensView({ store, paired: true, now: at(7) })
  assert.equal(answered.paired, true)
  if (!answered.paired) return
  assert.equal(answered.cards[0]?.why_asked, true)
  assert.equal(answered.cards[0]?.teammate_reply, 'New vendor, quote attached')
  store.close()
})

test('§8 cards voided (L5): an approved request amended in place shows the old, new and delta amount', () => {
  const store = new DecisionStore(':memory:')
  const oldTerms: Terms = { amountMinor: 4_200_000_000, currency: 'USDC', payee: 'Test Vendor D', reason: 'Conference booth' }
  const newTerms: Terms = { ...oldTerms, amountMinor: 4_950_000_000 }
  const id = create(store, { terms: oldTerms, now: at(0) })
  const attempt = approve(store, id, oldTerms, at(5))
  commit(store, id, attempt, at(7))
  store.amend({ requestId: id, terms: newTerms, overCap: false, originalRequester: true, actor: 'Test requester', source: 'telegram', now: at(20) })

  const view = buildLensView({ store, paired: true, now: at(21) })
  assert.equal(view.paired, true)
  if (!view.paired) return
  const card = view.cards[0]
  assert.equal(card?.id, id)
  assert.equal(card?.state, 'pending')
  assert.deepEqual(card?.voided, {
    amount_old_display: '4,200 USDC',
    amount_new_display: '4,950 USDC',
    delta_display: '+750',
  })
  store.close()
})

test('§8 cards voided: a smaller amend shows a negative delta', () => {
  const store = new DecisionStore(':memory:')
  const oldTerms: Terms = { amountMinor: 4_950_000_000, currency: 'USDC', payee: 'Test Vendor D', reason: 'Conference booth' }
  const newTerms: Terms = { ...oldTerms, amountMinor: 4_200_000_000 }
  const id = create(store, { terms: oldTerms })
  const attempt = approve(store, id, oldTerms, at(5))
  commit(store, id, attempt, at(7))
  store.amend({ requestId: id, terms: newTerms, overCap: false, originalRequester: true, actor: 'Test requester', source: 'telegram', now: at(10) })

  const view = buildLensView({ store, paired: true, now: at(11) })
  assert.equal(view.paired, true)
  if (!view.paired) return
  assert.deepEqual(view.cards[0]?.voided, {
    amount_old_display: '4,950 USDC',
    amount_new_display: '4,200 USDC',
    delta_display: '-750',
  })
  store.close()
})

test('§8 cards voided: the void goes back to its place by created_at', () => {
  const store = new DecisionStore(':memory:')
  const oldTerms: Terms = { amountMinor: 4_200_000_000, currency: 'USDC', payee: 'Test Vendor D', reason: 'Conference booth' }
  const voided = create(store, { terms: oldTerms, now: at(20) })
  create(store, { terms: { ...oldTerms, payee: 'Test Vendor E' }, now: at(10) })
  const attempt = approve(store, voided, oldTerms, at(25))
  commit(store, voided, attempt, at(27))
  store.amend({ requestId: voided, terms: { ...oldTerms, amountMinor: 4_950_000_000 }, overCap: false, originalRequester: true, actor: 'Test requester', source: 'telegram', now: at(30) })

  const view = buildLensView({ store, paired: true, now: at(31) })
  assert.equal(view.paired, true)
  if (!view.paired) return
  assert.deepEqual(
    view.cards.map((card) => card.id),
    [2, voided],
  )
  store.close()
})

test('S4-17 a why after a void keeps the voided lens card', () => {
  const store = new DecisionStore(':memory:')
  const oldTerms: Terms = { amountMinor: 4_200_000_000, currency: 'USDC', payee: 'Test Vendor D', reason: 'Conference booth' }
  const id = create(store, { terms: oldTerms })
  const attempt = approve(store, id, oldTerms, at(5))
  commit(store, id, attempt, at(7))
  store.amend({ requestId: id, terms: { ...oldTerms, amountMinor: 4_950_000_000 }, overCap: false, originalRequester: true, actor: 'Test requester', source: 'telegram', now: at(10) })
  store.why({ requestId: id, approver: true, actor: 'Magic', source: 'lens', now: at(11) })

  const view = buildLensView({ store, paired: true, now: at(12) })
  assert.equal(view.paired, true)
  if (!view.paired) return
  assert.equal(view.cards[0]?.why_asked, true)
  assert.equal(view.cards[0]?.voided?.amount_new_display, '4,950 USDC')
  store.close()
})

test('§8 cards voided: the next decision or amend clears the void', () => {
  const store = new DecisionStore(':memory:')
  const oldTerms: Terms = { amountMinor: 4_200_000_000, currency: 'USDC', payee: 'Test Vendor D', reason: 'Conference booth' }
  const id = create(store, { terms: oldTerms })
  const attempt = approve(store, id, oldTerms, at(5))
  commit(store, id, attempt, at(7))
  const amended: Terms = { ...oldTerms, amountMinor: 4_950_000_000 }
  store.amend({ requestId: id, terms: amended, overCap: false, originalRequester: true, actor: 'Test requester', source: 'telegram', now: at(10) })

  const afterAmend = buildLensView({ store, paired: true, now: at(11) })
  assert.equal(afterAmend.paired, true)
  if (!afterAmend.paired) return
  assert.ok(afterAmend.cards[0]?.voided)

  approve(store, id, amended, at(12))
  const afterDecision = buildLensView({ store, paired: true, now: at(12) })
  assert.equal(afterDecision.paired, true)
  if (!afterDecision.paired) return
  assert.equal(afterDecision.cards[0]?.state, 'approving')
  assert.equal(afterDecision.cards[0]?.voided, undefined)

  // A second amend after the void also clears it.
  const other = new DecisionStore(':memory:')
  const otherId = create(other, { terms: oldTerms })
  const otherAttempt = approve(other, otherId, oldTerms, at(5))
  commit(other, otherId, otherAttempt, at(7))
  other.amend({ requestId: otherId, terms: amended, overCap: false, originalRequester: true, actor: 'Test requester', source: 'telegram', now: at(10) })
  other.amend({
    requestId: otherId,
    terms: { ...oldTerms, amountMinor: 5_100_000_000 },
    overCap: false,
    originalRequester: true,
    actor: 'Test requester',
    source: 'telegram',
    now: at(13),
  })
  const afterSecondAmend = buildLensView({ store: other, paired: true, now: at(14) })
  assert.equal(afterSecondAmend.paired, true)
  if (!afterSecondAmend.paired) return
  assert.equal(afterSecondAmend.cards[0]?.voided, undefined)
  store.close()
  other.close()
})

test('§10 badges in the card: payee_status, last amount and cap share come from SQLite history', () => {
  const store = new DecisionStore(':memory:')
  const historyTerms: Terms = { amountMinor: 2_400_000_000, currency: 'USDC', payee: 'Test Vendor A', reason: 'Pilot' }
  const history = create(store, { terms: historyTerms, now: at(0) })
  const historyAttempt = approve(store, history, historyTerms, at(1))
  commit(store, history, historyAttempt, at(2))
  create(store, { now: at(10) })

  const view = buildLensView({ store, paired: true, now: at(11) })
  assert.equal(view.paired, true)
  if (!view.paired) return
  const card = view.cards[0]
  assert.equal(card?.payee_status, 'known')
  assert.equal(card?.payee_last_amount_display, '2,400 USDC')
  assert.equal(card?.cap_share_pct, 78)
  store.close()
})

test('§8 window: null even while the reducer holds an approving request (TC29 cut the window)', () => {
  const store = new DecisionStore(':memory:')
  const id = create(store)
  approve(store, id, VENDOR_A, at(5))
  for (const now of [at(5), at(6), at(7)]) {
    const view = buildLensView({ store, paired: true, now })
    assert.equal(view.paired, true)
    if (!view.paired) return
    assert.equal(view.cards[0]?.state, 'approving')
    assert.equal(view.window, null)
  }
  store.close()
})

test('§8 heard (L2/L8): the voice slot is carried with its text, delay, action and expiry', () => {
  const store = new DecisionStore(':memory:')
  create(store)
  store.setHeard({ heard: { text: 'hold', delay_ms: 420, action: 'hold' }, now: at(5) })
  const view = buildLensView({ store, paired: true, now: at(6) })
  assert.equal(view.paired, true)
  if (!view.paired) return
  assert.deepEqual(view.heard, { text: 'hold', delay_ms: 420, action: 'hold', expires_at: at(8).toISOString() })
  store.close()
})

test('§8 heard and last_event: with no voice command and no lens decision both slots are null', () => {
  const store = new DecisionStore(':memory:')
  create(store)
  const view = buildLensView({ store, paired: true, now: T0 })
  assert.equal(view.paired, true)
  if (!view.paired) return
  assert.equal(view.heard, null)
  assert.equal(view.last_event, null)
  store.close()
})

test('§8 last_decision: the latest approval fills the L0 line and is null with no history', () => {
  const store = new DecisionStore(':memory:')
  const empty = buildLensView({ store, paired: true, now: T0 })
  assert.equal(empty.paired, true)
  if (!empty.paired) return
  assert.equal(empty.last_decision, null)

  const id = create(store)
  const attempt = approve(store, id, VENDOR_A, at(5))
  commit(store, id, attempt, at(7))
  const approved = buildLensView({ store, paired: true, now: at(8) })
  assert.equal(approved.paired, true)
  if (!approved.paired) return
  assert.deepEqual(approved.last_decision, {
    request_id: id,
    state: 'approved',
    decided_at_display: clock(at(7).toISOString()),
  })

  const grant = store.grants(id)[0]
  assert.ok(grant)
  store.consume({
    requestId: id,
    grantId: grant.grant_id,
    termsHash: termsHash(VENDOR_A),
    receiptRef: 'r-0012',
    now: at(9),
    actor: 'stand-in runner',
    source: 'consume',
  })
  const consumed = buildLensView({ store, paired: true, now: at(10) })
  assert.equal(consumed.paired, true)
  if (!consumed.paired) return
  assert.deepEqual(consumed.last_decision, {
    request_id: id,
    state: 'consumed',
    decided_at_display: clock(at(9).toISOString()),
  })
  store.close()
})

test('§8 last_decision: a hold after approval reports the hold time and state', () => {
  const store = new DecisionStore(':memory:')
  const id = create(store)
  const attempt = approve(store, id, VENDOR_A, at(5))
  commit(store, id, attempt, at(7))
  store.hold({ requestId: id, approver: true, actor: 'Magic', source: 'lens', now: at(8) })

  const view = buildLensView({ store, paired: true, now: at(9) })
  assert.equal(view.paired, true)
  if (!view.paired) return
  assert.deepEqual(view.last_decision, {
    request_id: id,
    state: 'held',
    decided_at_display: clock(at(8).toISOString()),
  })
  store.close()
})

test('§8 voided clears at the next decision', () => {
  const store = new DecisionStore(':memory:')
  const oldTerms: Terms = { amountMinor: 4_200_000_000, currency: 'USDC', payee: 'Test Vendor D', reason: 'Conference booth' }
  const newTerms: Terms = { ...oldTerms, amountMinor: 4_950_000_000 }
  const id = create(store, { terms: oldTerms })
  const first = approve(store, id, oldTerms, at(5))
  commit(store, id, first, at(7))
  store.amend({ requestId: id, terms: newTerms, overCap: false, originalRequester: true, actor: 'Test requester', source: 'telegram', now: at(10) })

  const amended = buildLensView({ store, paired: true, now: at(11) })
  assert.equal(amended.paired, true)
  if (!amended.paired) return
  assert.ok(amended.cards[0]?.voided, 'voided shown right after the voiding amend')

  approve(store, id, newTerms, at(20))
  store.cancel({ requestId: id, termsHash: termsHash(newTerms), paired: true, approver: true, actor: 'Magic', source: 'lens', now: at(21) })

  const after = buildLensView({ store, paired: true, now: at(22) })
  assert.equal(after.paired, true)
  if (!after.paired) return
  assert.equal(after.cards[0]?.state, 'pending')
  assert.equal(after.cards[0]?.voided, undefined)
  store.close()
})

test('§8 why_asked clears at the next decision', () => {
  const store = new DecisionStore(':memory:')
  const id = create(store)
  store.why({ requestId: id, approver: true, actor: 'Magic', source: 'lens', now: at(2) })

  const asked = buildLensView({ store, paired: true, now: at(3) })
  assert.equal(asked.paired, true)
  if (!asked.paired) return
  assert.equal(asked.cards[0]?.why_asked, true)

  approve(store, id, VENDOR_A, at(5))
  store.cancel({ requestId: id, termsHash: termsHash(VENDOR_A), paired: true, approver: true, actor: 'Magic', source: 'lens', now: at(6) })

  const after = buildLensView({ store, paired: true, now: at(7) })
  assert.equal(after.paired, true)
  if (!after.paired) return
  assert.equal(after.cards[0]?.state, 'pending')
  assert.equal(after.cards[0]?.why_asked, false)
  store.close()
})

test('§8 why_asked clears on a hold', () => {
  const store = new DecisionStore(':memory:')
  const id = create(store)
  store.why({ requestId: id, approver: true, actor: 'Magic', source: 'lens', now: at(2) })
  store.setTeammateReply({ requestId: id, reply: 'Renewal is due Friday' })
  assert.equal(store.get(id)?.whyAsked, true)

  store.hold({ requestId: id, approver: true, actor: 'Magic', source: 'lens', now: at(3) })

  assert.equal(store.get(id)?.state, 'held')
  assert.equal(store.get(id)?.whyAsked, false)
  assert.equal(store.get(id)?.teammateReply, null)
  store.setTeammateReply({ requestId: id, reply: 'late reply' })
  assert.equal(store.get(id)?.teammateReply, null)
  store.close()
})

test('§8 why_asked clears on an amend', () => {
  const store = new DecisionStore(':memory:')
  const id = create(store)
  store.why({ requestId: id, approver: true, actor: 'Magic', source: 'lens', now: at(2) })
  store.setTeammateReply({ requestId: id, reply: 'Renewal is due Friday' })
  assert.equal(store.get(id)?.whyAsked, true)

  store.amend({
    requestId: id,
    terms: { ...VENDOR_A, amountMinor: 8_100_000_000 },
    overCap: false,
    originalRequester: true,
    actor: 'Test requester',
    source: 'telegram',
    now: at(3),
  })

  const view = buildLensView({ store, paired: true, now: at(4) })
  assert.equal(view.paired, true)
  if (!view.paired) return
  assert.equal(view.cards[0]?.why_asked, false)
  assert.equal(view.cards[0]?.teammate_reply, undefined)
  store.setTeammateReply({ requestId: id, reply: 'late reply' })
  assert.equal(store.get(id)?.teammateReply, null)
  store.close()
})

test('§8 why_asked survives a cancel in the approve window', () => {
  const store = new DecisionStore(':memory:')
  const id = create(store)
  approve(store, id, VENDOR_A, at(5))
  store.why({ requestId: id, approver: true, actor: 'Magic', source: 'lens', now: at(6) })
  store.setTeammateReply({ requestId: id, reply: 'Renewal is due Friday' })

  const during = buildLensView({ store, paired: true, now: at(6) })
  assert.equal(during.paired, true)
  if (!during.paired) return
  assert.equal(during.cards[0]?.state, 'approving')
  assert.equal(during.cards[0]?.why_asked, true)
  assert.equal(during.cards[0]?.teammate_reply, 'Renewal is due Friday')

  store.cancel({
    requestId: id,
    termsHash: termsHash(VENDOR_A),
    paired: true,
    approver: true,
    actor: 'Magic',
    source: 'lens',
    now: at(6.5),
  })

  const after = buildLensView({ store, paired: true, now: at(7) })
  assert.equal(after.paired, true)
  if (!after.paired) return
  assert.equal(after.cards[0]?.state, 'pending')
  assert.equal(after.cards[0]?.why_asked, true)
  assert.equal(after.cards[0]?.teammate_reply, 'Renewal is due Friday')
  store.close()
})

test('§8 a reply after why_asked cleared is not shown', () => {
  const store = new DecisionStore(':memory:')
  const id = create(store)
  store.why({ requestId: id, approver: true, actor: 'Magic', source: 'lens', now: at(2) })
  approve(store, id, VENDOR_A, at(5))
  store.setTeammateReply({ requestId: id, reply: 'late reply' })

  const view = buildLensView({ store, paired: true, now: at(6) })
  assert.equal(view.paired, true)
  if (!view.paired) return
  assert.equal(view.cards[0]?.state, 'approving')
  assert.equal(view.cards[0]?.why_asked, false)
  assert.ok(!('teammate_reply' in (view.cards[0] ?? {})))
  assert.equal(store.get(id)?.teammateReply, null)
  store.close()
})

test('§8 last_decision shows a hold from pending', () => {
  const store = new DecisionStore(':memory:')
  const id = create(store)
  store.hold({ requestId: id, approver: true, actor: 'Magic', source: 'lens', now: at(5) })

  const view = buildLensView({ store, paired: true, now: at(6) })
  assert.equal(view.paired, true)
  if (!view.paired) return
  assert.deepEqual(view.last_decision, {
    request_id: id,
    state: 'held',
    decided_at_display: clock(at(5).toISOString()),
  })
  store.close()
})

test('§8 server_time: the payload echoes the backend clock', () => {
  const store = new DecisionStore(':memory:')
  create(store)
  const view = buildLensView({ store, paired: true, now: at(42) })
  assert.equal(view.paired, true)
  if (!view.paired) return
  assert.equal(view.server_time, at(42).toISOString())
  store.close()
})

test('§8 version: the clock alone does not change it, but a shown change does', () => {
  const store = new DecisionStore(':memory:')
  create(store)
  const early = buildLensView({ store, paired: true, now: T0 })
  const later = buildLensView({ store, paired: true, now: at(60) })
  assert.equal(early.paired, true)
  assert.equal(later.paired, true)
  if (!early.paired || !later.paired) return
  assert.notEqual(early.server_time, later.server_time)
  assert.equal(early.version, later.version)
  assert.equal(lensPayloadVersion(early), early.version)

  create(store, { terms: { ...VENDOR_A, payee: 'Test Vendor B' }, now: at(61) })
  const changed = buildLensView({ store, paired: true, now: at(62) })
  assert.equal(changed.paired, true)
  if (!changed.paired) return
  assert.notEqual(changed.version, early.version)
  store.close()
})

test('§8 version: the unpaired version ignores the clock too', () => {
  const store = new DecisionStore(':memory:')
  const early = buildLensView({ store, paired: false, now: T0 })
  const later = buildLensView({ store, paired: false, now: at(60) })
  assert.equal(early.paired, false)
  assert.equal(later.paired, false)
  assert.equal(early.version, later.version)
  assert.equal(lensPayloadVersion(early), early.version)
  store.close()
})

function fromLine(store: DecisionStore, id: number): string {
  const view = buildLensView({ store, paired: true, now: at(1) })
  if (!view.paired) assert.fail('expected a paired view')
  const card = view.cards.find((c) => c.id === id)
  assert.ok(card)
  return card.requester
}

test('§10 the lens From: line shows the Telegram display name', () => {
  const store = new DecisionStore(':memory:')
  const id = create(store, { requester: '5551234567', requesterName: 'Test requester' })
  assert.equal(fromLine(store, id), 'Test requester')
  store.close()
})

test('§10 a requester with no name shows someone, never the user id', () => {
  const store = new DecisionStore(':memory:')
  const id = create(store, { requester: '5551234567' })
  assert.equal(fromLine(store, id), 'someone')
  const blank = create(store, { requester: '5551234568', requesterName: '   ', terms: { ...VENDOR_A, payee: 'Test Vendor B' } })
  assert.equal(fromLine(store, blank), 'someone')
  store.close()
})

test('§10 an all-digit name shows someone', () => {
  const store = new DecisionStore(':memory:')
  const id = create(store, { requester: '5551234567', requesterName: '9988776655' })
  assert.equal(fromLine(store, id), 'someone')
  store.close()
})

test('§10 an agent request shows the agent name', () => {
  const store = new DecisionStore(':memory:')
  const id = create(store, { requester: 'agent-7', requesterName: 'Test agent', kind: 'agent' })
  assert.equal(fromLine(store, id), 'Test agent')
  const bare = create(store, { requester: 'Test agent two', kind: 'agent', terms: { ...VENDOR_A, payee: 'Test Vendor B' } })
  assert.equal(fromLine(store, bare), 'Test agent two')
  store.close()
})

test('§10 an agent with an all-digit name shows its name', () => {
  const store = new DecisionStore(':memory:')
  const id = create(store, { requester: 'agent-7', requesterName: '007', kind: 'agent' })
  assert.equal(fromLine(store, id), '007')
  store.close()
})

test('lens share uses the demo cap: 12 USDC at a cap of 50 shows 24% of cap', () => {
  const store = new DecisionStore(':memory:', { capMinor: { USDC: 50_000_000, USD: 100 } })
  create(store, { terms: { ...VENDOR_A, amountMinor: 12_000_000 } })
  const view = buildLensView({ store, paired: true, now: at(1) })
  assert.equal(view.paired, true)
  if (!view.paired) return
  assert.equal(view.cards[0]?.cap_share_pct, 24)
  const frozen = new DecisionStore(':memory:')
  create(frozen, { terms: { ...VENDOR_A, amountMinor: 12_000_000 } })
  const frozenView = buildLensView({ store: frozen, paired: true, now: at(1) })
  assert.equal(frozenView.paired && frozenView.cards[0]?.cap_share_pct, 0)
})
