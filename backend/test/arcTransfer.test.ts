import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { appendFileSync, chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ARC_CHAIN_ID,
  ARC_EXPLORER_TX,
  ARC_RPC_DEFAULT,
  ARC_USDC_DEFAULT,
  UNKNOWN_LINE,
  payGrant,
  type ArcAppend,
  type ArcClient,
  type ArcEnv,
  type Hex,
} from '../../scripts/arcTransfer.ts'
import { runConsumeArc, runGrant } from '../../scripts/spender.ts'
import { startHttp } from '../src/http.ts'
import { DecisionStore } from '../src/store.ts'
import { termsHash, type Terms } from '../src/terms.ts'

const GROUP = -100
const APPROVER = '11'
const TEAMMATE = '22'
const T0 = new Date('2026-11-27T10:00:00.000Z')
const T1 = new Date('2026-11-27T10:00:01.000Z')
const T2 = new Date('2026-11-27T10:00:02.000Z')
const T3 = new Date('2026-11-27T10:00:03.000Z')
const GRANT = 'b'.repeat(32)
const KEY = `0x${'1f'.repeat(32)}` as Hex
const PAYEE = '0x1111111111111111111111111111111111111111' as Hex
const TX = `0x${'ab'.repeat(32)}` as Hex

type Fake = {
  client: ArcClient
  transfers: { token: Hex; to: Hex; amount: bigint }[]
  waits: Hex[]
  keys: string[]
  clientFor: (input: { rpcUrl: string; key: Hex }) => ArcClient
}

type FakeAnswers = {
  chainId?: number
  symbol?: string
  decimals?: number
  transfer?: () => Promise<Hex>
  receipt?: (hash: Hex) => Promise<'success' | 'reverted'>
}

function fakeClient(answers: FakeAnswers = {}): Fake {
  const transfers: Fake['transfers'] = []
  const waits: Hex[] = []
  const keys: string[] = []
  const client: ArcClient = {
    chainId: async () => answers.chainId ?? ARC_CHAIN_ID,
    symbol: async () => answers.symbol ?? 'USDC',
    decimals: async () => answers.decimals ?? 6,
    transfer: async (input) => {
      transfers.push(input)
      return (answers.transfer ?? (async () => TX))()
    },
    waitForReceipt: async ({ hash }) => {
      waits.push(hash)
      return (answers.receipt ?? (async () => 'success' as const))(hash)
    },
  }
  return {
    client,
    transfers,
    waits,
    keys,
    clientFor: ({ key }) => {
      keys.push(key)
      return client
    },
  }
}

type Paths = { dir: string; actionsLog: string; transfers: string }

function paths(): Paths {
  const dir = mkdtempSync(join(tmpdir(), 'aoh-arc-'))
  return { dir, actionsLog: join(dir, 'ACTIONS.log'), transfers: join(dir, 'arc-transfers.jsonl') }
}

function env(p: Paths, extra: Partial<ArcEnv> = {}): ArcEnv {
  return { GG_ARC_SPENDER_KEY: KEY, GG_ARC_PAYEE_ADDRESS: PAYEE, AOH_ACTIONS_LOG: p.actionsLog, ...extra }
}

function readLines(path: string): string[] {
  return existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter((line) => line !== '') : []
}

function pay(p: Paths, fake: Fake, overrides: Partial<Parameters<typeof payGrant>[0]> = {}) {
  const posted: string[] = []
  const run = payGrant({
    env: env(p),
    requestId: 1,
    grantId: GRANT,
    amountMinor: 7_800_000,
    currency: 'USDC',
    clientFor: fake.clientFor,
    postLine: (line) => {
      posted.push(line)
    },
    transfersPath: p.transfers,
    now: () => T3,
    ...overrides,
  })
  return { run, posted }
}

const TERMS_TEXT = '7,800 USDC to Test Vendor A: Q4 hosting'
const TERMS: Terms = { amountMinor: 7_800_000_000, currency: 'USDC', payee: 'Test Vendor A', reason: 'Q4 hosting' }

type Server = { store: DecisionStore; base: string; receipts: string }

async function withServer(t: TestContext, run: (server: Server) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'aoh-arc-spender-'))
  const store = new DecisionStore(join(dir, 'decisions.db'), { refusalsPath: join(dir, 'refusals.log') })
  const server = startHttp({ store, port: 0 })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  t.after(async () => {
    await new Promise<void>((done) => server.close(() => done()))
    store.close()
  })
  await run({ store, base: `http://127.0.0.1:${address.port}`, receipts: join(dir, 'receipts.jsonl') })
}

