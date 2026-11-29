import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AudioInputSource } from '@evenrealities/even_hub_sdk'
import { MENU_ITEMS, actionFor, menuTargetAfter, type Target } from '../src/input.ts'
import { lensViewFrom, type LensState } from '../src/lensCopy.ts'
import { screenFor } from '../src/screens.ts'
import { createLensVoice } from '../src/voice.ts'

const HASH = '1'.repeat(64)
const T: Target = { requestId: 1, termsHash: HASH }

function stateOf(over: Record<string, unknown> = {}, cardOver: Record<string, unknown> = {}): LensState {
  const cards = [{
    kind: 'human', id: 1, amount_display: '7,800 USDC', payee: 'Test Vendor A', reason: 'Q4 hosting', requester: 'Test requester',
    created_at_display: '14:30', state: 'pending', terms_hash: HASH, payee_status: 'known', payee_last_amount_display: '2,400', cap_share_pct: 78,
    why_asked: false, ...cardOver,
  }]
  const answer = lensViewFrom({ paired: true, queue_count: 1, cards, window: null, heard: null, last_event: null, last_decision: null, server_time: 't', version: 'v1', ...over })
  assert.notEqual(answer, null)
  return answer as LensState
}

function voiceWithLog() {
  const opens: Array<[boolean, AudioInputSource | undefined]> = []
  const voice = createLensVoice({
    bridge: { audioControl: async (open, source) => { opens.push([open, source]); return true }, onEvenHubEvent: () => () => {} },
    backend: 'http://x',
    fetchFn: (async () => new Response('{}')) as unknown as typeof fetch,
  })
  return { voice, opens }
}

test('K49 menu item 4 is the mic switch: it acts with or without a card and is never a decision', () => {
  assert.deepEqual(actionFor({ kind: 'menu', itemID: 4 }, T), { kind: 'toggle_mic' })
  assert.deepEqual(actionFor({ kind: 'menu', itemID: 4 }, null), { kind: 'toggle_mic' })
  assert.equal(menuTargetAfter(T, { kind: 'menu', itemID: 4 }, T), undefined)
})

test('K49 the menu keeps unique non-zero ids and names within 32 bytes; Back keeps id 3', () => {
  assert.equal(new Set(MENU_ITEMS.map(i => i.itemID)).size, MENU_ITEMS.length)
  assert.ok(MENU_ITEMS.every(i => i.itemID > 0 && new TextEncoder().encode(i.itemName).length <= 32))
  assert.equal(MENU_ITEMS.find(i => i.itemName === 'Back')?.itemID, 3)
  assert.equal(MENU_ITEMS.at(-1)?.itemName, 'Back')
})

test('K49 hold and ask why work the same with the mic on or off', () => {
  for (const itemID of [1, 2]) {
    const expected = { kind: 'decide', action: itemID === 1 ? 'hold' : 'why', target: T }
    assert.deepEqual(actionFor({ kind: 'menu', itemID }, T), expected)
  }
})

test('K49 muted: a card screen never opens the mic; muting a shown card closes it; unmuting reopens it', () => {
  const { voice, opens } = voiceWithLog()
  const state = stateOf()
  voice.sync(state, 0, true)
  assert.deepEqual(opens, [])
  voice.sync(state, 0, false)
  assert.deepEqual(opens, [[true, AudioInputSource.Glasses]])
  voice.sync(state, 0, true)
  assert.deepEqual(opens, [[true, AudioInputSource.Glasses], [false, undefined]])
  voice.sync(state, 0, false)
  assert.equal(opens.length, 3)
  assert.deepEqual(opens[2], [true, AudioInputSource.Glasses])
})

test('K49 card help names mic off and the menu hold when muted; unchanged when the mic is on', () => {
  assert.equal(screenFor(stateOf(), 0).help.text, 'tap approve . swipe next . say "hold"')
  assert.equal(screenFor(stateOf(), 0, false).help.text, 'tap approve . swipe next . say "hold"')
  const off = screenFor(stateOf(), 0, true).help.text
  assert.equal(off, 'Mic off. Tap approve. Hold from menu.')
  assert.ok(off.length <= 'tap approve . swipe next . say "hold"'.length)
})

test('K49 the result help (voided and why cards) stops saying "hold" by voice when muted', () => {
  const voided = { voided: { amount_old_display: '7,800 USDC', amount_new_display: '9,000 USDC', delta_display: '+1,200' } }
  for (const over of [voided, { why_asked: true }]) {
    assert.equal(screenFor(stateOf({}, over), 0).help.text, 'tap approve . say "hold"')
    assert.equal(screenFor(stateOf({}, over), 0, true).help.text, 'Mic off. Tap approve. Hold from menu.')
  }
})
