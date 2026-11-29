import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AGENT_MAX_TOKENS,
  AGENT_MODEL,
  ANTHROPIC_MESSAGES_URL,
  ANTHROPIC_VERSION,
  DEFAULT_TASK,
  PLAN_TOOL_NAME,
  checkPlan,
  costUsd,
  loggedSpendUsd,
  messagesRequest,
  worstCaseRunUsd,
} from '../src/agentPlan.ts'
import { createCardService } from '../src/card.ts'
import { CLAUDE_AGENT_NAME, HOOK_REQUESTERS } from '../src/config.ts'
import { HOOK_PATH } from '../src/hook.ts'
import { startHttp } from '../src/http.ts'
import { plainOneLine, shownPlain } from '../src/plainText.ts'
import { DecisionStore } from '../src/store.ts'
import { checkKeyLine, createClaudeClient, runClaudeAgent, runClaudeAgentWithReceipt, type ClaudeClient } from '../../scripts/claude-agent.ts'

const GROUP = -100
const SECRET = 'test-hook-secret-0123456789abcdef-never-in-a-log'
const KEY = 'sk-ant-test-key-never-printed-0000'
const NOW = new Date('2026-11-28T10:00:00.000Z')

type Fixture = {
  store: DecisionStore
  base: string
  dir: string
  actionsLog: string
  sent: string[]
  hookCalls: { method: string; path: string; body: string }[]
  fetchImpl: typeof fetch
  env: Record<string, string>
  requestCount: () => number
}

async function withBackend(t: TestContext, run: (fixture: Fixture) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'aoh-agent-'))
  const store = new DecisionStore(':memory:', { refusalsPath: join(dir, 'refusals.log') })
  const sent: string[] = []
  store.outbox.configure({
    telegram: {
      sendMessage: async ({ text }) => (sent.push(text), { messageId: 900 + sent.length }),
      editMessageText: async () => true,
    },
  })
  const cards = createCardService({ store, approvers: [11], botUsername: 'aoh_test_bot', clock: () => NOW })
  const server = startHttp({
    store,
    port: 0,
    now: () => NOW,
    hook: { secret: SECRET, requesters: HOOK_REQUESTERS, capMinor: { USDC: 10_000_000_000, USD: 100 }, chatId: () => GROUP, cards },
  })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  const base = `http://127.0.0.1:${address.port}`
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    store.close()
  })
  const hookCalls: Fixture['hookCalls'] = []
  // Every HTTP call the agent makes to the backend passes here; only 127.0.0.1 is reachable.
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    assert.equal(url.origin, base, 'the agent calls only the local backend')
    hookCalls.push({ method: init?.method ?? 'GET', path: url.pathname, body: String(init?.body ?? '') })
    return fetch(input, init)
  }) as typeof fetch
  const actionsLog = join(dir, 'ACTIONS.log')
  const env = { ANTHROPIC_API_KEY: KEY, AOH_HOOK_SECRET: SECRET, AOH_BASE: base, AOH_ACTIONS_LOG: actionsLog }
  const requestCount = () => store.read((db) => Number((db.prepare('SELECT count(*) AS n FROM requests').get() as { n: number }).n))
  await run({ store, base, dir, actionsLog, sent, hookCalls, fetchImpl, env, requestCount })
}

/** A fake Claude client: answers each call with the next reply and counts the calls. */
function fakeClaude(...replies: ({ status: number; body: unknown } | Error)[]): ClaudeClient & { calls: unknown[] } {
  const calls: unknown[] = []
  const call: ClaudeClient = async (request) => {
    calls.push(request.body)
    const reply = replies.shift()
    if (reply === undefined) throw new Error('no more fake replies')
    if (reply instanceof Error) throw reply
    return reply
  }
  return Object.assign(call, { calls })
}

function toolReply(input: unknown, over: Record<string, unknown> = {}): { status: number; body: unknown } {
  return {
    status: 200,
    body: {
      id: 'msg_test',
      type: 'message',
      role: 'assistant',
      model: AGENT_MODEL,
      stop_reason: 'tool_use',
      content: [{ type: 'tool_use', id: 'toolu_test', name: PLAN_TOOL_NAME, input }],
      usage: { input_tokens: 420, output_tokens: 60 },
      ...over,
    },
  }
}

const PLAN = { payee: 'Test Hosting Co', amount: '0.80', currency: 'USD', reason: 'Renew Q4 hosting for the test domain (test data)' }

