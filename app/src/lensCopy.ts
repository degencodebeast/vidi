/** The subset of `GET /api/lens` the lens renders. Validated before use. */
export type LensCard = {
  id: number
  amount_display: string
  payee: string
  reason: string
  requester: string
  created_at_display: string
}
export type LensView = { pending_count: number; index: number; card: LensCard | null; version: string }

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null
}

function isCard(v: unknown): v is LensCard {
  return (
    isObject(v) &&
    typeof v.id === 'number' &&
    typeof v.amount_display === 'string' &&
    typeof v.payee === 'string' &&
    typeof v.reason === 'string' &&
    typeof v.requester === 'string' &&
    typeof v.created_at_display === 'string'
  )
}

export function isLensView(v: unknown): v is LensView {
  return (
    isObject(v) &&
    typeof v.pending_count === 'number' &&
    typeof v.index === 'number' &&
    typeof v.version === 'string' &&
    (v.card === null || isCard(v.card))
  )
}

/** Design pack L0 (idle) and L1 (pending, human). The lens never shows a hash, a URL or an id beyond `#n`. */
export function lensText(view: LensView): string {
  if (!view.card) return 'APPROVE OR HOLD        test team\n0 pending.'
  const c = view.card
  return [
    `PENDING ${view.index}/${view.pending_count}            #${c.id}`,
    `${c.amount_display} -> ${c.payee}`,
    c.reason,
    `From: ${c.requester}, ${c.created_at_display}`,
  ].join('\n')
}

export const BACKEND_DOWN_TEXT = 'Cannot reach the backend.\nNothing was decided.'
