/** The subset of `GET /api/lens` (contract section 8) the lens draws. Validated before use. */
export type LensCard = {
  kind: 'human' | 'agent'
  id: number
  amount_display: string
  payee: string
  reason: string
  requester: string
  created_at_display: string
  payee_status: 'known' | 'new'
  payee_last_amount_display?: string
  cap_share_pct: number
}

export type LensLastDecision = { request_id: number; state: string; decided_at_display: string }

export type LensView = {
  queue_count: number
  cards: LensCard[]
  last_decision: LensLastDecision | null
  version: string
}

/** What the lens does with a `GET /api/lens` answer, plus the one state it makes itself: no answer from the backend. */
export type LensState = { kind: 'unpaired'; version: string } | { kind: 'view'; view: LensView } | { kind: 'down' }
export type LensAnswer = Exclude<LensState, { kind: 'down' }>

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null
}

function isCard(v: unknown): v is LensCard {
  return (
    isObject(v) &&
    (v.kind === 'human' || v.kind === 'agent') &&
    typeof v.id === 'number' &&
    typeof v.amount_display === 'string' &&
    typeof v.payee === 'string' &&
    typeof v.reason === 'string' &&
    typeof v.requester === 'string' &&
    typeof v.created_at_display === 'string' &&
    (v.payee_status === 'known' || v.payee_status === 'new') &&
    (v.payee_last_amount_display === undefined || typeof v.payee_last_amount_display === 'string') &&
    typeof v.cap_share_pct === 'number'
  )
}

function isLastDecision(v: unknown): v is LensLastDecision {
  return isObject(v) && typeof v.request_id === 'number' && typeof v.state === 'string' && typeof v.decided_at_display === 'string'
}

/** Reads the §8 payload: `paired`, `queue_count`, `cards`, `last_decision`, `version`. Anything malformed is `null`. */
export function lensViewFrom(body: unknown): LensAnswer | null {
  if (!isObject(body) || typeof body.version !== 'string') return null
  if (body.paired === false) return { kind: 'unpaired', version: body.version }
  if (body.paired !== true || typeof body.queue_count !== 'number' || !Array.isArray(body.cards)) return null
  const cards: unknown[] = body.cards
  if (!cards.every(isCard)) return null
  const last = body.last_decision ?? null
  if (last !== null && !isLastDecision(last)) return null
  return { kind: 'view', view: { queue_count: body.queue_count, cards, last_decision: last, version: body.version } }
}

export const L0_BANNER = 'APPROVE OR HOLD        test data'
export const L10_TEXT = 'Not paired.\nSend /pair to the bot, then\nenter the code on the phone page.'
export const L11_TEXT = 'Cannot reach the backend.\nNothing was decided.'
export const CARD_HELP = 'tap approve . swipe next . say "hold"'

/** Banner of a card: the trust badge (or AGENT REQUEST), then the cap share on the left and the place in the queue on the right. */
export function bannerText(card: LensCard, index: number, queueCount: number): string {
  const badge =
    card.kind === 'agent'
      ? 'AGENT REQUEST'
      : card.payee_status === 'new'
        ? 'NEW PAYEE !'
        : card.payee_last_amount_display === undefined
          ? 'KNOWN PAYEE'
          : `KNOWN PAYEE, last ${card.payee_last_amount_display}`
  return `${badge}\n${`${card.cap_share_pct}% of cap`.padEnd(26)}${index + 1} of ${queueCount}   #${card.id}`
}

/** "0.10 USD" reads "USD 0.10" in the agent ask; any other form is shown as it came. */
function agentAmount(display: string): string {
  const m = /^(\S+) ([A-Z]{3,5})$/.exec(display)
  return m ? `${m[2]} ${m[1]}` : display
}

/** Body of a card: L1 (human) shows the terms; L1a (agent) shows the ask. */
export function cardBodyText(card: LensCard): string {
  if (card.kind === 'agent') return `${card.requester} asks:\nraise my cap to ${agentAmount(card.amount_display)}?`
  return [card.amount_display, `to ${card.payee}`, card.reason, `${card.requester}, ${card.created_at_display}`].join('\n')
}

export function lastLineText(last: LensLastDecision | null): string {
  return last === null ? '' : `Last: #${last.request_id} ${last.state} ${last.decided_at_display}.`
}