function approved(store: DecisionStore, terms: Terms, grantId: string): number {
  const requestId = store.create({
    chatId: GROUP,
    requester: TEAMMATE,
    requesterKind: 'human',
    requestMessageId: 5,
    terms,
    now: T0,
    valid: true,
    actor: TEAMMATE,
    source: 'telegram',
  }).requestId
  const approving = store.approve({
    requestId,
    attemptId: `attempt-${grantId.slice(0, 4)}`,
    termsHash: termsHash(terms),
    version: 1,
    paired: true,
    approver: true,
    actor: APPROVER,
    source: 'lens',
    now: T1,
  })
  assert.equal(approving.state, 'approving')
  assert.equal(store.timer({ requestId, attemptId: `attempt-${grantId.slice(0, 4)}`, grantId, now: T2 }).state, 'approved')
  return requestId
}

test('arc transfer sends only after a 200 consume', async (t) => {
  await withServer(t, async ({ store, base, receipts }) => {
    const p = paths()
    const fake = fakeClient()
    const arc = { env: env(p), clientFor: fake.clientFor, postLine: () => {}, transfersPath: p.transfers, now: () => T3 }

    // A grant revoked by a hold: consume answers 409, so nothing is sent.
    const heldId = approved(store, TERMS, 'c'.repeat(32))
    assert.equal((await runGrant(heldId, TERMS_TEXT, { base, receipts, maxPolls: 1 })).state, 'granted')
    store.hold({ requestId: heldId, termsHash: termsHash(TERMS), version: 1, approver: true, actor: APPROVER, actorName: APPROVER, source: 'telegram', now: T3 })
    const held = await runConsumeArc(heldId, TERMS_TEXT, { base, receipts }, arc)
    assert.equal(held.receipt?.state, 'held_after_approval')
    assert.equal(held.receipt?.spent, false)
    assert.equal(held.arc.kind, 'not_sent')
    assert.equal(fake.transfers.length, 0, 'no transfer after a 409 consume')
    assert.deepEqual(readLines(p.actionsLog), [], 'no ACTIONS.log line without a send')

    // No granted receipt at all: no consume, no send.
    const noGrant = await runConsumeArc(99, TERMS_TEXT, { base, receipts }, arc)
    assert.equal(noGrant.receipt?.state, 'no_grant')
    assert.equal(fake.transfers.length, 0)

    // An active grant: consume answers 200, then exactly one transfer of the granted amount.
    const id = approved(store, TERMS, GRANT)
    assert.equal((await runGrant(id, TERMS_TEXT, { base, receipts, maxPolls: 1 })).state, 'granted')
    let consumedWhenSent: string | null | undefined
    fake.client.transfer = async (input) => {
      consumedWhenSent = store.grants(id).find((row) => row.grant_id === GRANT)?.consumed_at
      fake.transfers.push(input)
      return TX
    }
    const paid = await runConsumeArc(id, TERMS_TEXT, { base, receipts }, arc)
    assert.equal(paid.receipt?.state, 'consumed')
    assert.equal(paid.receipt?.http_status, 200)
    assert.equal(paid.arc.kind, 'paid')
    assert.equal(fake.transfers.length, 1)
    assert.equal(fake.transfers[0]?.amount, 7_800_000_000n)
    assert.equal(fake.transfers[0]?.token, ARC_USDC_DEFAULT)
    assert.ok(typeof consumedWhenSent === 'string', 'the grant was consumed before the send')
    assert.equal(readLines(p.actionsLog).length, 1, 'one ACTIONS.log line for the one send')

    // Terms the grant does not match: no consume, no send.
    const other = await runConsumeArc(id, '9 USDC to Test Vendor A: Q4 hosting', { base, receipts }, arc)
    assert.equal(other.receipt, null)
    assert.equal(other.arc.kind, 'refused')
    assert.equal(fake.transfers.length, 1)
  })
})

