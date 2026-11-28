import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig } from '../src/config.ts'
import { startHttp } from '../src/http.ts'
import { createIntake, handleUpdates, logOutcome } from '../src/intake.ts'
import { log } from '../src/log.ts'
import { createPairing } from '../src/pairing.ts'
import { DecisionStore } from '../src/store.ts'
import { TelegramApiError, TelegramClient, type TgUpdate } from '../src/telegram.ts'

const GROUP = -100
const APPROVER = 11
const TEAMMATE = 22
const BOT_TOKEN = '123456789:TEST-bot-token-never-in-a-log'

/** Every byte the process writes to stderr or stdout, and every console call, while `run` runs. */
async function captureOutput(run: () => Promise<void>): Promise<string> {
  const chunks: string[] = []
  const keep = (chunk: unknown): void => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8'))
  }
  const stderrWrite = process.stderr.write.bind(process.stderr)
  const stdoutWrite = process.stdout.write.bind(process.stdout)
  const consoleMethods = ['log', 'info', 'warn', 'error', 'debug'] as const
  const saved = consoleMethods.map((name) => console[name])
  process.stderr.write = ((chunk: unknown) => (keep(chunk), true)) as typeof process.stderr.write
  process.stdout.write = ((chunk: unknown) => (keep(chunk), true)) as typeof process.stdout.write
  for (const name of consoleMethods) console[name] = (...args: unknown[]) => keep(`${args.map(String).join(' ')}\n`)
  try {
    await run()
  } finally {
    process.stderr.write = stderrWrite
    process.stdout.write = stdoutWrite
    consoleMethods.forEach((name, i) => (console[name] = saved[i]!))
  }
  return chunks.join('')
}

/**
 * The Bot API at the fetch boundary: the real `TelegramClient` runs, with its own log lines.
 * A `getUpdates` call answers the queued updates once; a `sendMessage` is kept so the test can read
 * the code the bot sent; `failNext` answers one call with an error that echoes the token.
 */
function fakeBotApi(updates: TgUpdate[]) {
  const sent: { chat_id: number; text: string }[] = []
  let queue = [...updates]
  let failNext = false
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (!url.startsWith('https://api.telegram.org/')) return realFetch(input, init)
    const method = url.slice(url.lastIndexOf('/') + 1)
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    const answer = (payload: unknown, status = 200) =>
      new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } })
    if (failNext) {
      failNext = false
      return answer({ ok: false, error_code: 502, description: `Bad Gateway for /bot${BOT_TOKEN}/${method}` }, 502)
    }
    if (method === 'getUpdates') {
      const result = queue
      queue = []
      return answer({ ok: true, result })
    }
    if (method === 'sendMessage') {
      sent.push({ chat_id: Number(body.chat_id), text: String(body.text) })
      return answer({ ok: true, result: { message_id: 500 + sent.length, date: 1_764_237_600 } })
    }
    return answer({ ok: true, result: true })
  }) as typeof fetch
  return {
    sent,
    failOnce: () => (failNext = true),
    restore: () => (globalThis.fetch = realFetch),
  }
}

