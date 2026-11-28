import assert from 'node:assert/strict'
import { test } from 'node:test'
import { lensViewFrom } from '../src/lensCopy.ts'
import { screenFor } from '../src/screens.ts'
import { TOKEN_KEY, authedFetch, codeFromSearch, pairingPageNeeded, deviceHeaders, loadToken, needsPairing, submitCode, type TokenStorage } from '../src/pairing.ts'

function memoryStorage(): TokenStorage & { map: Map<string, string> } {
  const map = new Map<string, string>()
  return { map, getItem: key => map.get(key) ?? null, setItem: (key, value) => void map.set(key, value) }
}

const brokenStorage: TokenStorage = {
  getItem() {
    throw new Error('storage blocked')
  },
  setItem() {
    throw new Error('storage blocked')
  },
}

type Call = { url: string; init: RequestInit }
function fakeFetch(status: number, body: unknown): { fetchFn: typeof fetch; calls: Call[] } {
  const calls: Call[] = []
  const fetchFn = (async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init })
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch
  return { fetchFn, calls }
}

const BACKEND = 'http://localhost:8787'

test('§8 auth by route: the device token goes in the X-Device-Token header, and no header without a token', () => {
  assert.deepEqual(deviceHeaders('abc123'), { 'X-Device-Token': 'abc123' })
  assert.deepEqual(deviceHeaders(null), {})
})

test('§8 auth by route: every lens call carries X-Device-Token and keeps its own headers', async () => {
  const { fetchFn, calls } = fakeFetch(200, {})
  const call = authedFetch(fetchFn, () => 'tok-1')
  await call(`${BACKEND}/api/lens?after=`, { signal: AbortSignal.timeout(1000) })
  await call(`${BACKEND}/api/requests/7/decision`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
  assert.equal(calls.length, 2)
  for (const { init } of calls) assert.equal(new Headers(init.headers).get('x-device-token'), 'tok-1')
  assert.equal(new Headers(calls[1]!.init.headers).get('content-type'), 'application/json')
  assert.ok(calls[0]!.init.signal)
})

test('§8 auth by route: the token is read at each call, so a new pairing applies at once', async () => {
  const { fetchFn, calls } = fakeFetch(200, {})
  let token: string | null = null
  const call = authedFetch(fetchFn, () => token)
  await call(`${BACKEND}/api/lens`)
  token = 'late'
  await call(`${BACKEND}/api/lens`)
  assert.equal(new Headers(calls[0]!.init.headers).get('x-device-token'), null)
  assert.equal(new Headers(calls[1]!.init.headers).get('x-device-token'), 'late')
})

test('§8 auth by route: POST /api/pair needs no token and sends only the code', async () => {
  const storage = memoryStorage()
  storage.setItem(TOKEN_KEY, 'old')
  const { fetchFn, calls } = fakeFetch(200, { device_token: 'new-token' })
  await submitCode({ backend: BACKEND, code: '123456', fetchFn, storage })
  assert.equal(calls[0]!.url, `${BACKEND}/api/pair`)
  assert.equal(calls[0]!.init.method, 'POST')
  assert.equal(new Headers(calls[0]!.init.headers).get('x-device-token'), null)
  assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), { code: '123456' })
})

test('spec Pairing: the first valid code stores the device token in local storage', async () => {
  const storage = memoryStorage()
  const { fetchFn } = fakeFetch(200, { device_token: 'tok-abc' })
  const result = await submitCode({ backend: BACKEND, code: '123456', fetchFn, storage })
  assert.deepEqual(result, { ok: true })
  assert.equal(storage.map.get(TOKEN_KEY), 'tok-abc')
  assert.equal(loadToken(storage), 'tok-abc')
})

test('spec Pairing: the phone page takes the code once, so a stored token ends the pairing page', async () => {
  const storage = memoryStorage()
  assert.equal(needsPairing(storage), true)
  const { fetchFn } = fakeFetch(200, { device_token: 'tok-abc' })
  await submitCode({ backend: BACKEND, code: '123456', fetchFn, storage })
  assert.equal(needsPairing(storage), false)
})

test('spec Pairing: a wrong or expired code (401 BAD_PAIR_CODE) stores nothing and names the code', async () => {
  const storage = memoryStorage()
  const { fetchFn } = fakeFetch(401, { state: 'refused', code: 'BAD_PAIR_CODE' })
  const result = await submitCode({ backend: BACKEND, code: '000000', fetchFn, storage })
  assert.deepEqual(result, { ok: false, code: 'BAD_PAIR_CODE' })
  assert.equal(storage.map.size, 0)
})

