import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkClosedRoute, checkHealth, checkPayment, headerLines, settingsFromEnv, summarize, type Row } from '../../scripts/judge-check.ts'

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

type ChainOptions = {
  receiptHash?: string
  value?: bigint
  to?: string
  status?: string
  decimals?: bigint
  txNull?: boolean
  noBlock?: boolean
  log?: Record<string, unknown>
  decimalsRaw?: string
  dropFromReceipt?: string
  txRaw?: unknown
  blockRaw?: unknown
}
function chain(options: ChainOptions = {}) {
  return (_req: IncomingMessage, res: ServerResponse, body: string): void => {
    const call = JSON.parse(body) as { id: number; method: string }
    const reply = (result: unknown): void => {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ jsonrpc: '2.0', id: call.id, result }))
    }
    if (call.method === 'eth_chainId') return reply('0x4cef52')
    if (call.method === 'eth_blockNumber') {
      if (options.noBlock === true) { res.statusCode = 500; return void res.end('') }
      return reply(options.blockRaw ?? '0x10')
    }
    if (call.method === 'eth_call') return reply(options.decimalsRaw ?? word(options.decimals ?? 6n))
    if (call.method === 'eth_getTransactionByHash') return reply(options.txNull === true ? null : 'txRaw' in options ? options.txRaw : { hash: TX, to: TOKEN, from: FROM })
    if (call.method === 'eth_getTransactionReceipt') {
      const full: Record<string, unknown> = {
        transactionHash: options.receiptHash ?? TX,
        status: options.status ?? '0x1',
        from: FROM,
        to: TOKEN,
        logs: [{ address: TOKEN, topics: [TRANSFER_TOPIC, pad(FROM), pad(options.to ?? PAYEE)], data: word(options.value ?? 12_000_000n), ...options.log }],
      }
      if (options.dropFromReceipt !== undefined) delete full[options.dropFromReceipt]
      return reply(full)
    }
    res.statusCode = 400
    res.end('{}')
  }
}

