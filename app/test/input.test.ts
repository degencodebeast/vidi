import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { OsEventTypeList } from '@evenrealities/even_hub_sdk'
import { handleLensRequest } from '../../backend/src/lensRoutes.ts'
import { createPairing } from '../../backend/src/pairing.ts'
import { DecisionStore } from '../../backend/src/store.ts'
import { termsHash, type Terms } from '../../backend/src/terms.ts'
import { MENU_ITEMS, actionFor, drawnTarget, gestureOf, menuBlocks, menuChoiceTarget, menuGesture, menuTargetAfter, sendDecision, type Target } from '../src/input.ts'
import { lensViewFrom, type LensState } from '../src/lensCopy.ts'
import { authedFetch } from '../src/pairing.ts'

const HASH_12 = '1'.repeat(64)
const HASH_13 = '2'.repeat(64)

function card(id: number, hash: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: 'human', id, amount_display: '7,800 USDC', payee: 'Test Vendor A', reason: 'Q4 hosting', requester: 'Test requester',
    created_at_display: '14:30', state: 'pending', terms_hash: hash, payee_status: 'known', payee_last_amount_display: '2,400', cap_share_pct: 78,
    why_asked: false, ...over,
  }
}

function stateOf(cards: unknown[], over: Record<string, unknown> = {}): LensState {
  const answer = lensViewFrom({
    paired: true, queue_count: cards.length, cards, window: null, heard: null, last_event: null, last_decision: null, server_time: 't', version: 'v1', ...over,
  })
  assert.notEqual(answer, null)
  return answer as LensState
}

const T12: Target = { requestId: 12, termsHash: HASH_12 }
const T13: Target = { requestId: 13, termsHash: HASH_13 }

const lensFetchTo = (calls: Array<{ url: string; init: RequestInit }>, answer = 200) =>
  (async (url: unknown, init: RequestInit = {}) => {
    calls.push({ url: String(url), init })
    return new Response(JSON.stringify({ state: 'approved' }), { status: answer })
  }) as unknown as typeof fetch

// TC44: the approve window and the 2-second cancel are cut, so `window` is always null and a tap commits at once.

test('S4-03 a tap approves the card drawn, with its request id and terms hash', () => {
  assert.deepEqual(actionFor({ kind: 'tap' }, T12), { kind: 'decide', action: 'approve', target: T12 })
})

test('S4-03 a tap with no card drawn does nothing', () => {
  assert.deepEqual(actionFor({ kind: 'tap' }, null), { kind: 'none' })
})

test('S4-03 one tap sends one approve call with the device token, no window and no cancel', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = []
  const send = authedFetch(lensFetchTo(calls), () => 'tok')
  const action = actionFor({ kind: 'tap' }, T12)
  assert.equal(action.kind, 'decide')
  if (action.kind !== 'decide') return
  await sendDecision({ backend: 'http://b', fetchFn: send, action: action.action, target: action.target })
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.url, 'http://b/api/requests/12/decision')
  assert.equal(calls[0]?.init.method, 'POST')
  assert.deepEqual(JSON.parse(String(calls[0]?.init.body)), { action: 'approve', terms_hash: HASH_12 })
  assert.equal(new Headers(calls[0]?.init.headers).get('x-device-token'), 'tok')
  assert.equal(new Headers(calls[0]?.init.headers).get('content-type'), 'application/json')
})

test('S4-03 the same decision is not sent twice while the first is in flight', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = []
  let release: () => void = () => {}
  const slow = (async (url: unknown, init: RequestInit = {}) => {
    calls.push({ url: String(url), init })
    await new Promise<void>(resolve => { release = resolve })
    return new Response('{}', { status: 200 })
  }) as unknown as typeof fetch
  const first = sendDecision({ backend: 'http://b', fetchFn: slow, action: 'approve', target: T12 })
  const second = await sendDecision({ backend: 'http://b', fetchFn: slow, action: 'approve', target: T12 })
  assert.equal(second, 'skipped')
  release()
  assert.equal(await first, 200)
  assert.equal(calls.length, 1)
  // After the answer the same decision may go again (a later amend gives a new hash, a new tap is a new gesture).
  const again = sendDecision({ backend: 'http://b', fetchFn: slow, action: 'approve', target: T12 })
  release()
  assert.equal(await again, 200)
  assert.equal(calls.length, 2)
})