test('spec Pairing: a second device (403 PAIR_LOCKED) stores nothing and names the code', async () => {
  const storage = memoryStorage()
  const { fetchFn } = fakeFetch(403, { state: 'refused', code: 'PAIR_LOCKED' })
  const result = await submitCode({ backend: BACKEND, code: '123456', fetchFn, storage })
  assert.deepEqual(result, { ok: false, code: 'PAIR_LOCKED' })
  assert.equal(storage.map.size, 0)
})

test('spec Pairing: a code that is not six digits never reaches the network', async () => {
  const { fetchFn, calls } = fakeFetch(200, { device_token: 'x' })
  for (const code of ['', '12345', '1234567', 'abcdef', '12 456']) {
    const result = await submitCode({ backend: BACKEND, code, fetchFn, storage: memoryStorage() })
    assert.deepEqual(result, { ok: false, code: 'BAD_CODE_FORMAT' })
  }
  assert.equal(calls.length, 0)
})

test('spec Pairing: an unreachable backend or an odd answer stores nothing', async () => {
  const storage = memoryStorage()
  const down = (async () => {
    throw new TypeError('fetch failed')
  }) as unknown as typeof fetch
  assert.deepEqual(await submitCode({ backend: BACKEND, code: '123456', fetchFn: down, storage }), { ok: false, code: 'UNREACHABLE' })
  const odd = fakeFetch(200, { nothing: true })
  assert.deepEqual(await submitCode({ backend: BACKEND, code: '123456', fetchFn: odd.fetchFn, storage }), { ok: false, code: 'UNREACHABLE' })
  assert.equal(storage.map.size, 0)
})

test('spec Pairing: blocked local storage never claims a pairing', async () => {
  assert.equal(loadToken(brokenStorage), null)
  assert.equal(needsPairing(brokenStorage), true)
  const { fetchFn } = fakeFetch(200, { device_token: 'tok-abc' })
  const result = await submitCode({ backend: BACKEND, code: '123456', fetchFn, storage: brokenStorage })
  assert.deepEqual(result, { ok: false, code: 'STORAGE_FAILED' })
})

test('§8 lens payload: paired false draws no card, paired true draws the first card', () => {
  const unpaired = lensViewFrom({ paired: false, version: 'v0' })
  assert.deepEqual(unpaired, { kind: 'unpaired', version: 'v0' })
  assert.match(screenFor(unpaired as NonNullable<typeof unpaired>, 0).body.text, /^Not paired\./)

  const card = {
    kind: 'human', id: 7, amount_display: '7,800 USDC', payee: 'Test Vendor A', reason: 'Q4 hosting', requester: 'Test requester',
    created_at_display: '14:30', state: 'pending', terms_hash: 'a'.repeat(64), payee_status: 'new', cap_share_pct: 78, why_asked: false,
  }
  const paired = lensViewFrom({ paired: true, queue_count: 1, cards: [card], window: null, heard: null, last_event: null, last_decision: null, server_time: 't', version: 'v1' })
  assert.equal(paired?.kind, 'view')
  if (paired?.kind !== 'view') return
  assert.equal(paired.view.version, 'v1')
  assert.match(screenFor(paired, 0).body.text, /7,800 USDC\nto Test Vendor A/)

  const empty = lensViewFrom({ paired: true, queue_count: 0, cards: [], window: null, heard: null, last_event: null, last_decision: null, server_time: 't', version: 'v2' })
  assert.equal(empty !== null && screenFor(empty, 0).body.text.includes('0 pending.'), true)
  assert.equal(lensViewFrom({ paired: 'yes' }), null)
})

test('spec Pairing: a six-digit code in the page address fills the form once; anything else is ignored', () => {
  assert.equal(codeFromSearch('?code=123456'), '123456')
  assert.equal(codeFromSearch('?x=1&code=000123'), '000123')
  for (const search of ['', '?code=', '?code=12345', '?code=1234567', '?code=abcdef', '?other=123456']) assert.equal(codeFromSearch(search), null)
})

test('§8 an unknown stored token still offers code entry', async () => {
  const storage = memoryStorage()
  storage.setItem(TOKEN_KEY, 'token-the-backend-no-longer-knows')
  // Before the lens answers, a stored token keeps the page closed.
  assert.equal(pairingPageNeeded(storage, null), false)
  assert.equal(pairingPageNeeded(storage, true), false)
  // paired:false means the backend does not know the token: the page offers the code.
  assert.equal(pairingPageNeeded(storage, false), true)
  assert.equal(pairingPageNeeded(memoryStorage(), null), true)
  // A new pairing replaces the stored token.
  const { fetchFn } = fakeFetch(200, { device_token: 'fresh-token' })
  assert.deepEqual(await submitCode({ backend: BACKEND, code: '123456', fetchFn, storage }), { ok: true })
  assert.equal(loadToken(storage), 'fresh-token')
})