test('arc transfer never sends twice for one grant', async () => {
  const p = paths()
  let hashStoredBeforeWait = false
  const fake = fakeClient({
    receipt: async (hash) => {
      hashStoredBeforeWait = readFileSync(p.transfers, 'utf8').includes(hash)
      return 'success'
    },
  })
  const first = pay(p, fake)
  const result = await first.run
  assert.equal(result.kind, 'paid')
  assert.ok(hashStoredBeforeWait, 'the tx hash is stored against the grant before the receipt wait')
  assert.equal(first.posted.length, 1)
  assert.equal(first.posted[0], `PAID on Arc Testnet: 7.8 USDC, tx ${TX.slice(0, 10)} ${ARC_EXPLORER_TX}${TX}`)

  const second = pay(p, fake)
  const again = await second.run
  assert.deepEqual(again, { kind: 'refused', why: 'already_sent' })
  assert.equal(fake.transfers.length, 1, 'a second run for the grant sends nothing')
  assert.equal(second.posted.length, 0)
  assert.equal(readLines(p.actionsLog).length, 1, 'no ACTIONS.log line for the refused run')

  // A send that threw left no hash, but the grant is still marked: no second send.
  const q = paths()
  const failing = fakeClient({ transfer: async () => Promise.reject(new Error('socket hang up')) })
  assert.equal((await pay(q, failing).run).kind, 'unknown')
  assert.equal((await pay(q, failing).run).kind, 'refused')
  assert.equal(failing.transfers.length, 1)

  // A ledger that cannot take the mark means no send.
  const r = paths()
  const blocked = fakeClient()
  const result3 = await pay(r, blocked, { transfersPath: join(r.dir, 'missing', 'dir', '\0bad') }).run
  assert.equal(result3.kind, 'refused')
  assert.equal(blocked.transfers.length, 0)
})

test('arc transfer unknown result posts result unknown and does not retry', async () => {
  const cases: { name: string; answers: FakeAnswers; hash: boolean; timeoutMs?: number }[] = [
    { name: 'a send error', answers: { transfer: async () => Promise.reject(new Error('nonce too low')) }, hash: false },
    { name: 'a receipt error', answers: { receipt: async () => Promise.reject(new Error('timed out')) }, hash: true },
    { name: 'a reverted receipt', answers: { receipt: async () => 'reverted' }, hash: true },
    { name: 'a receipt that never comes', answers: { receipt: () => new Promise(() => {}) }, hash: true, timeoutMs: 30 },
    { name: 'a send that never answers', answers: { transfer: () => new Promise(() => {}) }, hash: false, timeoutMs: 30 },
  ]
  for (const item of cases) {
    const p = paths()
    const fake = fakeClient(item.answers)
    const { run, posted } = pay(p, fake, item.timeoutMs === undefined ? {} : { timeoutMs: item.timeoutMs })
    const result = await run
    assert.equal(result.kind, 'unknown', item.name)
    assert.equal(fake.transfers.length, 1, `${item.name}: one send, no retry`)
    assert.ok(fake.waits.length <= 1, `${item.name}: at most one receipt wait`)
    assert.equal(posted.length, 1, `${item.name}: one thread line`)
    assert.ok(posted[0]?.startsWith(UNKNOWN_LINE), item.name)
    assert.equal(posted[0]?.includes(TX), item.hash, `${item.name}: the hash is in the line only when one exists`)
    assert.ok(!posted[0]?.startsWith('PAID'), item.name)
  }
})

test('arc transfer reads the token decimals from the token before the send', async () => {
  const p = paths()
  const calls: string[] = []
  const fake = fakeClient()
  const client: ArcClient = {
    chainId: async () => (calls.push('chainId'), ARC_CHAIN_ID),
    symbol: async (token) => (calls.push(`symbol ${token}`), 'USDC'),
    decimals: async (token) => (calls.push(`decimals ${token}`), 6),
    transfer: async (input) => (calls.push('transfer'), fake.client.transfer(input)),
    waitForReceipt: async (input) => (calls.push('receipt'), fake.client.waitForReceipt(input)),
  }
  const result = await pay(p, fake, { clientFor: () => client }).run
  assert.equal(result.kind, 'paid')
  assert.ok(calls.indexOf(`decimals ${ARC_USDC_DEFAULT}`) !== -1, 'the decimals come from the token contract')
  assert.ok(calls.indexOf(`decimals ${ARC_USDC_DEFAULT}`) < calls.indexOf('transfer'), 'read before the send')
  assert.equal(calls.filter((call) => call === 'transfer').length, 1)
  // The granted minor units go to the token as they are: 6 token decimals, 6 USDC minor-unit decimals.
  assert.equal(fake.transfers[0]?.amount, 7_800_000n)

  // A token that answers other decimals is never sent to, so no amount is ever scaled by a guess.
  for (const decimals of [0, 2, 18]) {
    const q = paths()
    const other = fakeClient({ decimals })
    assert.deepEqual(await pay(q, other).run, { kind: 'refused', why: 'wrong_token' }, String(decimals))
    assert.equal(other.transfers.length, 0)
  }
  // A token that does not answer its decimals: no send.
  const r = paths()
  const silent = fakeClient()
  silent.client.decimals = async () => Promise.reject(new Error('execution reverted'))
  assert.deepEqual(await pay(r, silent).run, { kind: 'refused', why: 'check_failed' })
  assert.equal(silent.transfers.length, 0)
})