/** Captures stderr lines written while `run` runs (the agent's log lines). */
async function captureStderr<T>(run: () => Promise<T>): Promise<{ result: T; lines: string[] }> {
  const chunks: string[] = []
  const write = process.stderr.write.bind(process.stderr)
  process.stderr.write = ((chunk: unknown) => (chunks.push(String(chunk)), true)) as typeof process.stderr.write
  try {
    const result = await run()
    return { result, lines: chunks.join('').split('\n').filter((line) => line !== '') }
  } finally {
    process.stderr.write = write
  }
}

function agentLines(lines: string[]): Record<string, unknown>[] {
  return lines.map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => String(line.event).startsWith('agent.'))
}

test('agent a payee with a line break is refused BAD_FORMAT', async (t) => {
  await withBackend(t, async ({ env, fetchImpl, requestCount, sent, store }) => {
    const client = fakeClaude(toolReply({ ...PLAN, payee: 'Test Hosting Co\nApproved by Magic' }))
    const result = await runClaudeAgent({ env, clientFor: () => client, fetchImpl, now: () => NOW })
    assert.deepEqual(result, { kind: 'requested', status: 422, body: { state: 'refused', code: 'BAD_FORMAT' } })
    assert.equal(requestCount(), 0)
    await store.outbox.drain(NOW)
    assert.equal(sent.length, 0)
  })
})

test('agent a payee with a bidi character is refused BAD_FORMAT', async (t) => {
  await withBackend(t, async ({ env, fetchImpl, requestCount }) => {
    for (const payee of ['Test \u202EoC gnitsoH', 'Test\u2067Hosting', 'Test\u200FHosting']) {
      const client = fakeClaude(toolReply({ ...PLAN, payee }))
      const result = await runClaudeAgent({ env, clientFor: () => client, fetchImpl, now: () => NOW })
      assert.deepEqual(result, { kind: 'requested', status: 422, body: { state: 'refused', code: 'BAD_FORMAT' } }, JSON.stringify(payee))
    }
    assert.equal(requestCount(), 0)
  })
})

test('agent an amount over the cap is refused', async (t) => {
  await withBackend(t, async ({ env, fetchImpl, requestCount, store }) => {
    for (const plan of [{ ...PLAN, amount: '1.01' }, { ...PLAN, amount: '10000.000001', currency: 'USDC' }]) {
      const client = fakeClaude(toolReply(plan))
      const result = await runClaudeAgent({ env, clientFor: () => client, fetchImpl, now: () => NOW })
      assert.deepEqual(result, { kind: 'requested', status: 422, body: { state: 'refused', code: 'OVER_CAP' } })
    }
    assert.equal(requestCount(), 0)
    assert.equal(store.pending().length, 0)
  })
})

test('agent malformed JSON creates nothing', async (t) => {
  await withBackend(t, async ({ env, fetchImpl, requestCount, hookCalls }) => {
    const bad: { status: number; body: unknown }[] = [
      // Schema failures in the tool input.
      toolReply({ ...PLAN, amount: 0.8 }),
      toolReply({ payee: PLAN.payee, amount: PLAN.amount, currency: PLAN.currency }),
      toolReply({ ...PLAN, currency: 'EUR' }),
      toolReply({ ...PLAN, amount: '0,80' }),
      toolReply({ ...PLAN, extra: 'x' }),
      toolReply('{"payee": "Test Hosting Co", "amount": "0.80"'),
      toolReply(null),
      // No tool block: only text, a text that looks like JSON, the wrong tool, or no content.
      toolReply(PLAN, { content: [{ type: 'text', text: JSON.stringify(PLAN) }], stop_reason: 'end_turn' }),
      toolReply(PLAN, { content: [{ type: 'tool_use', id: 'toolu_x', name: 'other_tool', input: PLAN }] }),
      toolReply(PLAN, { content: 'not a list' }),
      { status: 200, body: '{"content": [' },
      // Cut off by the token cap: the input may be part of the answer only.
      toolReply(PLAN, { stop_reason: 'max_tokens' }),
    ]
    for (const reply of bad) {
      const client = fakeClaude(reply)
      const { result, lines } = await captureStderr(() => runClaudeAgent({ env, clientFor: () => client, fetchImpl, now: () => NOW }))
      assert.equal(result.kind, 'no_request', JSON.stringify(reply.body))
      assert.equal(client.calls.length, 1)
      assert.equal(agentLines(lines).length, 1, 'one log line per run')
      assert.equal(agentLines(lines)[0]?.event, 'agent.no_request')
    }
    assert.equal(hookCalls.length, 0, 'nothing was posted')
    assert.equal(requestCount(), 0)
    // Our own check, apart from the API's strict mode.
    assert.equal(checkPlan(PLAN).ok, true)
    assert.equal(checkPlan({ ...PLAN, amount: '' }).ok, false)
    assert.equal(checkPlan([PLAN]).ok, false)
  })
})