test('S4-03 a lost backend is reported as "failed" and never throws', async () => {
  const down = (async () => { throw new Error('offline') }) as unknown as typeof fetch
  assert.equal(await sendDecision({ backend: 'http://b', fetchFn: down, action: 'approve', target: T12 }), 'failed')
})

test('S4-05 the lens has no cancel path: a swipe only moves through the cards (window is always null)', () => {
  assert.deepEqual(actionFor({ kind: 'swipe', step: 1 }, T12), { kind: 'move', step: 1 })
  assert.deepEqual(actionFor({ kind: 'swipe', step: -1 }, T12), { kind: 'move', step: -1 })
  for (const gesture of [{ kind: 'tap' }, { kind: 'swipe', step: 1 }, { kind: 'swipe', step: -1 }, { kind: 'double_press' }, { kind: 'long_press' }] as const) {
    const action = actionFor(gesture, T12)
    assert.ok(!(action.kind === 'decide' && (action.action as string) === 'cancel'))
  }
  for (const item of MENU_ITEMS) {
    const action = actionFor({ kind: 'menu', itemID: item.itemID }, T12)
    assert.ok(!(action.kind === 'decide' && (action.action as string) === 'cancel'))
  }
})

test('S4-07 the long-press menu reads Hold, Ask why?, Mic on/off, Back (TC46)', () => {
  assert.deepEqual(MENU_ITEMS.map(item => item.itemName), ['Hold payment', 'Ask why?', 'Mic on/off', 'Back'])
  assert.equal(new Set(MENU_ITEMS.map(item => item.itemID)).size, 4)
  assert.ok(MENU_ITEMS.every(item => item.itemID > 0))
  assert.ok(MENU_ITEMS.every(item => new TextEncoder().encode(item.itemName).length <= 32))
})

test('S4-07 Hold from the menu sends hold for the card drawn', () => {
  assert.deepEqual(actionFor({ kind: 'menu', itemID: MENU_ITEMS[0].itemID }, T12), { kind: 'decide', action: 'hold', target: T12 })
})

test('S4-07 a queue shift between draw and tap still holds the drawn card', () => {
  // Drawn: #12 first in the queue. The lens then learns that #12 left and #13 is now first.
  const drawn = stateOf([card(12, HASH_12), card(13, HASH_13)])
  const target = drawnTarget(drawn, 0)
  const after = stateOf([card(13, HASH_13)])
  assert.deepEqual(drawnTarget(after, 0), T13)
  // The gesture uses what was drawn, never the list at index 0 after the refresh.
  assert.deepEqual(actionFor({ kind: 'menu', itemID: MENU_ITEMS[0].itemID }, target), { kind: 'decide', action: 'hold', target: T12 })
  assert.deepEqual(actionFor({ kind: 'tap' }, target), { kind: 'decide', action: 'approve', target: T12 })
})

test('S4-07 the drawn target carries the terms hash of the card as drawn (an amend gives a new hash)', () => {
  assert.deepEqual(drawnTarget(stateOf([card(12, HASH_12)]), 0), T12)
  assert.deepEqual(drawnTarget(stateOf([card(12, HASH_13)]), 0), { requestId: 12, termsHash: HASH_13 })
})

test('S4-07 the drawn target follows the swipe index, and an index past the end clamps to the last card', () => {
  const view = stateOf([card(12, HASH_12), card(13, HASH_13)])
  assert.deepEqual(drawnTarget(view, 1), T13)
  assert.deepEqual(drawnTarget(view, 9), T13)
})

test('S4-07 no card is drawn on L0, L10, L11 or a result screen, so no action targets anything', () => {
  assert.equal(drawnTarget(stateOf([]), 0), null)
  assert.equal(drawnTarget({ kind: 'down' }, 0), null)
  assert.equal(drawnTarget({ kind: 'unpaired', version: 'v' }, 0), null)
  const held = { kind: 'held', request_id: 13, amount_display: '2,150 USDC', payee: 'Test Vendor C', decided_at_display: '14:33' }
  assert.equal(drawnTarget(stateOf([card(12, HASH_12)], { last_event: held }), 0), null)
  assert.equal(drawnTarget(stateOf([card(12, HASH_12)], { last_event: { kind: 'approve_failed', request_id: 12 } }), 0), null)
})