test('arc transfer refuses a wrong chain id or token', async () => {
  const cases: { name: string; answers?: FakeAnswers; env?: Partial<ArcEnv>; why: string }[] = [
    { name: 'chain id', answers: { chainId: 1 }, why: 'wrong_chain' },
    { name: 'symbol', answers: { symbol: 'USDT' }, why: 'wrong_token' },
    { name: 'decimals', answers: { decimals: 18 }, why: 'wrong_token' },
    { name: 'token address', env: { ARC_TESTNET_USDC: 'not-an-address' }, why: 'bad_token_address' },
  ]
  for (const item of cases) {
    const p = paths()
    const fake = fakeClient(item.answers)
    const { run, posted } = pay(p, fake, { env: env(p, item.env) })
    assert.deepEqual(await run, { kind: 'refused', why: item.why }, item.name)
    assert.equal(fake.transfers.length, 0, `${item.name}: no send`)
    assert.deepEqual(readLines(p.actionsLog), [], `${item.name}: no ACTIONS.log line`)
    assert.deepEqual(readLines(p.transfers), [], `${item.name}: no grant mark`)
    assert.equal(posted.length, 0)
  }

  // The defaults are the checked Arc Testnet values; the env may name another RPC.
  const p = paths()
  const seen: string[] = []
  const fake = fakeClient()
  await pay(p, fake, { clientFor: ({ rpcUrl, key }) => (seen.push(rpcUrl), fake.clientFor({ rpcUrl, key })) }).run
  const q = paths()
  await pay(q, fake, { env: env(q, { ARC_TESTNET_RPC_URL: 'http://127.0.0.1:9/rpc' }), grantId: 'd'.repeat(32), clientFor: ({ rpcUrl, key }) => (seen.push(rpcUrl), fake.clientFor({ rpcUrl, key })) }).run
  assert.deepEqual(seen, [ARC_RPC_DEFAULT, 'http://127.0.0.1:9/rpc'])
  assert.equal(ARC_RPC_DEFAULT, 'https://rpc.testnet.arc.io')
  assert.equal(ARC_EXPLORER_TX, 'https://explorer.testnet.arc.io/tx/')
  assert.equal(ARC_CHAIN_ID, 5042002)
})

test('arc transfer refuses a non-USDC request', async (t) => {
  const p = paths()
  const fake = fakeClient()
  assert.deepEqual(await pay(p, fake, { currency: 'USD' }).run, { kind: 'refused', why: 'not_usdc' })
  assert.equal(fake.transfers.length, 0)
  assert.equal(fake.keys.length, 0, 'the key is not even loaded')

  await withServer(t, async ({ store, base, receipts }) => {
    const usd: Terms = { amountMinor: 8, currency: 'USD', payee: 'Test Vendor A', reason: 'Q4 hosting' }
    const id = approved(store, usd, GRANT)
    assert.equal((await runGrant(id, '0.08 USD to Test Vendor A: Q4 hosting', { base, receipts, maxPolls: 1 })).state, 'granted')
    const result = await runConsumeArc(id, '0.08 USD to Test Vendor A: Q4 hosting', { base, receipts }, {
      env: env(p),
      clientFor: fake.clientFor,
      postLine: () => {},
      transfersPath: p.transfers,
    })
    assert.deepEqual(result.arc, { kind: 'refused', why: 'not_usdc' })
    assert.equal(result.receipt, null, 'no consume for a request the spender will not pay')
    assert.equal(store.grants(id).find((row) => row.grant_id === GRANT)?.consumed_at, null, 'the grant stays unused')
    assert.equal(fake.transfers.length, 0)
  })
})

