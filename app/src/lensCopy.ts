/** The subset of `GET /api/lens` (contract section 8) the lens draws. Validated before use. */
export type LensCard = {
  kind: 'human' | 'agent'
  id: number
  /** The full terms hash of the card as drawn; every decision call carries it (contract section 4). */
  terms_hash: string
  amount_display: string
  payee: string
  reason: string
  requester: string
  created_at_display: string
  payee_status: 'known' | 'new'
  payee_last_amount_display?: string
  cap_share_pct: number
  why_asked: boolean
  teammate_reply?: string
  voided?: LensVoided
}

/** L5: present on a card while the amend that voided its approval is the newest change. */
export type LensVoided = { amount_old_display: string; amount_new_display: string; delta_display: string }

/** `heard` (L2): the last voice command. `none` is L8: heard, nothing decided. */
export type LensHeard = { text: string; delay_ms: number; action: 'approve' | 'hold' | 'none' }

/** L6: a refusal with the codes the lens draws. `fields` holds only text; a missing field draws a shorter line. */
export type LensRefused = { kind: 'refused'; request_id?: number; code: string; fields: Record<string, string> }

/** L6 SPEND BLOCKED: the spender's consume or grant poll was refused for this request. */
export type SpendRefusedCode = 'ALREADY_CONSUMED' | 'VOIDED_AFTER_EDIT' | 'HELD_AFTER_APPROVAL'
export type LensSpendRefused = { kind: 'spend_refused'; request_id: number; code: SpendRefusedCode }

/** The result screens this build draws. A `refused` or `spend_refused` code the lens does not draw is read as no event. */
export type LensEvent =
  | LensRefused
  | LensSpendRefused
  | { kind: 'pair_locked'; at_display: string }
  | { kind: 'approve_failed'; request_id: number }
  | { kind: 'approved'; request_id: number; amount_display: string; payee: string; decided_at_display: string; queue_count: number }
  | { kind: 'held' | 'held_before_spend'; request_id: number; amount_display: string; payee: string; decided_at_display: string }

export type LensLastDecision = { request_id: number; state: string; decided_at_display: string }

export type LensView = {
  queue_count: number
  cards: LensCard[]
  last_decision: LensLastDecision | null
  heard: LensHeard | null
  last_event: LensEvent | null
  version: string
}

/** What the lens does with a `GET /api/lens` answer, plus the one state it makes itself: no answer from the backend. */
export type LensState = { kind: 'unpaired'; version: string } | { kind: 'view'; view: LensView } | { kind: 'down' }
export type LensAnswer = Exclude<LensState, { kind: 'down' }>

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null
}

const FULL_HASH = /^[0-9a-f]{64}$/

function isCard(v: unknown): v is LensCard {
  return (
    isObject(v) &&
    (v.kind === 'human' || v.kind === 'agent') &&
    typeof v.id === 'number' &&
    typeof v.terms_hash === 'string' &&
    FULL_HASH.test(v.terms_hash) &&
    typeof v.amount_display === 'string' &&
    typeof v.payee === 'string' &&
    typeof v.reason === 'string' &&
    typeof v.requester === 'string' &&
    typeof v.created_at_display === 'string' &&
    (v.payee_status === 'known' || v.payee_status === 'new') &&
    (v.payee_last_amount_display === undefined || typeof v.payee_last_amount_display === 'string') &&
    typeof v.cap_share_pct === 'number' &&
    typeof v.why_asked === 'boolean' &&
    (v.teammate_reply === undefined || typeof v.teammate_reply === 'string') &&
    (v.voided === undefined || isVoided(v.voided))
  )
}

function isVoided(v: unknown): v is LensVoided {
  return isObject(v) && typeof v.amount_old_display === 'string' && typeof v.amount_new_display === 'string' && typeof v.delta_display === 'string'
}

function isHeard(v: unknown): v is LensHeard {
  return isObject(v) && typeof v.text === 'string' && typeof v.delay_ms === 'number' && (v.action === 'approve' || v.action === 'hold' || v.action === 'none')
}

const isText = (v: unknown): v is string => typeof v === 'string'