test('S4-07 L5 and L7 are card views: their drawn card is the target', () => {
  const voided = { amount_old_display: '4,200 USDC', amount_new_display: '4,950 USDC', delta_display: '+750' }
  assert.deepEqual(drawnTarget(stateOf([card(12, HASH_12, { voided })]), 0), T12)
  assert.deepEqual(drawnTarget(stateOf([card(12, HASH_12, { why_asked: true })]), 0), T12)
})

test('S4-07 a menu choice with no card drawn, or Back, sends nothing', () => {
  assert.deepEqual(actionFor({ kind: 'menu', itemID: MENU_ITEMS[0].itemID }, null), { kind: 'none' })
  assert.deepEqual(actionFor({ kind: 'menu', itemID: MENU_ITEMS[3].itemID }, T12), { kind: 'none' })
  assert.deepEqual(actionFor({ kind: 'menu', itemID: 99 }, T12), { kind: 'none' })
})

test('S4-30 Ask why? from the menu sends why for the card drawn', () => {
  assert.deepEqual(actionFor({ kind: 'menu', itemID: MENU_ITEMS[1].itemID }, T13), { kind: 'decide', action: 'why', target: T13 })
})

test('S4-30 a long press opens the menu on the card drawn and sends nothing itself', () => {
  assert.deepEqual(actionFor({ kind: 'long_press' }, T12), { kind: 'open_menu', target: T12 })
  assert.deepEqual(actionFor({ kind: 'long_press' }, null), { kind: 'open_menu', target: null })
})

test('Even review rule: a double press exits the root page and sends no decision', () => {
  assert.deepEqual(actionFor({ kind: 'double_press' }, T12), { kind: 'exit' })
  assert.deepEqual(actionFor({ kind: 'double_press' }, null), { kind: 'exit' })
})

test('gestureOf reads the SDK events: tap, swipes, long press, double press (sys or text), menu click', () => {
  const E = OsEventTypeList
  assert.deepEqual(gestureOf({ sysEvent: { eventType: E.CLICK_EVENT } }), { kind: 'tap' })
  // CLICK_EVENT is 0 and may arrive as undefined, inside an envelope.
  assert.deepEqual(gestureOf({ textEvent: {} }), { kind: 'tap' })
  assert.deepEqual(gestureOf({ sysEvent: {} }), { kind: 'tap' })
  assert.deepEqual(gestureOf({ textEvent: { eventType: E.SCROLL_BOTTOM_EVENT } }), { kind: 'swipe', step: 1 })
  assert.deepEqual(gestureOf({ sysEvent: { eventType: E.SCROLL_TOP_EVENT } }), { kind: 'swipe', step: -1 })
  assert.deepEqual(gestureOf({ sysEvent: { eventType: E.LONG_PRESS_EVENT } }), { kind: 'long_press' })
  assert.deepEqual(gestureOf({ textEvent: { eventType: E.DOUBLE_CLICK_EVENT } }), { kind: 'double_press' })
  assert.deepEqual(gestureOf({ sysEvent: { eventType: E.DOUBLE_CLICK_EVENT } }), { kind: 'double_press' })
  assert.deepEqual(gestureOf({ menuItemClickEvent: { itemID: 2 } }), { kind: 'menu', itemID: 2 })
  assert.deepEqual(menuGesture(3), { kind: 'menu', itemID: 3 })
})

test('gestureOf ignores events that are no gesture: release, foreground, exit, audio, an empty event', () => {
  const E = OsEventTypeList
  for (const eventType of [E.LONG_PRESS_RELEASE_EVENT, E.FOREGROUND_ENTER_EVENT, E.FOREGROUND_EXIT_EVENT, E.SYSTEM_EXIT_EVENT, E.ABNORMAL_EXIT_EVENT, E.IMU_DATA_REPORT]) {
    assert.equal(gestureOf({ sysEvent: { eventType } }), null)
  }
  assert.equal(gestureOf({}), null)
  assert.equal(gestureOf({ audioEvent: {} }), null)
  assert.equal(gestureOf({ menuItemClickEvent: {} }), null)
})

// The real route handler on a real store: what the lens sends is what the backend accepts.

