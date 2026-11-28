import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, truncateSync } from 'node:fs'
import { dirname } from 'node:path'
import { log } from '../backend/src/log.ts'
import { formatAmount, type Currency } from '../backend/src/money.ts'

/**
 * One ERC-20 `transfer` of test USDC on Arc Testnet, after a 200 consume (§5a). Test data only:
 * Arc Testnet, a test key, a test payee. The key comes from GG_ARC_SPENDER_KEY and goes to the
 * client only; no line, error or result names it. The recipient comes from GG_ARC_PAYEE_ADDRESS,
 * never from request text. No retry: an unknown result is posted as unknown and the run stops.
 */

export const ARC_CHAIN_ID = 5042002
export const ARC_RPC_DEFAULT = 'https://rpc.testnet.arc.io'
export const ARC_USDC_DEFAULT = '0x3600000000000000000000000000000000000000'
export const ARC_EXPLORER_TX = 'https://explorer.testnet.arc.io/tx/'
export const USDC_SYMBOL = 'USDC'
/** The scale of the USDC token contract, the same as the §1 USDC minor unit. */
export const USDC_DECIMALS = 6
export const ARC_TIMEOUT_MS = 60_000
export const ARC_TRANSFERS_DEFAULT = 'evidence/arc-transfers.jsonl'
export const UNKNOWN_LINE = 'Transfer result unknown. Check the explorer.'

export type Hex = `0x${string}`

/** The seam the tests fill with a fake. The live client (viem) sits in `arcViemClient.ts`. */
export type ArcClient = {
  chainId(): Promise<number>
  symbol(token: Hex): Promise<string>
  decimals(token: Hex): Promise<number>
  /** Signs and sends one `transfer(to, amount)`; resolves with the tx hash. */
  transfer(input: { token: Hex; to: Hex; amount: bigint }): Promise<Hex>
  waitForReceipt(input: { hash: Hex; timeoutMs: number }): Promise<'success' | 'reverted'>
}
export type ArcClientFactory = (input: { rpcUrl: string; key: Hex }) => ArcClient | Promise<ArcClient>

export type ArcEnv = {
  GG_ARC_SPENDER_KEY?: string
  GG_ARC_PAYEE_ADDRESS?: string
  AOH_ACTIONS_LOG?: string
  ARC_TESTNET_RPC_URL?: string
  ARC_TESTNET_USDC?: string
}

export type ArcStop =
  | 'not_usdc'
  | 'bad_amount'
  | 'no_key'
  | 'no_payee'
  | 'no_actions_log'
  | 'bad_token_address'
  | 'bad_rpc_url'
  | 'already_sent'
  | 'client_failed'
  | 'check_failed'
  | 'wrong_chain'
  | 'wrong_token'
  | 'no_ledger'
  | 'no_receipts'
  | 'terms_not_granted'

export type ArcResult =
  | { kind: 'paid'; tx_hash: Hex; line: string }
  | { kind: 'unknown'; tx_hash?: Hex; line: string }
  | { kind: 'refused'; why: ArcStop }

export type PayGrantInput = {
  env: ArcEnv
  requestId: number
  grantId: string
  amountMinor: number
  currency: Currency
  clientFor: ArcClientFactory
  /** Posts one line in the card's thread. A throw is logged only. */
  postLine: (line: string) => void | Promise<void>
  transfersPath?: string
  now?: () => Date
  timeoutMs?: number
  /** The one append the run makes to its files (ACTIONS.log, ledger, receipts probe). Tests inject a failing one. */
  append?: ArcAppend
}

/** Appends `data` to the file at `path`; throws when it cannot (a full disk throws ENOSPC). */
export type ArcAppend = (path: string, data: string) => void

const appendToFile: ArcAppend = (path, data) => appendFileSync(path, data, 'utf8')

const KEY_FORM = /^0x[0-9a-fA-F]{64}$/
const ADDRESS_FORM = /^0x[0-9a-fA-F]{40}$/
const HASH_FORM = /^0x[0-9a-fA-F]{64}$/

function setting(env: ArcEnv, name: keyof ArcEnv): string | null {
  return env[name]?.trim() || null
}

function refuse(why: ArcStop, requestId: number): ArcResult {
  log('warn', 'arc.transfer_refused', { why, request_id: requestId })
  return { kind: 'refused', why }
}

/** Ledger rows: one `sending` mark per grant before the send, then the hash, then the result. */
type LedgerRow = { at: string; request_id: number; grant_id: string; state: 'sending' | 'sent' | 'paid' | 'unknown'; tx_hash?: Hex }