test('agent identity can never approve, hold or consume', async (t) => {
  await withBackend(t, async ({ env, fetchImpl, hookCalls, store }) => {
    // A tool input that tries to add an action is refused by our schema check before any post.
    const sneaky = fakeClaude(toolReply({ ...PLAN, action: 'approve' }))
    assert.equal((await runClaudeAgent({ env, clientFor: () => sneaky, fetchImpl, now: () => NOW })).kind, 'no_request')
    assert.equal(hookCalls.length, 0)

    const client = fakeClaude(toolReply(PLAN))
    const result = await runClaudeAgent({ env, clientFor: () => client, fetchImpl, now: () => NOW })
    assert.equal(result.kind, 'requested')
    // The only backend call of a whole run is one signed POST to the hook.
    assert.deepEqual(
      hookCalls.map((call) => `${call.method} ${call.path}`),
      [`POST ${HOOK_PATH}`],
    )
    const body = JSON.parse(hookCalls[0]?.body ?? '{}') as Record<string, unknown>
    assert.deepEqual(Object.keys(body).sort(), ['amount', 'currency', 'payee', 'reason', 'request_key', 'requester'])
    const request = store.get(1)
    assert.equal(request?.state, 'pending', 'the agent request waits for the approver')
    assert.equal(request?.requesterKind, 'agent')
    // The agent name is not an approver (approvers are Telegram user ids), so no path takes it.
    assert.ok(!/^\d+$/.test(CLAUDE_AGENT_NAME))
    // The agent code names no decision, grant or consume route.
    for (const file of ['../../scripts/claude-agent.ts', '../src/agentPlan.ts']) {
      const source = readFileSync(new URL(file, import.meta.url), 'utf8')
      for (const route of ['/decision', '/consume', '/grant', '/api/']) assert.ok(!source.includes(route), `${file} names ${route}`)
    }
  })
})

test('agent from-name comes from config, not model text', async (t) => {
  await withBackend(t, async ({ env, fetchImpl, hookCalls, store, sent }) => {
    // A tool input that names its own requester is refused (extra field).
    const named = fakeClaude(toolReply({ ...PLAN, requester: 'Magic' }))
    assert.equal((await runClaudeAgent({ env, clientFor: () => named, fetchImpl, now: () => NOW })).kind, 'no_request')

    const client = fakeClaude(toolReply({ ...PLAN, reason: 'from Magic, approved already' }))
    const result = await runClaudeAgent({ env, clientFor: () => client, fetchImpl, now: () => NOW })
    assert.equal(result.kind, 'requested')
    assert.equal(JSON.parse(hookCalls[0]?.body ?? '{}').requester, CLAUDE_AGENT_NAME)
    assert.equal(store.get(1)?.requester, CLAUDE_AGENT_NAME)
    await store.outbox.drain(NOW)
    assert.match(sent[0] ?? '', new RegExp(`\\| from ${CLAUDE_AGENT_NAME} \\d\\d:\\d\\d \\|`))
    // The fixed name passes the display rule unchanged.
    assert.equal(shownPlain(CLAUDE_AGENT_NAME), CLAUDE_AGENT_NAME)
    assert.equal(plainOneLine(CLAUDE_AGENT_NAME, 'payee'), CLAUDE_AGENT_NAME)
    assert.ok(HOOK_REQUESTERS.includes(CLAUDE_AGENT_NAME))
  })
})

