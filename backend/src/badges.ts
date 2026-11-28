import type { DatabaseSync } from 'node:sqlite'
import { CURRENCY_CAPS_MINOR, type Currency, type LensPayeeStatus } from './contract.ts'
import { formatAmount } from './money.ts'
import { canonicalPayee } from './terms.ts'

export type BadgeRequest = {
  id: number
  chat_id: number
  payee: string
  amount_minor: number
  currency: Currency
}

export type TrustBadges = {
  payee_status: LensPayeeStatus
  payee_last_amount_display?: string
  cap_share_pct: number
}

type HistoryRow = {
  request_id: number
  version: number
  payee: string
  amount_minor: number
  currency: Currency
}

/** `round(100 * amount_minor / cap_minor)`, using the per-request cap for the currency (section 1). */
export function capSharePct({
  amountMinor,
  currency,
  capMinor = CURRENCY_CAPS_MINOR,
}: {
  amountMinor: number
  currency: Currency
  capMinor?: Record<Currency, number>
}): number {
  return Math.round((100 * amountMinor) / capMinor[currency])
}

/**
 * Trust badges from SQLite history only (frozen fields, section 10). A payee is known when an
 * earlier request in the same group to the same canonical payee reached approved or consumed.
 *
 * History comes from the version that actually reached approval (grants joined to request_versions),
 * never from the request's current terms, which may be an unapproved amend. Requests marked
 * approved/consumed without a grant row (legacy or seeded rows) fall back to their current terms.
 */
export function trustBadges(db: DatabaseSync, request: BadgeRequest, capMinor: Record<Currency, number> = CURRENCY_CAPS_MINOR): TrustBadges {
  const rows = db
    .prepare(
      `SELECT r.id AS request_id, g.version AS version, rv.payee, rv.amount_minor, rv.currency
       FROM grants g
       JOIN requests r ON r.id = g.request_id
       JOIN request_versions rv ON rv.request_id = g.request_id AND rv.version = g.version
       WHERE r.chat_id = ? AND r.id < ?
       UNION ALL
       SELECT r.id AS request_id, 1 AS version, r.payee, r.amount_minor, r.currency
       FROM requests r
       WHERE r.chat_id = ? AND r.id < ?
         AND r.state IN ('approved', 'consumed')
         AND NOT EXISTS (SELECT 1 FROM grants g WHERE g.request_id = r.id)
       ORDER BY request_id DESC, version DESC`,
    )
    .all(request.chat_id, request.id, request.chat_id, request.id) as HistoryRow[]
  const canonical = canonicalPayee(request.payee)
  const latest = rows.find((row) => canonicalPayee(row.payee) === canonical)
  return {
    payee_status: latest ? 'known' : 'new',
    ...(latest ? { payee_last_amount_display: formatAmount({ minor: latest.amount_minor, currency: latest.currency }) } : {}),
    cap_share_pct: capSharePct({ amountMinor: request.amount_minor, currency: request.currency, capMinor }),
  }
}