function appendRow(path: string, row: LedgerRow, append: ArcAppend): boolean {
  try {
    mkdirSync(dirname(path), { recursive: true })
    append(path, `${JSON.stringify(row)}\n`)
    return true
  } catch {
    return false
  }
}

/** True when the grant has any row: a mark, a hash or a result. A ledger that cannot be read counts as marked. */
function grantMarked(path: string, grantId: string): boolean {
  try {
    if (!existsSync(path)) return false
    return readFileSync(path, 'utf8')
      .split('\n')
      .some((line) => {
        try {
          const row: unknown = JSON.parse(line)
          return typeof row === 'object' && row !== null && (row as LedgerRow).grant_id === grantId
        } catch {
          return false
        }
      })
  } catch {
    return true
  }
}

function minute(at: Date): string {
  return at.toISOString().slice(0, 16).replace('T', ' ')
}

/** The ACTIONS.log line each live transfer writes before it sends. No key, no request text. */
export function transferStartedLine({ at, requestId, grantId, amountMinor, to, rpcUrl }: { at: Date; requestId: number; grantId: string; amountMinor: number; to: Hex; rpcUrl: string }): string {
  let host = 'rpc'
  try {
    host = new URL(rpcUrl).host
  } catch {
    // The URL was checked before; keep a fixed word if it still does not parse.
  }
  return `${minute(at)} | spender | Arc Testnet USDC transfer started, request=${requestId} grant=${grantId.slice(0, 8)} amount=${formatAmount({ minor: amountMinor, currency: 'USDC' })} to=${to} | ${host} | operator run`
}

function appendActionsLine(path: string, line: string, append: ArcAppend): boolean {
  try {
    append(path, `${line}\n`)
    return true
  } catch {
    return false
  }
}

/** Race one step against a timer; the timer throws, so a hung step is an unknown result. */
async function withTimeout<T>(step: () => Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('timed out')), timeoutMs)
  })
  try {
    return await Promise.race([step(), timeout])
  } finally {
    clearTimeout(timer)
  }
}

export function paidLine(amountMinor: number, hash: Hex): string {
  return `PAID on Arc Testnet: ${formatAmount({ minor: amountMinor, currency: 'USDC' })}, tx ${hash.slice(0, 10)} ${ARC_EXPLORER_TX}${hash}`
}

export function unknownLine(hash?: Hex): string {
  return hash === undefined ? UNKNOWN_LINE : `${UNKNOWN_LINE} tx ${hash.slice(0, 10)} ${ARC_EXPLORER_TX}${hash}`
}

async function post(postLine: PayGrantInput['postLine'], line: string, requestId: number): Promise<void> {
  try {
    await postLine(line)
  } catch {
    log('warn', 'arc.thread_line_failed', { request_id: requestId })
  }
}

export type ArcSettings = { key: string; payee: string; actionsLog: string; token: string; rpcUrl: string }

/**
 * Every check that needs no network: the key form, the payee address form, the ACTIONS.log
 * setting, the token address form and the RPC URL form. The spender runs it before the consume,
 * so a bad setting never spends the one-time grant (`runConsumeArc`); `payGrant` runs it again.
 * The refusal names the setting's problem only, never its value.
 */
export async function checkArcSettings(env: ArcEnv): Promise<{ ok: true; settings: ArcSettings } | { ok: false; why: ArcStop }> {
  // viem loads here, not at module load: the replay imports this module through the spender and
  // runs in a copy with no node_modules.
  const { getAddress } = await import('viem')
  // EIP-55, the rule of viem's strict isAddress (the check the send uses): an all-lower-case address
  // carries no checksum; any other must equal viem's getAddress of itself. getAddress alone checks
  // with strict off and does not throw on a bad checksum, so its result is compared, then thrown
  // away: the send uses the address exactly as configured.
  const checksumOk = (address: string): boolean => {
    try {
      return address === address.toLowerCase() || getAddress(address) === address
    } catch {
      return false
    }
  }
  const key = setting(env, 'GG_ARC_SPENDER_KEY')
  if (key === null || !KEY_FORM.test(key)) return { ok: false, why: 'no_key' }
  const payee = setting(env, 'GG_ARC_PAYEE_ADDRESS')
  if (payee === null || !ADDRESS_FORM.test(payee) || !checksumOk(payee)) return { ok: false, why: 'no_payee' }
  const actionsLog = setting(env, 'AOH_ACTIONS_LOG')
  if (actionsLog === null) return { ok: false, why: 'no_actions_log' }
  const token = setting(env, 'ARC_TESTNET_USDC') ?? ARC_USDC_DEFAULT
  if (!ADDRESS_FORM.test(token) || !checksumOk(token)) return { ok: false, why: 'bad_token_address' }
  const rpcUrl = setting(env, 'ARC_TESTNET_RPC_URL') ?? ARC_RPC_DEFAULT
  try {
    const parsed = new URL(rpcUrl)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return { ok: false, why: 'bad_rpc_url' }
  } catch {
    return { ok: false, why: 'bad_rpc_url' }
  }
  return { ok: true, settings: { key, payee, actionsLog, token, rpcUrl } }
}