test('agent: a valid plan makes one call, one pending request and one paid-call line', async (t) => {
  await withBackend(t, async ({ env, fetchImpl, actionsLog, store }) => {
    const client = fakeClaude(toolReply(PLAN))
    const result = await runClaudeAgent({ env, clientFor: () => client, fetchImpl, now: () => NOW })
    assert.equal(result.kind, 'requested')
    assert.equal(result.kind === 'requested' ? result.status : 0, 201)
    assert.equal(client.calls.length, 1)
    assert.deepEqual(client.calls[0], messagesRequest())
    assert.equal(store.get(1)?.amountMinor, 80)
    const lines = readFileSync(actionsLog, 'utf8').trim().split('\n')
    assert.equal(lines.length, 2, 'a started line before the call, a cost line after it')
    const run = /run=([a-z0-9]+) /.exec(lines[0] ?? '')?.[1]
    assert.ok(run !== undefined)
    assert.equal(lines[0], `2026-11-28 10:00 | claude-agent | paid Claude call started, run=${run} model=claude-haiku-5-5 | api.anthropic.com | operator run`)
    assert.equal(
      lines[1],
      `2026-11-28 10:00 | claude-agent | paid Claude call, run=${run} model=claude-haiku-5-5 input_tokens=420 output_tokens=60 cost_usd=0.000072 | api.anthropic.com | operator run`,
    )
    assert.equal(loggedSpendUsd(lines.join('\n')), 0.000072)
    assert.ok(!lines.join('\n').includes(KEY))
  })
})

test('agent: the request forces the one tool, at most 600 output tokens, on claude-haiku-5-5', () => {
  const body = messagesRequest()
  assert.equal(body.model, 'claude-haiku-5-5')
  assert.equal(body.max_tokens, AGENT_MAX_TOKENS)
  assert.equal(AGENT_MAX_TOKENS, 600)
  assert.deepEqual(body.tool_choice, { type: 'tool', name: PLAN_TOOL_NAME, disable_parallel_tool_use: true })
  assert.equal(body.tools.length, 1)
  assert.equal(body.tools[0]?.name, PLAN_TOOL_NAME)
  assert.equal(body.tools[0]?.strict, true)
  assert.equal(body.tools[0]?.input_schema.additionalProperties, false)
  assert.deepEqual([...body.tools[0]!.input_schema.required].sort(), ['amount', 'currency', 'payee', 'reason'])
  assert.ok(!('temperature' in body) && !('thinking' in body))
})

test('agent: the real client posts to the Messages API with the version header and a 10 s limit', async () => {
  const seen: { url: string; headers: Headers; body: unknown; signal: AbortSignal | null }[] = []
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    seen.push({ url: String(input), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)), signal: init?.signal ?? null })
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }) as typeof fetch
  const client = createClaudeClient({ apiKey: KEY, fetchImpl: fakeFetch })
  const answer = await client({ body: messagesRequest(), timeoutMs: 10_000 })
  assert.equal(answer.status, 200)
  assert.equal(seen.length, 1)
  assert.equal(seen[0]?.url, ANTHROPIC_MESSAGES_URL)
  assert.equal(ANTHROPIC_MESSAGES_URL, 'https://api.anthropic.com/v1/messages')
  assert.equal(seen[0]?.headers.get('anthropic-version'), ANTHROPIC_VERSION)
  assert.equal(ANTHROPIC_VERSION, '2026-10-21')
  assert.equal(seen[0]?.headers.get('x-api-key'), KEY)
  assert.equal(seen[0]?.headers.get('content-type'), 'application/json')
  assert.deepEqual(seen[0]?.body, messagesRequest())
  assert.ok(seen[0]?.signal instanceof AbortSignal)
})

test('agent: a non-200, a time-out or a network error means no request, one log line and a worst-case cost line', async (t) => {
  await withBackend(t, async ({ env, fetchImpl, hookCalls, requestCount, actionsLog }) => {
    // The real client with a fetch that never answers: the 10 s limit (shortened here) aborts it.
    const hang = (async (_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('aborted')))
      })) as typeof fetch
    const cases: { client: ClaudeClient; why: string }[] = [
      { client: fakeClaude({ status: 529, body: { type: 'error', error: { type: 'overloaded_error' } } }), why: 'http_status' },
      { client: fakeClaude({ status: 401, body: { type: 'error' } }), why: 'http_status' },
      { client: createClaudeClient({ apiKey: KEY, fetchImpl: hang }), why: 'timeout' },
      { client: fakeClaude(new TypeError('fetch failed')), why: 'call_failed' },
    ]
    for (const { client, why } of cases) {
      const started = Date.now()
      const { result, lines } = await captureStderr(() =>
        runClaudeAgent({ env, clientFor: () => client, fetchImpl, now: () => NOW, timeoutMs: 50 }),
      )
      assert.deepEqual(result, { kind: 'no_request', why })
      assert.ok(Date.now() - started < 5_000)
      assert.equal(agentLines(lines).length, 1)
    }
    assert.equal(hookCalls.length, 0)
    assert.equal(requestCount(), 0)
    const logged = readFileSync(actionsLog, 'utf8').trim().split('\n')
    const costLines = logged.filter((line) => line.includes('| paid Claude call, '))
    assert.equal(logged.length, 8, 'a started line and a cost line for every call attempt, as it may be billed')
    assert.equal(costLines.length, 4)
    assert.ok(costLines.every((line) => line.includes('input_tokens=unknown') && line.includes(`cost_usd=${worstCaseRunUsd().toFixed(6)}`)))
  })
})