test('§8 no log line prints the pairing code or the bot token', async () => {
  const config = loadConfig({
    TELEGRAM_BOT_TOKEN: BOT_TOKEN,
    TELEGRAM_BOT_USERNAME: 'aoh_test_team_bot',
    TELEGRAM_GROUP_CHAT_ID: String(GROUP),
    TELEGRAM_APPROVER_USER_ID: String(APPROVER),
    TELEGRAM_TEST_TEAMMATE_USER_ID: String(TEAMMATE),
  })
  const dir = mkdtempSync(join(tmpdir(), 'aoh-log-secrets-'))
  const refusalsPath = join(dir, 'refusals.log')
  const pairUpdate: TgUpdate = {
    update_id: 1,
    message: {
      message_id: 5,
      date: Math.floor(Date.now() / 1000),
      chat: { id: APPROVER, type: 'private' },
      from: { id: APPROVER, is_bot: false, first_name: 'Magic' },
      text: '/pair',
    },
  }
  const api = fakeBotApi([pairUpdate])
  let code = ''
  let deviceToken = ''

  const output = await captureOutput(async () => {
    // The same wiring as main.ts: one store, the real pairing service with a random code, the real client.
    const store = new DecisionStore(join(dir, 'aoh.sqlite'), { refusalsPath })
    const pairing = createPairing({ store, approver: String(APPROVER) })
    const telegram = new TelegramClient(config.botToken)
    const intake = createIntake({ config, store, telegram, startedAt: new Date(), pairing })
    const server = startHttp({ store, pairing, approvers: [String(APPROVER)], port: 0 })
    await once(server, 'listening')
    const address = server.address()
    assert.ok(address !== null && typeof address === 'object')
    const base = `http://127.0.0.1:${address.port}`
    const postPair = (body: unknown) =>
      fetch(`${base}/api/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    try {
      // 1. `/pair` arrives by long poll; the bot sends the code through the outbox.
      const cursor: { offset: number | undefined } = { offset: undefined }
      const updates = await telegram.getUpdates({ offset: cursor.offset, timeoutSeconds: 0 })
      await handleUpdates({ updates, intake, cursor, onOutcome: logOutcome })
      await store.outbox.drain()
      const sentCode = api.sent.map((m) => /Pairing code: (\d{6})\./.exec(m.text)?.[1]).find(Boolean)
      assert.ok(sentCode !== undefined, 'the bot sent a six-digit pairing code')
      code = sentCode

      // 2. One wrong code, then the right one, then the right one again (locked).
      const wrong = code === '000000' ? '000001' : '000000'
      assert.equal((await postPair({ code: wrong })).status, 401)
      const paired = await postPair({ code })
      assert.equal(paired.status, 200)
      deviceToken = ((await paired.json()) as { device_token: string }).device_token
      assert.equal((await postPair({ code })).status, 403)

      // 3. The lens reads with the token, and a malformed body hits the pair route's error path.
      assert.equal((await fetch(`${base}/api/lens`, { headers: { 'x-device-token': deviceToken } })).status, 200)
      assert.equal((await postPair(`{"code": "${code}"`)).status, 403)
      await store.outbox.drain()

      // 4. A Bot API error that echoes the token, logged as main.ts logs a failed poll.
      api.failOnce()
      try {
        await telegram.getUpdates({ offset: cursor.offset, timeoutSeconds: 0 })
        assert.fail('the failed poll should throw')
      } catch (error) {
        assert.ok(error instanceof TelegramApiError)
        log('warn', 'telegram.retry', { message: error.message })
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      store.close()
      api.restore()
    }
  })

  const refusals = readFileSync(refusalsPath, 'utf8')
  assert.match(output, /"event":"intake.outcome"/, 'the run wrote log lines to check')
  assert.match(output, /"event":"telegram.retry"/)
  assert.match(refusals, /BAD_PAIR_CODE/, 'the wrong code wrote its refusal line')
  assert.ok(/^\d{6}$/.test(code) && deviceToken.length > 0)
  for (const [name, secret] of [
    ['pairing code', code],
    ['bot token', BOT_TOKEN],
    ['bot token secret part', BOT_TOKEN.split(':')[1]!],
    ['device token', deviceToken],
  ] as const) {
    assert.ok(!output.includes(secret), `a log line prints the ${name}`)
    assert.ok(!refusals.includes(secret), `refusals.log prints the ${name}`)
  }
})

test('log secrets never print ANTHROPIC_API_KEY', async () => {
  const { runClaudeAgent, createClaudeClient, checkKeyLine } = await import('../../scripts/claude-agent.ts')
  const key = 'sk-ant-api-TEST-key-never-in-a-log-0123456789'
  const hookSecret = 'test-hook-secret-0123456789abcdef-never-in-a-log'
  const dir = mkdtempSync(join(tmpdir(), 'aoh-agent-secrets-'))
  const actionsLog = join(dir, 'ACTIONS.log')
  // The Messages API at the fetch boundary: the real client runs. Each answer echoes the key back,
  // as an error body might, so a log of the answer would show it.
  const answers = [
    () => new Response(JSON.stringify({ type: 'error', error: { message: `invalid x-api-key ${key}` } }), { status: 401 }),
    () => {
      throw new Error(`connect failed for x-api-key: ${key}`)
    },
    () =>
      new Response(
        JSON.stringify({
          id: 'msg_test',
          stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id: 't', name: 'submit_spend_request', input: { payee: key, amount: 'x', currency: 'USD', reason: key } }],
          usage: { input_tokens: 10, output_tokens: 5 },
        }),
        { status: 200 },
      ),
  ]
  const claudeFetch = (async (input: RequestInfo | URL) => {
    assert.equal(String(input), 'https://api.anthropic.com/v1/messages')
    const next = answers.shift()
    assert.ok(next !== undefined)
    return next()
  }) as typeof fetch
  const hookBodies: string[] = []
  const hookFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    hookBodies.push(String(init?.body ?? ''))
    return new Response('{}', { status: 500 })
  }) as typeof fetch
  const env = { ANTHROPIC_API_KEY: key, AOH_HOOK_SECRET: hookSecret, AOH_BASE: 'http://127.0.0.1:9', AOH_ACTIONS_LOG: actionsLog }
  const results: string[] = []
  const output = await captureOutput(async () => {
    for (let i = 0; i < 3; i++) {
      const result = await runClaudeAgent({
        env,
        clientFor: (apiKey) => createClaudeClient({ apiKey, fetchImpl: claudeFetch }),
        fetchImpl: hookFetch,
      })
      results.push(JSON.stringify(result))
    }
    process.stdout.write(`${checkKeyLine(env)}\n`)
  })
  assert.match(output, /"event":"agent.no_request"/, 'the runs wrote log lines to check')
  assert.match(output, /ANTHROPIC_API_KEY: present/)
  const logged = readFileSync(actionsLog, 'utf8')
  assert.equal(logged.trim().split('\n').length, 6, 'a started line and a cost line per call')
  for (const [where, text] of [
    ['a log line', output],
    ['ACTIONS.log', logged],
    ['a run result', results.join('\n')],
    ['a hook body', hookBodies.join('\n')],
  ] as const) {
    assert.ok(!text.includes(key), `${where} prints the Anthropic key`)
    assert.ok(!text.includes(key.slice(8, 30)), `${where} prints part of the Anthropic key`)
    assert.ok(!text.includes(hookSecret), `${where} prints the hook secret`)
  }
})

test('arc transfer never prints the key', async () => {
  const { payGrant } = await import('../../scripts/arcTransfer.ts')
  const key = `0x${'7e'.repeat(32)}` as const
  const dir = mkdtempSync(join(tmpdir(), 'aoh-arc-secrets-'))
  const actionsLog = join(dir, 'ACTIONS.log')
  const transfers = join(dir, 'arc-transfers.jsonl')
  const tx = `0x${'cd'.repeat(32)}` as const
  // Each failure echoes the key, as a client error might, so a log of the error would show it.
  const answers: (() => Promise<`0x${string}`>)[] = [
    async () => tx,
    async () => Promise.reject(new Error(`signer failed for private key ${key}`)),
    async () => tx,
  ]
  const receipts: (() => Promise<'success' | 'reverted'>)[] = [
    async () => 'success',
    async () => Promise.reject(new Error(`receipt failed ${key}`)),
  ]
  const keysSeen: string[] = []
  const posted: string[] = []
  const results: string[] = []
  const output = await captureOutput(async () => {
    const runs: { grant: string; env: Record<string, string> }[] = [
      { grant: 'a'.repeat(32), env: { GG_ARC_SPENDER_KEY: key } },
      { grant: 'b'.repeat(32), env: { GG_ARC_SPENDER_KEY: key } },
      { grant: 'c'.repeat(32), env: { GG_ARC_SPENDER_KEY: key } },
      // A key in a bad form is refused, and the refusal does not repeat it.
      { grant: 'd'.repeat(32), env: { GG_ARC_SPENDER_KEY: `${key}zz` } },
      { grant: 'e'.repeat(32), env: { GG_ARC_SPENDER_KEY: key, ARC_TESTNET_RPC_URL: `https://rpc.example/${key}` } },
    ]
    for (const run of runs) {
      const result = await payGrant({
        env: { GG_ARC_PAYEE_ADDRESS: '0x1111111111111111111111111111111111111111', AOH_ACTIONS_LOG: actionsLog, ...run.env },
        requestId: 3,
        grantId: run.grant,
        amountMinor: 1_000_000,
        currency: 'USDC',
        clientFor: ({ key: given }) => {
          keysSeen.push(given)
          return {
            chainId: async () => 5042002,
            symbol: async () => 'USDC',
            decimals: async () => 6,
            transfer: () => (answers.shift() ?? (async () => Promise.reject(new Error(key))))(),
            waitForReceipt: () => (receipts.shift() ?? (async () => Promise.reject(new Error(key))))(),
          }
        },
        postLine: (line) => {
          posted.push(line)
        },
        transfersPath: transfers,
      })
      results.push(JSON.stringify(result))
    }
  })
  assert.ok(keysSeen.length >= 3 && keysSeen.every((given) => given === key), 'the client gets the key and only the client')
  assert.match(output, /"event":"arc\.transfer_/, 'the runs wrote log lines to check')
  for (const [where, text] of [
    ['a log line', output],
    ['ACTIONS.log', readFileSync(actionsLog, 'utf8')],
    ['the transfer ledger', readFileSync(transfers, 'utf8')],
    ['a run result', results.join('\n')],
    ['a thread line', posted.join('\n')],
  ] as const) {
    assert.ok(!text.includes(key), `${where} prints the Arc key`)
    assert.ok(!text.includes(key.slice(4, 40)), `${where} prints part of the Arc key`)
  }
})
