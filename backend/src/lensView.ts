import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { trustBadges } from './badges.ts'
import type {
  LensCard,
  LensEvent,
  LensLastDecision,
  LensPayload,
  LensResponse,
  LensUnpaired,
  LensVoided,
  RequesterKind,
} from './contract.ts'
import { clock } from './copy.ts'
import { formatAmount, isCurrency, scaleOf, type Currency } from './money.ts'
import { shownPlain } from './plainText.ts'
import { requesterDisplayName, type DecisionStore } from './store.ts'

/**
 * The fields the lens reads from a request. Both the legacy `Store` and `DecisionStore` snapshots
 * satisfy it, so the lens route keeps working while the build moves onto the decision module.
 */
export type LensPendingRequest = {
  id: number
  amountMinor: number
  currency: Currency
  payee: string
  reason: string
  requesterName: string
  termsHash: string
  createdAt: string
}

/** `GET /api/lens` payload (frozen fields, section 8). The skeleton fills the card fields it can; badges come later. */
export type LensView = {
  pending_count: number
  index: number
  card: null | {
    kind: 'human'
    id: number
    amount_display: string
    payee: string
    reason: string
    requester: string
    created_at: string
    created_at_display: string
    state: 'pending'
    terms_hash: string
  }
  server_time: string
}

export function lensView({ pending, now }: { pending: readonly LensPendingRequest[]; now: Date }): LensView {
  const first = pending[0]
  return {
    pending_count: pending.length,
    index: first ? 1 : 0,
    card: first
      ? {
          kind: 'human',
          id: first.id,
          amount_display: formatAmount({ minor: first.amountMinor, currency: first.currency }),
          payee: shownPlain(first.payee),
          reason: shownPlain(first.reason),
          requester: shownPlain(first.requesterName),
          created_at: first.createdAt,
          created_at_display: clock(first.createdAt),
          state: 'pending',
          terms_hash: first.termsHash,
        }
      : null,
    server_time: now.toISOString(),
  }
}

/** Changes exactly when what the lens would show changes; `server_time` is left out on purpose. */
export function lensVersion(view: LensView): string {
  const { server_time: _ignored, ...shown } = view
  return createHash('sha256').update(JSON.stringify(shown)).digest('hex').slice(0, 16)
}

// ---------------------------------------------------------------------------------------------
// The section 8 lens payload
//
// The store owns every field. The approve window was cut (TC29): an approve commits at once, so
// `window` is always null. `heard` and `last_event` come from the store's lens slots, which expire
// lazily at read time under the store's one expiry rule.
// ---------------------------------------------------------------------------------------------

const CARD_STATES = ['pending', 'approving'] as const

export type BuildLensViewInput = {
  store: DecisionStore
  /** §8: false (no token or an unknown token) answers only `{paired: false, version}`. */
  paired: boolean
  now: Date
}

type CardRow = {
  id: number
  chat_id: number
  requester: string
  requester_name: string | null
  requester_kind: string
  amount_minor: number
  currency: string
  payee: string
  reason: string
  terms_hash: string
  state: string
  created_at: string
  why_asked: number
  teammate_reply: string | null
  last_decision_state: string | null
}

type VoidRow = {
  old_amount_minor: number
  old_currency: string
}

type DecisionRow = {
  request_id: number
  state: string
  decided_at: string
}

function cardCurrency(value: string): Currency {
  if (!isCurrency(value)) throw new Error(`corrupt request currency ${value}`)
  return value
}

function cardKind(value: string): RequesterKind {
  if (value !== 'human' && value !== 'agent') throw new Error(`corrupt requester kind ${value}`)
  return value
}

