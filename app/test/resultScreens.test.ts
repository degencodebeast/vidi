import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildLensView } from '../../backend/src/lensView.ts'
import { DecisionStore } from '../../backend/src/store.ts'
import { termsHash, type Terms } from '../../backend/src/terms.ts'
import { lensViewFrom, type LensState } from '../src/lensCopy.ts'
import { screenFor, shownCard, type Screen } from '../src/screens.ts'

const HASH = 'a'.repeat(64)

function card(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: 'human', id: 13, amount_display: '2,150 USDC', payee: 'Test Vendor C', reason: 'Booth rental', requester: 'Test requester',
    created_at_display: '14:31', state: 'pending', terms_hash: HASH, payee_status: 'known', payee_last_amount_display: '2,400', cap_share_pct: 22,
    why_asked: false, ...over,
  }
}

/** A §8 body as the backend sends it. */
function body(cards: unknown[], over: Record<string, unknown> = {}): unknown {
  return {
    paired: true, queue_count: cards.length, cards, window: null, heard: null, last_event: null, last_decision: null,
    server_time: 't', version: 'v1', ...over,
  }
}

function stateOf(raw: unknown): LensState {
  const answer = lensViewFrom(raw)
  assert.notEqual(answer, null)
  return answer as LensState
}

const lines = (text: string) => text.split('\n')
const everyText = (s: Screen) => [s.banner.text, s.body.text, s.status.text, s.help.text].join('\n')

const VOIDED = { amount_old_display: '4,200 USDC', amount_new_display: '4,950 USDC', delta_display: '+750' }
const voidedCard = () => card({ id: 14, amount_display: '4,950 USDC', payee: 'Test Vendor D', reason: 'Conference booth', voided: VOIDED })

test('L2 heard: the command and its measured delay sit on the status line of the card screen', () => {
  const heard = { text: 'approve', delay_ms: 420, action: 'approve', expires_at: 't' }
  const s = screenFor(stateOf(body([card()], { heard })), 0)
  assert.equal(s.status.text, 'Heard: approve (420 ms)')
  assert.equal(s.status.color, 2)
  assert.match(s.body.text, /2,150 USDC/)
  const hold = screenFor(stateOf(body([card()], { heard: { ...heard, text: 'hold', delay_ms: 388, action: 'hold' } })), 0)
  assert.equal(hold.status.text, 'Heard: hold (388 ms)')
})

test('L2 heard: it shows under a result screen too', () => {
  const heard = { text: 'hold', delay_ms: 510, action: 'hold', expires_at: 't' }
  const held = { kind: 'held', request_id: 13, amount_display: '2,150 USDC', payee: 'Test Vendor C', decided_at_display: '14:33' }
  const s = screenFor(stateOf(body([], { heard, last_event: held })), 0)
  assert.equal(s.banner.text, 'HELD 14:33')
  assert.equal(s.status.text, 'Heard: hold (510 ms)')
})

