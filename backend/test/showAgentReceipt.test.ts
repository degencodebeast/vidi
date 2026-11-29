import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { renderReceipt } from '../../scripts/show-agent-receipt.ts'

const VIEWER = new URL('../../scripts/show-agent-receipt.ts', import.meta.url).pathname
const FAKE_KEY = 'sk-ant-fake-key-never-printed-1111'
const FAKE_SECRET = 'fake-hook-secret-never-printed-2222'
const CHAT_ID = '-1001234567890'

const base = {
  kind: 'requested',
  receipt: {
    model: 'claude-haiku-5-5',
    tool: 'submit_spend_request',
    tools_offered: ['submit_spend_request'],
    plan: { payee: 'Northwind Hosting', amount: '12', currency: 'USDC', reason: 'Renew hosting (test data)' },
    cost_usd: 0.000812,
    hook: { status: 201, request_id: 12 },
  },
}

const REQUESTED = base
const REFUSED = { ...base, receipt: { ...base.receipt, hook: { status: 422, code: 'OVER_CAP' } } }
const NO_PLAN = {
  kind: 'no_request',
  why: 'no_tool_block',
  receipt: { model: 'claude-haiku-5-5', tool: 'submit_spend_request', tools_offered: ['submit_spend_request'], cost_usd: 0.0004, stop: 'no_tool_block' },
}

test('viewer prints the five lines for a requested run', () => {
  assert.equal(
    renderReceipt(REQUESTED),
    [
      'AGENT: Claude agent (test data)',
      'model: claude-haiku-5-5, USD 0.000812',
      'tools it has: submit_spend_request (no approve tool)',
      'tool call: submit_spend_request(payee="Northwind Hosting", amount="12", currency="USDC", reason="Renew hosting (test data)")',
      'sent to Vidi: 201, request #12, waiting for the glasses',
    ].join('\n'),
  )
})

test('viewer prints REFUSED and the code for a refused hook answer', () => {
  const lines = renderReceipt(REFUSED).split('\n')
  assert.equal(lines.length, 5)
  assert.equal(lines[4], 'sent to Vidi: 422 REFUSED OVER_CAP')
})

test('viewer prints a stop with no plan and invents nothing', () => {
  assert.equal(
    renderReceipt(NO_PLAN),
    [
      'AGENT: Claude agent (test data)',
      'model: claude-haiku-5-5, USD 0.000400',
      'tools it has: submit_spend_request (no approve tool)',
      'tool call: none',
      'sent to Vidi: nothing sent (stopped: no_tool_block)',
    ].join('\n'),
  )
})

test('no approve tool is claimed only for exactly the one request tool', () => {
  const two = { ...base, receipt: { ...base.receipt, tools_offered: ['submit_spend_request', 'approve'] } }
  assert.match(renderReceipt(two), /^tools it has: submit_spend_request, approve$/m)
  const other = { ...base, receipt: { ...base.receipt, tools_offered: ['approve'] } }
  assert.match(renderReceipt(other), /^tools it has: approve$/m)
  const none = { ...base, receipt: { ...base.receipt, tools_offered: [] } }
  assert.match(renderReceipt(none), /^tools it has: none$/m)
})

test('each value is cut at 90 characters', () => {
  const long = 'x'.repeat(200)
  const out = renderReceipt({ ...base, receipt: { ...base.receipt, plan: { ...base.receipt.plan, reason: long } } })
  assert.ok(out.includes(`reason="${'x'.repeat(89)}…"`))
  assert.ok(!out.includes('x'.repeat(91)))
})

test('colour is added only when asked, AGENT bold and REFUSED red', () => {
  assert.ok(!renderReceipt(REFUSED).includes('\u001b['))
  const coloured = renderReceipt(REFUSED, { color: true })
  assert.ok(coloured.startsWith('\u001b[1mAGENT\u001b[0m: '))
  assert.ok(coloured.includes('\u001b[31mREFUSED\u001b[0m'))
})

test('a value with escape or line-break characters cannot add lines or colour', () => {
  const evil = { ...base, receipt: { ...base.receipt, plan: { ...base.receipt.plan, payee: 'A\nsent to Vidi: 201\u001b[31m' } } }
  const out = renderReceipt(evil)
  assert.equal(out.split('\n').length, 5)
  assert.ok(!out.includes('\u001b'))
})