function ledger(hash: string = TX): string {
  const dir = mkdtempSync(join(tmpdir(), 'judge-test-'))
  const path = join(dir, 'ledger.jsonl')
  const lines = [
    { request_id: 14, grant_id: 'g-1', state: 'sending' },
    { request_id: 14, grant_id: 'g-1', state: 'sent', tx_hash: hash },
    { request_id: 14, grant_id: 'g-1', state: 'paid', tx_hash: hash },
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

const PAYMENT = { payee: PAYEE, amountMinor: 12_000_000, token: TOKEN, timeoutMs: 2000 }

test('M1: a closed route answering a JSON 404 is FAIL, a plain 404 is PASS and says so', async () => {
  const json404 = await listen((_req, res) => { res.statusCode = 404; res.setHeader('content-type', 'application/json'); res.end('{"state":"unknown"}') })
  const plain404 = await listen((_req, res) => { res.statusCode = 404; res.end('404 page not found') })
  try {
    assert.equal((await checkClosedRoute(json404.url, 2000)).state, 'FAIL')
    const plain = await checkClosedRoute(plain404.url, 2000)
    assert.equal(plain.state, 'PASS')
    assert.match(plain.detail, /not JSON/)
  } finally {
    await json404.close()
    await plain404.close()
  }
})

test('M2: a well-formed hash that is not on chain is FAIL when the RPC answers a block number', async () => {
  const rpc = await listen(chain({ txNull: true }))
  try {
    const rows = await checkPayment({ receiptPath: ledger(), rpcUrls: [rpc.url], ...PAYMENT })
    assert.ok(rows.some((row) => row.state === 'FAIL' && /not on chain/.test(row.detail)))
    assert.equal(summarize(rows, 0).exitCode, 1)
  } finally {
    await rpc.close()
  }
})

test('M2: a hash that is not on chain gives WAIT when the block number read fails too', async () => {
  const rpc = await listen(chain({ txNull: true, noBlock: true }))
  try {
    const rows = await checkPayment({ receiptPath: ledger(), rpcUrls: [rpc.url], ...PAYMENT })
    assert.ok(rows.some((row) => row.state === 'WAIT'))
    assert.ok(!rows.some((row) => row.state === 'FAIL'))
    assert.equal(summarize(rows, 0).exitCode, 0)
  } finally {
    await rpc.close()
  }
})

test('M2: a malformed receipt hash is FAIL before any RPC call', async () => {
  const rpc = await listen(chain())
  try {
    for (const bad of ['0x1234', 'nothex', `0x${'zz'.repeat(32)}`]) {
      const rows = await checkPayment({ receiptPath: ledger(bad), rpcUrls: [rpc.url], ...PAYMENT })
      assert.ok(rows.some((row) => row.state === 'FAIL'), bad)
    }
    assert.deepEqual(rpc.methods, [])
  } finally {
    await rpc.close()
  }
})

test('L3: bad RPC data gives WAIT with "malformed answer" and never throws or passes', async () => {
  const cases: ChainOptions[] = [
    { log: { data: '0x' } },
    { log: { data: '0x01' } },
    { log: { topics: [TRANSFER_TOPIC, pad(FROM)] } },
    { log: { topics: [TRANSFER_TOPIC, pad(FROM), `0x${'ff'.repeat(32)}`] } },
    { decimalsRaw: '0x' },
    { decimalsRaw: 'nope' },
  ]
  for (const [index, options] of cases.entries()) {
    const rpc = await listen(chain(options))
    try {
      const rows = await checkPayment({ receiptPath: ledger(), rpcUrls: [rpc.url], ...PAYMENT })
      assert.ok(rows.some((row) => row.state === 'WAIT' && /malformed answer/.test(row.detail)), `case ${index}`)
      assert.ok(!rows.some((row) => row.state === 'FAIL'), `case ${index}`)
      assert.ok(!rows.some((row) => /amount is the approved amount/.test(row.name) && row.state === 'PASS'), `case ${index}`)
    } finally {
      await rpc.close()
    }
  }
})

test('L3: a bad JUDGE_* setting is FAIL "bad setting <name>"', () => {
  for (const [name, value] of [['JUDGE_AMOUNT_MINOR', 'abc'], ['JUDGE_AMOUNT_MINOR', '-5'], ['JUDGE_AMOUNT_MINOR', '1.5'], ['JUDGE_PAYEE', '0x12']] as const) {
    const made = settingsFromEnv({ [name]: value })
    assert.equal(made.ok, false, name)
    if (!made.ok) {
      assert.equal(made.row.state, 'FAIL')
      assert.match(made.row.detail, new RegExp(`bad setting ${name}`))
      assert.equal(summarize([made.row], 0).exitCode, 1)
    }
  }
  const good = settingsFromEnv({ JUDGE_AMOUNT_MINOR: '12000000', JUDGE_PAYEE: PAYEE })
  assert.equal(good.ok, true)
})

test('L3: a bad payee or amount handed to checkPayment is FAIL, not a throw', async () => {
  const rows = await checkPayment({ receiptPath: ledger(), rpcUrls: ['http://127.0.0.1:9'], payee: '0x12', timeoutMs: 500 })
  assert.ok(rows.some((row) => row.state === 'FAIL' && /bad setting JUDGE_PAYEE/.test(row.detail)))
})

test('a closed route that answers a 5xx other than 503 is WAIT, not FAIL', async () => {
  const bad = await listen((_req, res) => { res.statusCode = 502; res.end('bad gateway') })
  try {
    assert.equal((await checkClosedRoute(bad.url, 2000)).state, 'WAIT')
  } finally {
    await bad.close()
  }
})

const SECRET = 'sk-test-0123456789abcdef-never-printed'

test('L-D: a receipt file that is not JSON prints a fixed message, never its contents or a path', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'judge-test-'))
  const jsonl = join(dir, 'bad.jsonl')
  writeFileSync(jsonl, `{"state":"sending"}\n${SECRET} not json\n`)
  const json = join(dir, 'bad.json')
  writeFileSync(json, `{ ${SECRET} `)
  for (const path of [jsonl, json, join(dir, 'missing.json')]) {
    const rows = await checkPayment({ receiptPath: path, rpcUrls: ['http://127.0.0.1:9'], ...PAYMENT })
    assert.equal(rows[0]?.state, 'FAIL')
    const text = rows.map((row) => `${row.name} ${row.detail}`).join('\n')
    assert.doesNotMatch(text, new RegExp(`${SECRET}|judge-test-|/tmp|/var`))
  }
  const rows = await checkPayment({ receiptPath: jsonl, rpcUrls: ['http://127.0.0.1:9'], ...PAYMENT })
  assert.match(rows[0]?.detail ?? '', /line 2/)
})