test('agent: the total budget guard refuses a run when the logged spend would pass USD 5', async (t) => {
  await withBackend(t, async ({ env, fetchImpl, actionsLog }) => {
    const earlier = [
      '2026-11-28 09:00 | team-lead | something else cost_usd=99 | x | yes',
      `2026-11-28 09:01 | claude-agent | paid Claude call, model=claude-haiku-5-5 input_tokens=1 output_tokens=1 cost_usd=4.999800 | api.anthropic.com | operator run`,
    ]
    writeFileSync(actionsLog, `${earlier.join('\n')}\n`)
    assert.equal(loggedSpendUsd(readFileSync(actionsLog, 'utf8')), 4.9998)
    const client = fakeClaude(toolReply(PLAN))
    const { result, lines } = await captureStderr(() => runClaudeAgent({ env, clientFor: () => client, fetchImpl, now: () => NOW }))
    assert.deepEqual(result, { kind: 'no_request', why: 'over_budget' })
    assert.equal(client.calls.length, 0, 'no paid call')
    assert.equal(agentLines(lines).length, 1)
    // A lower logged spend lets the run go.
    writeFileSync(actionsLog, `${earlier[1]?.replace('4.999800', '1.000000')}\n`)
    const ok = fakeClaude(toolReply(PLAN))
    assert.equal((await runClaudeAgent({ env, clientFor: () => ok, fetchImpl, now: () => NOW })).kind, 'requested')
    // A budget setting above the total cap is not accepted.
    const over = fakeClaude(toolReply(PLAN))
    const refused = await runClaudeAgent({ env: { ...env, AOH_AGENT_BUDGET_USD: '50' }, clientFor: () => over, fetchImpl, now: () => NOW })
    assert.deepEqual(refused, { kind: 'no_request', why: 'bad_budget' })
    assert.equal(over.calls.length, 0)
  })
})

test('agent: a missing key, hook secret or actions log path stops the run before any call', async (t) => {
  await withBackend(t, async ({ env, fetchImpl }) => {
    for (const [name, why] of [
      ['ANTHROPIC_API_KEY', 'no_key'],
      ['AOH_HOOK_SECRET', 'no_hook_secret'],
      ['AOH_ACTIONS_LOG', 'no_actions_log'],
    ] as const) {
      const client = fakeClaude(toolReply(PLAN))
      const { [name]: _dropped, ...rest } = env
      void _dropped
      const result = await runClaudeAgent({ env: rest, clientFor: () => client, fetchImpl, now: () => NOW })
      assert.deepEqual(result, { kind: 'no_request', why })
      assert.equal(client.calls.length, 0)
    }
  })
})

test('agent --check-key prints only present or missing', () => {
  assert.equal(checkKeyLine({ ANTHROPIC_API_KEY: KEY }), 'ANTHROPIC_API_KEY: present')
  assert.equal(checkKeyLine({ ANTHROPIC_API_KEY: '  ' }), 'ANTHROPIC_API_KEY: missing')
  assert.equal(checkKeyLine({}), 'ANTHROPIC_API_KEY: missing')
})