const VENDOR: Terms = { amountMinor: 7_800_000_000, currency: 'USDC', payee: 'Test Vendor A', reason: 'Q4 hosting' }
const TOKEN = 'a'.repeat(64)
const APPROVER = '11'

async function withRealRoute(run: (input: { base: string; store: DecisionStore; requestId: number; fetchFn: typeof fetch }) => Promise<void>): Promise<void> {
  const now = (): Date => new Date()
  const store = new DecisionStore(':memory:')
  const pairing = createPairing({ store, approver: APPROVER, now, generateCode: () => '123456', generateToken: () => TOKEN })
  pairing.issueCode({ now: now(), approverName: 'Magic' })
  assert.equal(pairing.pair({ code: '123456' }).status, 200)
  const server = createServer((req, res) => {
    const handled = handleLensRequest({ store, pairing, approvers: [APPROVER], approverName: 'Magic', now, holdMs: 100 }, req, res)
    if (!handled) res.writeHead(404).end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  const requestId = store.create({ chatId: -100, requester: 'Test requester', requesterKind: 'human', requestMessageId: 5, terms: VENDOR, now: now(), valid: true, actor: 'Test requester', source: 'telegram' }).requestId
  try {
    await run({ base: `http://127.0.0.1:${address.port}`, store, requestId, fetchFn: authedFetch(fetch, () => TOKEN) })
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    store.close()
  }
}

test('S4-03 the real route accepts the lens approve call and commits the request', async () => {
  await withRealRoute(async ({ base, store, requestId, fetchFn }) => {
    const status = await sendDecision({ backend: base, fetchFn, action: 'approve', target: { requestId, termsHash: termsHash(VENDOR) } })
    assert.equal(status, 200)
    assert.equal(store.get(requestId)?.state, 'approved')
  })
})

test('S4-07 the real route accepts the lens hold call', async () => {
  await withRealRoute(async ({ base, store, requestId, fetchFn }) => {
    assert.equal(await sendDecision({ backend: base, fetchFn, action: 'hold', target: { requestId, termsHash: termsHash(VENDOR) } }), 200)
    assert.equal(store.get(requestId)?.state, 'held')
  })
})

test('S4-30 the real route accepts the lens why call and leaves the state unchanged', async () => {
  await withRealRoute(async ({ base, store, requestId, fetchFn }) => {
    assert.equal(await sendDecision({ backend: base, fetchFn, action: 'why', target: { requestId, termsHash: termsHash(VENDOR) } }), 200)
    assert.equal(store.get(requestId)?.state, 'pending')
  })
})

test('S4-07 a drawn card whose terms changed is refused by the real route (stale hash), never approved', async () => {
  await withRealRoute(async ({ base, store, requestId, fetchFn }) => {
    assert.equal(await sendDecision({ backend: base, fetchFn, action: 'approve', target: { requestId, termsHash: HASH_12 } }), 409)
    assert.equal(store.get(requestId)?.state, 'pending')
  })
})

test('S4-03 the real route refuses a call with no device token', async () => {
  await withRealRoute(async ({ base, requestId }) => {
    assert.equal(await sendDecision({ backend: base, fetchFn: fetch, action: 'approve', target: { requestId, termsHash: termsHash(VENDOR) } }), 401)
  })
})

// A menu choice acts on the card the long press saw. `undefined`: no long press was seen, so the card drawn now.

test('S4-07 a menu choice after a long press on a result screen sends nothing', () => {
  // L3 or L4 drew no card at the long press (target null). A card is drawn under the menu by the choice.
  const seen = null
  const target = menuChoiceTarget(seen, T13)
  assert.equal(target, null)
  assert.deepEqual(actionFor({ kind: 'menu', itemID: MENU_ITEMS[0].itemID }, target), { kind: 'none' })
  assert.deepEqual(actionFor({ kind: 'menu', itemID: MENU_ITEMS[1].itemID }, target), { kind: 'none' })
})

test('S4-07 a menu choice after a long press on the idle screen sends nothing when a card arrives', () => {
  const idle = stateOf([])
  const seen = drawnTarget(idle, 0)
  assert.equal(seen, null)
  const arrived = drawnTarget(stateOf([card(13, HASH_13)]), 0)
  assert.deepEqual(arrived, T13)
  assert.deepEqual(actionFor({ kind: 'menu', itemID: MENU_ITEMS[0].itemID }, menuChoiceTarget(seen, arrived)), { kind: 'none' })
})

test('S4-07 a menu choice after a long press acts on the card the long press saw, not the card drawn at the choice', () => {
  assert.deepEqual(menuChoiceTarget(T12, T13), T12)
})

test('S4-07 a menu choice sends nothing while the screen draws no card', () => {
  assert.equal(menuChoiceTarget(T12, null), null)
  assert.equal(menuChoiceTarget(null, null), null)
  assert.deepEqual(actionFor({ kind: 'menu', itemID: MENU_ITEMS[0].itemID }, menuChoiceTarget(T12, null)), { kind: 'none' })
})

test('S4-07 with no long press seen, a menu choice acts on the card drawn now', () => {
  assert.deepEqual(menuChoiceTarget(undefined, T13), T13)
  assert.equal(menuChoiceTarget(undefined, null), null)
})

// While a long-press target is stored the menu is open: tap and swipe do nothing, and only a menu choice closes it.

test('S4-07 a swipe while the menu is open does not change the menu target', () => {
  const open = T12
  assert.equal(menuBlocks({ kind: 'swipe', step: 1 }, open), true)
  assert.equal(menuBlocks({ kind: 'swipe', step: -1 }, open), true)
  assert.deepEqual(menuTargetAfter(open, { kind: 'swipe', step: 1 }, T13), open)
  assert.deepEqual(menuChoiceTarget(menuTargetAfter(open, { kind: 'swipe', step: 1 }, T13), T13), T12)
})

test('S4-07 a tap while the menu is open sends nothing', () => {
  assert.equal(menuBlocks({ kind: 'tap' }, T12), true)
  // A menu opened on a screen with no card is open too (target null).
  assert.equal(menuBlocks({ kind: 'tap' }, null), true)
  assert.deepEqual(menuTargetAfter(T12, { kind: 'tap' }, T13), T12)
})

test('S4-07 with no menu open, tap and swipe go through', () => {
  assert.equal(menuBlocks({ kind: 'tap' }, undefined), false)
  assert.equal(menuBlocks({ kind: 'swipe', step: 1 }, undefined), false)
})

test('S4-07 a menu choice (Hold, Ask why?, Back) closes the menu; a long press stores the card drawn; a double press still exits', () => {
  for (const item of MENU_ITEMS) assert.equal(menuTargetAfter(T12, { kind: 'menu', itemID: item.itemID }, T13), undefined)
  assert.deepEqual(menuTargetAfter(T12, { kind: 'long_press' }, T13), T13)
  assert.equal(menuTargetAfter(undefined, { kind: 'long_press' }, null), null)
  assert.equal(menuBlocks({ kind: 'double_press' }, T12), false)
  assert.equal(menuBlocks({ kind: 'menu', itemID: 1 }, T12), false)
  assert.equal(menuBlocks({ kind: 'long_press' }, T12), false)
})

test('S4-07 after a stuck menu, a long press then Back makes tap work again', () => {
  // A long press stored a target and the firmware closed the menu with no event: tap is ignored (fails safe).
  const stuck = menuTargetAfter(undefined, { kind: 'long_press' }, T12)
  assert.equal(menuBlocks({ kind: 'tap' }, stuck), true)
  // Recovery: a new long press, then Back.
  const reopened = menuTargetAfter(stuck, { kind: 'long_press' }, T12)
  assert.equal(menuBlocks({ kind: 'tap' }, reopened), true)
  const closed = menuTargetAfter(reopened, { kind: 'menu', itemID: MENU_ITEMS[3].itemID }, T12)
  assert.equal(closed, undefined)
  assert.equal(menuBlocks({ kind: 'tap' }, closed), false)
  assert.deepEqual(actionFor({ kind: 'tap' }, T12), { kind: 'decide', action: 'approve', target: T12 })
})

test('long-press menu label matches the fit check', () => {
  // "Hold payment" fits beside "Ask why?" and "Back" on one line (simulator screenshot).
  assert.deepEqual(MENU_ITEMS.map(item => item.itemName), ['Hold payment', 'Ask why?', 'Mic on/off', 'Back'])
})