test('arc transfer recipient comes from config not request text', async (t) => {
  const p = paths()
  const fake = fakeClient()
  const addressInText = '0x2222222222222222222222222222222222222222'
  await withServer(t, async ({ store, base, receipts }) => {
    // A payee is at most 40 characters (§7), so an address can only ride in the reason.
    const terms: Terms = { amountMinor: 1_000_000, currency: 'USDC', payee: 'Test Vendor A', reason: `pay ${addressInText}` }
    const text = `1 USDC to Test Vendor A: pay ${addressInText}`
    const id = approved(store, terms, GRANT)
    assert.equal((await runGrant(id, text, { base, receipts, maxPolls: 1 })).state, 'granted')
    const result = await runConsumeArc(id, text, { base, receipts }, { env: env(p), clientFor: fake.clientFor, postLine: () => {}, transfersPath: p.transfers })
    assert.equal(result.arc.kind, 'paid')
  })
  assert.equal(fake.transfers.length, 1)
  assert.equal(fake.transfers[0]?.to, PAYEE, 'the recipient is GG_ARC_PAYEE_ADDRESS')

  for (const payee of [undefined, '', 'Test Vendor A', '0x123']) {
    const q = paths()
    const none = fakeClient()
    const result = await pay(q, none, { env: { GG_ARC_SPENDER_KEY: KEY, AOH_ACTIONS_LOG: q.actionsLog, ...(payee === undefined ? {} : { GG_ARC_PAYEE_ADDRESS: payee }) } }).run
    assert.deepEqual(result, { kind: 'refused', why: 'no_payee' }, String(payee))
    assert.equal(none.transfers.length, 0)
  }
})

test('arc transfer signs for chain 5042002 even when the RPC later answers another chain id', async () => {
  const { encodeAbiParameters, parseTransaction } = await import('viem')
  const { createViemArcClientWith } = await import('../../scripts/arcViemClient.ts')
  // An in-process fake RPC: no network. It answers 5042002 to the first eth_chainId (payGrant's
  // check), then 1 to every later one, as an RPC that changes its answer would.
  let chainIdCalls = 0
  const raws: string[] = []
  const methods: string[] = []
  const fakeRpc = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const body: unknown = JSON.parse(String(init?.body ?? 'null'))
    const answer = (call: { id: number; method: string; params: unknown[] }) => {
      methods.push(call.method)
      const ok = (result: unknown) => ({ jsonrpc: '2.0', id: call.id, result })
      switch (call.method) {
        case 'eth_chainId':
          chainIdCalls += 1
          return ok(chainIdCalls <= 1 ? `0x${ARC_CHAIN_ID.toString(16)}` : '0x1')
        case 'eth_call': {
          const data = (call.params[0] as { data: string }).data
          // symbol() is 0x95d89b41; decimals() is 0x313ce567.
          return ok(data.startsWith('0x95d89b41') ? encodeAbiParameters([{ type: 'string' }], ['USDC']) : encodeAbiParameters([{ type: 'uint8' }], [6]))
        }
        case 'eth_getTransactionCount':
          return ok('0x0')
        case 'eth_estimateGas':
          return ok('0x10000')
        case 'eth_gasPrice':
        case 'eth_maxPriorityFeePerGas':
          return ok('0x1')
        case 'eth_getBlockByNumber':
          return ok({ baseFeePerGas: '0x1', number: '0x1', hash: `0x${'0'.repeat(64)}`, timestamp: '0x1', transactions: [] })
        case 'eth_sendRawTransaction':
          raws.push(call.params[0] as string)
          return ok(TX)
        case 'eth_blockNumber':
          return ok('0x5')
        case 'eth_getTransactionReceipt':
          return ok({
            status: '0x1', blockNumber: '0x1', transactionHash: TX, logs: [], cumulativeGasUsed: '0x1', gasUsed: '0x1',
            effectiveGasPrice: '0x1', type: '0x2', from: `0x${'1'.repeat(40)}`, to: ARC_USDC_DEFAULT, blockHash: `0x${'0'.repeat(64)}`,
            transactionIndex: '0x0', logsBloom: `0x${'0'.repeat(512)}`, contractAddress: null,
          })
        default:
          return { jsonrpc: '2.0', id: call.id, error: { code: -32601, message: `no ${call.method}` } }
      }
    }
    const out = Array.isArray(body) ? body.map(answer) : answer(body as Parameters<typeof answer>[0])
    return new Response(JSON.stringify(out), { headers: { 'content-type': 'application/json' } })
  }) as typeof fetch

  const p = paths()
  const result = await payGrant({
    env: { ...env(p), ARC_TESTNET_RPC_URL: 'http://rpc.fake.invalid' },
    requestId: 1,
    grantId: GRANT,
    amountMinor: 1_000_000,
    currency: 'USDC',
    clientFor: createViemArcClientWith(fakeRpc),
    postLine: () => {},
    transfersPath: p.transfers,
    timeoutMs: 5_000,
  })
  assert.equal(raws.length, 1, `one signed send (rpc calls: ${methods.join(',')})`)
  assert.equal(parseTransaction(raws[0] as `0x${string}`).chainId, ARC_CHAIN_ID, 'the signature is bound to Arc Testnet')
  assert.equal(result.kind, 'paid')
})