/** A drawn result screen, `null` for no event or a kind this build does not draw, and `'bad'` for a drawn kind with a wrong field. */
function eventFrom(v: unknown): LensEvent | null | 'bad' {
  if (v === null || v === undefined) return null
  if (!isObject(v)) return 'bad'
  if (v.kind === 'approve_failed') return typeof v.request_id === 'number' ? { kind: v.kind, request_id: v.request_id } : 'bad'
  if (v.kind === 'approved' || v.kind === 'held' || v.kind === 'held_before_spend') {
    const { request_id, amount_display, payee, decided_at_display, queue_count } = v
    if (typeof request_id !== 'number' || !isText(amount_display) || !isText(payee) || !isText(decided_at_display)) return 'bad'
    if (v.kind !== 'approved') return { kind: v.kind, request_id, amount_display, payee, decided_at_display }
    return typeof queue_count === 'number' ? { kind: 'approved', request_id, amount_display, payee, decided_at_display, queue_count } : 'bad'
  }
  if (v.kind === 'refused') return refusedFrom(v)
  if (v.kind === 'pair_locked') return isText(v.at_display) ? { kind: v.kind, at_display: v.at_display } : 'bad'
  if (v.kind === 'spend_refused') return spendRefusedFrom(v)
  return null
}

const SPEND_CODES: readonly string[] = ['ALREADY_CONSUMED', 'VOIDED_AFTER_EDIT', 'HELD_AFTER_APPROVAL'] satisfies SpendRefusedCode[]

function spendRefusedFrom(v: Record<string, unknown>): LensSpendRefused | null | 'bad' {
  const { code, request_id } = v
  if (!isText(code) || typeof request_id !== 'number') return 'bad'
  return SPEND_CODES.includes(code) ? { kind: 'spend_refused', request_id, code: code as SpendRefusedCode } : null
}

/** The refusal codes the lens draws (L6). Any other code is read as no event. */
const L6_CODES = ['OVER_CAP', 'NOT_APPROVER', 'ALREADY_DECIDED', 'STALE_TERMS', 'ALREADY_CONSUMED', 'VOIDED_AFTER_EDIT', 'HELD_AFTER_APPROVAL', 'APPROVE_BUSY']

function refusedFrom(v: Record<string, unknown>): LensRefused | null | 'bad' {
  const { code, fields, request_id } = v
  if (!isText(code) || !isObject(fields) || (request_id !== undefined && typeof request_id !== 'number')) return 'bad'
  const text: Record<string, string> = {}
  for (const [key, value] of Object.entries(fields)) {
    if (!isText(value)) return 'bad'
    text[key] = value
  }
  if (!L6_CODES.includes(code)) return null
  return request_id === undefined ? { kind: 'refused', code, fields: text } : { kind: 'refused', request_id, code, fields: text }
}

function isLastDecision(v: unknown): v is LensLastDecision {
  return isObject(v) && typeof v.request_id === 'number' && typeof v.state === 'string' && typeof v.decided_at_display === 'string'
}

/** Reads the §8 payload: `paired`, `queue_count`, `cards`, `heard`, `last_event`, `last_decision`, `version`. Anything malformed is `null`. `window` is always null in this build (the approve window was cut) and is not read. */
export function lensViewFrom(body: unknown): LensAnswer | null {
  if (!isObject(body) || typeof body.version !== 'string') return null
  if (body.paired === false) return { kind: 'unpaired', version: body.version }
  if (body.paired !== true || typeof body.queue_count !== 'number' || !Array.isArray(body.cards)) return null
  const cards: unknown[] = body.cards
  if (!cards.every(isCard)) return null
  const last = body.last_decision ?? null
  if (last !== null && !isLastDecision(last)) return null
  const heard = body.heard ?? null
  if (heard !== null && !isHeard(heard)) return null
  const event = eventFrom(body.last_event)
  if (event === 'bad') return null
  return { kind: 'view', view: { queue_count: body.queue_count, cards, last_decision: last, heard, last_event: event, version: body.version } }
}

export const L0_BANNER = 'VIDI                   test data'
export const L10_TEXT = 'Not paired.\nSend /pair to the bot, then\nenter the code on the phone page.'
/** L11 says only what is always true: a read can fail after a decision got its answer. */
export const L11_TEXT = 'Cannot reach the backend.'
export const CARD_HELP = 'tap approve . swipe next . say "hold"'

/** Banner of a card: the trust badge, then the cap share on the left and the place in the queue on the right. */
export function bannerText(card: LensCard, index: number, queueCount: number): string {
  const badge =
    card.payee_status === 'new'
      ? 'NEW PAYEE !'
      : card.payee_last_amount_display === undefined
        ? 'KNOWN PAYEE'
        : `KNOWN PAYEE, last ${card.payee_last_amount_display}`
  return `${badge}\n${`${card.cap_share_pct}% of cap`.padEnd(26)}${index + 1} of ${queueCount}   #${card.id}`
}

/** Body of a card: the terms, then who asked. An agent card reads the same as a human one, with "agent: " before the name. */
export function cardBodyText(card: LensCard): string {
  const who = card.kind === 'agent' ? `agent: ${card.requester}` : card.requester
  return [card.amount_display, `to ${card.payee}`, card.reason, `${who}, ${card.created_at_display}`].join('\n')
}

