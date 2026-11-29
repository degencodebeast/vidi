import assert from 'node:assert/strict'
import { test } from 'node:test'
import { lensViewFrom, type LensCard, type LensState } from '../src/lensCopy.ts'
import { renderCard } from '../../backend/src/card.ts'
import { buildLensView } from '../../backend/src/lensView.ts'
import { DecisionStore } from '../../backend/src/store.ts'
import { CONTAINERS, clampIndex, paneChanges, screenFor, type Screen } from '../src/screens.ts'

const HASH = 'a'.repeat(64)

function card(over: Partial<LensCard> = {}): LensCard {
  return {
    kind: 'human', id: 12, amount_display: '7,800 USDC', payee: 'Test Vendor A', reason: 'Q4 hosting', requester: 'Test requester',
    created_at_display: '14:30', payee_status: 'known', payee_last_amount_display: '2,400', cap_share_pct: 78, ...over,
  }
}

/** A §8 body as the backend sends it (extra fields included: the lens ignores what this ticket does not draw). */
function body(cards: unknown[], over: Record<string, unknown> = {}): unknown {
  return {
    paired: true, queue_count: cards.length, cards: cards.map(c => ({ state: 'pending', terms_hash: HASH, why_asked: false, ...(c as object) })),
    window: null, heard: null, last_event: null, last_decision: null, server_time: 't', version: 'v1', ...over,
  }
}

function stateOf(raw: unknown): LensState {
  const answer = lensViewFrom(raw)
  assert.notEqual(answer, null)
  return answer as LensState
}

const lines = (text: string) => text.split('\n')

test('spec Lens app: four fixed containers at the spec positions', () => {
  assert.deepEqual(Object.keys(CONTAINERS), ['banner', 'body', 'status', 'help'])
  const { banner, body, status, help } = CONTAINERS
  assert.deepEqual([banner.x, banner.y, banner.width, banner.height, banner.borderWidth], [0, 0, 576, 64, 1])
  assert.deepEqual([body.x, body.y, body.width, body.height, body.borderWidth], [0, 76, 576, 132, 0])
  assert.deepEqual([status.x, status.y, status.width, status.height, status.borderWidth], [0, 212, 576, 34, 0])
  assert.deepEqual([help.x, help.y, help.width, help.height, help.borderWidth], [0, 252, 576, 36, 0])
  assert.deepEqual([banner.id, body.id, status.id, help.id], [1, 2, 3, 4])
  assert.equal(new Set(Object.values(CONTAINERS).map(c => c.name)).size, 4)
  for (const c of Object.values(CONTAINERS)) assert.ok(c.y + c.height <= 288 && c.x + c.width <= 576)
})

test('spec Lens app: the body takes the touch events, no other container does', () => {
  const capture = Object.entries(CONTAINERS).filter(([, c]) => c.isEventCapture === 1).map(([key]) => key)
  assert.deepEqual(capture, ['body'])
})

test('L0 idle: banner, "0 pending." and the Last line on the status line', () => {
  const s = screenFor(stateOf(body([], { last_decision: { request_id: 12, state: 'approved', decided_at_display: '14:32' } })), 0)
  assert.equal(s.banner.text, 'VIDI                   test data')
  assert.equal(s.body.text, '0 pending.')
  assert.equal(s.status.text, 'Last: #12 approved 14:32.')
  assert.equal(s.help.text, '')
  assert.deepEqual([s.banner.color, s.body.color, s.status.color, s.help.color].slice(0, 3), [3, 4, 2])
})

test('L0 idle: with no last decision the status line stays empty', () => {
  const s = screenFor(stateOf(body([])), 0)
  assert.equal(s.body.text, '0 pending.')
  assert.equal(s.status.text, '')
})

