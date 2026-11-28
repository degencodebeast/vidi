import assert from 'node:assert/strict'
import { test } from 'node:test'
import { L10_TEXT, L11_TEXT, UNKNOWN_APPROVE_TEXT } from '../src/lensCopy.ts'
import { actionFor, menuChoiceTarget, menuGesture } from '../src/input.ts'
import { Lens, WATCHDOG_MS, raceWait } from '../src/lensLoop.ts'
import { buildLensView } from '../../backend/src/lensView.ts'
import { createPairing } from '../../backend/src/pairing.ts'
import { DecisionStore } from '../../backend/src/store.ts'
import { termsHash } from '../../backend/src/terms.ts'

const HASH = 'b'.repeat(64)

function card(id: number): Record<string, unknown> {
  return {
    kind: 'human', id, amount_display: `${id},000 USDC`, payee: 'Test Vendor A', reason: 'Q4 hosting', requester: 'Test requester',
    created_at_display: '14:30', state: 'pending', terms_hash: HASH, payee_status: 'known', cap_share_pct: 40, why_asked: false,
  }
}
const view = (ids: number[], version: string) => ({
  paired: true, queue_count: ids.length, cards: ids.map(card), window: null, heard: null, last_event: null, last_decision: null, server_time: 't', version,
})
const unpaired = (version: string) => ({ paired: false, version })

type Call = { url: string; method: string; answer: (body: unknown, status?: number) => void; fail: () => void }

/** A fetch that answers only when the test says so, and that ignores its signal (the worst case the watchdog must survive). */
function harness(shape: (wait: (ms: number) => Promise<void>) => (ms: number) => Promise<void> = w => w) {
  const calls: Call[] = []
  const waits: Array<{ ms: number; resolve: () => void }> = []
  const fetchFn = ((url: string, init?: RequestInit) =>
    new Promise<Response>((resolve, reject) => {
      calls.push({
        url, method: init?.method ?? 'GET',
        answer: (body, status = 200) => resolve(new Response(JSON.stringify(body), { status })),
        fail: () => reject(new Error('network')),
      })
    })) as unknown as typeof fetch
  const wait = (ms: number) => new Promise<void>(resolve => waits.push({ ms, resolve }))
  let screenNow = 0
  const lens = new Lens({ backend: 'http://b', fetchFn, wait: shape(wait), draw: () => { screenNow++ } })
  return {
    lens,
    reads: () => calls.filter(c => c.url.includes('/api/lens')),
    approves: () => calls.filter(c => c.method === 'POST'),
    fire: (ms: number) => { for (const w of waits.filter(x => x.ms === ms)) { waits.splice(waits.indexOf(w), 1); w.resolve() } },
    draws: () => screenNow,
  }
}
const tick = () => new Promise<void>(resolve => setImmediate(resolve))
const bodyOf = (h: ReturnType<typeof harness>) => h.lens.screen(0).screen.body.text
const TARGET = { requestId: 5, termsHash: HASH }

test('lens read watchdog starts a fresh read after 25 s', async () => {
  const h = harness()
  void h.lens.follow()
  await tick()
  assert.equal(h.reads().length, 1)
  h.fire(WATCHDOG_MS)
  await tick()
  assert.equal(h.reads().length, 2, 'a fresh read starts at once')
  assert.match(h.reads()[1]!.url, /after=$/)
  // The late answer of the first read is never drawn; the fresh read is.
  h.reads()[0]!.answer(view([1], 'late'))
  await tick()
  assert.notEqual(h.lens.screen(0).target?.requestId, 1)
  h.reads()[1]!.answer(view([2], 'v2'))
  await tick()
  assert.equal(h.lens.screen(0).target?.requestId, 2)
  // A fetch that never settles twice in a row still never stops the loop.
  assert.equal(h.reads().length, 3)
  h.fire(WATCHDOG_MS)
  await tick()
  assert.equal(h.reads().length, 4)
  h.lens.stop()
})

test('lens approve limit shows result unknown and sends no second approve', async () => {
  const h = harness()
  void h.lens.follow()
  await tick()
  h.reads()[0]!.answer(view([5, 6], 'v1'))
  await tick()
  assert.equal(h.lens.screen(0).target?.requestId, 5)
  void h.lens.decide('approve', TARGET)
  await tick()
  assert.equal(h.approves().length, 1)
  h.fire(10_000)
  await tick()
  const shown = h.lens.screen(0)
  assert.equal(shown.screen.body.text, UNKNOWN_APPROVE_TEXT)
  assert.deepEqual(UNKNOWN_APPROVE_TEXT.split('\n'), ['Cannot reach the backend.', 'Result unknown. Check the card in Telegram.'])
  assert.ok(!shown.screen.body.text.includes('Nothing was decided'))
  assert.ok(!JSON.stringify(shown.screen).includes('Not approved'))
  assert.equal(shown.target, null, 'no card is drawn, so a tap cannot send a second approve')
  await tick()
  assert.equal(h.approves().length, 1, 'the loop sends no second approve')
  h.lens.stop()
})

