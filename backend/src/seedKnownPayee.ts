import { createHash } from 'node:crypto'
import { CURRENCY_CAPS_MINOR, type Currency } from './contract.ts'
import { parseAmount } from './money.ts'
import { plainOneLine } from './plainText.ts'
import type { DecisionStore } from './store.ts'
import { canonicalPayee, termsHash } from './terms.ts'

export const SEED_REQUESTER = 'seed-test-data'
export const SEED_TEST_LABEL = '[test data] No real payments.'

export type SeedKnownPayeeInput = {
  chatId: number
  payee: string
  amountMinor: number
  currency: Currency
  /** The id the next real request should get, so seeded history sits before it (#12 by default). */
  nextRequestId?: number
  now?: Date
}

export type SeedKnownPayeeResult = {
  requestId: number
  created: boolean
  requestKey: string
  labelled: string
}

/**
 * Scans the ids below `nextRequestId`, highest first. Returns the request already seeded under
 * `requestKey`, or else the highest free id, so the seed never takes the id the demo scene expects.
 */
function scan(store: DecisionStore, nextRequestId: number, requestKey: string): { existing: number } | { free: number | null } {
  let free: number | null = null
  for (let id = nextRequestId - 1; id >= 1; id -= 1) {
    const found = store.get(id)
    if (found === null) {
      free ??= id
    } else if (found.requestKey === requestKey) {
      return { existing: id }
    }
  }
  return { free }
}

/**
 * Adds one clearly labelled consumed request to `payee` in `chatId`, so a later request to the same
 * payee shows `KNOWN PAYEE`. Every write goes through the decision store: create, approve, consume.
 * Safe to run twice per group: the request key includes `chatId`, so each group is idempotent while
 * distinct groups (or a migrated chat id) seed independently.
 */
export function seedKnownPayee(store: DecisionStore, input: SeedKnownPayeeInput): SeedKnownPayeeResult {
  const nextRequestId = input.nextRequestId ?? 12
  const now = input.now ?? new Date()
  const { chatId, payee, amountMinor, currency } = input
  const requestKey = `seed-test-data:known-payee:${chatId}:${canonicalPayee(payee)}:${currency}:${amountMinor}`

  const found = scan(store, nextRequestId, requestKey)
  if ('existing' in found) {
    return { requestId: found.existing, created: false, requestKey, labelled: SEED_TEST_LABEL }
  }
  if (found.free === null) {
    throw new Error(`no free id below #${nextRequestId} for the seeded history; the next live request would not be #${nextRequestId}`)
  }

  const terms = { amountMinor, currency, payee, reason: `${SEED_TEST_LABEL} Seeded history for a known payee.` }
  const hash = termsHash(terms)
  const grantId = createHash('sha256').update(`seed-grant:${requestKey}`).digest('hex').slice(0, 32)
  const common = { actor: SEED_REQUESTER, now }

  const created = store.create({
    ...common,
    chatId,
    requester: SEED_REQUESTER,
    requesterKind: 'human',
    requestKey,
    requestId: found.free,
    terms,
    valid: true,
    source: 'telegram',
  })
  const requestId = created.requestId
  const approved = store.lensDecision({
    ...common,
    requestId,
    action: 'approve',
    termsHash: hash,
    approver: true,
    actorName: SEED_REQUESTER,
    grantId,
  })
  if (approved.state !== 'approved') throw new Error(`seed approve ended in ${approved.state}`)
  const consumed = store.consume({ ...common, requestId, grantId, termsHash: hash, receiptRef: SEED_REQUESTER, source: 'consume' })
  if (consumed.state !== 'consumed') throw new Error(`seed consume ended in ${consumed.state}`)
  return { requestId, created: true, requestKey, labelled: SEED_TEST_LABEL }
}

export type SeedArgs = { dbPath: string | undefined; chatIdText: string | undefined; payee: string; amountMinor: number }

/**
 * Reads `[db-path] [group-chat-id] [--payee NAME] [--amount USDC]` in any order. Without the flags the
 * defaults are the old ones. Returns null for an unknown flag, a missing value or a bad amount.
 */
export function parseSeedArgs(argv: readonly string[]): SeedArgs | null {
  const positional: string[] = []
  const seen = new Set<string>()
  let payee = 'Test Vendor A'
  let amountMinor = 2_400_000_000
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string
    if (arg !== '--payee' && arg !== '--amount') {
      if (arg.startsWith('--')) return null
      positional.push(arg)
      continue
    }
    const value = argv[i + 1]
    if (value === undefined || value.startsWith('--') || seen.has(arg)) return null
    seen.add(arg)
    i += 1
    if (arg === '--payee') {
      // The same payee rule as a request: no control or bidi character, one line, at most 40 characters.
      const plain = plainOneLine(value, 'payee')
      // A request payee never holds a colon (it ends the payee in /request), so a seeded one would never match.
      if (plain === null || plain.includes(':')) return null
      payee = plain
    } else {
      const parsed = parseAmount({ text: value, currency: 'USDC' })
      if (!parsed.ok || parsed.minor > CURRENCY_CAPS_MINOR.USDC) return null
      amountMinor = parsed.minor
    }
  }
  return { dbPath: positional[0]?.trim() || undefined, chatIdText: positional[1]?.trim() || undefined, payee, amountMinor }
}
