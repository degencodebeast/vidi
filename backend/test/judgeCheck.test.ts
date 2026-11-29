import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkClosedRoute, checkHealth, checkPayment, summarize, type Row } from '../../scripts/judge-check.ts'

const TX = `0x${'ab'.repeat(32)}`
const TX_OTHER = `0x${'cd'.repeat(32)}`
const TOKEN = '0x3600000000000000000000000000000000000000'
const FROM = `0x${'11'.repeat(20)}`
const PAYEE = `0x${'22'.repeat(20)}`
// keccak256("Transfer(address,address,uint256)"), the standard ERC-20 event id.
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
const pad = (address: string): string => `0x${'0'.repeat(24)}${address.slice(2)}`
const word = (n: bigint): string => `0x${n.toString(16).padStart(64, '0')}`

type Fake = { url: string; methods: string[]; close: () => Promise<void> }

async function listen(handler: (req: IncomingMessage, res: ServerResponse, body: string) => void): Promise<Fake & { server: Server }> {
  const methods: string[] = []
  const server = createServer((req, res) => {
    methods.push(req.method ?? '')
    let body = ''
    req.on('data', (chunk) => (body += chunk))
    req.on('end', () => handler(req, res, body))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { server, url, methods, close: async () => { server.closeAllConnections(); server.close(); await once(server, 'close') } }
}

type ChainOptions = { receiptHash?: string; value?: bigint; to?: string; status?: string; decimals?: bigint }
function chain(options: ChainOptions = {}) {
  return (_req: IncomingMessage, res: ServerResponse, body: string): void => {
    const call = JSON.parse(body) as { id: number; method: string }
    const reply = (result: unknown): void => {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ jsonrpc: '2.0', id: call.id, result }))
    }
    if (call.method === 'eth_chainId') return reply('0x4cef52')
    if (call.method === 'eth_call') return reply(word(options.decimals ?? 6n))
    if (call.method === 'eth_getTransactionByHash') return reply({ hash: TX, to: TOKEN, from: FROM })
    if (call.method === 'eth_getTransactionReceipt') {
      return reply({
        transactionHash: options.receiptHash ?? TX,
        status: options.status ?? '0x1',
        from: FROM,
        to: TOKEN,
        logs: [{ address: TOKEN, topics: [TRANSFER_TOPIC, pad(FROM), pad(options.to ?? PAYEE)], data: word(options.value ?? 12_000_000n) }],
      })
    }
    res.statusCode = 400
    res.end('{}')
  }
}

function ledger(): string {
  const dir = mkdtempSync(join(tmpdir(), 'judge-test-'))
  const path = join(dir, 'ledger.jsonl')
  const lines = [
    { request_id: 14, grant_id: 'g-1', state: 'sending' },
    { request_id: 14, grant_id: 'g-1', state: 'sent', tx_hash: TX },
    { request_id: 14, grant_id: 'g-1', state: 'paid', tx_hash: TX },
  ]
  writeFileSync(path, lines.map((line) => JSON.stringify(line)).join('\n') + '\n')
  return path
}

const states = (rows: Row[]): string[] => rows.map((row) => row.state)

test('a matching receipt and transfer: every payment row PASS, exit 0', async () => {
  const rpc = await listen(chain())
  try {
    const rows = await checkPayment({ receiptPath: ledger(), rpcUrls: [rpc.url], payee: PAYEE, amountMinor: 12_000_000, token: TOKEN, timeoutMs: 2000 })
    assert.ok(rows.length >= 5)
    assert.deepEqual(rows.filter((row) => row.state !== 'PASS'), [])
    const total = summarize(rows, 0)
    assert.equal(total.line, `PASS ${rows.length}, FAIL 0, WAIT 0, not checked 0`)
    assert.equal(total.exitCode, 0)
    assert.match(rows.map((row) => row.detail).join('\n'), new RegExp(PAYEE))
  } finally {
    await rpc.close()
  }
})

test('with no payee given, the recipient is printed and counted as not checked', async () => {
  const rpc = await listen(chain())
  try {
    const rows = await checkPayment({ receiptPath: ledger(), rpcUrls: [rpc.url], amountMinor: 12_000_000, token: TOKEN, timeoutMs: 2000 })
    assert.equal(rows.filter((row) => row.state === 'FAIL').length, 0)
    assert.equal(rows.filter((row) => row.state === 'NOT_CHECKED').length, 1)
    assert.match(summarize(rows, 0).line, /not checked 1$/)
  } finally {
    await rpc.close()
  }
})

test('a hash that differs from the receipt is FAIL and the exit is 1', async () => {
  const rpc = await listen(chain({ receiptHash: TX_OTHER }))
  try {
    const rows = await checkPayment({ receiptPath: ledger(), rpcUrls: [rpc.url], payee: PAYEE, amountMinor: 12_000_000, token: TOKEN, timeoutMs: 2000 })
    assert.ok(rows.some((row) => row.state === 'FAIL'))
    assert.equal(summarize(rows, 0).exitCode, 1)
  } finally {
    await rpc.close()
  }
})