test('viewer reads stdin and a file, plain when piped, and leaks no env secret', () => {
  const env: NodeJS.ProcessEnv = { ...process.env, ANTHROPIC_API_KEY: FAKE_KEY, AOH_HOOK_SECRET: FAKE_SECRET, TELEGRAM_CHAT_ID: CHAT_ID }
  delete env.NO_COLOR
  const withChat = { ...REQUESTED, extra: { chat_id: CHAT_ID, authorization: `Bearer ${FAKE_KEY}` } }
  const viaStdin = spawnSync('node', [VIEWER], { input: JSON.stringify(REQUESTED), env, encoding: 'utf8' })
  assert.equal(viaStdin.status, 0, viaStdin.stderr)
  assert.equal(viaStdin.stdout, `${renderReceipt(REQUESTED)}\n`)
  const dir = mkdtempSync(join(tmpdir(), 'aoh-viewer-'))
  const file = join(dir, 'run.json')
  writeFileSync(file, JSON.stringify(withChat))
  const viaFile = spawnSync('node', [VIEWER, file], { env, encoding: 'utf8' })
  assert.equal(viaFile.status, 0, viaFile.stderr)
  for (const out of [viaStdin.stdout, viaFile.stdout]) {
    assert.ok(!out.includes('\u001b'))
    for (const bad of [FAKE_KEY, FAKE_SECRET, 'Bearer', CHAT_ID]) assert.ok(!out.includes(bad), bad)
  }
})

test('viewer says so for input that is not a receipt', () => {
  const run = spawnSync('node', [VIEWER], { input: 'not json', encoding: 'utf8' })
  assert.equal(run.status, 1)
  assert.equal(run.stdout, '')
  assert.match(run.stderr, /no receipt/)
  const noReceipt = spawnSync('node', [VIEWER], { input: '{"kind":"requested"}', encoding: 'utf8' })
  assert.equal(noReceipt.status, 1)
})

test('cost prints with 6 decimals', () => {
  const at = (cost_usd: number) => renderReceipt({ ...base, receipt: { ...base.receipt, cost_usd } }).split('\n')[1]
  assert.equal(at(0.00006), 'model: claude-haiku-5-5, USD 0.000060')
  assert.equal(at(0.00004), 'model: claude-haiku-5-5, USD 0.000040')
})

test('a receipt with no tool or missing plan fields invents nothing', () => {
  const { tool: _tool, ...noTool } = base.receipt
  const out = renderReceipt({ ...base, receipt: { ...noTool, plan: { payee: 'Northwind Hosting' } } })
  const call = out.split('\n')[3] ?? ''
  assert.ok(!call.includes('submit_spend_request'))
  assert.equal(call, 'tool call: unknown tool(payee="Northwind Hosting", amount=missing, currency=missing, reason=missing)')
})

test('hook_unreachable says no answer, other stops say nothing sent', () => {
  const stopped = (stop: string) => renderReceipt({ kind: 'no_request', receipt: { model: 'm', tools_offered: [], stop } }).split('\n')[4]
  assert.equal(stopped('hook_unreachable'), 'sent to Vidi: no answer (stopped: hook_unreachable)')
  assert.equal(stopped('no_tool_block'), 'sent to Vidi: nothing sent (stopped: no_tool_block)')
})

test('bidi control characters become spaces', () => {
  const evil = '\u202aa\u202eb\u2066c\u2069d\u200ee\u200ff'
  const out = renderReceipt({ ...base, receipt: { ...base.receipt, plan: { ...base.receipt.plan, payee: evil } } })
  assert.ok(out.includes('payee=" a b c d e f"'))
  assert.ok(!/[\u202a-\u202e\u2066-\u2069\u200e\u200f]/.test(out))
})

test('a cut never splits an emoji', () => {
  const reason = `${'x'.repeat(88)}😀😀😀`
  const out = renderReceipt({ ...base, receipt: { ...base.receipt, plan: { ...base.receipt.plan, reason } } })
  assert.ok(out.includes(`reason="${'x'.repeat(88)}😀…"`))
  assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(out))
  const edge = renderReceipt({ ...base, receipt: { ...base.receipt, plan: { ...base.receipt.plan, reason: `${'x'.repeat(89)}😀` } } })
  assert.ok(edge.includes(`reason="${'x'.repeat(89)}😀"`))
})

test('every Bidi_Control code point is removed from the output', () => {
  const all = '؜‎‏‪‫‬‭‮⁦⁧⁨⁩'
  const out = renderReceipt({ ...base, receipt: { ...base.receipt, plan: { ...base.receipt.plan, payee: `a${all}b`, reason: `c${all}d` } } })
  assert.ok(!/\p{Bidi_Control}/u.test(out))
})