test('lens next read replaces result unknown with the true state', async () => {
  const h = harness()
  void h.lens.follow()
  await tick()
  h.reads()[0]!.answer(view([5, 6], 'v1'))
  await tick()
  const approve = async () => { void h.lens.decide('approve', TARGET); await tick(); h.fire(10_000); await tick() }
  const latest = () => h.reads().at(-1)!

  // A paired card: the true state is that the card is still pending. No "not approved" line, no stuck screen.
  await approve()
  assert.equal(bodyOf(h), UNKNOWN_APPROVE_TEXT)
  latest().answer(view([5, 6], 'v2'))
  await tick()
  assert.equal(h.lens.screen(0).target?.requestId, 5)
  assert.ok(!JSON.stringify(h.lens.screen(0).screen).includes('Not approved'))
  assert.ok(!JSON.stringify(h.lens.screen(0).screen).includes('Result unknown'))

  // Empty: the card left the queue.
  await approve()
  latest().answer(view([], 'v3'))
  await tick()
  assert.notEqual(bodyOf(h), UNKNOWN_APPROVE_TEXT)
  assert.equal(h.lens.screen(0).target, null)

  // An approve whose answer is lost, then an unpaired read: the lens shows L10 (not paired), not a stuck screen.
  await approve()
  latest().answer(unpaired('v4'))
  await tick()
  assert.equal(bodyOf(h), L10_TEXT)
  assert.equal(h.approves().length, 3, 'no second approve in any case')
  h.lens.stop()
})

test('lens unpaired answer shows L10 after result unknown', async () => {
  const h = harness()
  void h.lens.follow()
  await tick()
  h.reads()[0]!.answer(view([5], 'v1'))
  await tick()
  void h.lens.decide('approve', TARGET)
  await tick()
  h.fire(10_000)
  await tick()
  assert.equal(bodyOf(h), UNKNOWN_APPROVE_TEXT)
  const before = h.reads().length
  // The unknown approve asks for a read at once; the backend answers with no pairing.
  assert.ok(before >= 2, 'a fresh read starts when the approve is unknown')
  h.reads().at(-1)!.answer(unpaired('v2'))
  await tick()
  assert.equal(bodyOf(h), L10_TEXT)
  // The loop lives on: the next answer draws.
  h.reads().at(-1)!.answer(view([7], 'v3'))
  await tick()
  assert.equal(h.lens.screen(0).target?.requestId, 7)
  h.lens.stop()
})

test('lens read failure with no approve shows L11', async () => {
  const h = harness()
  void h.lens.follow()
  await tick()
  h.reads()[0]!.fail()
  await tick()
  assert.equal(bodyOf(h), L11_TEXT)
  h.lens.stop()
})

test('lens one broken timer never stops the read loop', async () => {
  const throwing = (): Promise<void> => { throw new Error('timer broken') }
  const rejecting = (): Promise<void> => Promise.reject(new Error('timer rejected'))
  const h = harness(good => raceWait(throwing, rejecting, good))
  void h.lens.follow()
  await tick()
  assert.equal(h.reads().length, 1)
  h.fire(WATCHDOG_MS)
  await tick()
  assert.equal(h.reads().length, 2, 'the working timer still ends the read')
  // An approve is not ended at once by a broken timer.
  h.reads()[1]!.answer(view([5], 'v1'))
  await tick()
  void h.lens.decide('approve', TARGET)
  await tick()
  assert.notEqual(bodyOf(h), UNKNOWN_APPROVE_TEXT)
  h.fire(10_000)
  await tick()
  assert.equal(bodyOf(h), UNKNOWN_APPROVE_TEXT)
  h.lens.stop()

  // Every timer broken: the loop logs and goes on; it does not die.
  const dead = harness(() => throwing)
  const logged: string[] = []
  const original = console.error
  console.error = (...args: unknown[]) => { logged.push(args.join(' ')) }
  try {
    void dead.lens.follow()
    await tick()
    dead.reads()[0]!.answer(view([1], 'a'))
    await tick()
    assert.equal(dead.lens.screen(0).target?.requestId, 1)
    assert.equal(dead.reads().length >= 2, true, 'the loop reads again')
  } finally {
    console.error = original
  }
  dead.lens.stop()
})

