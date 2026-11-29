import { execFileSync, spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { ARC_CHAIN_ID, ARC_RPC_DEFAULT, ARC_USDC_DEFAULT, USDC_DECIMALS } from './arcTransfer.ts'

/**
 * The judge check: read-only live checks plus the replay, one total line. It sends GET requests to
 * the hosted host and JSON-RPC reads to Arc Testnet. It writes nothing to the host
 * and holds no key.
 */

export const HOSTED_DEFAULT = 'https://glancegate.169.58.102.224.sslip.io'
/** The default receipt: the one evidence transfer of 2026-11-28 (request 14). The take receipt can replace it. */
export const RECEIPT_DEFAULT = 'evidence/arc/transfer-ledger.jsonl'
export const AMOUNT_DEFAULT_MINOR = 12 * 10 ** USDC_DECIMALS
/** A path the proxy keeps closed (deploy/glancegate.traefik.yaml lists only five open paths). */
export const CLOSED_ROUTE = '/hook/request'
const TIMEOUT_DEFAULT_MS = 8000
// keccak256("Transfer(address,address,uint256)"), the standard ERC-20 event id.
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
const DECIMALS_SELECTOR = '0x313ce567'

export type State = 'PASS' | 'FAIL' | 'WAIT' | 'NOT_CHECKED'
export type Row = { state: State; name: string; detail: string }

/**
 * The reasons the replay does not check four refusal codes. Source: JUDGE.md, the paragraph that
 * lists the replay's `§9-<CODE>` rows (13 of 17 codes).
 */
export const UNCHECKED_CODES: readonly { code: string; why: string }[] = [
  { code: 'BAD_SIGNATURE', why: 'comes from the signed agent hook; the replay does not drive the hook (backend/test/agentHook.test.ts covers it)' },
  { code: 'DUPLICATE_REQUEST_KEY', why: 'comes from the signed agent hook; the replay does not drive the hook (backend/test/agentHook.test.ts covers it)' },
  { code: 'NOTE_NOT_ALLOWED', why: 'comes from the spender transfer note; the replay does not send one (backend/test/transferNote.test.ts covers it)' },
  { code: 'TRANSFER_MISMATCH', why: 'comes from the spender transfer note; the replay does not send one (backend/test/transferNote.test.ts covers it)' },
]

const row = (state: State, name: string, detail: string): Row => ({ state, name, detail })

type Fetched = { kind: 'ok'; status: number; text: string } | { kind: 'wait'; why: string }

async function get(url: string, timeoutMs: number): Promise<Fetched> {
  try {
    const res = await fetch(url, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) })
    if (res.status === 429) return { kind: 'wait', why: 'the server answered 429' }
    return { kind: 'ok', status: res.status, text: await res.text() }
  } catch {
    return { kind: 'wait', why: 'the server did not answer (network, DNS or timeout)' }
  }
}

export async function checkHealth(host: string, timeoutMs = TIMEOUT_DEFAULT_MS): Promise<Row> {
  const name = 'hosted /api/health answers 200'
  const answer = await get(`${host}/api/health`, timeoutMs)
  if (answer.kind === 'wait') return row('WAIT', name, answer.why)
  if (answer.status === 200) return row('PASS', name, 'GET answered 200')
  if (answer.status >= 500) return row('WAIT', name, `GET answered ${answer.status}`)
  return row('FAIL', name, `GET answered ${answer.status}`)
}

export async function checkClosedRoute(host: string, timeoutMs = TIMEOUT_DEFAULT_MS): Promise<Row> {
  const name = `a private route (${CLOSED_ROUTE}) is closed from outside`
  const answer = await get(`${host}${CLOSED_ROUTE}`, timeoutMs)
  if (answer.kind === 'wait') return row('WAIT', name, answer.why)
  if (answer.status === 503) return row('PASS', name, 'GET answered 503 from the proxy')
  if (answer.status === 404) return row('PASS', name, 'GET answered 404 from the proxy (blocked)')
  return row('FAIL', name, `GET answered ${answer.status}; a closed route must answer 503`)
}