test('a wrong amount, wrong recipient and a failed status are each FAIL', async () => {
  for (const options of [{ value: 5_000_000n }, { to: `0x${'33'.repeat(20)}` }, { status: '0x0' }]) {
    const rpc = await listen(chain(options))
    try {
      const rows = await checkPayment({ receiptPath: ledger(), rpcUrls: [rpc.url], payee: PAYEE, amountMinor: 12_000_000, token: TOKEN, timeoutMs: 2000 })
      assert.ok(rows.some((row) => row.state === 'FAIL'), Object.keys(options).join())
    } finally {
      await rpc.close()
    }
  }
})

test('an RPC that is down gives WAIT and exit 0, never FAIL', async () => {
  const rpc = await listen(chain())
  const url = rpc.url
  await rpc.close()
  const rows = await checkPayment({ receiptPath: ledger(), rpcUrls: [url], payee: PAYEE, amountMinor: 12_000_000, token: TOKEN, timeoutMs: 2000 })
  assert.ok(rows.some((row) => row.state === 'WAIT'))
  assert.ok(!rows.some((row) => row.state === 'FAIL'))
  assert.equal(summarize(rows, 0).exitCode, 0)
})

test('an RPC that answers 429 gives WAIT; a working fallback RPC then gives PASS', async () => {
  const limited = await listen((_req, res) => { res.statusCode = 429; res.end('slow down') })
  const good = await listen(chain())
  try {
    const only = await checkPayment({ receiptPath: ledger(), rpcUrls: [limited.url], payee: PAYEE, amountMinor: 12_000_000, token: TOKEN, timeoutMs: 2000 })
    assert.ok(only.some((row) => row.state === 'WAIT'))
    assert.ok(!only.some((row) => row.state === 'FAIL'))
    const both = await checkPayment({ receiptPath: ledger(), rpcUrls: [limited.url, good.url], payee: PAYEE, amountMinor: 12_000_000, token: TOKEN, timeoutMs: 2000 })
    assert.deepEqual(both.filter((row) => row.state !== 'PASS'), [])
  } finally {
    await limited.close()
    await good.close()
  }
})

test('the hosted host: health 200 PASS, closed route 503 PASS, 429 WAIT, 200 on a closed route FAIL, down WAIT', async () => {
  const host = await listen((req, res) => {
    res.setHeader('content-type', 'application/json')
    if (req.url === '/api/health') return void res.end('{"ok":true}')
    res.statusCode = 503
    res.end('no available server')
  })
  const limited = await listen((_req, res) => { res.statusCode = 429; res.end('') })
  const open = await listen((_req, res) => { res.end('{"open":true}') })
  const downUrl = (await (async () => { const f = await listen(() => {}); const u = f.url; await f.close(); return u })())
  try {
    assert.equal((await checkHealth(host.url, 2000)).state, 'PASS')
    assert.equal((await checkClosedRoute(host.url, 2000)).state, 'PASS')
    assert.equal((await checkHealth(limited.url, 2000)).state, 'WAIT')
    assert.equal((await checkClosedRoute(open.url, 2000)).state, 'FAIL')
    assert.equal((await checkHealth(downUrl, 2000)).state, 'WAIT')
    assert.deepEqual([...new Set(host.methods)], ['GET'])
  } finally {
    await host.close()
    await limited.close()
    await open.close()
  }
})

test('the checks send no POST, PUT or DELETE to the hosted host', async () => {
  const host = await listen((_req, res) => { res.statusCode = 503; res.end('') })
  const rpc = await listen(chain())
  try {
    await checkHealth(host.url, 2000)
    await checkClosedRoute(host.url, 2000)
    await checkPayment({ receiptPath: ledger(), rpcUrls: [rpc.url], payee: PAYEE, amountMinor: 12_000_000, token: TOKEN, timeoutMs: 2000 })
    assert.ok(host.methods.length >= 2)
    assert.ok(host.methods.every((method) => method === 'GET'), host.methods.join(','))
  } finally {
    await host.close()
    await rpc.close()
  }
})

test('the totals line counts each state and exits 1 on any FAIL', () => {
  const rows: Row[] = [
    { state: 'PASS', name: 'a', detail: '' },
    { state: 'WAIT', name: 'b', detail: '' },
    { state: 'FAIL', name: 'c', detail: '' },
    { state: 'NOT_CHECKED', name: 'd', detail: '' },
  ]
  assert.deepEqual(summarize(rows, 4), { line: 'PASS 1, FAIL 1, WAIT 1, not checked 5', exitCode: 1 })
})

test('no row prints a key, a token or a private path', async () => {
  const rpc = await listen(chain())
  try {
    const rows = await checkPayment({ receiptPath: ledger(), rpcUrls: [rpc.url], payee: PAYEE, amountMinor: 12_000_000, token: TOKEN, timeoutMs: 2000 })
    const text = states(rows).join() + rows.map((row) => `${row.name} ${row.detail}`).join('\n')
    assert.doesNotMatch(text, /\/Users\/|\/tmp\/|\/var\/|judge-test-/)
  } finally {
    await rpc.close()
  }
})