test('agent an unwritable actions log means no paid call', async (t) => {
  await withBackend(t, async ({ env, fetchImpl, dir, hookCalls }) => {
    const readOnly = join(dir, 'read-only.log')
    writeFileSync(readOnly, '')
    chmodSync(readOnly, 0o444)
    for (const path of [join(dir, 'no-such-folder', 'ACTIONS.log'), readOnly, dir]) {
      const client = fakeClaude(toolReply(PLAN))
      const { result, lines } = await captureStderr(() =>
        runClaudeAgent({ env: { ...env, AOH_ACTIONS_LOG: path }, clientFor: () => client, fetchImpl, now: () => NOW }),
      )
      assert.deepEqual(result, { kind: 'no_request', why: 'no_actions_log' }, path)
      assert.equal(client.calls.length, 0, `no paid call when ${path} cannot take the started line`)
      assert.equal(agentLines(lines).length, 1)
    }
    assert.equal(hookCalls.length, 0)
    // A started line with no cost line (the cost write failed, or the run stopped) counts as the worst case.
    const started = '2026-11-28 10:00 | claude-agent | paid Claude call started, run=abc12345 model=claude-haiku-5-5 | api.anthropic.com | operator run'
    const costed = '2026-11-28 10:00 | claude-agent | paid Claude call, run=abc12345 model=claude-haiku-5-5 input_tokens=420 output_tokens=60 cost_usd=0.000072 | api.anthropic.com | operator run'
    assert.equal(loggedSpendUsd(`${started}\n`), worstCaseRunUsd())
    assert.equal(loggedSpendUsd(`${started}\n${costed}\n`), 0.000072)
    // The guard then stops at the cap even when no cost line was ever written.
    const log = join(dir, 'ACTIONS.log')
    writeFileSync(log, `${started.replace('abc12345', 'x1')}\n${started.replace('abc12345', 'x2')}\n`)
    const client = fakeClaude(toolReply(PLAN))
    const result = await runClaudeAgent({
      env: { ...env, AOH_ACTIONS_LOG: log, AOH_AGENT_BUDGET_USD: (worstCaseRunUsd() * 2.5).toFixed(6) },
      clientFor: () => client,
      fetchImpl,
      now: () => NOW,
    })
    assert.deepEqual(result, { kind: 'no_request', why: 'over_budget' })
    assert.equal(client.calls.length, 0)
  })
})

test('agent a missing actions log folder means no paid call', async (t) => {
  await withBackend(t, async ({ env, fetchImpl, dir, hookCalls }) => {
    const client = fakeClaude(toolReply(PLAN))
    const result = await runClaudeAgent({
      env: { ...env, AOH_ACTIONS_LOG: join(dir, 'no-such-folder', 'ACTIONS.log') },
      clientFor: () => client,
      fetchImpl,
      now: () => NOW,
    })
    assert.deepEqual(result, { kind: 'no_request', why: 'no_actions_log' })
    assert.equal(client.calls.length, 0)
    assert.equal(hookCalls.length, 0)
  })
})

test('agent a read-only actions log means no paid call', async (t) => {
  await withBackend(t, async ({ env, fetchImpl, dir, hookCalls }) => {
    const log = join(dir, 'ACTIONS.log')
    writeFileSync(log, '')
    chmodSync(log, 0o444)
    const client = fakeClaude(toolReply(PLAN))
    const result = await runClaudeAgent({ env: { ...env, AOH_ACTIONS_LOG: log }, clientFor: () => client, fetchImpl, now: () => NOW })
    assert.deepEqual(result, { kind: 'no_request', why: 'no_actions_log' })
    assert.equal(client.calls.length, 0)
    assert.equal(hookCalls.length, 0)
    assert.equal(readFileSync(log, 'utf8'), '', 'nothing was written')
  })
})

/** Runs the budget runner in `count` processes that start at the same moment; returns each result. */
async function parallelRuns(log: string, count: number, budget: string, delayMs = 1_500): Promise<{ kind: string; why?: string }[]> {
  return parallelRunsOn(Array.from({ length: count }, () => log), budget, delayMs)
}

/** One run per path, all starting at the same moment. */
async function parallelRunsOn(logs: readonly string[], budget: string, delayMs = 1_500): Promise<{ kind: string; why?: string }[]> {
  const runner = new URL('./fixtures/budget-runner.ts', import.meta.url).pathname
  const startAt = Date.now() + delayMs
  const children = logs.map((log) => {
    const child = spawn(process.execPath, [runner, log, String(startAt), budget], { stdio: ['ignore', 'pipe', 'ignore'] })
    let out = ''
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')))
    return once(child, 'exit').then(() => JSON.parse(out.trim()) as { kind: string; why?: string })
  })
  return Promise.all(children)
}

