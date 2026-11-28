import type { Currency } from './money.ts'
import { log } from './log.ts'

/**
 * §9 TC83: the backend's own read of a reported transfer on Arc Testnet. Read only: a public
 * client with no key. One receipt read and, after a receipt that matches, one block read per note,
 * all inside one 10 s limit, with no retry. The chain id and the token's decimals are read once per
 * backend start: a read that throws is dropped, so the next note reads again; a read that answers,
 * even with a wrong chain id or wrong decimals, stays until restart and fails closed. Anything the
 * check cannot prove gives `not_checked`, never `match`.
 */

export const ARC_CHAIN_ID = 5042002
export const ARC_RPC_DEFAULT = 'https://rpc.testnet.arc.io'
/** The USDC token on Arc Testnet. Fixed here; a transfer of any other token is no match. */
export const ARC_USDC = '0x3600000000000000000000000000000000000000'
/** The scale of §1 USDC minor units. A token with other decimals fails closed. */
export const USDC_DECIMALS = 6
export const ARC_CHECK_TIMEOUT_MS = 10_000
/**
 * §9 TC83b: the transfer's block may be at most this much older than the consume, for clock drift
 * between the backend and the chain. An older block is a transfer made before this spend.
 */
export const BLOCK_DRIFT_MS = 120_000

/** keccak256("Transfer(address,address,uint256)"), the ERC-20 Transfer event topic. */
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
const ADDRESS_FORM = /^0x[0-9a-fA-F]{40}$/
const WORD_FORM = /^0x[0-9a-fA-F]{64}$/

export type TransferCheckResult = 'match' | 'mismatch' | 'not_checked'

/** What the note claims: the tx hash, the approved terms of its grant and the grant's consume time. */
export type TransferCheckInput = { txHash: string; amountMinor: number; currency: Currency; consumedAt: Date }

export type TransferCheck = (input: TransferCheckInput) => Promise<TransferCheckResult>

export type ArcCheckEnv = {
  GG_ARC_RPC_URL?: string
  GG_ARC_SPENDER_ADDRESS?: string
  GG_ARC_PAYEE_ADDRESS?: string
}

export type ArcCheckOptions = {
  /** Tests pass a fake RPC here; the live check uses the global fetch. */
  fetchFn?: typeof fetch
  timeoutMs?: number
}

type Settings = { rpcUrl: string; spender: string; payee: string }

function setting(env: ArcCheckEnv, name: keyof ArcCheckEnv): string | null {
  return env[name]?.trim() || null
}

/** The settings, or the name of the first bad one. Never the value. */
function settingsOf(env: ArcCheckEnv): { ok: true; settings: Settings } | { ok: false; setting: keyof ArcCheckEnv } {
  const spender = setting(env, 'GG_ARC_SPENDER_ADDRESS')
  if (spender === null || !ADDRESS_FORM.test(spender)) return { ok: false, setting: 'GG_ARC_SPENDER_ADDRESS' }
  const payee = setting(env, 'GG_ARC_PAYEE_ADDRESS')
  if (payee === null || !ADDRESS_FORM.test(payee)) return { ok: false, setting: 'GG_ARC_PAYEE_ADDRESS' }
  const rpcUrl = setting(env, 'GG_ARC_RPC_URL') ?? ARC_RPC_DEFAULT
  try {
    const { protocol } = new URL(rpcUrl)
    if (protocol !== 'https:' && protocol !== 'http:') return { ok: false, setting: 'GG_ARC_RPC_URL' }
  } catch {
    return { ok: false, setting: 'GG_ARC_RPC_URL' }
  }
  return { ok: true, settings: { rpcUrl, spender: spender.toLowerCase(), payee: payee.toLowerCase() } }
}

/**
 * The check from the backend's settings, or undefined when a setting is missing or bad: then the
 * note keeps the TC72 "Not checked by GlanceGate" line. One warning names the setting only.
 */
export function arcCheckFromEnv(env: ArcCheckEnv, options: ArcCheckOptions = {}): TransferCheck | undefined {
  const parsed = settingsOf(env)
  if (!parsed.ok) {
    log('warn', 'transfer.check_off', { setting: parsed.setting })
    return undefined
  }
  return createArcCheck(parsed.settings, options)
}

/** Race one read against a time limit; the limit throws, so a hung read is not checked. */
async function withTimeout<T>(read: Promise<T>, timeoutMs: number): Promise<T> {
  let limit: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    limit = setTimeout(() => reject(new Error('timed out')), timeoutMs)
  })
  try {
    return await Promise.race([read, timeout])
  } finally {
    clearTimeout(limit)
  }
}

type ReceiptLog = { address: string; topics: readonly string[]; data: string }
type ArcReader = {
  chainId(): Promise<number>
  decimals(): Promise<number>
  /** The receipt's status and logs; throws when there is no receipt yet. */
  receipt(hash: `0x${string}`): Promise<{ status: string; transactionHash: string; blockNumber: bigint; logs: readonly ReceiptLog[] }>
  /** The block's time in seconds; throws when the block cannot be read. */
  blockTime(blockNumber: bigint): Promise<bigint>
}