// ---------------------------------------------------------------- the payment

export type PaymentOptions = {
  receiptPath: string
  rpcUrls: string[]
  token?: string
  /** The approved recipient. Without it the recipient is printed and counted as not checked. */
  payee?: string
  amountMinor?: number
  timeoutMs?: number
}

type TakeReceipt = {
  tx_hash: string
  request_id?: unknown
  grant_id?: unknown
  terms_hash?: unknown
  decision?: unknown
  payee?: unknown
  amount_minor?: unknown
  nonce?: unknown
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

/** A `.jsonl` path is the spender ledger (last `paid` line); anything else is one JSON receipt. */
function readReceipt(path: string): TakeReceipt {
  const text = readFileSync(path, 'utf8')
  if (path.endsWith('.jsonl')) {
    const lines = text.split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line) as unknown)
    const paid = lines.filter(isObject).filter((line) => line.state === 'paid' && typeof line.tx_hash === 'string')
    const last = paid[paid.length - 1]
    if (last === undefined) throw new Error('the ledger has no paid line')
    return last as TakeReceipt
  }
  const parsed = JSON.parse(text) as unknown
  if (!isObject(parsed) || typeof parsed.tx_hash !== 'string') throw new Error('the receipt has no tx_hash')
  return parsed as TakeReceipt
}

type Rpc = { kind: 'ok'; result: unknown } | { kind: 'wait'; why: string }

async function rpcOnce(url: string, method: string, params: unknown[], timeoutMs: number): Promise<Rpc> {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (res.status === 429) return { kind: 'wait', why: 'the RPC answered 429' }
    if (!res.ok) return { kind: 'wait', why: `the RPC answered ${res.status}` }
    const body = (await res.json()) as unknown
    if (!isObject(body)) return { kind: 'wait', why: 'the RPC answer was not JSON-RPC' }
    if (body.error !== undefined) return { kind: 'wait', why: 'the RPC answered an error' }
    if (body.result === null || body.result === undefined) return { kind: 'wait', why: `the RPC has no result for ${method} yet` }
    return { kind: 'ok', result: body.result }
  } catch {
    return { kind: 'wait', why: 'the RPC did not answer (network, DNS or timeout)' }
  }
}

/** Try each RPC URL in order; the first good answer wins. */
async function rpc(urls: string[], method: string, params: unknown[], timeoutMs: number): Promise<Rpc> {
  let last: Rpc = { kind: 'wait', why: 'no RPC URL' }
  for (const url of urls) {
    last = await rpcOnce(url, method, params, timeoutMs)
    if (last.kind === 'ok') return last
  }
  return last
}

const lower = (value: unknown): string => String(value).toLowerCase()
const addressOfTopic = (topic: unknown): string => `0x${String(topic).slice(-40)}`.toLowerCase()