test('missing key does not consume the grant', async (t) => {
  await withServer(t, async ({ store, base, receipts }) => {
    const p = paths()
    const { getAddress } = await import('viem')
    // An EIP-55 address with one letter's case flipped: the form is right, the checksum is not.
    const badChecksum = (address: string): string => {
      const good = getAddress(address)
      const at = good.search(/[A-F]/)
      return `${good.slice(0, at)}${good.charAt(at).toLowerCase()}${good.slice(at + 1)}`
    }
    const cases: { name: string; env: ArcEnv; answers?: FakeAnswers; decimalsFail?: boolean; transfersPath?: string; receiptsReadOnly?: boolean }[] = [
      { name: 'no key', env: { GG_ARC_PAYEE_ADDRESS: PAYEE, AOH_ACTIONS_LOG: p.actionsLog } },
      { name: 'a transfer ledger that cannot take a line', env: env(p), transfersPath: p.dir },
      { name: 'a transfer ledger whose folder cannot be made', env: env(p), transfersPath: join(p.actionsLog, 'no-dir', 'ledger.jsonl') },
      { name: 'a receipts file that cannot take a line', env: env(p), receiptsReadOnly: true },
      { name: 'a payee with a bad checksum', env: { ...env(p), GG_ARC_PAYEE_ADDRESS: badChecksum('0x52908400098527886e0f7030069857d2e4169ee7') } },
      { name: 'a token with a bad checksum', env: { ...env(p), ARC_TESTNET_USDC: badChecksum('0xfb6916095ca1df60bb79ce92ce3ea74c37c5d359') } },
      // The checks that read the RPC and the token run before the consume too.
      { name: 'a wrong chain id', env: env(p), answers: { chainId: 1 } },
      { name: 'wrong token decimals', env: env(p), answers: { decimals: 18 } },
      { name: 'a wrong token symbol', env: env(p), answers: { symbol: 'USDT' } },
      { name: 'token decimals that do not answer', env: env(p), decimalsFail: true },
      { name: 'an ACTIONS.log that cannot take a line', env: { ...env(p), AOH_ACTIONS_LOG: p.dir } },
      { name: 'a bad key', env: { ...env(p), GG_ARC_SPENDER_KEY: '0x1234' } },
      { name: 'no payee', env: { GG_ARC_SPENDER_KEY: KEY, AOH_ACTIONS_LOG: p.actionsLog } },
      { name: 'a payee that is not an address', env: { ...env(p), GG_ARC_PAYEE_ADDRESS: 'Test Vendor A' } },
      { name: 'no actions log', env: { GG_ARC_SPENDER_KEY: KEY, GG_ARC_PAYEE_ADDRESS: PAYEE } },
      { name: 'a bad RPC URL', env: { ...env(p), ARC_TESTNET_RPC_URL: 'not a url' } },
      { name: 'a bad token address', env: { ...env(p), ARC_TESTNET_USDC: '0x12' } },
    ]
    let n = 0
    for (const item of cases) {
      n += 1
      const grantId = n.toString(16).padEnd(32, 'e')
      const id = approved(store, TERMS, grantId)
      assert.equal((await runGrant(id, TERMS_TEXT, { base, receipts, maxPolls: 1 })).state, 'granted')
      let consumeCalls = 0
      const saved = globalThis.fetch
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).endsWith('/consume')) consumeCalls += 1
        return saved(input, init)
      }) as typeof fetch
      let result
      try {
        const fake = fakeClient(item.answers)
        if (item.decimalsFail === true) fake.client.decimals = async () => Promise.reject(new Error('execution reverted'))
        if (item.receiptsReadOnly === true) chmodSync(receipts, 0o444)
        result = await runConsumeArc(id, TERMS_TEXT, { base, receipts }, {
          env: item.env,
          clientFor: fake.clientFor,
          postLine: () => {},
          transfersPath: item.transfersPath ?? p.transfers,
        })
        assert.equal(fake.transfers.length, 0, `${item.name}: no send`)
      } finally {
        globalThis.fetch = saved
        if (item.receiptsReadOnly === true) chmodSync(receipts, 0o644)
      }
      assert.equal(consumeCalls, 0, `${item.name}: zero consume calls`)
      assert.equal(result.receipt, null, item.name)
      assert.equal(result.arc.kind, 'refused', item.name)
      assert.equal(store.grants(id).find((row) => row.grant_id === grantId)?.consumed_at, null, `${item.name}: the grant stays unused`)
    }
    assert.ok(!readLines(p.actionsLog).some((line) => line.includes('transfer started')), 'no "transfer started" line for any refused case')
  })
})