/** viem loads here, not at module load: the replay runs the backend in a copy with no node_modules. */
async function viemReader(settings: Settings, options: ArcCheckOptions, timeoutMs: number): Promise<ArcReader> {
  const { createPublicClient, erc20Abi, http } = await import('viem')
  const { arcTestnet } = await import('viem/chains')
  if (arcTestnet.id !== ARC_CHAIN_ID) throw new Error('viem arcTestnet is not chain 5042002')
  const transport = http(settings.rpcUrl, {
    retryCount: 0,
    timeout: timeoutMs,
    ...(options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn }),
  })
  const client = createPublicClient({ chain: arcTestnet, transport })
  return {
    chainId: () => client.getChainId(),
    decimals: () => client.readContract({ address: ARC_USDC, abi: erc20Abi, functionName: 'decimals' }),
    receipt: (hash) => client.getTransactionReceipt({ hash }),
    blockTime: async (blockNumber) => (await client.getBlock({ blockNumber })).timestamp,
  }
}

/** The topic word holds an address in its last 20 bytes; anything else is not an address. */
function topicAddress(topic: string | undefined): string | null {
  if (topic === undefined || !WORD_FORM.test(topic) || !/^0x0{24}/.test(topic)) return null
  return `0x${topic.slice(-40)}`.toLowerCase()
}

/**
 * Match only when all hold: status success, exactly one Transfer log from the USDC token, from the
 * spender address, to the payee address, for exactly the approved units. Every other answer that
 * names a receipt for this hash is a mismatch.
 */
function judgeReceipt(
  receipt: { status: string; logs: readonly ReceiptLog[] },
  settings: Settings,
  units: bigint,
): TransferCheckResult {
  if (receipt.status !== 'success') return 'mismatch'
  const transfers = receipt.logs.filter(
    (entry) => entry.address.toLowerCase() === ARC_USDC && entry.topics[0]?.toLowerCase() === TRANSFER_TOPIC,
  )
  if (transfers.length !== 1) return 'mismatch'
  const [transfer] = transfers
  if (transfer === undefined || transfer.topics.length !== 3 || !WORD_FORM.test(transfer.data)) return 'mismatch'
  const from = topicAddress(transfer.topics[1])
  const to = topicAddress(transfer.topics[2])
  const value = BigInt(transfer.data)
  return from === settings.spender && to === settings.payee && value === units ? 'match' : 'mismatch'
}

export function createArcCheck(settings: Settings, options: ArcCheckOptions = {}): TransferCheck {
  const timeoutMs = options.timeoutMs ?? ARC_CHECK_TIMEOUT_MS
  let reader: Promise<ArcReader> | undefined
  /**
   * The chain id and decimals, once per start. A read that throws is dropped, so the next note
   * reads again; an answer, even a wrong chain id or wrong decimals, stays until restart.
   */
  let token: Promise<{ chainId: number; decimals: number }> | undefined

  const run = async (input: TransferCheckInput): Promise<TransferCheckResult> => {
    if (input.currency !== 'USDC' || !Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) return 'not_checked'
    if (Number.isNaN(input.consumedAt.getTime())) return 'not_checked'
    if (!WORD_FORM.test(input.txHash)) return 'not_checked'
    reader ??= viemReader(settings, options, timeoutMs)
    const arc = await reader
    if (token === undefined) {
      const read = Promise.all([arc.chainId(), arc.decimals()]).then(([chainId, decimals]) => ({ chainId, decimals }))
      token = read
      read.catch(() => {
        if (token === read) token = undefined
      })
    }
    const { chainId, decimals } = await token
    if (chainId !== ARC_CHAIN_ID || decimals !== USDC_DECIMALS) return 'not_checked'
    const receipt = await arc.receipt(input.txHash as `0x${string}`)
    if (typeof receipt !== 'object' || receipt === null || !Array.isArray(receipt.logs)) return 'not_checked'
    if (receipt.transactionHash.toLowerCase() !== input.txHash.toLowerCase()) return 'not_checked'
    // §1 USDC minor units are the token's units at 6 decimals.
    const judged = judgeReceipt(receipt, settings, BigInt(input.amountMinor))
    if (judged !== 'match') return judged
    // TC83b: a matching transfer must be from this spend, not an older one of the same amount.
    if (typeof receipt.blockNumber !== 'bigint') return 'not_checked'
    const seconds = await arc.blockTime(receipt.blockNumber)
    if (typeof seconds !== 'bigint') return 'not_checked'
    return Number(seconds) * 1000 >= input.consumedAt.getTime() - BLOCK_DRIFT_MS ? 'match' : 'mismatch'
  }

  return async (input) => {
    const started = Date.now()
    let result: TransferCheckResult
    try {
      result = await withTimeout(run(input), timeoutMs)
    } catch {
      // An RPC error, a timeout (one limit for every read of the check), no receipt or block, a 403
      // or an answer viem cannot read.
      result = 'not_checked'
    }
    log('info', 'transfer.check', { result, ms: Date.now() - started })
    return result
  }
}