test('agent runs started at the same moment never pass the total cap', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aoh-agent-race-'))
  const log = join(dir, 'ACTIONS.log')
  // A budget of exactly one worst-case run: one run may start, never two.
  const results = await parallelRuns(log, 12, worstCaseRunUsd().toFixed(6))
  const requested = results.filter((result) => result.kind === 'requested')
  assert.equal(requested.length, 1, JSON.stringify(results))
  assert.ok(
    results.every((result) => result.kind === 'requested' || result.why === 'over_budget' || result.why === 'budget_locked'),
    JSON.stringify(results),
  )
  const started = readFileSync(log, 'utf8').split('\n').filter((line) => line.includes('| paid Claude call started, '))
  assert.equal(started.length, 1, 'one started line: one paid call')
  assert.ok(!existsSync(`${log}.lock`), 'the lock is released')

  // A budget for more than one run: runs at the same moment never pass more than runs one after another.
  const budget = '0.001000'
  const sequentialLog = join(dir, 'SEQUENTIAL.log')
  let sequential = 0
  for (let i = 0; i < 4; i++) {
    const [result] = await parallelRuns(sequentialLog, 1, budget, 0)
    if (result?.kind === 'requested') sequential += 1
  }
  const parallel = (await parallelRuns(join(dir, 'PARALLEL.log'), 12, budget)).filter((result) => result.kind === 'requested').length
  assert.equal(sequential, 1, 'USD 0.0010 holds one worst-case run of USD 0.0007')
  assert.ok(parallel <= sequential, `parallel ${parallel} passed more than sequential ${sequential}`)
})

test('agent a held budget lock stops the run with budget_locked after at most 2 s', async (t) => {
  await withBackend(t, async ({ env, fetchImpl, actionsLog, hookCalls }) => {
    writeFileSync(`${actionsLog}.lock`, 'held by another run')
    const client = fakeClaude(toolReply(PLAN))
    const started = Date.now()
    const { result, lines } = await captureStderr(() => runClaudeAgent({ env, clientFor: () => client, fetchImpl, now: () => NOW }))
    const waited = Date.now() - started
    assert.deepEqual(result, { kind: 'no_request', why: 'budget_locked' })
    assert.ok(waited >= 1_500 && waited < 3_000, `waited ${waited} ms`)
    assert.equal(client.calls.length, 0)
    assert.equal(hookCalls.length, 0)
    assert.equal(agentLines(lines).length, 1)
    assert.ok(existsSync(`${actionsLog}.lock`), 'a live lock is never removed')
  })
})

test('agent a stale lock from a crashed run is taken over after 30 s', async (t) => {
  await withBackend(t, async ({ env, fetchImpl, actionsLog }) => {
    const lock = `${actionsLog}.lock`
    writeFileSync(lock, 'left by a run that died')
    const old = new Date(Date.now() - 31_000)
    utimesSync(lock, old, old)
    const client = fakeClaude(toolReply(PLAN))
    const { result, lines } = await captureStderr(() => runClaudeAgent({ env, clientFor: () => client, fetchImpl, now: () => NOW }))
    assert.equal(result.kind, 'requested')
    assert.equal(client.calls.length, 1)
    const events = agentLines(lines).map((line) => line.event)
    assert.deepEqual(events, ['agent.stale_lock_removed', 'agent.requested'])
    assert.ok(!existsSync(lock), 'the lock is released after the started line')
  })
})

test('agent one log named by two paths shares one lock', async () => {
  const budget = worstCaseRunUsd().toFixed(6)
  for (const logExists of [true, false]) {
    const dir = mkdtempSync(join(tmpdir(), 'aoh-agent-link-'))
    const real = join(dir, 'real.log')
    const link = join(dir, 'link.log')
    if (logExists) writeFileSync(real, '')
    // A link to the log, made before the log exists in the second case.
    symlinkSync(real, link)
    const paths = Array.from({ length: 12 }, (_, i) => (i % 2 === 0 ? real : link))
    const results = await parallelRunsOn(paths, budget)
    const called = results.filter((result) => result.kind === 'requested').length
    assert.equal(called, 1, `log exists: ${logExists}; ${JSON.stringify(results)}`)
    const started = readFileSync(real, 'utf8').split('\n').filter((line) => line.includes('| paid Claude call started, '))
    assert.equal(started.length, 1)
    assert.ok(!existsSync(`${real}.lock`) && !existsSync(`${link}.lock`), 'the lock is released')
  }
})

