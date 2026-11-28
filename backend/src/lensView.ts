import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { trustBadges } from './badges.ts'
import type {
  LensCard,
  LensEvent,
  LensHeard,
  LensLastDecision,
  LensPayload,
  LensResponse,
  LensUnpaired,
  LensVoided,
  LensWindow,
  RequesterKind,
} from './contract.ts'
import { clock } from './copy.ts'
import { formatAmount, isCurrency, scaleOf, type Currency } from './money.ts'
import type { DecisionStore } from './store.ts'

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

/** `GET /api/lens` payload (frozen fields, section 8). The skeleton fills the card fields it can; ticket 3 adds badges. */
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
          payee: first.payee,
          reason: first.reason,
          requester: first.requesterName,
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
// The store owns every durable field; the timer module owns the three ephemeral slots (`window`,
// `heard`, `last_event`) and passes them in as `signals`. When signals are omitted the window is
// read from the live approve attempt, so the payload is still correct on its own.
// ---------------------------------------------------------------------------------------------

const CARD_STATES = ['pending', 'approving'] as const

/** The ephemeral slots owned by the backend timers (K07b); all three are sent as they are. */
export type LensSignals = {
  window: LensWindow | null
  heard: LensHeard | null
  last_event: LensEvent | null
}

export type BuildLensViewInput = {
  store: DecisionStore
  /** §8: false (no token or an unknown token) answers only `{paired: false, version}`. */
  paired: boolean
  now: Date
  /** Omit to derive `window` from the live approve attempt and leave `heard` and `last_event` empty. */
  signals?: LensSignals
}

type CardRow = {
  id: number
  chat_id: number
  requester: string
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

type WindowRow = {
  request_id: number
  started_at: string
}

/** The window is two steps, one per second (contract §8). */
const WINDOW_STEPS = 2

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
 * happened: the request is back in `pending`, no why is open (asking why is a decision, so L7
 * replaces the void), and the voided grant is the version just before the current one, so a later
 * amend or decision clears it.
 */
function voidedFor(db: DatabaseSync, row: CardRow, currentVersion: number): LensVoided | undefined {
  if (row.state !== 'pending' || row.why_asked === 1 || currentVersion <= 1) return undefined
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

function toCard(db: DatabaseSync, row: CardRow): LensCard {
  const currency = cardCurrency(row.currency)
  const versionRow = db
    .prepare('SELECT COALESCE(MAX(version), 1) AS version FROM request_versions WHERE request_id = ?')
    .get(row.id) as { version: number } | undefined
  const badges = trustBadges(db, {
    id: row.id,
    chat_id: Number(row.chat_id),
    payee: row.payee,
    amount_minor: Number(row.amount_minor),
    currency,
  })
  const voided = voidedFor(db, row, Number(versionRow?.version ?? 1))
  return {
    kind: cardKind(row.requester_kind),
    id: Number(row.id),
    amount_display: formatAmount({ minor: Number(row.amount_minor), currency }),
    payee: row.payee,
    reason: row.reason,
    requester: row.requester,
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
  }
}

/** §8 `cards`: every request in `pending` or `approving`, oldest first. */
function listCards(db: DatabaseSync): LensCard[] {
  const rows = db
    .prepare(
      `SELECT id, chat_id, requester, requester_kind, amount_minor, currency, payee, reason, terms_hash,
              state, created_at, why_asked, teammate_reply
       FROM requests
       WHERE state IN ('pending', 'approving')
       ORDER BY created_at, id`,
    )
    .all() as CardRow[]
  return rows.map((row) => toCard(db, row))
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

/** §8 `window`: the live approve attempt raises the step from 0 to 2, one per second. */
function liveWindow(db: DatabaseSync, now: Date): LensWindow | null {
  const row = db
    .prepare(
      `SELECT r.id AS request_id, a.started_at AS started_at
       FROM requests r
       JOIN approve_attempts a ON a.approve_attempt_id = r.approve_attempt_id
       WHERE r.state = 'approving' AND a.ended_at IS NULL
       ORDER BY r.created_at, r.id
       LIMIT 1`,
    )
    .get() as WindowRow | undefined
  if (row === undefined) return null
  const elapsed = Math.max(0, now.getTime() - Date.parse(row.started_at))
  return {
    request_id: Number(row.request_id),
    kind: 'approve',
    step: Math.min(WINDOW_STEPS, Math.floor(elapsed / 1_000)),
    steps: WINDOW_STEPS,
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

export function buildLensView({ store, paired, now, signals }: BuildLensViewInput): LensResponse {
  if (!paired) {
    const unpaired: LensUnpaired = { paired: false, version: '' }
    unpaired.version = lensPayloadVersion(unpaired)
    return unpaired
  }

  const snapshot = store.read((db) => ({
    cards: listCards(db),
    lastDecision: lastDecision(db),
    derivedWindow: signals === undefined ? liveWindow(db, now) : null,
  }))
  const payload: LensPayload = {
    paired: true,
    queue_count: snapshot.cards.length,
    cards: snapshot.cards,
    window: signals === undefined ? snapshot.derivedWindow : signals.window,
    heard: signals?.heard ?? null,
    last_event: signals?.last_event ?? null,
    last_decision: snapshot.lastDecision,
    server_time: now.toISOString(),
    version: '',
  }
  payload.version = lensPayloadVersion(payload)
  return payload
}