test('arc transfer sends nothing when the token decimals change after prepare', async () => {
  const p = paths()
  const fake = fakeClient()
  const answers = [6, 18]
  let reads = 0
  fake.client.decimals = async () => {
    reads += 1
    return answers.shift() ?? 18
  }
  const { run, posted } = pay(p, fake)
  assert.deepEqual(await run, { kind: 'refused', why: 'wrong_token' })
  assert.equal(reads, 2, 'read at prepare, then again just before the send')
  assert.equal(fake.transfers.length, 0, 'no send')
  assert.deepEqual(readLines(p.actionsLog), [], 'no "transfer started" line')
  assert.deepEqual(readLines(p.transfers), [], 'no grant mark')
  assert.deepEqual(posted, [], 'no thread line')

  // A second read that fails: no send either.
  const q = paths()
  const failing = fakeClient()
  let n = 0
  failing.client.decimals = async () => {
    n += 1
    if (n > 1) throw new Error('execution reverted')
    return 6
  }
  assert.deepEqual(await pay(q, failing).run, { kind: 'refused', why: 'check_failed' })
  assert.equal(failing.transfers.length, 0)
  assert.deepEqual(readLines(q.actionsLog), [])
})

/** One `consume --arc` run for a fresh grant; counts the consume calls the run made. */
async function arcConsume(
  server: Server,
  grantId: string,
  arc: { env: ArcEnv; transfersPath: string; append?: ArcAppend; before?: () => void; after?: () => void },
) {
  const { store, base, receipts } = server
  const id = approved(store, TERMS, grantId)
  assert.equal((await runGrant(id, TERMS_TEXT, { base, receipts, maxPolls: 1 })).state, 'granted')
  const fake = fakeClient()
  let consumeCalls = 0
  const saved = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith('/consume')) consumeCalls += 1
    return saved(input, init)
  }) as typeof fetch
  arc.before?.()
  try {
    const result = await runConsumeArc(id, TERMS_TEXT, { base, receipts }, { env: arc.env, clientFor: fake.clientFor, postLine: () => {}, transfersPath: arc.transfersPath, ...(arc.append === undefined ? {} : { append: arc.append }) })
    return { result, consumeCalls, fake, unused: store.grants(id).find((row) => row.grant_id === grantId)?.consumed_at === null }
  } finally {
    globalThis.fetch = saved
    arc.after?.()
  }
}

test('arc consume with an unwritable transfer ledger does not consume the grant', async (t) => {
  await withServer(t, async (server) => {
    const p = paths()
    for (const [n, transfersPath] of [p.dir, join(p.actionsLog, 'no-dir', 'ledger.jsonl')].entries()) {
      const run = await arcConsume(server, `${n + 1}`.padEnd(32, 'a'), { env: env(p), transfersPath })
      assert.equal(run.consumeCalls, 0, transfersPath)
      assert.ok(run.unused, 'the grant stays unused')
      assert.equal(run.result.arc.kind, 'refused')
      assert.equal(run.fake.transfers.length, 0)
    }
    assert.ok(!readLines(p.actionsLog).some((line) => line.includes('transfer started')), 'no "transfer started" line')
  })
})

test('arc consume with an unwritable receipts file does not consume the grant', async (t) => {
  await withServer(t, async (server) => {
    const p = paths()
    const run = await arcConsume(server, 'b'.repeat(32), {
      env: env(p),
      transfersPath: p.transfers,
      before: () => chmodSync(server.receipts, 0o444),
      after: () => chmodSync(server.receipts, 0o644),
    })
    assert.equal(run.consumeCalls, 0)
    assert.ok(run.unused, 'the grant stays unused')
    assert.deepEqual(run.result.arc, { kind: 'refused', why: 'no_receipts' })
    assert.ok(!readLines(p.actionsLog).some((line) => line.includes('transfer started')))
  })
})