test('L-D: a receipt field that is not a plain id is not printed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'judge-test-'))
  const path = join(dir, 'r.json')
  writeFileSync(path, JSON.stringify({ tx_hash: TX, grant_id: `${SECRET} with spaces` }))
  const rpc = await listen(chain())
  try {
    const rows = await checkPayment({ receiptPath: path, rpcUrls: [rpc.url], ...PAYMENT })
    assert.doesNotMatch(rows.map((row) => row.detail).join('\n'), new RegExp(SECRET))
  } finally {
    await rpc.close()
  }
})

test('L-C: a bad JUDGE_HOST, JUDGE_RPC_URL or JUDGE_FALLBACK_RPC_URL is FAIL "bad setting <name>"', () => {
  for (const name of ['JUDGE_HOST', 'JUDGE_RPC_URL', 'JUDGE_FALLBACK_RPC_URL']) {
    for (const value of ['not a url', 'ftp://example.com', '', 'file:///etc/passwd']) {
      const made = settingsFromEnv({ [name]: value })
      assert.equal(made.ok, false, `${name}=${value}`)
      if (!made.ok) assert.match(made.row.detail, new RegExp(`bad setting ${name}`))
    }
    assert.equal(settingsFromEnv({ [name]: 'https://example.com/x' }).ok, true)
    assert.equal(settingsFromEnv({ [name]: 'http://127.0.0.1:8545' }).ok, true)
  }
})

test('L-A: answers with a missing logs field, a missing status, a non-object transaction or a non-hex block number are WAIT "malformed answer"', async () => {
  const cases: ChainOptions[] = [
    { dropFromReceipt: 'logs' },
    { dropFromReceipt: 'status' },
    { txRaw: 'nope' },
    { txRaw: 5 },
    { txNull: true, blockRaw: 'soon' },
    { txNull: true, blockRaw: {} },
  ]
  for (const [index, options] of cases.entries()) {
    const rpc = await listen(chain(options))
    try {
      const rows = await checkPayment({ receiptPath: ledger(), rpcUrls: [rpc.url], ...PAYMENT })
      assert.ok(rows.some((row) => row.state === 'WAIT' && /malformed answer/.test(row.detail)), `case ${index}`)
      assert.ok(!rows.some((row) => row.state === 'FAIL'), `case ${index}`)
    } finally {
      await rpc.close()
    }
  }
})

test('L-A: the hash row prints the chain hash from the transaction body, not the receipt hash twice', async () => {
  const rpc = await listen((_req, res, body) => {
    const call = JSON.parse(body) as { id: number; method: string }
    const reply = (result: unknown): void => { res.end(JSON.stringify({ jsonrpc: '2.0', id: call.id, result })) }
    if (call.method === 'eth_chainId') return reply('0x4cef52')
    if (call.method === 'eth_getTransactionByHash') return reply({ hash: TX_OTHER })
    return chain()(_req, res, body)
  })
  try {
    const rows = await checkPayment({ receiptPath: ledger(), rpcUrls: [rpc.url], ...PAYMENT })
    const hashRow = rows.find((row) => /receipt hash/.test(row.name))
    assert.equal(hashRow?.state, 'FAIL')
    assert.match(hashRow?.detail ?? '', new RegExp(TX_OTHER))
  } finally {
    await rpc.close()
  }
})

const KEY = 'sk-apikey-789'