export function lastLineText(last: LensLastDecision | null): string {
  return last === null ? '' : `Last: #${last.request_id} ${last.state} ${last.decided_at_display}.`
}

export const RESULT_HELP = 'tap approve . say "hold"'
/** The help lines while the wearer has turned the mic off from the menu (K49): the hold moves to the menu. */
export const CARD_HELP_MIC_OFF = 'Mic off. Tap approve. Hold from menu.'
export const RESULT_HELP_MIC_OFF = CARD_HELP_MIC_OFF
/** approve_failed: names the request, so a failure on one request never reads as about another. */
export const approveFailedText = (requestId: number): string => `#${requestId} not approved. Try again.`

/** L2: the last voice command and its measured delay, for the status line. L8 (`none`): a fixed line; the words heard are never shown. */
export function heardText(heard: LensHeard | null): string {
  if (heard === null) return ''
  if (heard.action !== 'none') return `Heard: ${heard.text} (${heard.delay_ms} ms)`
  return 'Heard something. Say hold or tap.'
}

/** Every run of white space or control characters becomes one space, so a status pane never gets a second line. */
function oneLine(text: string): string {
  return text.replace(/[\s\p{Cc}]+/gu, ' ').trim()
}

/** At most `max` whole characters (never half an emoji); a longer text ends in "...". */
function fit(text: string, max: number): string {
  const chars = [...text]
  return chars.length <= max ? text : `${chars.slice(0, Math.max(0, max - 3)).join('').trimEnd()}...`
}

/** L6 banner and body for a refusal code. A field the backend did not send draws a shorter line, never a made-up one. */
function refusedCopy(event: LensRefused): { banner: string; body: string } {
  const { fields, request_id } = event
  const id = request_id === undefined ? 'This request' : `#${request_id}`
  switch (event.code) {
    case 'OVER_CAP':
      return {
        banner: 'REFUSED: over cap.',
        body: fields.amount_display !== undefined && fields.cap_display !== undefined ? `${fields.amount_display} > cap ${fields.cap_display}.` : 'The amount is over the cap.',
      }
    case 'NOT_APPROVER':
      return { banner: 'REFUSED: not the paired lens.', body: 'Only the paired lens can approve.' }
    case 'ALREADY_DECIDED': {
      if (request_id === undefined || fields.state === undefined) return { banner: 'REFUSED: already decided.', body: 'This request is already decided.' }
      const at = fields.decided_at_display === undefined ? '' : ` ${oneLine(fields.decided_at_display)}`
      const head = `${id} ${oneLine(fields.state)}`
      // The name takes what is left of the 40 characters; with no room for a few letters it is left out.
      const room = 40 - [...`${head} by .${at}`].length
      const name = fields.decided_by === undefined ? '' : fit(oneLine(fields.decided_by), room)
      const by = name === '' || room < 4 ? '' : ` by ${name}`
      return { banner: 'REFUSED: already decided.', body: `${head}${by}${at}.` }
    }
    case 'STALE_TERMS':
      return { banner: 'REFUSED: the terms changed.', body: 'Showing the new terms.' }
    case 'ALREADY_CONSUMED':
      return { banner: 'REFUSED: already spent.', body: `${id} was spent once.` }
    case 'VOIDED_AFTER_EDIT':
      return { banner: 'REFUSED: approval void.', body: 'The terms changed after approval.' }
    case 'HELD_AFTER_APPROVAL':
      return { banner: 'REFUSED: held before the spend.', body: 'The approver held this request.' }
    default:
      return { banner: 'REFUSED: busy.', body: 'Finish the current approve first.' }
  }
}

/** L3, L4, L4a: banner and body of a result screen. They read only the event's own fields: the request has left the queue. */
export function eventCopy(event: LensEvent): { banner: string; body: string; bannerColor: number; bodyColor: number } | null {
  if (event.kind === 'approve_failed') return null
  if (event.kind === 'refused') return { ...refusedCopy(event), bannerColor: 4, bodyColor: 3 }
  if (event.kind === 'spend_refused') return { banner: SPEND_BLOCKED_BANNER, body: spendBlockedText(event), bannerColor: 4, bodyColor: 3 }
  // L9: the copy shows no time, so `at_display` is carried but not drawn.
  if (event.kind === 'pair_locked') return { banner: L9_BANNER, body: L9_BODY, bannerColor: 4, bodyColor: 3 }
  const terms = `${event.amount_display} to ${event.payee}`
  if (event.kind === 'approved') {
    return { banner: `APPROVED ${event.decided_at_display}`, body: `${terms}\nPosted in the thread. ${event.queue_count} pending.`, bannerColor: 4, bodyColor: 3 }
  }
  if (event.kind === 'held') return { banner: `HELD ${event.decided_at_display}`, body: `${terms}\nPosted in the thread.`, bannerColor: 3, bodyColor: 3 }
  return {
    banner: `HELD BEFORE SPEND ${event.decided_at_display}`,
    body: `#${event.request_id} ${terms}\nThe approval is withdrawn.\nThe spender gets no grant.`,
    bannerColor: 4,
    bodyColor: 3,
  }
}