/** A number with thousands separators and no currency label, for the L5 delta. */
function amountNumber({ minor, currency }: { minor: number; currency: Currency }): string {
  const scale = scaleOf(currency)
  const divisor = 10n ** BigInt(scale)
  const value = BigInt(minor)
  const whole = (value / divisor).toLocaleString('en-US')
  const fraction = (value % divisor).toString().padStart(scale, '0').replace(/0+$/, '')
  const shownFraction = currency === 'USD' && fraction.length > 0 ? fraction.padEnd(2, '0') : fraction
  return shownFraction ? `${whole}.${shownFraction}` : whole
}

/** `+750` for 4,200 -> 4,950 USDC (design pack data binding). */
function deltaDisplay({ from, to, currency }: { from: number; to: number; currency: Currency }): string {
  const difference = to - from
  const sign = difference < 0 ? '-' : '+'
  return `${sign}${amountNumber({ minor: Math.abs(difference), currency })}`
}

/**
 * `voided` is present only while the amend that voided an approval is the newest thing that
 * happened: the request is back in `pending` (a why is not a decision, so L5 still wins over L7),
 * and the voided grant is the version just before the current one, so a later
 * amend or decision clears it.
 */
function voidedFor(db: DatabaseSync, row: CardRow, currentVersion: number): LensVoided | undefined {
  if (row.state !== 'pending' || currentVersion <= 1) return undefined
  // §8: the void clears at the next decision on the request. Any approve attempt is bound to the
  // version it saw, and an attempt on the current version can only start after the amend that
  // created it, so its presence means a decision has happened since the void.
  const laterDecision = db
    .prepare('SELECT 1 AS seen FROM approve_attempts WHERE request_id = ? AND version = ? LIMIT 1')
    .get(row.id, currentVersion)
  if (laterDecision !== undefined) return undefined
  const currentCurrency = cardCurrency(row.currency)
  const grant = db
    .prepare(
      `SELECT v.amount_minor AS old_amount_minor, v.currency AS old_currency
       FROM grants g
       JOIN request_versions v ON v.request_id = g.request_id AND v.version = g.version
       WHERE g.request_id = ? AND g.version = ? AND g.voided_at IS NOT NULL`,
    )
    .get(row.id, currentVersion - 1) as VoidRow | undefined
  if (grant === undefined) return undefined
  const oldCurrency = cardCurrency(grant.old_currency)
  return {
    amount_old_display: formatAmount({ minor: Number(grant.old_amount_minor), currency: oldCurrency }),
    amount_new_display: formatAmount({ minor: Number(row.amount_minor), currency: currentCurrency }),
    delta_display:
      oldCurrency === currentCurrency
        ? deltaDisplay({ from: Number(grant.old_amount_minor), to: Number(row.amount_minor), currency: currentCurrency })
        : '',
  }
}

function toCard(db: DatabaseSync, row: CardRow, capMinor: Record<Currency, number>): LensCard {
  const currency = cardCurrency(row.currency)
  const versionRow = db
    .prepare('SELECT COALESCE(MAX(version), 1) AS version FROM request_versions WHERE request_id = ?')
    .get(row.id) as { version: number } | undefined
  const badges = trustBadges(
    db,
    { id: row.id, chat_id: Number(row.chat_id), payee: row.payee, amount_minor: Number(row.amount_minor), currency },
    capMinor,
  )
  const voided = voidedFor(db, row, Number(versionRow?.version ?? 1))
  return {
    kind: cardKind(row.requester_kind),
    id: Number(row.id),
    amount_display: formatAmount({ minor: Number(row.amount_minor), currency }),
    payee: shownPlain(row.payee),
    reason: shownPlain(row.reason),
    requester: shownPlain(requesterDisplayName(row)),
    created_at_display: clock(row.created_at),
    state: row.state as (typeof CARD_STATES)[number],
    terms_hash: row.terms_hash,
    payee_status: badges.payee_status,
    ...(badges.payee_last_amount_display === undefined
      ? {}
      : { payee_last_amount_display: badges.payee_last_amount_display }),
    cap_share_pct: badges.cap_share_pct,
    why_asked: row.why_asked === 1,
    ...(row.why_asked === 1 && row.teammate_reply !== null ? { teammate_reply: row.teammate_reply } : {}),
    ...(voided === undefined ? {} : { voided }),
    // TC33: the same rule as the Telegram card (RequestSnapshot.askedAgainAfterHold). Only an amend
    // takes a held request back to pending, and the next approve or hold replaces the last decision.
    ...(row.state === 'pending' && row.last_decision_state === 'held' ? { asked_again_after_hold: true as const } : {}),
  }
}

