import { createHash } from 'node:crypto'
import { formatAmount } from './money.ts'
import type { StoredRequest } from './store.ts'
import { clock } from './copy.ts'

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

export function lensView({ pending, now }: { pending: readonly StoredRequest[]; now: Date }): LensView {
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