test('L1 pending (human): known payee banner, terms at full brightness, "1 of 3"', () => {
  const s = screenFor(stateOf(body([card(), card({ id: 13 }), card({ id: 14 })])), 0)
  const [first, second] = lines(s.banner.text)
  assert.equal(first, 'KNOWN PAYEE, last 2,400')
  assert.match(second ?? '', /^78% of cap\s+1 of 3\s+#12$/)
  assert.equal(s.banner.color, 3)
  assert.deepEqual(lines(s.body.text), ['7,800 USDC', 'to Test Vendor A', 'Q4 hosting', 'Test requester, 14:30'])
  assert.equal(s.body.color, 4)
  assert.equal(s.status.text, '')
  assert.equal(s.help.text, 'tap approve . swipe next . say "hold"')
  assert.equal(s.help.color, 1)
})

test('L1 pending (human): the banner follows the lens index through the queue', () => {
  const state = stateOf(body([card(), card({ id: 13, amount_display: '2,150 USDC', payee: 'Test Vendor C' }), card({ id: 14 })]))
  const s = screenFor(state, 1)
  assert.match(lines(s.banner.text)[1] ?? '', /2 of 3\s+#13$/)
  assert.deepEqual(lines(s.body.text).slice(0, 2), ['2,150 USDC', 'to Test Vendor C'])
})

test('L1 pending (human): a new payee reads NEW PAYEE ! at the brightest level', () => {
  const s = screenFor(stateOf(body([card({ id: 13, payee_status: 'new', payee_last_amount_display: undefined })])), 0)
  assert.equal(lines(s.banner.text)[0], 'NEW PAYEE !')
  assert.equal(s.banner.color, 4)
})

test('L1 pending (human): a known payee with no last amount still reads KNOWN PAYEE', () => {
  const s = screenFor(stateOf(body([card({ payee_last_amount_display: undefined })])), 0)
  assert.equal(lines(s.banner.text)[0], 'KNOWN PAYEE')
})

const AGENT = { kind: 'agent' as const, id: 15, amount_display: 'USD 0.10', payee: 'Apify', reason: 'page check budget', requester: 'pagelog-stand-in', cap_share_pct: 10 }

test('lens agent card shows the same amount currency payee and reason as the Telegram card', () => {
  const now = new Date('2026-11-28T10:00:00.000Z')
  const store = new DecisionStore(':memory:')
  try {
    store.create({
      chatId: -100, requester: 'pagelog-stand-in', requesterKind: 'agent', requestKey: 'k', now, valid: true, actor: 'pagelog-stand-in', source: 'hook',
      terms: { amountMinor: 10, currency: 'USD', payee: 'Pagelog', reason: 'page check budget' },
    })
    const telegram = renderCard({ request: store.get(1)!, grants: store.grants(1), versions: store.versions(1) })
    const match = /^\[PENDING\] #1 \| (.+) -> (.+?) \| (.+?) \| from /.exec(telegram)
    assert.notEqual(match, null)
    const view = buildLensView({ store, paired: true, now })
    const s = screenFor(stateOf(JSON.parse(JSON.stringify(view))), 0)
    assert.deepEqual(lines(s.body.text).slice(0, 3), [match![1], `to ${match![2]}`, match![3]])
    assert.equal(match![1], 'USD 0.10')
    assert.match(lines(s.body.text)[3] ?? '', /^agent: pagelog-stand-in, /)
  } finally {
    store.close()
  }
})

test('lens agent card with a 40-grapheme payee keeps amount and payee on screen', () => {
  const payee = 'Aa1'.repeat(13) + 'B'
  assert.equal([...payee].length, 40)
  const s = screenFor(stateOf(body([card({ ...AGENT, payee })])), 0)
  assert.deepEqual(lines(s.body.text).slice(0, 2), ['USD 0.10', `to ${payee}`])
})

test('lens agent card with a new payee shows NEW PAYEE !', () => {
  const s = screenFor(stateOf(body([card({ ...AGENT, payee_status: 'new', payee_last_amount_display: undefined })])), 0)
  assert.equal(lines(s.banner.text)[0], 'NEW PAYEE !')
  assert.equal(s.banner.color, 4)
})

test('lens has no L1a screen', () => {
  const s = screenFor(stateOf(body([card(AGENT)])), 0)
  assert.doesNotMatch(`${s.banner.text}\n${s.body.text}`, /AGENT REQUEST|asks:|raise my cap/)
})

test('L10 not paired: the lens shows how to pair and draws no card', () => {
  const s = screenFor(stateOf({ paired: false, version: 'v0' }), 0)
  assert.deepEqual(lines(s.body.text), ['Not paired.', 'Send /pair to the bot, then', 'enter the code on the phone page.'])
  assert.equal(s.body.color, 4)
  assert.equal(s.banner.text, '')
  assert.equal(s.status.text, '')
  assert.equal(s.help.text, '')
})

test('L11 backend down: no stale request stays on the screen', () => {
  const shown = screenFor(stateOf(body([card()])), 0)
  assert.match(shown.body.text, /7,800 USDC/)
  const s = screenFor({ kind: 'down' }, 0)
  assert.deepEqual(lines(s.body.text), ['Cannot reach the backend.'])
  assert.equal(s.body.color, 4)
  assert.equal(s.banner.text, '')
  assert.equal(s.status.text, '')
  assert.equal(s.help.text, '')
})

test('§8 paired: false is L10, true with no cards is L0', () => {
  assert.deepEqual(lensViewFrom({ paired: false, version: 'v0' }), { kind: 'unpaired', version: 'v0' })
  assert.match(screenFor(stateOf(body([])), 0).body.text, /^0 pending\.$/)
  assert.equal(lensViewFrom({ paired: 'yes', version: 'v' }), null)
  assert.equal(lensViewFrom({ paired: true, version: 'v' }), null)
})

test('§8 cards: a card with a missing or wrong field is a bad answer, not a half card', () => {
  assert.equal(lensViewFrom(body([{ ...card(), payee_status: 'maybe' }])), null)
  assert.equal(lensViewFrom(body([{ ...card(), cap_share_pct: '78' }])), null)
  assert.equal(lensViewFrom(body([{ ...card(), kind: 'robot' }])), null)
  assert.equal(lensViewFrom(body([{ ...card(), id: '12' }])), null)
  assert.equal(lensViewFrom(body([card()], { cards: 'none' })), null)
  assert.ok(lensViewFrom(body([card()])) !== null)
})

test('§8 cards: queue_count, not the array length, is the "of N"', () => {
  const s = screenFor(stateOf(body([card()], { queue_count: 3 })), 0)
  assert.match(lines(s.banner.text)[1] ?? '', /1 of 3/)
})

test('§8 cards: the lens index stays inside the cards after the queue shrinks', () => {
  assert.equal(clampIndex(2, 3), 2)
  assert.equal(clampIndex(5, 3), 2)
  assert.equal(clampIndex(-1, 3), 0)
  assert.equal(clampIndex(4, 0), 0)
  const state = stateOf(body([card()]))
  assert.match(screenFor(state, 9).body.text, /7,800 USDC/)
})

test('§8 last_decision: only a well formed one draws the Last line', () => {
  const ok = stateOf(body([], { last_decision: { request_id: 3, state: 'held', decided_at_display: '09:05' } }))
  assert.equal(screenFor(ok, 0).status.text, 'Last: #3 held 09:05.')
  assert.equal(lensViewFrom(body([], { last_decision: { request_id: '3', state: 'held', decided_at_display: '09:05' } })), null)
  assert.equal(screenFor(stateOf(body([card()], { last_decision: { request_id: 3, state: 'held', decided_at_display: '09:05' } })), 0).status.text, '')
})

test('spec Lens app: a screen update touches only the containers that changed', () => {
  const queue = body([card(), card({ id: 13, amount_display: '2,150 USDC' })])
  const a = screenFor(stateOf(queue), 0)
  assert.equal(paneChanges(null, a).length, 4)
  assert.deepEqual(paneChanges(a, a), [])
  const b: Screen = screenFor(stateOf(queue), 1)
  assert.deepEqual(paneChanges(a, b).map(c => c.key), ['banner', 'body'])
  const dim: Screen = { ...a, help: { ...a.help, color: 2 } }
  assert.deepEqual(paneChanges(a, dim).map(c => c.key), ['help'])
})

test('spec Lens app: no screen shows a hash, a URL or a terms id', () => {
  const state = stateOf(body([card(), card({ kind: 'agent', id: 15, amount_display: 'USD 0.10', requester: 'pagelog-stand-in' })]))
  for (const index of [0, 1]) {
    const s = screenFor(state, index)
    const all = [s.banner.text, s.body.text, s.status.text, s.help.text].join('\n')
    assert.doesNotMatch(all, /[0-9a-f]{16}|https?:|terms/i)
  }
})

test('approve failed screen names the request id', () => {
  const s = screenFor(stateOf(body([card({ id: 12 }), card({ id: 13 })], { last_event: { kind: 'approve_failed', request_id: 13 } })), 0)
  assert.equal(s.body.text, '#13 not approved. Try again.')
})

test('lens shows spend blocked for 5 s after a refused consume', () => {
  const T0 = Date.parse('2026-11-28T10:00:00.000Z')
  const at = (ms: number) => new Date(T0 + ms)
  const store = new DecisionStore(':memory:')
  const terms = { amountMinor: 7_800_000_000, currency: 'USDC' as const, payee: 'Test Vendor A', reason: 'Q4 hosting' }
  try {
    const id = store.create({ chatId: -100, requester: 'Test requester', requesterKind: 'human', now: at(0), valid: true, actor: 'Test requester', source: 'telegram', terms }).requestId
    const hash = store.get(id)!.termsHash
    const approved = store.lensDecision({ requestId: id, action: 'approve', termsHash: hash, approver: true, actor: '11', now: at(1_000) })
    const consume = (ms: number) =>
      store.consume({ requestId: id, grantId: String(approved.grantId), termsHash: hash, receiptRef: 'receipt-01234567', now: at(ms), actor: 'spender', source: 'consume' })
    const screenAt = (ms: number) => screenFor(stateOf(JSON.parse(JSON.stringify(buildLensView({ store, paired: true, now: at(ms) })))), 0)

    assert.equal(consume(10_000).state, 'consumed')
    assert.equal(consume(20_000).state, 'already_consumed')
    for (const ms of [20_000, 22_999]) {
      const s = screenAt(ms)
      assert.equal(s.banner.text, 'SPEND BLOCKED.')
      assert.equal(s.body.text, `#${id} approval was already used.`)
    }
    // Within 5 s the normal screen choice returns: the spent request has left the queue (L0).
    assert.equal(screenAt(23_000).body.text, '0 pending.')
    assert.equal(screenAt(25_000).body.text, '0 pending.')
    // At most once per grant and code: a later repeat keeps the normal screen.
    assert.equal(consume(30_000).state, 'already_consumed')
    assert.equal(screenAt(30_000).body.text, '0 pending.')
  } finally {
    store.close()
  }

  // One body per code, from the backend's event as it arrives.
  const bodies: Array<[string, string]> = [
    ['ALREADY_CONSUMED', '#12 approval was already used.'],
    ['VOIDED_AFTER_EDIT', '#12 approval is void after an edit.'],
    ['HELD_AFTER_APPROVAL', '#12 is on hold.'],
  ]
  for (const [code, text] of bodies) {
    const s = screenFor(stateOf(body([card()], { last_event: { kind: 'spend_refused', request_id: 12, code } })), 0)
    assert.equal(s.banner.text, 'SPEND BLOCKED.')
    assert.equal(s.body.text, text)
  }
})

test('ask why reply shows up to three lines', () => {
  const reply = 'New agency, first job. Quote at 7,800 attached, ask Dana for the signed copy before Friday please.'
  const s = screenFor(stateOf(body([card({ why_asked: true, teammate_reply: reply })])), 0)
  const rows = lines(s.body.text)
  assert.equal(rows.length, 3)
  assert.ok(rows.every(row => [...row].length <= 44))
  assert.ok(rows[0]!.startsWith('Reply: "New agency, first job.'))
  assert.equal(rows.join(' ').replace('Reply: "', '').replace(/"$/, ''), reply)
  assert.equal(s.help.text, 'tap approve . say "hold"')
  assert.equal(s.banner.text, '#12 Why? asked in the thread.')
})

test('long reply ends with an ellipsis on line three', () => {
  const emoji = '\u{1F469}\u{200D}\u{1F4BB}'
  const reply = `${'word '.repeat(30)}${emoji.repeat(10)}`
  const rows = lines(screenFor(stateOf(body([card({ why_asked: true, teammate_reply: reply })])), 0).body.text)
  assert.equal(rows.length, 3)
  assert.ok(rows[2]!.endsWith('..."'))
  assert.ok(rows.every(row => [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(row)].length <= 44))
  const kept = rows.join(' ').replace('Reply: "', '').replace(/\.\.\."$/, '')
  assert.ok(kept.length > 100)
  assert.ok(!kept.includes('\u{FFFD}'))
})

const replyRows = (reply: string): string[] => lines(screenFor(stateOf(body([card({ why_asked: true, teammate_reply: reply })])), 0).body.text)
const countOf = (row: string): number => [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(row)].length

test('reply wraps at spaces, never inside a word', () => {
  const rows = replyRows('New design studio for the December launch. First invoice, quote agreed last week.')
  assert.deepEqual(rows, ['Reply: "New design studio for the December', 'launch. First invoice, quote agreed last', 'week."'])
})

test('reply with one very long word splits that word at 44', () => {
  const word = 'x'.repeat(60)
  const rows = replyRows(word)
  assert.ok(rows.length <= 3 && rows.every(row => countOf(row) <= 44))
  assert.equal(rows.join('').replace('Reply: "', '').replace(/"$/, ''), word)
  assert.equal(countOf(rows[0]!), 44)
})

test('200 character reply gives three lines cut at a space', () => {
  const reply = 'alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango uniform victor whiskey xray yankee zulu alpha bravo charlie delta echo foxtrot'
  assert.ok(reply.length >= 200)
  const rows = replyRows(reply)
  assert.equal(rows.length, 3)
  assert.ok(rows.every(row => countOf(row) <= 44))
  assert.ok(rows[2]!.endsWith('..."') && rows[2]!.length > 4)
  const kept = rows.join(' ').replace('Reply: "', '').replace(/\.\.\."$/, '')
  assert.ok(reply.startsWith(kept))
  assert.equal(reply[kept.length], ' ')
})

test('reply wrap keeps accented letters and emoji whole', () => {
  const emoji = '\u{1F469}\u{200D}\u{1F4BB}'
  const rows = replyRows(`caf\u{e9} \u{e9}t\u{e9} ${emoji} ${emoji.repeat(30)} fin`)
  assert.ok(rows.length <= 3 && rows.every(row => countOf(row) <= 44))
  assert.ok(!rows.join('').includes('\u{FFFD}'))
  assert.ok(rows[0]!.startsWith(`Reply: "caf\u{e9} \u{e9}t\u{e9} ${emoji}`))
})

test('reply closing mark never sits alone on a line', () => {
  const w = (n: number): string => 'w'.repeat(n)
  for (const reply of ['hi ' + w(44), w(36) + ' ' + w(44), w(44), w(100) + ' ' + w(44), w(44) + ' ' + w(44) + ' ' + w(44) + ' ' + w(44)]) {
    const rows = replyRows(reply)
    assert.ok(rows.length <= 3 && rows.every(row => countOf(row) <= 44 && !/^(\.{0,3}")$/.test(row)), JSON.stringify(rows))
  }
  assert.deepEqual(replyRows('hi ' + 'w'.repeat(44)), ['Reply: "hi', 'w'.repeat(43), 'w"'])
})

test('cut reply ends at a word, not inside one', () => {
  const rows = replyRows('abcd '.repeat(40).trim())
  assert.equal(rows.length, 3)
  assert.ok(rows[2]!.endsWith(' abcd..."'), rows[2])
  const rows2 = replyRows('abcdefghij '.repeat(12).trim() + 'x')
  assert.ok(rows2.every(row => countOf(row) <= 44))
  assert.ok(/ abcdefghij\.\.\."$/.test(rows2.join(' ')), JSON.stringify(rows2))
  const rows3 = replyRows('w'.repeat(44) + ' ' + 'word '.repeat(40))
  assert.ok(rows3.length <= 3 && rows3.every(row => !/^(\.{0,3}")$/.test(row)), JSON.stringify(rows3))
})