/**
 * The token amount for USDC minor units (§1, 6 decimals) at the token's own decimals, as read at
 * prepare. `prepareArc` accepts 6 only, so this is the minor units as they are; it is kept apart
 * so the send uses the value it read, never the constant.
 */
function tokenUnits(amountMinor: number, decimals: number): bigint {
  if (decimals !== USDC_DECIMALS) throw new Error('token decimals are not the USDC minor-unit scale')
  return BigInt(amountMinor)
}

/** What `prepareArc` checked: a client on Arc Testnet whose token is USDC with 6 decimals. */
export type ArcReady = { client: ArcClient; settings: ArcSettings; grantId: string; transfersPath: string; timeoutMs: number; decimals: number; append: ArcAppend }

export type PrepareInput = Pick<PayGrantInput, 'env' | 'requestId' | 'grantId' | 'clientFor' | 'transfersPath' | 'timeoutMs' | 'append'> & {
  /** The spender's receipts file, which the consume appends to; checked when given. */
  receiptsPath?: string
}

/**
 * Probe size: more than any line the run writes (an ACTIONS.log line, a ledger row, a receipt
 * line, each under 1 KB). A blank line, so a probe left behind by a crash is skipped by every reader.
 */
const PROBE_LINE = `${' '.repeat(4095)}\n`

/**
 * True when the file takes a real line now: the probe is appended, then the file is cut back to its
 * old size. A zero-byte append passes on a full disk; this does not. With `makeDir`, a missing folder
 * is made first; a missing file is created, like the lock does. Another writer that appended in
 * between keeps its line: the cut runs only when the size is the old size plus the probe.
 */
function takesLine(path: string, append: ArcAppend, makeDir: boolean): boolean {
  let oldSize = 0
  let wrote = false
  try {
    if (makeDir) mkdirSync(dirname(path), { recursive: true })
    oldSize = existsSync(path) ? statSync(path).size : 0
    append(path, PROBE_LINE)
    wrote = true
  } catch {
    // A write that failed part way may still have added bytes: cut them off below.
  }
  try {
    const size = existsSync(path) ? statSync(path).size : oldSize
    if (size > oldSize && (!wrote || size === oldSize + PROBE_LINE.length)) truncateSync(path, oldSize)
  } catch {
    return false
  }
  return wrote
}

/**
 * Every check that can refuse, before the spender consumes the grant (§5a): the settings, the
 * ACTIONS.log, the grant ledger, then eth_chainId, the token symbol and the token decimals, read
 * from the RPC and the token contract. A refusal here leaves the one-time grant unused.
 */
export async function prepareArc(input: PrepareInput): Promise<{ ok: true; ready: ArcReady } | { ok: false; result: ArcResult }> {
  const { env, requestId, grantId, clientFor } = input
  const transfersPath = input.transfersPath ?? ARC_TRANSFERS_DEFAULT
  const timeoutMs = input.timeoutMs ?? ARC_TIMEOUT_MS
  const append = input.append ?? appendToFile
  const stop = (why: ArcStop) => ({ ok: false as const, result: refuse(why, requestId) })
  const checked = await checkArcSettings(env)
  if (!checked.ok) return stop(checked.why)
  const settings = checked.settings
  if (!takesLine(settings.actionsLog, append, false)) return stop('no_actions_log')
  // The ledger takes the grant mark and the hash after the consume, so it must take a line now.
  if (!takesLine(transfersPath, append, true)) return stop('no_ledger')
  // The consume writes its receipt here; a file that cannot take it would end the run after the spend.
  if (input.receiptsPath !== undefined && !takesLine(input.receiptsPath, append, true)) return stop('no_receipts')
  if (grantMarked(transfersPath, grantId)) return stop('already_sent')
  let client: ArcClient
  try {
    client = await clientFor({ rpcUrl: settings.rpcUrl, key: settings.key as Hex })
  } catch {
    return stop('client_failed')
  }
  let decimals: number
  try {
    const [chainId, symbol, read] = await withTimeout(
      () => Promise.all([client.chainId(), client.symbol(settings.token as Hex), client.decimals(settings.token as Hex)]),
      timeoutMs,
    )
    if (chainId !== ARC_CHAIN_ID) return stop('wrong_chain')
    if (symbol !== USDC_SYMBOL || read !== USDC_DECIMALS) return stop('wrong_token')
    decimals = read
  } catch {
    return stop('check_failed')
  }
  // The decimals read here are the ones the send uses; payPrepared checks them again just before it.
  return { ok: true, ready: { client, settings, grantId, transfersPath, timeoutMs, decimals, append } }
}

