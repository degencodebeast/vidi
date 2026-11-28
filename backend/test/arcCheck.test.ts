import { test } from 'node:test'
import assert from 'node:assert/strict'
import { arcCheckFromEnv } from '../src/arcCheck.ts'

// §9 TC83: the backend's chain check logs one line per check, `transfer.check {result, ms}`, and
// no key, address, RPC URL or RPC body. A fake RPC answers; nothing touches the network.

const SPENDER = `0x${'5a'.repeat(20)}`
const PAYEE = `0x${'b7'.repeat(20)}`
const RPC_URL = 'https://rpc.example.test/secret-path-token'
const TX = `0x${'e4'.repeat(32)}`
const RPC_BODY_MARK = 'rpc-body-mark-never-in-a-log'

async function captureStderr(run: () => Promise<void>): Promise<string[]> {
  const chunks: string[] = []
  const write = process.stderr.write.bind(process.stderr)
  process.stderr.write = ((chunk: unknown) => (chunks.push(String(chunk)), true)) as typeof process.stderr.write
  try {
    await run()
  } finally {
    process.stderr.write = write
  }
  return chunks.join('').split('\n').filter((line) => line.trim() !== '')
}

/** Answers every call with an RPC error whose body carries a mark, so a leak shows. */
const erroringRpc = (async (_url: unknown, init?: RequestInit) => {
  const body = JSON.parse(String(init?.body)) as { id: number }
  return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32000, message: RPC_BODY_MARK } }), {
    headers: { 'content-type': 'application/json' },
  })
}) as typeof fetch

test('transfer check logs one line with its result and time only', async () => {
  const lines = await captureStderr(async () => {
    const check = arcCheckFromEnv(
      { GG_ARC_SPENDER_ADDRESS: SPENDER, GG_ARC_PAYEE_ADDRESS: PAYEE, GG_ARC_RPC_URL: RPC_URL },
      { fetchFn: erroringRpc, timeoutMs: 2_000 },
    )
    assert.ok(check !== undefined)
    assert.equal(await check({ txHash: TX, amountMinor: 12_000_000, currency: 'USDC', consumedAt: new Date() }), 'not_checked')
  })
  const events = lines.map((line) => JSON.parse(line) as Record<string, unknown>)
  const checks = events.filter((event) => event.event === 'transfer.check')
  assert.equal(checks.length, 1)
  const [line] = checks
  assert.deepEqual(Object.keys(line ?? {}).sort(), ['at', 'event', 'level', 'ms', 'result'])
  assert.equal(line?.result, 'not_checked')
  assert.equal(typeof line?.ms, 'number')
  const text = lines.join('\n').toLowerCase()
  for (const secret of [SPENDER, PAYEE, RPC_URL, 'secret-path-token', RPC_BODY_MARK, TX]) {
    assert.ok(!text.includes(secret.toLowerCase()), `no ${secret} in the log`)
  }
})

test('transfer check off names the setting and never its value', async () => {
  const bad = 'not-an-address-value-mark'
  const lines = await captureStderr(async () => {
    assert.equal(arcCheckFromEnv({ GG_ARC_SPENDER_ADDRESS: SPENDER, GG_ARC_PAYEE_ADDRESS: bad }), undefined)
  })
  assert.equal(lines.length, 1)
  const event = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>
  assert.deepEqual([event.event, event.setting], ['transfer.check_off', 'GG_ARC_PAYEE_ADDRESS'])
  assert.ok(!lines.join('').includes(bad) && !lines.join('').toLowerCase().includes(SPENDER))
})