/** §8 `cards`: every request in `pending` or `approving`, oldest first. */
function listCards(db: DatabaseSync, capMinor: Record<Currency, number>): LensCard[] {
  const rows = db
    .prepare(
      `SELECT id, chat_id, requester, requester_name, requester_kind, amount_minor, currency, payee, reason, terms_hash,
              state, created_at, why_asked, teammate_reply, last_decision_state
       FROM requests
       WHERE state IN ('pending', 'approving')
       ORDER BY created_at, id`,
    )
    .all() as CardRow[]
  return rows.map((row) => toCard(db, row, capMinor))
}

/** §8 `last_decision`: the newest approval, hold or spend, for the L0 "Last:" line. */
function lastDecision(db: DatabaseSync): LensLastDecision | null {
  const row = db
    .prepare(
      `SELECT id AS request_id, last_decision_state AS state, last_decision_at AS decided_at
       FROM requests
       WHERE last_decision_state IS NOT NULL AND last_decision_at IS NOT NULL
       ORDER BY last_decision_at DESC, id DESC
       LIMIT 1`,
    )
    .get() as DecisionRow | undefined
  if (row === undefined) return null
  return {
    request_id: Number(row.request_id),
    state: row.state as LensLastDecision['state'],
    decided_at_display: clock(row.decided_at),
  }
}

/** §8 version: a hash of everything the lens draws, with no clock and no previous version. */
export function lensPayloadVersion(view: LensResponse): string {
  const record = view as unknown as Record<string, unknown>
  const shown = Object.keys(record)
    .filter((key) => key !== 'server_time' && key !== 'version')
    .sort()
    .map((key) => [key, record[key]])
  return createHash('sha256').update(JSON.stringify(shown)).digest('hex').slice(0, 16)
}

/** §7: a result screen shows the payee and the decider's name as plain text, as the card does. */
function shownEvent(event: LensEvent | null): LensEvent | null {
  if (event === null) return null
  if ('payee' in event) return { ...event, payee: shownPlain(event.payee) }
  if (event.kind === 'refused' && event.fields.decided_by !== undefined) {
    return { ...event, fields: { ...event.fields, decided_by: shownPlain(event.fields.decided_by) } }
  }
  return event
}

export function buildLensView({ store, paired, now }: BuildLensViewInput): LensResponse {
  if (!paired) {
    const unpaired: LensUnpaired = { paired: false, version: '' }
    unpaired.version = lensPayloadVersion(unpaired)
    return unpaired
  }

  const snapshot = store.read((db) => ({
    cards: listCards(db, store.capMinor),
    lastDecision: lastDecision(db),
  }))
  const signals = store.lensSignals(now)
  const payload: LensPayload = {
    paired: true,
    queue_count: snapshot.cards.length,
    cards: snapshot.cards,
    window: null,
    heard: signals.heard,
    last_event: shownEvent(signals.lastEvent),
    last_decision: snapshot.lastDecision,
    server_time: now.toISOString(),
    version: '',
  }
  payload.version = lensPayloadVersion(payload)
  return payload
}

/** When an unchanged view next changes on its own: the earliest expiry of a shown lens slot. */
export function nextLensExpiry({ store, now }: { store: DecisionStore; now: Date }): Date | null {
  const { nextExpiry } = store.lensSignals(now)
  return nextExpiry === null ? null : new Date(nextExpiry)
}