test('arc consume with a bad payee or token checksum does not consume the grant', async (t) => {
  const { getAddress } = await import('viem')
  const flip = (address: string): string => {
    const good = getAddress(address)
    const at = good.search(/[A-F]/)
    return `${good.slice(0, at)}${good.charAt(at).toLowerCase()}${good.slice(at + 1)}`
  }
  await withServer(t, async (server) => {
    const p = paths()
    const cases: [string, Partial<ArcEnv>, string][] = [
      ['payee', { GG_ARC_PAYEE_ADDRESS: flip('0x52908400098527886e0f7030069857d2e4169ee7') }, 'no_payee'],
      ['token', { ARC_TESTNET_USDC: flip('0xfb6916095ca1df60bb79ce92ce3ea74c37c5d359') }, 'bad_token_address'],
    ]
    for (const [n, [name, extra, why]] of cases.entries()) {
      const run = await arcConsume(server, `${n + 1}`.padEnd(32, 'c'), { env: env(p, extra), transfersPath: p.transfers })
      assert.equal(run.consumeCalls, 0, name)
      assert.ok(run.unused, `${name}: the grant stays unused`)
      assert.deepEqual(run.result.arc, { kind: 'refused', why }, name)
    }
    assert.ok(!readLines(p.actionsLog).some((line) => line.includes('transfer started')))

    // A valid address is sent exactly as configured, never re-cased: all lower case stays lower case.
    const lower = '0x52908400098527886e0f7030069857d2e4169ee7'
    const sent = await arcConsume(server, 'd'.repeat(32), { env: env(p, { GG_ARC_PAYEE_ADDRESS: lower }), transfersPath: p.transfers })
    assert.equal(sent.result.arc.kind, 'paid')
    assert.equal(sent.fake.transfers[0]?.to, lower)
  })
})

/** An append that fails like a full disk on the given files: an empty append passes, any byte throws ENOSPC. */
function fullDisk(full: (path: string) => boolean): ArcAppend {
  return (path, data) => {
    if (data.length > 0 && full(path)) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
    appendFileSync(path, data, 'utf8')
  }
}

test('arc consume on a full disk does not consume the grant', async (t) => {
  await withServer(t, async (server) => {
    const cases: [string, (p: Paths) => string, string][] = [
      ['ACTIONS.log', (p) => p.actionsLog, 'no_actions_log'],
      ['ledger', (p) => p.transfers, 'no_ledger'],
      ['receipts', () => server.receipts, 'no_receipts'],
    ]
    for (const [n, [name, fullPath, why]] of cases.entries()) {
      const p = paths()
      writeFileSync(p.actionsLog, 'existing line\n')
      writeFileSync(p.transfers, '')
      const files = [p.actionsLog, p.transfers, server.receipts]
      const id = approved(server.store, TERMS, `${n + 1}`.padEnd(32, 'e'))
      assert.equal((await runGrant(id, TERMS_TEXT, { base: server.base, receipts: server.receipts, maxPolls: 1 })).state, 'granted')
      const before = files.map((f) => readFileSync(f))
      const full = fullPath(p)
      const fake = fakeClient()
      let consumeCalls = 0
      const saved = globalThis.fetch
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).endsWith('/consume')) consumeCalls += 1
        return saved(input, init)
      }) as typeof fetch
      try {
        const result = await runConsumeArc(id, TERMS_TEXT, { base: server.base, receipts: server.receipts }, {
          env: env(p),
          clientFor: fake.clientFor,
          postLine: () => {},
          transfersPath: p.transfers,
          append: fullDisk((path) => path === full),
        })
        assert.deepEqual(result.arc, { kind: 'refused', why }, name)
      } finally {
        globalThis.fetch = saved
      }
      assert.equal(consumeCalls, 0, `${name}: no consume call`)
      assert.equal(server.store.grants(id).find((row) => row.grant_id === `${n + 1}`.padEnd(32, 'e'))?.consumed_at, null, `${name}: the grant stays unused`)
      assert.equal(fake.transfers.length, 0)
      assert.deepEqual(files.map((f) => readFileSync(f)), before, `${name}: the file bytes are unchanged`)
    }
  })
})

test('arc transfer with a failed sending mark writes no transfer started line', async () => {
  const p = paths()
  const fake = fakeClient()
  const failMark: ArcAppend = (path, data) => {
    if (path === p.transfers && data.includes('"sending"')) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
    appendFileSync(path, data, 'utf8')
  }
  const { run, posted } = pay(p, fake, { append: failMark })
  assert.deepEqual(await run, { kind: 'refused', why: 'no_ledger' })
  assert.equal(fake.transfers.length, 0)
  assert.ok(!readLines(p.actionsLog).some((line) => line.includes('transfer started')), 'no "transfer started" line')
  assert.deepEqual(posted, [])
})