/**
 * The send, for a grant `prepareArc` checked and the caller then consumed: the grant mark, the
 * ACTIONS.log line, the send, the hash, the receipt wait, the thread line. No retry.
 */
export async function payPrepared(
  ready: ArcReady,
  input: Pick<PayGrantInput, 'requestId' | 'amountMinor' | 'postLine' | 'now'>,
): Promise<ArcResult> {
  const { requestId, amountMinor, postLine } = input
  const { client, settings, grantId, transfersPath, timeoutMs, append } = ready
  const { payee, actionsLog, token, rpcUrl } = settings
  const now = input.now ?? (() => new Date())
  // A second check of the mark: a run that started at the same time may have sent since.
  if (grantMarked(transfersPath, grantId)) return refuse('already_sent', requestId)
  // The token's decimals again, just before the send: a value that changed since the prepare means
  // the amount would scale another way, so nothing is sent, logged as started or marked.
  try {
    const decimals = await withTimeout(() => client.decimals(token as Hex), timeoutMs)
    if (decimals !== ready.decimals) return refuse('wrong_token', requestId)
  } catch {
    return refuse('check_failed', requestId)
  }

  // No grant mark, no ACTIONS.log line and no send. The mark comes first: a mark that fails (a full
  // disk) leaves no "transfer started" line for a send that never happens. No ACTIONS.log line, no
  // send; the mark then stays, so no later run sends for this grant.
  const to = payee as Hex
  const row = { request_id: requestId, grant_id: grantId }
  if (!appendRow(transfersPath, { at: now().toISOString(), ...row, state: 'sending' }, append)) return refuse('no_ledger', requestId)
  if (!appendActionsLine(actionsLog, transferStartedLine({ at: now(), requestId, grantId, amountMinor, to, rpcUrl }), append)) return refuse('no_actions_log', requestId)

  let hash: Hex
  try {
    hash = await withTimeout(() => client.transfer({ token: token as Hex, to, amount: tokenUnits(amountMinor, ready.decimals) }), timeoutMs)
    if (!HASH_FORM.test(hash)) throw new Error('bad hash')
  } catch {
    // The send may still land: the mark stays, so no later run sends again.
    appendRow(transfersPath, { at: now().toISOString(), ...row, state: 'unknown' }, append)
    log('warn', 'arc.transfer_unknown', { request_id: requestId, step: 'send' })
    const line = unknownLine()
    await post(postLine, line, requestId)
    return { kind: 'unknown', line }
  }
  // The hash is stored against the grant before the receipt wait.
  appendRow(transfersPath, { at: now().toISOString(), ...row, state: 'sent', tx_hash: hash }, append)

  let status: 'success' | 'reverted' | null
  try {
    status = await withTimeout(() => client.waitForReceipt({ hash, timeoutMs }), timeoutMs)
  } catch {
    status = null
  }
  if (status !== 'success') {
    appendRow(transfersPath, { at: now().toISOString(), ...row, state: 'unknown', tx_hash: hash }, append)
    log('warn', 'arc.transfer_unknown', { request_id: requestId, step: status === 'reverted' ? 'reverted' : 'receipt', tx_hash: hash })
    const line = unknownLine(hash)
    await post(postLine, line, requestId)
    return { kind: 'unknown', tx_hash: hash, line }
  }
  appendRow(transfersPath, { at: now().toISOString(), ...row, state: 'paid', tx_hash: hash }, append)
  log('info', 'arc.transfer_paid', { request_id: requestId, tx_hash: hash })
  const line = paidLine(amountMinor, hash)
  await post(postLine, line, requestId)
  return { kind: 'paid', tx_hash: hash, line }
}

/**
 * One transfer for one consumed grant: `prepareArc`, then `payPrepared`. The caller runs it only
 * after `200 {state: "consumed"}`; the spender itself prepares before the consume.
 */
export async function payGrant(input: PayGrantInput): Promise<ArcResult> {
  if (input.currency !== 'USDC') return refuse('not_usdc', input.requestId)
  if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) return refuse('bad_amount', input.requestId)
  const prepared = await prepareArc(input)
  if (!prepared.ok) return prepared.result
  return payPrepared(prepared.ready, input)
}
