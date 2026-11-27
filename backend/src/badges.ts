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
  id: number
  payee: string
  amount_minor: number
  currency: Currency
  state: string
  reached_approved: number
}

/** `round(100 * amount_minor / cap_minor)`, using the per-request cap for the currency (section 1). */
export function capSharePct({ amountMinor, currency }: { amountMinor: number; currency: Currency }): number {
  return Math.round((100 * amountMinor) / CURRENCY_CAPS_MINOR[currency])
}

/**
 * Trust badges from SQLite history only (frozen fields, section 10). A payee is known when an
 * earlier request in the same group to the same canonical payee reached approved or consumed.
 */
export function trustBadges(db: DatabaseSync, request: BadgeRequest): TrustBadges {
  const rows = db
    .prepare(
      `SELECT r.id, r.payee, r.amount_minor, r.currency, r.state,
              EXISTS (SELECT 1 FROM grants g WHERE g.request_id = r.id) AS reached_approved
       FROM requests r
       WHERE r.chat_id = ? AND r.id < ?
       ORDER BY r.id DESC`,
    )
    .all(request.chat_id, request.id) as HistoryRow[]
  const canonical = canonicalPayee(request.payee)
  const latest = rows.find(
    (row) =>
      canonicalPayee(row.payee) === canonical &&
      (row.state === 'approved' || row.state === 'consumed' || Number(row.reached_approved) === 1),
  )
  return {
    payee_status: latest ? 'known' : 'new',
    ...(latest ? { payee_last_amount_display: formatAmount({ minor: latest.amount_minor, currency: latest.currency }) } : {}),
    cap_share_pct: capSharePct({ amountMinor: request.amount_minor, currency: request.currency }),
  }
}
