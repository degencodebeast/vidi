import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { request as httpRequest } from 'node:http'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCardService, type CardService } from '../src/card.ts'
import { loadConfig } from '../src/config.ts'
import { HOOK_PATH, signHook, verifyHookSignature } from '../src/hook.ts'
import { startHttp } from '../src/http.ts'
import { buildLensView } from '../src/lensView.ts'
import { DecisionStore } from '../src/store.ts'
import { termsHash, termsId } from '../src/terms.ts'
import { postHookRequest } from '../../scripts/stand-in-agent.ts'

const GROUP = -100
const SECRET = 'test-hook-secret-0123456789abcdef-never-in-a-log'
const AGENT = 'pagelog-stand-in'
const NOW = new Date('2026-11-28T10:00:00.000Z')
const NOW_S = String(Math.floor(NOW.getTime() / 1000))

type Answer = { status: number; body: Record<string, unknown> }
type Fixture = {
  store: DecisionStore
  server: import('node:http').Server
  base: string
  sent: { chatId: number; text: string }[]
  refusals: () => Record<string, unknown>[]
  post: (body: unknown, options?: { secret?: string; timestamp?: string; raw?: string; headers?: Record<string, string> }) => Promise<Answer>
}

async function withHook(
  t: TestContext,
  run: (fixture: Fixture) => Promise<void>,
  hook: 'on' | 'off' = 'on',
  wrapCards: (cards: CardService) => CardService = (cards) => cards,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'aoh-hook-'))
  const refusalsPath = join(dir, 'refusals.log')
  const store = new DecisionStore(':memory:', { refusalsPath })
  const sent: { chatId: number; text: string }[] = []
  let nextMessage = 900
  store.outbox.configure({
    telegram: {
      sendMessage: async ({ chatId, text }) => {
        sent.push({ chatId, text })
        nextMessage += 1
        return { messageId: nextMessage, date: Math.floor(NOW.getTime() / 1000) }
      },
      editMessageText: async () => true,
    },
  })
  const cards = createCardService({ store, approvers: [11], botUsername: 'aoh_test_bot', clock: () => NOW })
  const server = startHttp({
    store,
    port: 0,
    now: () => NOW,
    ...(hook === 'on'
      ? {
          hook: {
            secret: SECRET,
            requesters: ['pagelog', AGENT],
            capMinor: { USDC: 10_000_000_000, USD: 100 },
            chatId: () => GROUP,
            cards: wrapCards(cards),
          },
        }
      : {}),
  })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  const base = `http://127.0.0.1:${address.port}`
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    store.close()
  })
  const post: Fixture['post'] = async (body, options = {}) => {
    const raw = options.raw ?? JSON.stringify(body)
    const timestamp = options.timestamp ?? NOW_S
    const response = await fetch(`${base}${HOOK_PATH}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-aoh-timestamp': timestamp,
        'x-aoh-signature': signHook({ secret: options.secret ?? SECRET, timestamp, body: raw }),
        ...options.headers,
      },
      body: raw,
    })
    return { status: response.status, body: (await response.json()) as Record<string, unknown> }
  }
  const refusals = () => {
    let text = ''
    try {
      text = readFileSync(refusalsPath, 'utf8')
    } catch {
      return []
    }
    return text.trim() === '' ? [] : text.trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>)
  }
  await run({ store, server, base, sent, refusals, post })
}

const valid = (over: Record<string, unknown> = {}) => ({
  request_key: 'run-1',
  requester: AGENT,
  amount: '0.10',
  currency: 'USD',
  payee: 'Pagelog',
  reason: 'Raise my cap to USD 0.10?',
  ...over,
})

function requestCount(store: DecisionStore): number {
  return store.read((db) => Number((db.prepare('SELECT count(*) AS n FROM requests').get() as { n: number }).n))
}

test('S4-01 hook: a signed, valid, under-cap request from an allowlisted agent is pending at version 1 with a card', async (t) => {
  await withHook(t, async ({ store, sent, post }) => {
    const answer = await post(valid())
    const hash = termsHash({ amountMinor: 10, currency: 'USD', payee: 'Pagelog', reason: 'Raise my cap to USD 0.10?' })
    assert.equal(answer.status, 201)
    assert.deepEqual(answer.body, { state: 'pending', request_id: 1, terms_hash: hash, terms_id: termsId(hash) })
    const request = store.get(1)
    assert.ok(request !== null)
    assert.equal(request.state, 'pending')
    assert.equal(request.version, 1)
    assert.equal(request.requesterKind, 'agent')
    assert.equal(request.requester, AGENT)
    assert.equal(request.requestKey, 'run-1')
    assert.equal(request.chatId, GROUP)
    await store.outbox.drain(NOW)
    assert.equal(sent.length, 1, 'one card posted')
    assert.equal(sent[0]?.chatId, GROUP)
    assert.match(sent[0]?.text ?? '', /^\[PENDING\] #1 \| USD 0\.10 -> Pagelog \| .* \| from pagelog-stand-in /)
  })
})

test('S4-02 hook: over cap, bad format and not allowlisted are refused with no request and no card', async (t) => {
  await withHook(t, async ({ store, sent, post, refusals }) => {
    assert.deepEqual(await post(valid({ request_key: 'a', amount: '1.01' })), {
      status: 422,
      body: { state: 'refused', code: 'OVER_CAP' },
    })
    assert.deepEqual(await post(valid({ request_key: 'b', currency: 'EUR' })), {
      status: 422,
      body: { state: 'refused', code: 'BAD_FORMAT' },
    })
    assert.deepEqual(await post(valid({ request_key: 'c', amount: 10 })), {
      status: 422,
      body: { state: 'refused', code: 'BAD_FORMAT' },
    })
    assert.deepEqual(await post(valid({ request_key: 'd', requester: 'someone-else' })), {
      status: 403,
      body: { state: 'refused', code: 'NOT_REQUESTER' },
    })
    assert.deepEqual(await post(null, { raw: '{"request_key": "e",' }), {
      status: 422,
      body: { state: 'refused', code: 'BAD_FORMAT' },
    })
    assert.equal(requestCount(store), 0)
    await store.outbox.drain(NOW)
    assert.equal(sent.length, 0, 'no card and no Telegram reply for a hook refusal')
    assert.deepEqual(
      refusals().map((line) => [line.code, line.http_status, line.source]),
      [
        ['OVER_CAP', 422, 'hook'],
        ['BAD_FORMAT', 422, 'hook'],
        ['BAD_FORMAT', 422, 'hook'],
        ['NOT_REQUESTER', 403, 'hook'],
        ['BAD_FORMAT', 422, 'hook'],
      ],
    )
  })
})

test('§7 hook: the same one-line text rules as /request (line break, bidi, zero-width, length)', async (t) => {
  await withHook(t, async ({ store, post }) => {
    const cases: Record<string, unknown>[] = [
      { payee: 'Pagelog\nApproved by Magic' },
      { payee: 'Page‮log' },
      { reason: 'Raise​cap' },
      { payee: 'x'.repeat(41) },
      { reason: 'y'.repeat(81) },
      { payee: '   ' },
    ]
    for (const [i, over] of cases.entries()) {
      const answer = await post(valid({ request_key: `t${i}`, ...over }))
      assert.deepEqual(answer, { status: 422, body: { state: 'refused', code: 'BAD_FORMAT' } }, JSON.stringify(over))
    }
    assert.equal(requestCount(store), 0)
    // Runs of spaces collapse to one, as on /request.
    const ok = await post(valid({ request_key: 'ok', payee: '  Pagelog   Ltd ' }))
    assert.equal(ok.status, 201)
    assert.equal(store.get(1)?.payee, 'Pagelog Ltd')
  })
})

test('§9 BAD_SIGNATURE: a wrong secret, a changed body, an old or future timestamp and missing headers answer 401', async (t) => {
  await withHook(t, async ({ store, base, post, refusals }) => {
    const refused = { status: 401, body: { state: 'refused', code: 'BAD_SIGNATURE' } }
    assert.deepEqual(await post(valid(), { secret: 'wrong-secret' }), refused)
    const old = String(Number(NOW_S) - 301)
    assert.deepEqual(await post(valid({ request_key: 'old' }), { timestamp: old }), refused)
    const future = String(Number(NOW_S) + 301)
    assert.deepEqual(await post(valid({ request_key: 'future' }), { timestamp: future }), refused)
    // Five minutes exactly is still inside the window.
    assert.equal((await post(valid({ request_key: 'edge' }), { timestamp: String(Number(NOW_S) - 300) })).status, 201)
    // The signature covers the raw body bytes: a signed body with one byte changed is refused.
    const raw = JSON.stringify(valid({ request_key: 'tamper' }))
    const signature = signHook({ secret: SECRET, timestamp: NOW_S, body: raw })
    const tampered = await fetch(`${base}${HOOK_PATH}`, {
      method: 'POST',
      headers: { 'x-aoh-timestamp': NOW_S, 'x-aoh-signature': signature },
      body: raw.replace('0.10', '0.11'),
    })
    assert.equal(tampered.status, 401)
    const bare = await fetch(`${base}${HOOK_PATH}`, { method: 'POST', body: JSON.stringify(valid({ request_key: 'bare' })) })
    assert.equal(bare.status, 401)
    assert.deepEqual(await bare.json(), refused.body)
    assert.deepEqual(await post(valid({ request_key: 'short' }), { headers: { 'x-aoh-signature': 'sha256=abcd' } }), refused)
    assert.deepEqual(await post(valid({ request_key: 'ms' }), { timestamp: `${NOW_S}000` }), refused)
    assert.equal(requestCount(store), 1, 'only the in-window request was created')
    const lines = refusals().filter((line) => line.code === 'BAD_SIGNATURE')
    assert.equal(lines.length, 7)
    assert.ok(lines.every((line) => line.http_status === 401 && line.source === 'hook' && line.actor === 'unknown'))
    assert.ok(!JSON.stringify(refusals()).includes(SECRET))
  })
})

test('§6 BAD_SIGNATURE: the check is HMAC-SHA256 of "<timestamp>.<raw body>" over bytes', () => {
  const body = Buffer.from('{"payee":"Café"}', 'utf8')
  const signature = signHook({ secret: SECRET, timestamp: NOW_S, body })
  assert.match(signature, /^sha256=[0-9a-f]{64}$/)
  const check = (over: Partial<Parameters<typeof verifyHookSignature>[0]>) =>
    verifyHookSignature({ secret: SECRET, timestamp: NOW_S, signature, rawBody: body, now: NOW, ...over })
  assert.equal(check({}), true)
  assert.equal(check({ signature: signature.toUpperCase() }), false)
  assert.equal(check({ signature: signature.slice(0, -1) }), false)
  assert.equal(check({ rawBody: Buffer.from('{"payee":"Cafe"}') }), false)
  assert.equal(check({ timestamp: undefined }), false)
  assert.equal(check({ signature: undefined }), false)
  assert.equal(check({ timestamp: ' 1' }), false)
})

test('§9 DUPLICATE_REQUEST_KEY: a second request with the same key answers 409 with the first request_id, kept for good', async (t) => {
  await withHook(t, async ({ store, sent, post, refusals }) => {
    const first = await post(valid({ request_key: 'renew-q4' }))
    assert.equal(first.status, 201)
    // Different terms, same key: still the first request.
    const again = await post(valid({ request_key: 'renew-q4', amount: '0.20' }))
    assert.deepEqual(again, { status: 409, body: { state: 'refused', code: 'DUPLICATE_REQUEST_KEY', request_id: 1 } })
    // Kept for good: after the request is decided, and hours later, the key is still taken.
    store.hold({ requestId: 1, termsHash: String(first.body.terms_hash), approver: true, actor: 'Magic', source: 'lens', now: NOW })
    const later = await post(valid({ request_key: 'renew-q4' }), {})
    assert.equal(later.status, 409)
    assert.equal(later.body.request_id, 1)
    assert.equal(requestCount(store), 1)
    await store.outbox.drain(NOW)
    assert.equal(sent.length, 1, 'only the first request posted a card')
    const dup = refusals().filter((line) => line.code === 'DUPLICATE_REQUEST_KEY')
    assert.deepEqual(
      dup.map((line) => [line.http_status, line.request_id, line.source, line.actor]),
      [
        [409, 1, 'hook', AGENT],
        [409, 1, 'hook', AGENT],
      ],
    )
  })
})

test('§8 L1a hook: an agent request shows on the lens as an agent card named by the requester', async (t) => {
  await withHook(t, async ({ store, post }) => {
    assert.equal((await post(valid())).status, 201)
    const view = buildLensView({ store, paired: true, now: NOW })
    assert.equal(view.paired, true)
    if (!view.paired) return
    assert.equal(view.cards.length, 1)
    assert.equal(view.cards[0]?.kind, 'agent')
    assert.equal(view.cards[0]?.requester, AGENT)
    assert.equal(view.cards[0]?.amount_display, 'USD 0.10')
  })
})

test('§4 the hook has no approve path: a body with an action or a state is refused and changes nothing', async (t) => {
  await withHook(t, async ({ store, base, post }) => {
    assert.equal((await post(valid())).status, 201)
    for (const [i, extra] of [{ action: 'approve' }, { state: 'approved' }, { terms_hash: 'a'.repeat(64) }, { requester_kind: 'human' }].entries()) {
      const answer = await post(valid({ request_key: `x${i}`, ...extra }))
      assert.deepEqual(answer, { status: 422, body: { state: 'refused', code: 'BAD_FORMAT' } })
    }
    assert.equal(store.get(1)?.state, 'pending')
    assert.equal(requestCount(store), 1)
    // No other method or path under /hook reaches a decision.
    for (const [method, path] of [
      ['POST', '/hook/request/1'],
      ['POST', '/hook/approve'],
      ['GET', HOOK_PATH],
    ] as const) {
      const answer = await fetch(`${base}${path}`, { method })
      assert.equal(answer.status, 404, `${method} ${path}`)
    }
    assert.equal(store.get(1)?.state, 'pending')
  })
})

test('§6 hook: with no shared secret configured the route answers 503 and creates nothing', async (t) => {
  await withHook(
    t,
    async ({ store, post }) => {
      const answer = await post(valid())
      assert.deepEqual(answer, { status: 503, body: { state: 'unavailable' } })
      assert.equal(requestCount(store), 0)
    },
    'off',
  )
})

test('§6 hook: config reads the shared secret by name and refuses a short one without printing it', () => {
  const env = {
    TELEGRAM_BOT_TOKEN: 't',
    TELEGRAM_BOT_USERNAME: 'b',
    TELEGRAM_GROUP_CHAT_ID: '-1',
    TELEGRAM_APPROVER_USER_ID: '1',
    TELEGRAM_TEST_TEAMMATE_USER_ID: '2',
  }
  assert.equal(loadConfig(env).hookSecret, null)
  assert.equal(loadConfig({ ...env, AOH_HOOK_SECRET: SECRET }).hookSecret, SECRET)
  assert.ok(loadConfig(env).hookRequesters.includes('pagelog-stand-in'))
  assert.throws(
    () => loadConfig({ ...env, AOH_HOOK_SECRET: 'short-secret' }),
    (error: Error) => /AOH_HOOK_SECRET/.test(error.message) && !error.message.includes('short-secret'),
  )
})

test('§6 stand-in agent: it signs and posts one request and reads the 201 answer', async (t) => {
  await withHook(t, async ({ store, base }) => {
    const answer = await postHookRequest({
      base,
      secret: SECRET,
      now: NOW,
      body: valid({ request_key: 'stand-in-1' }),
    })
    assert.equal(answer.status, 201)
    assert.equal(answer.body.state, 'pending')
    assert.equal(store.get(1)?.requestKey, 'stand-in-1')
  })
})

test('§6 an oversized unsigned body is never held in memory', async (t) => {
  setFlagsFromString('--expose-gc')
  const gc = runInNewContext('gc') as () => void
  await withHook(t, async ({ base, store, refusals }) => {
    const MB = 1024 * 1024
    const TOTAL = 64
    const port = Number(new URL(base).port)
    gc()
    const before = process.memoryUsage().arrayBuffers
    let held = 0
    let sent = 0
    let answeredAfter = -1
    const status = await new Promise<number>((resolve, reject) => {
      let answered = false
      const req = httpRequest(
        { host: '127.0.0.1', port, path: HOOK_PATH, method: 'POST', headers: { 'x-aoh-timestamp': NOW_S, 'x-aoh-signature': `sha256=${'0'.repeat(64)}` } },
        (res) => {
          answered = true
          answeredAfter = sent
          res.resume()
          // Wait a moment, then read what the server still holds.
          setTimeout(() => {
            gc()
            held = process.memoryUsage().arrayBuffers - before
            req.destroy()
            resolve(res.statusCode ?? 0)
          }, 300)
        },
      )
      req.on('error', (error) => (answered ? undefined : reject(error)))
      // One reused 1 MB chunk on the sending side, so only the server's copies count.
      const chunk = Buffer.alloc(MB, 0x61)
      const pump = (): void => {
        while (sent < TOTAL && !answered) {
          sent += 1
          if (!req.write(chunk)) {
            req.once('drain', pump)
            return
          }
        }
        if (!answered) req.end()
      }
      pump()
    })
    assert.equal(status, 422)
    // The hook stops at 4 KB and answers while the body is still being sent.
    assert.ok(answeredAfter >= 0 && answeredAfter < TOTAL, `answered after ${answeredAfter} of ${TOTAL} MB`)
    assert.ok(held < 8 * MB, `the server held ${Math.round(held / MB)} MB of an unsigned ${TOTAL} MB body`)
    // One BAD_FORMAT row for the refused call, and no request.
    assert.deepEqual(refusals().map((line) => [line.code, line.http_status, line.source]), [['BAD_FORMAT', 422, 'hook']])
    assert.equal(requestCount(store), 0)
  })
})

test('§6 a body over 4 KB answers 422 BAD_FORMAT before the signature check', async (t) => {
  await withHook(t, async ({ store, post, refusals }) => {
    // Signed with the right secret, unsigned, or signed with a wrong one: no signature is checked.
    const big = valid({ reason: 'r'.repeat(5_000) })
    for (const options of [{}, { secret: 'wrong-secret' }, { headers: { 'x-aoh-signature': '' } }]) {
      assert.deepEqual(await post(big, options), { status: 422, body: { state: 'refused', code: 'BAD_FORMAT' } })
    }
    assert.equal(requestCount(store), 0)
    assert.deepEqual(
      refusals().map((line) => [line.code, line.http_status, line.source, line.actor]),
      [
        ['BAD_FORMAT', 422, 'hook', 'unknown'],
        ['BAD_FORMAT', 422, 'hook', 'unknown'],
        ['BAD_FORMAT', 422, 'hook', 'unknown'],
      ],
    )
    // A body under the limit is still read and checked.
    assert.ok(JSON.stringify(valid({ request_key: 'near' })).length < 4_096)
    assert.equal((await post(valid({ request_key: 'near' }))).status, 201)
    assert.equal((await post(valid({ request_key: 'near-bad' }), { secret: 'wrong-secret' })).status, 401)
  })
})

test('hook a refused key may be reused after a fix', async (t) => {
  // (a) Only a created request keeps its key: a 422 keeps none, so the fixed retry is created.
  await withHook(t, async ({ store, post }) => {
    assert.deepEqual(await post(valid({ request_key: 'fix-me', amount: '5.00' })), {
      status: 422,
      body: { state: 'refused', code: 'OVER_CAP' },
    })
    assert.deepEqual(await post(valid({ request_key: 'fix-me', payee: 'Page\nlog' })), {
      status: 422,
      body: { state: 'refused', code: 'BAD_FORMAT' },
    })
    const retry = await post(valid({ request_key: 'fix-me' }))
    assert.equal(retry.status, 201)
    assert.equal(store.get(Number(retry.body.request_id))?.requestKey, 'fix-me')
    assert.equal(requestCount(store), 1)
  })
})

test('hook a rolled-back create keeps no key, and the retry creates exactly one row', async (t) => {
  // (b) The key is written in the request row's own transaction: a failed card post rolls both back.
  let failNext = true
  await withHook(
    t,
    async ({ store, post, sent }) => {
      const failed = await post(valid({ request_key: 'rollback-1' }))
      assert.deepEqual(failed, { status: 500, body: { state: 'error' } })
      assert.equal(requestCount(store), 0, 'the request row was rolled back')
      const retry = await post(valid({ request_key: 'rollback-1' }))
      assert.equal(retry.status, 201)
      const rows = store.read((db) => db.prepare('SELECT id FROM requests WHERE request_key = ?').all('rollback-1'))
      assert.equal(rows.length, 1)
      await store.outbox.drain(NOW)
      assert.equal(sent.length, 1, 'one card, for the created request')
    },
    'on',
    (cards) => ({
      ...cards,
      postCard: (input, enqueue) => {
        if (failNext) {
          failNext = false
          throw new Error('card post failed')
        }
        cards.postCard(input, enqueue)
      },
    }),
  )
})

test('hook 1 MB body gets 422 and the server reads at most 4 KB plus one chunk', async (t) => {
  await withHook(t, async ({ server, base, store, refusals }) => {
    const MB = 1024 * 1024
    // A socket read is at most 64 KB. The first read carries the headers and the body start; Node
    // makes one more read before the pause takes hold. So 1 MB costs at most two reads.
    const limit = 2 * 64 * 1024
    const sockets: import('node:net').Socket[] = []
    server.on('connection', (socket) => sockets.push(socket))
    const headers = { 'x-aoh-timestamp': NOW_S, 'x-aoh-signature': `sha256=${'0'.repeat(64)}` }
    const bodies: [string, () => RequestInit][] = [
      // Content-Length says 1 MB: refused before any body byte is read.
      ['with Content-Length', () => ({ method: 'POST', headers, body: Buffer.alloc(MB, 0x61) })],
      // No Content-Length (chunked): refused at the first byte past 4 KB.
      [
        'chunked',
        () => {
          let sent = 0
          const body = new ReadableStream<Uint8Array>({
            pull(controller) {
              if (sent >= MB) return controller.close()
              sent += 16 * 1024
              controller.enqueue(new Uint8Array(16 * 1024).fill(0x61))
            },
          })
          return { method: 'POST', headers, body, duplex: 'half' } as RequestInit
        },
      ],
    ]
    for (const [name, init] of bodies) {
      sockets.length = 0
      const answer = await fetch(`${base}${HOOK_PATH}`, init())
      assert.equal(answer.status, 422, name)
      assert.deepEqual(await answer.json(), { state: 'refused', code: 'BAD_FORMAT' })
      const socket = sockets[0]
      assert.ok(socket !== undefined)
      // The server ends the socket a second after its answer; then count what it read.
      if (!socket.destroyed) await once(socket, 'close')
      assert.ok(socket.bytesRead <= limit, `${name}: the server read ${socket.bytesRead} bytes of a 1 MB body`)
    }
    assert.equal(requestCount(store), 0)
    assert.deepEqual(refusals().map((line) => [line.code, line.http_status]), [
      ['BAD_FORMAT', 422],
      ['BAD_FORMAT', 422],
    ])
  })
})