test('L3 approved: banner with the time, the terms, and the queue left', () => {
  const approved = { kind: 'approved', request_id: 12, amount_display: '7,800 USDC', payee: 'Test Vendor A', decided_at_display: '14:32', queue_count: 2 }
  const s = screenFor(stateOf(body([card()], { last_event: approved })), 0)
  assert.equal(s.banner.text, 'APPROVED 14:32')
  assert.equal(s.banner.color, 4)
  assert.deepEqual(lines(s.body.text), ['7,800 USDC to Test Vendor A', 'Posted in the thread. 2 pending.'])
  assert.equal(s.body.color, 3)
  assert.equal(s.help.text, '')
  assert.doesNotMatch(s.body.text, /#13/)
})

test('L4 held: banner with the time, the terms, and the thread line', () => {
  const held = { kind: 'held', request_id: 13, amount_display: '2,150 USDC', payee: 'Test Vendor C', decided_at_display: '14:33' }
  const s = screenFor(stateOf(body([], { last_event: held })), 0)
  assert.equal(s.banner.text, 'HELD 14:33')
  assert.equal(s.banner.color, 3)
  assert.deepEqual(lines(s.body.text), ['2,150 USDC to Test Vendor C', 'Posted in the thread.'])
  assert.equal(s.body.color, 3)
})

test('L4a held before spend: the request, the withdrawal and the spender line', () => {
  const held = { kind: 'held_before_spend', request_id: 12, amount_display: '7,800 USDC', payee: 'Test Vendor A', decided_at_display: '14:34' }
  const s = screenFor(stateOf(body([], { last_event: held })), 0)
  assert.equal(s.banner.text, 'HELD BEFORE SPEND 14:34')
  assert.equal(s.banner.color, 4)
  assert.deepEqual(lines(s.body.text), ['#12 7,800 USDC to Test Vendor A', 'The approval is withdrawn.', 'The spender gets no grant.'])
  assert.equal(s.body.color, 3)
})

test('L5 void: the old and new amount, the delta, the payee and reason, the void line', () => {
  const s = screenFor(stateOf(body([voidedCard()])), 0)
  assert.equal(s.banner.text, '! APPROVAL VOID !')
  assert.deepEqual(lines(s.body.text), ['4,200 -> 4,950 USDC  (+750)', 'Test Vendor D | Conference booth', 'Old approval is void. Decide again.'])
  assert.equal(s.help.text, 'tap approve . say "hold"')
  assert.doesNotMatch(everyText(s), /#14|terms/i)
})

test('L5 void: a different currency keeps both amounts whole, and a missing delta is left out', () => {
  const mixed = card({ voided: { amount_old_display: '4,200 USDC', amount_new_display: '4,950 USD', delta_display: '' } })
  assert.equal(lines(screenFor(stateOf(body([mixed])), 0).body.text)[0], '4,200 USDC -> 4,950 USD')
  const negative = card({ voided: { amount_old_display: '4,950 USDC', amount_new_display: '4,200 USDC', delta_display: '-750' } })
  assert.equal(lines(screenFor(stateOf(body([negative])), 0).body.text)[0], '4,950 -> 4,200 USDC  (-750)')
})

test('L5 brightness: banner 4, body 3, help 1, status below 4, nothing else at 4', () => {
  for (const heard of [null, { text: 'hold', delay_ms: 400, action: 'hold', expires_at: 't' }]) {
    const s = screenFor(stateOf(body([voidedCard()], { heard })), 0)
    assert.equal(s.banner.color, 4)
    assert.equal(s.body.color, 3)
    assert.equal(s.help.color, 1)
    assert.ok(s.status.color < 4)
    assert.deepEqual((['body', 'status', 'help'] as const).filter(key => s[key].color === 4), [])
  }
})

test('L5 void wins over L7 on a card that has both', () => {
  const both = voidedCard()
  both.why_asked = true
  assert.equal(screenFor(stateOf(body([both])), 0).banner.text, '! APPROVAL VOID !')
})

test('L7 why: the teammate reply, with the request number', () => {
  const asked = card({ why_asked: true, teammate_reply: 'New vendor, quote attached' })
  const s = screenFor(stateOf(body([asked])), 0)
  assert.equal(s.banner.text, '#13 Why? asked in the thread.')
  assert.equal(s.banner.color, 3)
  assert.equal(s.body.text, 'Reply: "New vendor, quote attached"')
  assert.equal(s.body.color, 4)
  assert.equal(s.help.text, 'tap approve . say "hold"')
  assert.equal(s.help.color, 1)
})

test('L7 why: before a reply the body names who it waits for', () => {
  const s = screenFor(stateOf(body([card({ why_asked: true })])), 0)
  assert.equal(s.body.text, 'Waiting for Test requester.')
  assert.equal(s.banner.text, '#13 Why? asked in the thread.')
})

test('L7 why: only the card at the lens index turns into L7', () => {
  const state = stateOf(body([card({ id: 12 }), card({ why_asked: true })]))
  assert.match(screenFor(state, 0).banner.text, /KNOWN PAYEE/)
  assert.match(screenFor(state, 1).banner.text, /^#13 Why\?/)
})

test('approve_failed: one line naming the request, and the help line to try again', () => {
  const s = screenFor(stateOf(body([card()], { last_event: { kind: 'approve_failed', request_id: 13 } })), 0)
  assert.equal(s.body.text, '#13 not approved. Try again.')
  assert.equal(s.body.color, 4)
  assert.equal(s.banner.text, '')
  assert.equal(s.help.text, 'tap approve . say "hold"')
  assert.equal(s.help.color, 1)
})

test('§8 screen choice: a last_event beats the card view, and the card returns when it clears', () => {
  const held = { kind: 'held', request_id: 13, amount_display: '2,150 USDC', payee: 'Test Vendor C', decided_at_display: '14:33' }
  assert.equal(screenFor(stateOf(body([card({ id: 14 })], { last_event: held })), 0).banner.text, 'HELD 14:33')
  assert.match(screenFor(stateOf(body([card({ id: 14 })], { last_event: null })), 0).banner.text, /KNOWN PAYEE/)
})

test('§8 last_event: a malformed result screen is a bad answer; kinds this screen set does not draw are ignored', () => {
  assert.equal(lensViewFrom(body([], { last_event: { kind: 'approved', request_id: 1 } })), null)
  assert.equal(lensViewFrom(body([], { last_event: { kind: 'held', request_id: '1', amount_display: 'x', payee: 'y', decided_at_display: 'z' } })), null)
  assert.equal(lensViewFrom(body([], { heard: { text: 'x' } })), null)
  assert.equal(lensViewFrom(body([card({ voided: { amount_old_display: '1' } })])), null)
  const refused = { kind: 'refused', request_id: 1, code: 'BAD_SIGNATURE', copy_key: 'bad_signature', fields: {} }
  assert.equal(screenFor(stateOf(body([], { last_event: refused })), 0).body.text, '0 pending.')
  assert.equal(lensViewFrom(body([], { last_event: { kind: 'refused', code: 'OVER_CAP', copy_key: 'over_cap', fields: 'x' } })), null)
  assert.equal(lensViewFrom(body([], { last_event: { kind: 'refused', code: 7, copy_key: 'x', fields: {} } })), null)
})

const refusedEvent = (code: string, fields: Record<string, string> = {}, request_id: number | undefined = 12) =>
  ({ kind: 'refused', ...(request_id === undefined ? {} : { request_id }), code, copy_key: code.toLowerCase(), fields })
const refusedScreen = (code: string, fields: Record<string, string> = {}, cards: unknown[] = []) =>
  screenFor(stateOf(body(cards, { last_event: refusedEvent(code, fields) })), 0)

test('L6 OVER_CAP: the amount against the cap', () => {
  const s = refusedScreen('OVER_CAP', { amount_display: '24,000 USDC', cap_display: '10,000 USDC' })
  assert.deepEqual([s.banner.text, s.banner.color, s.body.text, s.body.color], ['REFUSED: over cap.', 4, '24,000 USDC > cap 10,000 USDC.', 3])
  assert.equal(s.help.text, '')
  assert.equal(refusedScreen('OVER_CAP').body.text, 'The amount is over the cap.')
})

test('L6 NOT_APPROVER: only the paired lens can approve', () => {
  const s = refusedScreen('NOT_APPROVER')
  assert.deepEqual([s.banner.text, s.body.text], ['REFUSED: not the paired lens.', 'Only the paired lens can approve.'])
})

test('L6 ALREADY_DECIDED: the request, its state, who decided and when', () => {
  const s = refusedScreen('ALREADY_DECIDED', { state: 'approved', decided_by: 'Magic', decided_at_display: '14:32' })
  assert.deepEqual([s.banner.text, s.body.text], ['REFUSED: already decided.', '#12 approved by Magic 14:32.'])
  assert.equal(refusedScreen('ALREADY_DECIDED', { state: 'held', decided_at_display: '14:40' }).body.text, '#12 held 14:40.')
  assert.equal(refusedScreen('ALREADY_DECIDED', { state: 'refused' }).body.text, '#12 refused.')
  assert.equal(screenFor(stateOf(body([], { last_event: refusedEvent('ALREADY_DECIDED', {}, undefined) })), 0).body.text, 'This request is already decided.')
})

test('L6 STALE_TERMS: the terms changed, and the new terms are shown', () => {
  const s = refusedScreen('STALE_TERMS')
  assert.deepEqual([s.banner.text, s.body.text], ['REFUSED: the terms changed.', 'Showing the new terms.'])
})

test('L6 ALREADY_CONSUMED: the grant was spent once', () => {
  const s = refusedScreen('ALREADY_CONSUMED')
  assert.deepEqual([s.banner.text, s.body.text], ['REFUSED: already spent.', '#12 was spent once.'])
})

test('L6 VOIDED_AFTER_EDIT and HELD_AFTER_APPROVAL: the two grant codes', () => {
  const voided = refusedScreen('VOIDED_AFTER_EDIT')
  assert.deepEqual([voided.banner.text, voided.body.text], ['REFUSED: approval void.', 'The terms changed after approval.'])
  const held = refusedScreen('HELD_AFTER_APPROVAL')
  assert.deepEqual([held.banner.text, held.body.text], ['REFUSED: held before the spend.', 'The approver held this request.'])
})

test('L6 APPROVE_BUSY: finish the current approve first', () => {
  const s = refusedScreen('APPROVE_BUSY')
  assert.deepEqual([s.banner.text, s.body.text], ['REFUSED: busy.', 'Finish the current approve first.'])
})

test('L6 brightness and limits: banner 4, body 3, no help, every line within 40 characters, and no gesture target', () => {
  const cases: Array<[string, Record<string, string>]> = [
    ['OVER_CAP', { amount_display: '24,000 USDC', cap_display: '10,000 USDC' }], ['NOT_APPROVER', {}],
    ['ALREADY_DECIDED', { state: 'approved', decided_by: 'Magic', decided_at_display: '14:32' }], ['STALE_TERMS', {}],
    ['ALREADY_CONSUMED', {}], ['VOIDED_AFTER_EDIT', {}], ['HELD_AFTER_APPROVAL', {}], ['APPROVE_BUSY', {}],
  ]
  for (const [code, fields] of cases) {
    const state = stateOf(body([card()], { last_event: refusedEvent(code, fields) }))
    const s = screenFor(state, 0)
    assert.equal(s.banner.color, 4, code)
    assert.equal(s.body.color, 3, code)
    assert.equal(s.help.text, '', code)
    assert.ok(everyText(s).split('\n').every(line => line.length <= 40), code)
    assert.equal(shownCard(state, 0), null, code)
  }
})

test('L6 the real backend: a stale lens approve draws the terms-changed screen', () => {
  const store = new DecisionStore(':memory:')
  const id = create(store, VENDOR_C)
  store.lensDecision({ requestId: id, action: 'approve', termsHash: 'b'.repeat(64), approver: true, actor: '11', actorName: 'Magic', now: at(5) })
  const view = buildLensView({ store, paired: true, now: at(6) })
  const s = screenFor(stateOf(JSON.parse(JSON.stringify(view))), 0)
  assert.deepEqual([s.banner.text, s.body.text], ['REFUSED: the terms changed.', 'Showing the new terms.'])
})

test('L8 heard approve draws: the word, a question mark, and "Say it again, or tap." and the card stays', () => {
  const heard = { text: 'approve', delay_ms: 300, action: 'none', expires_at: 't' }
  const state = stateOf(body([card()], { heard }))
  const s = screenFor(state, 0)
  assert.deepEqual([s.status.text, s.status.color, s.help.text, s.help.color], ['Heard: "approve" ?', 3, 'Say it again, or tap.', 2])
  assert.match(s.body.text, /2,150 USDC/)
  assert.notEqual(shownCard(state, 0), null)
})

test('L8 heard unclear words: the text as heard, with no delay', () => {
  const s = screenFor(stateOf(body([card()], { heard: { text: 'a prove', delay_ms: 300, action: 'none', expires_at: 't' } })), 0)
  assert.equal(s.status.text, 'Heard: "a prove" ?')
  assert.doesNotMatch(everyText(s), /ms\)/)
})

test('L8 heard nothing clear, and a long phrase stays within 40 characters', () => {
  const none = (text: string) => screenFor(stateOf(body([card()], { heard: { text, delay_ms: 300, action: 'none', expires_at: 't' } })), 0)
  assert.equal(none('  ').status.text, 'Heard: nothing clear')
  const long = none('please approve this payment right now because I said so').status.text
  assert.ok(long.length <= 40)
  assert.match(long, /^Heard: "please approve .*\.\.\." \?$/)
})

test('L8 under a result screen the result wins and the heard line is not drawn', () => {
  const held = { kind: 'held', request_id: 13, amount_display: '2,150 USDC', payee: 'Test Vendor C', decided_at_display: '14:33' }
  const s = screenFor(stateOf(body([], { last_event: held, heard: { text: 'a prove', delay_ms: 300, action: 'none', expires_at: 't' } })), 0)
  assert.equal(s.banner.text, 'HELD 14:33')
  assert.equal(s.status.text, '')
  assert.equal(s.help.text, '')
})

test('TC44 window null: no confirming screen, and no screen text names a cancel window, 2s or voice approve', () => {
  const events = [
    null,
    { kind: 'approved', request_id: 12, amount_display: '7,800 USDC', payee: 'Test Vendor A', decided_at_display: '14:32', queue_count: 2 },
    { kind: 'held', request_id: 13, amount_display: '2,150 USDC', payee: 'Test Vendor C', decided_at_display: '14:33' },
    { kind: 'held_before_spend', request_id: 12, amount_display: '7,800 USDC', payee: 'Test Vendor A', decided_at_display: '14:34' },
    { kind: 'approve_failed', request_id: 13 },
  ]
  const cardSets = [[], [card()], [card({ kind: 'agent', requester: 'pagelog-stand-in', amount_display: 'USD 0.10' })], [voidedCard()], [card({ why_asked: true })]]
  for (const cards of cardSets) {
    for (const last_event of events) {
      const s = screenFor(stateOf(body(cards, { window: null, last_event })), 0)
      assert.doesNotMatch(everyText(s), /APPROVING|cancel|\b2 ?s\b|say "?approve|\[#+/i)
    }
  }
  assert.doesNotMatch(everyText(screenFor({ kind: 'down' }, 0)), /APPROVING|cancel/i)
})

// ---- the real backend's payloads ----

const CHAT = -100
const T0 = new Date('2026-11-27T14:30:00.000Z')
const at = (seconds: number): Date => new Date(T0.getTime() + seconds * 1_000)
const VENDOR_C: Terms = { amountMinor: 2_150_000_000, currency: 'USDC', payee: 'Test Vendor C', reason: 'Booth rental' }
const VENDOR_D: Terms = { amountMinor: 4_200_000_000, currency: 'USDC', payee: 'Test Vendor D', reason: 'Conference booth' }

function create(store: DecisionStore, terms: Terms, now: Date = T0): number {
  return store.create({ chatId: CHAT, requester: 'Test requester', requesterKind: 'human', requestMessageId: 5, terms, now, valid: true, actor: 'Test requester', source: 'telegram' }).requestId
}

function lensDecision(store: DecisionStore, requestId: number, action: 'approve' | 'hold' | 'why', terms: Terms, now: Date): void {
  store.lensDecision({ requestId, action, termsHash: termsHash(terms), approver: true, actor: '11', actorName: 'Magic', now })
}

/** What the lens receives: the backend's payload, sent as JSON. */
function wire(store: DecisionStore, now: Date): LensState {
  return stateOf(JSON.parse(JSON.stringify(buildLensView({ store, paired: true, now }))))
}

test('real backend L4: a lens hold of a pending request reads as L4', () => {
  const store = new DecisionStore(':memory:')
  const id = create(store, VENDOR_C)
  lensDecision(store, id, 'hold', VENDOR_C, at(5))
  const s = screenFor(wire(store, at(6)), 0)
  assert.match(s.banner.text, /^HELD \d\d:\d\d$/)
  assert.deepEqual(lines(s.body.text), ['2,150 USDC to Test Vendor C', 'Posted in the thread.'])
  store.close()
})

test('real backend L3 and L4a: an approve reads as L3, a hold after it as L4a', () => {
  const store = new DecisionStore(':memory:')
  const id = create(store, VENDOR_C)
  lensDecision(store, id, 'approve', VENDOR_C, at(5))
  const approved = screenFor(wire(store, at(6)), 0)
  assert.match(approved.banner.text, /^APPROVED \d\d:\d\d$/)
  assert.deepEqual(lines(approved.body.text), ['2,150 USDC to Test Vendor C', 'Posted in the thread. 0 pending.'])
  lensDecision(store, id, 'hold', VENDOR_C, at(20))
  const held = screenFor(wire(store, at(21)), 0)
  assert.match(held.banner.text, /^HELD BEFORE SPEND \d\d:\d\d$/)
  assert.equal(lines(held.body.text)[0], `#${id} 2,150 USDC to Test Vendor C`)
  store.close()
})

test('real backend L5: an approved request amended in place reads as the void card', () => {
  const store = new DecisionStore(':memory:')
  const id = create(store, VENDOR_D)
  lensDecision(store, id, 'approve', VENDOR_D, at(5))
  store.amend({ requestId: id, terms: { ...VENDOR_D, amountMinor: 4_950_000_000 }, overCap: false, originalRequester: true, actor: 'Test requester', source: 'telegram', now: at(20) })
  const s = screenFor(wire(store, at(21)), 0)
  assert.equal(s.banner.text, '! APPROVAL VOID !')
  assert.deepEqual(lines(s.body.text), ['4,200 -> 4,950 USDC  (+750)', 'Test Vendor D | Conference booth', 'Old approval is void. Decide again.'])
  store.close()
})

test('real backend L7: a why with no reply waits, and a reply shows', () => {
  const store = new DecisionStore(':memory:')
  const id = create(store, VENDOR_C)
  lensDecision(store, id, 'why', VENDOR_C, at(5))
  const waiting = screenFor(wire(store, at(6)), 0)
  assert.equal(waiting.banner.text, `#${id} Why? asked in the thread.`)
  assert.equal(waiting.body.text, 'Waiting for Test requester.')
  store.setTeammateReply({ requestId: id, reply: 'New vendor, quote attached' })
  assert.equal(screenFor(wire(store, at(7)), 0).body.text, 'Reply: "New vendor, quote attached"')
  store.close()
})

test('real backend heard: the voice slot reads as the L2 status line', () => {
  const store = new DecisionStore(':memory:')
  create(store, VENDOR_C)
  store.setHeard({ heard: { text: 'hold', delay_ms: 420, action: 'hold' }, now: at(5) })
  assert.equal(screenFor(wire(store, at(6)), 0).status.text, 'Heard: hold (420 ms)')
  store.close()
})

test('TC21 a consume of a voided grant shows spend blocked for 3 s, then the card shows L5', () => {
  const store = new DecisionStore(':memory:')
  const id = create(store, VENDOR_D)
  const grantId = 'a'.repeat(32)
  store.lensDecision({ requestId: id, action: 'approve', termsHash: termsHash(VENDOR_D), approver: true, actor: '11', actorName: 'Magic', now: at(5), grantId })
  store.amend({ requestId: id, terms: { ...VENDOR_D, amountMinor: 4_950_000_000 }, overCap: false, originalRequester: true, actor: 'Test requester', source: 'telegram', now: at(10) })
  // The approved result screen has expired by now. The refused spend shows SPEND BLOCKED (§12 TC77a), never L6 REFUSED.
  store.consume({ requestId: id, grantId, termsHash: termsHash(VENDOR_D), receiptRef: 'receipt-1', now: at(30), actor: 'spender', source: 'consume' })
  assert.ok(store.refusals().some(line => line.code === 'VOIDED_AFTER_EDIT' && line.source === 'consume'))
  const blocked = screenFor(wire(store, at(31)), 0)
  assert.equal(blocked.banner.text, 'SPEND BLOCKED.')
  assert.equal(blocked.body.text, `#${id} approval is void after an edit.`)
  const payload = JSON.parse(JSON.stringify(buildLensView({ store, paired: true, now: at(33) })))
  assert.equal(payload.last_event, null)
  const s = screenFor(stateOf(payload), 0)
  assert.equal(s.banner.text, '! APPROVAL VOID !')
  assert.doesNotMatch(everyText(s), /REFUSED|held before the spend/i)
  store.close()
})

test('L8 heard text with a newline or control character stays on one line', () => {
  const s = screenFor(stateOf(body([card()], { heard: { text: 'approve\nnow\t\u0007  ok', delay_ms: 5, action: 'none', expires_at: 't' } })), 0)
  assert.equal(s.status.text, 'Heard: "approve now ok" ?')
  assert.doesNotMatch(s.status.text, /[\n\t\u0007]/)
})

test('L8 heard long emoji text is cut by whole characters', () => {
  const s = screenFor(stateOf(body([card()], { heard: { text: '😀'.repeat(30), delay_ms: 5, action: 'none', expires_at: 't' } })), 0)
  assert.equal(s.status.text, `Heard: "${'😀'.repeat(23)}..." ?`)
  assert.equal(s.status.text.isWellFormed(), true)
})

test('L6 ALREADY_DECIDED a long decider name is cut so the body stays within 40 characters', () => {
  const fields = { state: 'approved', decided_by: 'A very long display name that goes on and on and on past it', decided_at_display: '14:32' }
  const s = refusedScreen('ALREADY_DECIDED', fields)
  assert.ok(s.body.text.length <= 40)
  assert.match(s.body.text, /^#12 approved by A very long.*\.\.\. 14:32\.$/)
  const emoji = refusedScreen('ALREADY_DECIDED', { ...fields, decided_by: '😀'.repeat(60) })
  assert.ok([...emoji.body.text].length <= 40)
  assert.equal(emoji.body.text.isWellFormed(), true)
  assert.equal(refusedScreen('ALREADY_DECIDED', { ...fields, decided_by: 'Mag\nic' }).body.text, '#12 approved by Mag ic 14:32.')
})

test('L9 pair_locked: the lens draws the pairing alert with the design pack copy and no time', () => {
  const pairLocked = { kind: 'pair_locked', at_display: '14:40' }
  const s = screenFor(stateOf(body([card()], { last_event: pairLocked })), 0)
  assert.deepEqual(s.banner, { text: '! PAIRING REFUSED !', color: 4 })
  assert.deepEqual(lines(s.body.text), ['Someone tried to pair a second device.', 'This lens stays the paired one.'])
  assert.equal(s.body.color, 3)
  assert.doesNotMatch(everyText(s), /14:40/)
  assert.equal(shownCard(stateOf(body([card()], { last_event: pairLocked })), 0), null)
})

test('L9 pair_locked: an alert with a wrong field is a malformed answer', () => {
  assert.equal(lensViewFrom(body([], { last_event: { kind: 'pair_locked', at_display: 7 } })), null)
})

test("L9 never says 'Nothing was approved.'", () => {
  const s = screenFor(stateOf(body([card()], { last_event: { kind: 'pair_locked', at_display: '14:40' } })), 0)
  assert.equal(s.banner.text, '! PAIRING REFUSED !')
  assert.doesNotMatch(everyText(s), /Nothing was approved/)
})