export async function checkPayment(options: PaymentOptions): Promise<Row[]> {
  const timeoutMs = options.timeoutMs ?? TIMEOUT_DEFAULT_MS
  const token = lower(options.token ?? ARC_USDC_DEFAULT)
  const wantMinor = BigInt(options.amountMinor ?? AMOUNT_DEFAULT_MINOR)
  const rows: Row[] = []

  let receipt: TakeReceipt
  try {
    receipt = readReceipt(options.receiptPath)
  } catch (error) {
    return [row('FAIL', 'the receipt file is readable', error instanceof Error ? error.message : 'unreadable')]
  }
  const found = (['request_id', 'decision', 'terms_hash', 'grant_id', 'nonce'] as const)
    .filter((key) => receipt[key] !== undefined)
    .map((key) => `${key}=${String(receipt[key])}`)
  rows.push(row('PASS', 'the receipt holds a tx hash', [...found, `tx_hash=${receipt.tx_hash}`].join(' ')))
  const wantHash = lower(receipt.tx_hash)
  const wantPayee = options.payee ?? (typeof receipt.payee === 'string' ? receipt.payee : undefined)
  const wantAmount = typeof receipt.amount_minor === 'number' && options.amountMinor === undefined ? BigInt(receipt.amount_minor) : wantMinor

  const waiting = (why: string): Row[] => [...rows, row('WAIT', 'the Arc Testnet read', why)]

  const chainId = await rpc(options.rpcUrls, 'eth_chainId', [], timeoutMs)
  if (chainId.kind === 'wait') return waiting(chainId.why)
  const chainOk = Number(chainId.result) === ARC_CHAIN_ID
  rows.push(row(chainOk ? 'PASS' : 'FAIL', 'the RPC is Arc Testnet', `chain id ${Number(chainId.result)}, expected ${ARC_CHAIN_ID}`))

  const tx = await rpc(options.rpcUrls, 'eth_getTransactionByHash', [receipt.tx_hash], timeoutMs)
  if (tx.kind === 'wait') return waiting(tx.why)
  const txBody = isObject(tx.result) ? tx.result : {}
  const txReceipt = await rpc(options.rpcUrls, 'eth_getTransactionReceipt', [receipt.tx_hash], timeoutMs)
  if (txReceipt.kind === 'wait') return waiting(txReceipt.why)
  const body = isObject(txReceipt.result) ? txReceipt.result : {}

  const hashesMatch = lower(body.transactionHash) === wantHash && lower(txBody.hash) === wantHash
  rows.push(row(hashesMatch ? 'PASS' : 'FAIL', 'the transaction on chain has the receipt hash', `chain ${String(body.transactionHash)}, receipt ${receipt.tx_hash}`))
  rows.push(row(lower(body.status) === '0x1' ? 'PASS' : 'FAIL', 'the transaction succeeded', `status ${String(body.status)}`))

  const logs = Array.isArray(body.logs) ? body.logs.filter(isObject) : []
  const transfers = logs.filter((log) => lower(log.address) === token && Array.isArray(log.topics) && lower(log.topics[0]) === TRANSFER_TOPIC)
  const transfer = transfers[0]
  if (transfer === undefined || transfers.length !== 1) {
    rows.push(row('FAIL', 'one USDC Transfer log', `found ${transfers.length} Transfer logs from the USDC token ${token}`))
    return rows
  }
  const topics = transfer.topics as unknown[]
  const from = addressOfTopic(topics[1])
  const to = addressOfTopic(topics[2])
  const value = BigInt(String(transfer.data))

  const decimals = await rpc(options.rpcUrls, 'eth_call', [{ to: token, data: DECIMALS_SELECTOR }, 'latest'], timeoutMs)
  if (decimals.kind === 'wait') return waiting(decimals.why)
  const scale = Number(BigInt(String(decimals.result)))
  rows.push(row(scale === USDC_DECIMALS ? 'PASS' : 'FAIL', 'the token is USDC (6 decimals)', `token ${token}, decimals ${scale}`))

  const human = Number(value) / 10 ** scale
  rows.push(row(value === wantAmount ? 'PASS' : 'FAIL', 'the amount is the approved amount', `transferred ${human} USDC (${value} minor), expected ${Number(wantAmount) / 10 ** USDC_DECIMALS}`))
  if (wantPayee === undefined) {
    rows.push(row('NOT_CHECKED', 'the recipient is the payee address', `no payee address was given; the transfer went from ${from} to ${to}`))
  } else {
    rows.push(row(to === lower(wantPayee) ? 'PASS' : 'FAIL', 'the recipient is the payee address', `from ${from} to ${to}, expected ${lower(wantPayee)}`))
  }
  return rows
}

// ---------------------------------------------------------------- the total

export function summarize(rows: readonly Row[], extraNotChecked: number): { line: string; exitCode: number } {
  const count = (state: State): number => rows.filter((item) => item.state === state).length
  const fail = count('FAIL')
  return { line: `PASS ${count('PASS')}, FAIL ${fail}, WAIT ${count('WAIT')}, not checked ${count('NOT_CHECKED') + extraNotChecked}`, exitCode: fail > 0 ? 1 : 0 }
}