test('lens a menu choice sends nothing while result unknown shows', async () => {
  const h = harness()
  void h.lens.follow()
  await tick()
  h.reads()[0]!.answer(view([5], 'v1'))
  await tick()
  const seen = h.lens.screen(0).target
  assert.equal(seen?.requestId, 5)
  void h.lens.decide('approve', TARGET)
  await tick()
  h.fire(10_000)
  await tick()
  assert.equal(bodyOf(h), UNKNOWN_APPROVE_TEXT)
  const target = menuChoiceTarget(seen, h.lens.screen(0).target)
  assert.equal(target, null)
  assert.deepEqual(actionFor(menuGesture(1), target), { kind: 'none' })
  assert.deepEqual(actionFor(menuGesture(2), target), { kind: 'none' })
  h.lens.stop()
})

test('lens no Nothing was decided line while an approve is in flight', async () => {
  const h = harness()
  void h.lens.follow()
  await tick()
  h.reads()[0]!.answer(view([5], 'v1'))
  await tick()
  void h.lens.decide('approve', TARGET)
  await tick()
  h.reads()[1]!.fail()
  await tick()
  const shown = h.lens.screen(0)
  assert.equal(shown.screen.body.text, 'Cannot reach the backend.')
  assert.ok(!JSON.stringify(shown.screen).includes('Nothing was decided'))
  assert.equal(shown.target, null)
  h.fire(10_000)
  await tick()
  assert.equal(bodyOf(h), UNKNOWN_APPROVE_TEXT)
  h.lens.stop()
})

test('lens with every timer rejecting the loop sends no read storm', async () => {
  let reads = 0
  const fetchFn = (async () => { reads++; throw new Error('network') }) as unknown as typeof fetch
  const lens = new Lens({ backend: 'http://b', fetchFn, wait: () => Promise.reject(new Error('timer rejected')), draw: () => {} })
  const original = console.error
  console.error = () => {}
  try {
    void lens.follow()
    await new Promise(resolve => setTimeout(resolve, 1_000))
  } finally {
    console.error = original
    lens.stop()
  }
  assert.ok(reads <= 1, `${reads} reads in 1 s against a backend that fails at once`)
})

test('lens after an unknown approve never draws L9 as the next screen', async () => {
  // The backend side: a real approve commits, then a pair attempt comes 3.5 s later.
  const T0 = new Date('2026-11-27T10:00:00.000Z')
  const store = new DecisionStore(':memory:')
  const pairing = createPairing({ store, approver: '11', generateCode: () => '123456', generateToken: () => 'tok' })
  pairing.issueCode({ now: T0 })
  assert.equal(pairing.pair({ code: '123456', now: new Date(T0.getTime() + 1_000) }).status, 200)
  const terms = { amountMinor: 780_000, currency: 'USDC', payee: 'Test Vendor A', reason: 'Q4 hosting' } as const
  const requestId = store.create({
    chatId: -100, requester: 'Test requester', requesterKind: 'human', requestMessageId: 5, terms: { ...terms },
    now: new Date(T0.getTime() + 2_000), valid: true, actor: '22', source: 'telegram',
  }).requestId
  const approvedAt = new Date(T0.getTime() + 30_000)
  store.lensDecision({ requestId, action: 'approve', termsHash: termsHash({ ...terms }), approver: true, actor: '11', now: approvedAt })
  assert.equal(pairing.pair({ code: '000000', now: new Date(approvedAt.getTime() + 3_500) }).status, 403)
  const backendView = buildLensView({ store, paired: true, now: new Date(approvedAt.getTime() + 4_000) })
  store.close()

  // The lens side: the approve answer is lost, then the lens reads that backend view.
  const h = harness()
  void h.lens.follow()
  await tick()
  h.reads()[0]!.answer(view([requestId], 'v1'))
  await tick()
  void h.lens.decide('approve', { requestId, termsHash: HASH })
  await tick()
  h.approves()[0]!.fail()
  await tick(); await tick()
  assert.equal(bodyOf(h), UNKNOWN_APPROVE_TEXT)
  h.reads().at(-1)!.answer(backendView)
  await tick()

  const screen = h.lens.screen(0).screen
  assert.notEqual(screen.banner.text, '! PAIRING REFUSED !')
  assert.doesNotMatch(screen.body.text, /Nothing was approved\./)
  h.lens.stop()
})

test('lens read lost after a decision does not say nothing was decided', async () => {
  const h = harness()
  void h.lens.follow()
  await tick()
  h.reads()[0]!.answer(view([5], 'v1'))
  await tick()
  void h.lens.decide('approve', TARGET)
  await tick()
  h.approves()[0]!.answer({ state: 'approved' })
  await tick()
  h.reads().at(-1)!.fail()
  await tick()
  const shown = h.lens.screen(0)
  assert.equal(shown.screen.body.text, 'Cannot reach the backend.')
  assert.ok(!JSON.stringify(shown.screen).includes('Nothing was decided'))
  h.lens.stop()
})
