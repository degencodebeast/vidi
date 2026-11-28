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

export const UNPAIRED_TEXT = 'Not paired.'

/** What the lens does with a `GET /api/lens` answer: no card while unpaired, else the first card of the queue. */
export type LensAnswer = { kind: 'unpaired'; version: string } | { kind: 'view'; view: LensView }

/**
 * Reads the §8 payload (`paired`, `queue_count`, `cards`). The older flat shape (`pending_count`, `card`)
 * is still accepted, because the helper self-test serves it.
 */
export function lensViewFrom(body: unknown): LensAnswer | null {
  if (isLensView(body)) return { kind: 'view', view: body }
  if (!isObject(body) || typeof body.version !== 'string') return null
  if (body.paired === false) return { kind: 'unpaired', version: body.version }
  if (body.paired !== true || typeof body.queue_count !== 'number' || !Array.isArray(body.cards)) return null
  const first: unknown = body.cards[0]
  if (first !== undefined && !isCard(first)) return null
  return { kind: 'view', view: { pending_count: body.queue_count, index: first === undefined ? 0 : 1, card: first ?? null, version: body.version } }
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