// ---------------------------------------------------------------- the run

function commit(): string {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return 'unknown'
  }
}

const print = (item: Row): void => {
  process.stdout.write(`${item.state === 'NOT_CHECKED' ? 'NOT CHECKED' : item.state} ${item.name}: ${item.detail}\n`)
}

/** Run the replay, pass its lines through, and turn them into rows. It needs no network. */
function runReplay(): Promise<{ rows: Row[]; notChecked: number }> {
  return new Promise((done) => {
    const child = spawn('bash', ['scripts/replay.sh'], { stdio: ['ignore', 'pipe', 'pipe'] })
    let text = ''
    child.stdout.on('data', (chunk: Buffer) => {
      text += chunk.toString()
      process.stdout.write(chunk)
    })
    child.stderr.on('data', () => {})
    child.on('close', (code) => {
      const lines = text.split('\n')
      const passes = lines.filter((line) => line.startsWith('PASS ') && !line.startsWith('PASS (')).length
      const failed = lines.filter((line) => /^FAIL /.test(line))
      const rows: Row[] = Array.from({ length: passes }, (_, index) => row('PASS', `replay row ${index + 1}`, ''))
      for (const line of failed) rows.push(row('FAIL', 'replay row', line.slice(5)))
      if (code !== 0 && failed.length === 0) rows.push(row('FAIL', 'replay', `scripts/replay.sh exited ${code}`))
      done({ rows, notChecked: lines.filter((line) => line.startsWith('NOT CHECKED HERE')).length })
    })
  })
}

export async function main(env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const host = (env.JUDGE_HOST ?? HOSTED_DEFAULT).replace(/\/+$/, '')
  const rpcUrls = [env.JUDGE_RPC_URL ?? ARC_RPC_DEFAULT, ...(env.JUDGE_FALLBACK_RPC_URL === undefined ? [] : [env.JUDGE_FALLBACK_RPC_URL])]
  const receiptPath = env.JUDGE_RECEIPT ?? RECEIPT_DEFAULT
  const started = Date.now()

  process.stdout.write(`judge: commit ${commit()}, node ${process.version}\n`)
  process.stdout.write(`judge: RPC ${rpcUrls[0]}${rpcUrls.length > 1 ? ` (fallback ${rpcUrls[1]})` : ' (no fallback RPC: the repo names only one Arc Testnet RPC)'}\n`)
  process.stdout.write(`judge: hosted ${host}\n`)
  process.stdout.write(`judge: payment receipt ${receiptPath}${receiptPath === RECEIPT_DEFAULT ? ' (the 2026-11-28 evidence transfer, request 14, not the take receipt)' : ''}\n`)

  process.stdout.write('\n== replay (no network) ==\n')
  const replay = await runReplay()

  process.stdout.write('\n== live checks (GET and JSON-RPC reads only) ==\n')
  const live = [await checkHealth(host), await checkClosedRoute(host)]
  for (const item of live) print(item)

  process.stdout.write('\n== payment tied to approval ==\n')
  const payment = await checkPayment({
    receiptPath,
    rpcUrls,
    ...(env.JUDGE_PAYEE === undefined ? {} : { payee: env.JUDGE_PAYEE }),
    ...(env.JUDGE_AMOUNT_MINOR === undefined ? {} : { amountMinor: Number(env.JUDGE_AMOUNT_MINOR) }),
  })
  for (const item of payment) print(item)

  process.stdout.write('\n== not checked by the replay ==\n')
  for (const { code, why } of UNCHECKED_CODES) process.stdout.write(`NOT CHECKED ${code}: ${why}\n`)

  const total = summarize([...replay.rows, ...live, ...payment], replay.notChecked + UNCHECKED_CODES.length)
  process.stdout.write(`\n${total.line}\n`)
  process.stdout.write(`judge: took ${((Date.now() - started) / 1000).toFixed(1)} s\n`)
  return total.exitCode
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main()
}