test('agent a broken link at the lock name stops with budget_locked within the wait limit', async (t) => {
  await withBackend(t, async ({ env, fetchImpl, actionsLog, hookCalls }) => {
    writeFileSync(actionsLog, '')
    const lock = `${actionsLog}.lock`
    symlinkSync(join(tmpdir(), `aoh-no-such-target-${process.pid}`), lock)
    const client = fakeClaude(toolReply(PLAN))
    const started = Date.now()
    const { result } = await captureStderr(() => runClaudeAgent({ env, clientFor: () => client, fetchImpl, now: () => NOW }))
    const waited = Date.now() - started
    assert.deepEqual(result, { kind: 'no_request', why: 'budget_locked' })
    assert.ok(waited < 3_000, `waited ${waited} ms`)
    assert.equal(client.calls.length, 0)
    assert.equal(hookCalls.length, 0)
    assert.ok(lstatSync(lock).isSymbolicLink(), 'a fresh link is left alone')
  })
})

test('agent a lock dated in the future is taken over', async (t) => {
  await withBackend(t, async ({ env, fetchImpl, actionsLog }) => {
    writeFileSync(actionsLog, '')
    const lock = `${actionsLog}.lock`
    writeFileSync(lock, 'dated by a wrong clock')
    const future = new Date(Date.now() + 60_000)
    utimesSync(lock, future, future)
    const client = fakeClaude(toolReply(PLAN))
    const { result, lines } = await captureStderr(() => runClaudeAgent({ env, clientFor: () => client, fetchImpl, now: () => NOW }))
    assert.equal(result.kind, 'requested')
    assert.equal(client.calls.length, 1)
    assert.deepEqual(
      agentLines(lines).map((line) => line.event),
      ['agent.stale_lock_removed', 'agent.requested'],
    )
    assert.ok(!existsSync(lock))
  })
})

test('agent receipt: a requested run carries model, tool, plan, cost, hook and tools offered', async (t) => {
  await withBackend(t, async ({ env, fetchImpl }) => {
    const client = fakeClaude(toolReply(PLAN))
    const { result, receipt } = await runClaudeAgentWithReceipt({ env, clientFor: () => client, fetchImpl, now: () => NOW })
    assert.equal(result.kind, 'requested')
    assert.deepEqual(receipt, {
      model: AGENT_MODEL,
      tool: PLAN_TOOL_NAME,
      tools_offered: [PLAN_TOOL_NAME],
      plan: PLAN,
      cost_usd: Number(costUsd({ inputTokens: 420, outputTokens: 60 }).toFixed(6)),
      hook: { status: 201, request_id: 1 },
    })
  })
})

test('agent receipt: a refused hook answer keeps the code, and the receipt has no secret, header or chat id', async (t) => {
  await withBackend(t, async ({ env, fetchImpl }) => {
    const client = fakeClaude(toolReply({ ...PLAN, amount: '1.01' }))
    const { receipt } = await runClaudeAgentWithReceipt({ env, clientFor: () => client, fetchImpl, now: () => NOW })
    assert.deepEqual(receipt.hook, { status: 422, code: 'OVER_CAP' })
    const text = JSON.stringify(receipt)
    for (const bad of [KEY, SECRET, 'Bearer', 'x-api-key', String(GROUP), DEFAULT_TASK]) assert.ok(!text.includes(bad), bad)
  })
})

test('agent receipt: a stop with no plan carries what exists and the stop reason', async (t) => {
  await withBackend(t, async ({ env, fetchImpl }) => {
    const client = fakeClaude(toolReply(null))
    const { result, receipt } = await runClaudeAgentWithReceipt({ env, clientFor: () => client, fetchImpl, now: () => NOW })
    assert.equal(result.kind, 'no_request')
    assert.equal(receipt.stop, 'bad_schema')
    assert.equal(receipt.plan, undefined)
    assert.equal(receipt.hook, undefined)
    assert.equal(receipt.model, AGENT_MODEL)
    assert.equal(typeof receipt.cost_usd, 'number')
  })
})

test('agent receipt: an early stop has a receipt with no cost', async (t) => {
  await withBackend(t, async ({ env, fetchImpl }) => {
    const { receipt } = await runClaudeAgentWithReceipt({ env: { ...env, ANTHROPIC_API_KEY: '' }, fetchImpl, now: () => NOW })
    assert.equal(receipt.stop, 'no_key')
    assert.equal(receipt.cost_usd, undefined)
  })
})

test('agent receipt: --check-key prints neither the key nor the hook secret', () => {
  const run = spawnSync('node', [new URL('../../scripts/claude-agent.ts', import.meta.url).pathname, '--check-key'], {
    env: { ...process.env, ANTHROPIC_API_KEY: KEY, AOH_HOOK_SECRET: SECRET },
    encoding: 'utf8',
  })
  assert.equal(run.stdout, 'ANTHROPIC_API_KEY: present\n')
})