test('R4-1: a URL with a user name or password is a bad setting', () => {
  for (const name of ['JUDGE_HOST', 'JUDGE_RPC_URL', 'JUDGE_FALLBACK_RPC_URL']) {
    for (const value of [`https://user:${KEY}@example.com/x`, `https://${KEY}@example.com`]) {
      const made = settingsFromEnv({ [name]: value })
      assert.equal(made.ok, false, `${name}=${value}`)
      if (!made.ok) assert.doesNotMatch(made.row.detail, new RegExp(KEY))
    }
  }
})

test('R4-1: the header prints the default URLs and hides every custom URL or path', () => {
  const plain = headerLines({}).join('\n')
  assert.match(plain, /https:\/\/rpc\.testnet\.arc\.io/)
  assert.match(plain, /glancegate\.169\.58\.102\.224\.sslip\.io/)
  assert.match(plain, /evidence\/arc\/transfer-ledger\.jsonl/)
  const custom = headerLines({
    JUDGE_HOST: `https://host.example/${KEY}`,
    JUDGE_RPC_URL: `https://rpc.example/v2/${KEY}`,
    JUDGE_FALLBACK_RPC_URL: `https://fallback.example/${KEY}`,
    JUDGE_RECEIPT: `../../Users/someone-private/${KEY}/receipt.json`,
  }).join('\n')
  assert.doesNotMatch(custom, new RegExp(`${KEY}|example|someone-private|Users`))
  assert.match(custom, /\(a custom URL\)/)
  assert.match(custom, /\(a custom path\)/)
  const relative = headerLines({ JUDGE_RECEIPT: 'evidence/take/receipt-12.json' }).join('\n')
  assert.doesNotMatch(relative, /receipt-12/)
})

test('R4-2: a bad setting hides URLs in the header too', () => {
  const text = headerLines({ JUDGE_RPC_URL: `ftp://${KEY}` }).join('\n')
  assert.doesNotMatch(text, new RegExp(KEY))
})

test('R4-3: receipt fields print only in known shapes, never an array, object or secret-looking value', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'judge-test-'))
  const path = join(dir, 'r.json')
  writeFileSync(path, JSON.stringify({
    tx_hash: TX,
    request_id: `${KEY}`,
    grant_id: 'sk-live-not-a-uuid',
    decision: 'sk-live-abcdef0123456789',
    terms_hash: { secret: KEY },
    nonce: ['sk-ARR'],
  }))
  const rpc = await listen(chain())
  try {
    const rows = await checkPayment({ receiptPath: path, rpcUrls: [rpc.url], ...PAYMENT })
    const text = rows.map((row) => `${row.name} ${row.detail}`).join('\n')
    assert.doesNotMatch(text, /sk-|secret|apikey/)
    assert.match(rows[0]?.detail ?? '', /decision=\(not shown\)/)
  } finally {
    await rpc.close()
  }
})

test('R4-3: receipt fields in the known shapes are printed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'judge-test-'))
  const path = join(dir, 'r.json')
  writeFileSync(path, JSON.stringify({
    tx_hash: TX,
    request_id: 12,
    grant_id: '96d45af3-4d2f-4d57-9616-73c000d058bc',
    decision: 'approved',
    terms_hash: 'ab'.repeat(32),
    nonce: '0x1f',
  }))
  const rpc = await listen(chain())
  try {
    const rows = await checkPayment({ receiptPath: path, rpcUrls: [rpc.url], ...PAYMENT })
    const detail = rows[0]?.detail ?? ''
    for (const part of ['request_id=12', 'grant_id=96d45af3-4d2f-4d57-9616-73c000d058bc', 'decision=approved', `terms_hash=${'ab'.repeat(32)}`, 'nonce=0x1f']) assert.ok(detail.includes(part), part)
  } finally {
    await rpc.close()
  }
})

test('R4-3: chain values that are not the expected shape are not printed', async () => {
  const rpc = await listen(chain({ receiptHash: `0xsk-live-secret`, status: 'sk-live-status' }))
  try {
    const rows = await checkPayment({ receiptPath: ledger(), rpcUrls: [rpc.url], ...PAYMENT })
    assert.doesNotMatch(rows.map((row) => row.detail).join('\n'), /sk-live/)
  } finally {
    await rpc.close()
  }
})