export const SPEND_BLOCKED_BANNER = 'SPEND BLOCKED.'

/** L6 SPEND BLOCKED body: names the request, one line per code. */
function spendBlockedText({ request_id, code }: LensSpendRefused): string {
  switch (code) {
    case 'ALREADY_CONSUMED':
      return `#${request_id} approval was already used.`
    case 'VOIDED_AFTER_EDIT':
      return `#${request_id} approval is void after an edit.`
    case 'HELD_AFTER_APPROVAL':
      return `#${request_id} is on hold.`
  }
}

export const L5_BANNER = '! APPROVAL VOID !'

export const L9_BANNER = '! PAIRING REFUSED !'
export const L9_BODY = 'Someone tried to pair a second device.\nThis lens stays the paired one.'

/** L5 body: `4,200 -> 4,950 USDC  (+750)` when both amounts share a currency, else both amounts whole. */
export function voidedBodyText(card: LensCard, voided: LensVoided): string {
  const old = /^(.*) ([A-Z]{3,5})$/.exec(voided.amount_old_display)
  const next = /^(.*) ([A-Z]{3,5})$/.exec(voided.amount_new_display)
  const change = old && next && old[2] === next[2] ? `${old[1]} -> ${voided.amount_new_display}` : `${voided.amount_old_display} -> ${voided.amount_new_display}`
  const delta = voided.delta_display === '' ? '' : `  (${voided.delta_display})`
  return [`${change}${delta}`, `${card.payee} | ${card.reason}`, 'Old approval is void. Decide again.'].join('\n')
}

/** L7 body: the teammate's reply, or who the lens waits for. */
export function whyBodyText(card: LensCard): string {
  return card.teammate_reply === undefined ? `Waiting for ${card.requester}.` : replyLines(card.teammate_reply).join('\n')
}

const REPLY_LINE = 44
const REPLY_TEXT_MAX = 120
const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' })

/** Breaks at the last space that fits in 44 characters (the space is dropped); a word longer than 44 is split at 44. The first `keep` characters (the `Reply: "` prefix) never break, and the last `tail` characters (the closing mark) never end up alone on a line. */
function wrapReply(chars: string[], keep: number, tail: number): string[] {
  const rows: string[] = []
  let at = 0
  while (chars.length - at > REPLY_LINE) {
    const space = chars.lastIndexOf(' ', at + REPLY_LINE)
    const breaks = space > at && space >= keep
    const end = breaks ? space : Math.min(at + REPLY_LINE, chars.length - tail - 1)
    rows.push(chars.slice(at, end).join(''))
    at = breaks ? end + 1 : end
  }
  rows.push(chars.slice(at).join(''))
  return rows
}

/** `Reply: "<text>"` over at most 3 lines of 44 characters, broken at spaces and whole characters; a longer reply is cut at a word and ends in `..."`. */
function replyLines(reply: string): string[] {
  const parts = Array.from(graphemes.segment(oneLine(reply)), part => part.segment)
  const prefix = Array.from(graphemes.segment('Reply: "'), part => part.segment)
  const whole = wrapReply([...prefix, ...parts, '"'], prefix.length, 1)
  if (parts.length <= REPLY_TEXT_MAX && whole.length <= 3) return whole
  const limit = REPLY_TEXT_MAX - 3
  const shown = parts.slice(0, limit)
  const space = shown.lastIndexOf(' ')
  if (parts.length > limit && parts[limit] !== ' ' && space > 0) shown.length = space
  for (;;) {
    const rows = wrapReply([...prefix, ...shown, '.', '.', '.', '"'], prefix.length, 4)
    if (rows.length <= 3) return rows
    const back = shown.lastIndexOf(' ')
    shown.length = back > 0 ? back : shown.length - 1
  }
}

export const whyBannerText = (card: LensCard): string => `#${card.id} Why? asked in the thread.`

/** TC58: an approve got no answer in 10 s. The backend may have stored it, so the lens never says "Nothing was decided." and sends no second approve. */
export const UNKNOWN_APPROVE_TEXT = 'Cannot reach the backend.\nResult unknown. Check the card in Telegram.'
