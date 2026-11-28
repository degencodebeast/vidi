import type { GrantRecord, RefusalCode, RequestVersion } from './contract.ts'
import { clock } from './copy.ts'
import { formatAmount, type Currency } from './money.ts'
import type { OutboxEnqueue, OutboxSentListener } from './outbox.ts'
import { shownPlain } from './plainText.ts'
import type { DecisionResult, DecisionStore, RequestSnapshot, SpendRefusalCode } from './store.ts'
import { isFromBot, type InlineKeyboardButton, type TgCallbackQuery, type TgMessage, type TgUser } from './telegram.ts'
import { canonicalPayee, canonicalReason, termsId } from './terms.ts'
import { whyPostText, type WhyAskedFrom } from './why.ts'

/**
 * The bot's own request card (§11, design pack "The Telegram request card"). One card per request,
 * edited in place. The keyboard has Hold and Why only: Telegram has no approve path at all.
 */
export const TEST_DATA_LINE = 'Test data. No real payments.'
/** TC33: the extra line on a card that was held and is pending again after an amend. */
export const ASKED_AGAIN_LINE = 'Asked again after your hold.'

export function holdCallbackData(requestId: number, version: number): string {
  return `h:${requestId}:${version}`
}

export function whyCallbackData(requestId: number, version: number): string {
  return `w:${requestId}:${version}`
}

export const HOLD_LABEL = 'Hold payment'
export const WHY_LABEL = 'Ask why?'

type ButtonName = 'hold' | 'why'

/**
 * TC50: the buttons of each request state, never of a card label (a voided card is the same
 * request, pending again). There is no Approve button in any state.
 */
export const buttonsPerState: Record<string, readonly ButtonName[]> = {
  pending: ['hold', 'why'],
  approving: ['hold', 'why'],
  approved: ['hold', 'why'],
  held: ['why'],
  consumed: [],
  refused: [],
}

/** §12 W2: digits only, so a free-text payee or reason never enters `callback_data`. */
function buttonFor(name: ButtonName, request: RequestSnapshot): InlineKeyboardButton {
  return name === 'hold'
    ? { text: HOLD_LABEL, callback_data: holdCallbackData(request.id, request.version) }
    : { text: WHY_LABEL, callback_data: whyCallbackData(request.id, request.version) }
}

export function cardButtons(request: RequestSnapshot): InlineKeyboardButton[][] {
  const names = buttonsPerState[request.state] ?? []
  return names.length === 0 ? [] : [names.map((name) => buttonFor(name, request))]
}

export type CardKind = 'pending' | 'approved' | 'consumed' | 'held' | 'held_before_spend' | 'refused'

export function cardKind(request: RequestSnapshot, grants: readonly GrantRecord[]): CardKind {
  if (request.state === 'approving') return 'pending'
  if (request.state === 'pending') return 'pending'
  if (request.state === 'held') {
    return grants.some((grant) => grant.version === request.version && grant.revoked_at !== null)
      ? 'held_before_spend'
      : 'held'
  }
  return request.state
}

export type CardOverride = {
  /** The approver's Telegram display name, known when the hold is handled (§10). */
  heldBy?: string
  now?: Date
}

/** Renders one card state. The card shows no hash, URL, token or user id (§8). */
export function renderCard({
  request,
  grants,
  versions = [],
  override = {},
}: {
  request: RequestSnapshot
  grants: readonly GrantRecord[]
  /** The version history, for the "changed" and voided texts (§4 S4-16, S4-17). */
  versions?: readonly RequestVersion[]
  override?: CardOverride
}): string {
  const amount = formatAmount({ minor: request.amountMinor, currency: request.currency })
  const id = request.id
  const terms = termsId(request.termsHash)
  const kind = cardKind(request, grants)
  // §7: payee and reason show as one line of plain text; a refused stored character shows as "?".
  const payee = shownPlain(request.payee)
  const reason = shownPlain(request.reason)
  // Display names are never refused at intake; they show as plain text the same way.
  const requesterName = shownPlain(request.requesterName)

  switch (kind) {
    case 'pending': {
      const voided = voidedText({ request, grants, versions })
      if (voided !== null) return voided
      const changes = changedFields({ request, versions })
      const footer = request.askedAgainAfterHold ? `${ASKED_AGAIN_LINE}\n${TEST_DATA_LINE}` : TEST_DATA_LINE
      if (changes.length > 0) {
        return `[PENDING, CHANGED] #${id} | ${amount} -> ${payee} | ${reason} | from ${requesterName} ${clock(request.createdAt)} | terms #${terms} (was ${changes.join('; ')})\n${footer}`
      }
      return `[PENDING] #${id} | ${amount} -> ${payee} | ${reason} | from ${requesterName} ${clock(request.createdAt)} | terms #${terms}\n${footer}`
    }
    case 'approved': {
      const grant = activeGrant(request, grants)
      return `[APPROVED] #${id} | ${amount} -> ${payee} | by ${shownPlain(grant?.decided_by ?? request.requesterName)} ${clock(grant?.decided_at ?? request.createdAt)} | terms #${terms}\n${TEST_DATA_LINE}`
    }
    case 'consumed': {
      const grant = grants.findLast(
        (row) => row.version === request.version && row.consumed_at !== null,
      )
      return `[APPROVED, SPENT] #${id} | ${amount} -> ${payee} | grant used ${clock(grant?.consumed_at ?? request.createdAt)}\n${TEST_DATA_LINE}`
    }
    case 'held': {
      // The holder's display name and the hold time come from the stored record, so a later
      // refresh (for example a stale button) cannot rewrite them as "the approver" and the clock.
      const heldBy = request.heldBy ?? override.heldBy ?? 'the approver'
      const heldAt = request.heldAt ?? override.now?.toISOString() ?? request.createdAt
      return `[HELD] #${id} | ${amount} -> ${payee} | by ${shownPlain(heldBy)} ${clock(heldAt)}\n${TEST_DATA_LINE}`
    }
    case 'held_before_spend': {
      const grant = revokedGrant(request, grants)
      const revokedAt = grant?.revoked_at ?? override.now?.toISOString() ?? request.createdAt
      return `[HELD BEFORE SPEND] #${id} | ${amount} | approval withdrawn ${clock(revokedAt)}\n${TEST_DATA_LINE}`
    }
    case 'refused':
      return `[REFUSED] #${id} | ${amount} -> ${payee} | terms #${terms}\n${TEST_DATA_LINE}`
  }
}

function previousVersion(request: RequestSnapshot, versions: readonly RequestVersion[]): RequestVersion | undefined {
  return request.version > 1 ? versions.find((row) => row.version === request.version - 1) : undefined
}

/** What the newest amend changed, as "was" parts: the old amount, payee or reason (§4 S4-16). */
function changedFields({ request, versions }: { request: RequestSnapshot; versions: readonly RequestVersion[] }): string[] {
  const before = previousVersion(request, versions)
  if (before === undefined) return []
  const parts: string[] = []
  if (before.amount_minor !== request.amountMinor || before.currency !== request.currency) {
    parts.push(
      before.currency === request.currency
        ? bareAmount(before.amount_minor, before.currency)
        : formatAmount({ minor: before.amount_minor, currency: before.currency }),
    )
  }
  if (canonicalPayee(before.payee) !== canonicalPayee(request.payee)) parts.push(`payee ${shownPlain(before.payee)}`)
  if (canonicalReason(before.reason) !== canonicalReason(request.reason)) parts.push(`reason ${shownPlain(before.reason)}`)
  return parts
}

/** "7,800" for 7,800 USDC: the amount without its currency, as the card quotes an old amount. */
function bareAmount(minor: number, currency: Currency): string {
  return formatAmount({ minor, currency }).replace(`${currency} `, '').replace(` ${currency}`, '')
}

/**
 * S4-17: an approval that the newest amend voided. The grant of the version just before the current
 * one carries `voided_at`, and the request is pending again; any later amend or decision moves the
 * card to another text.
 */
function voidedText({
  request,
  grants,
  versions,
}: {
  request: RequestSnapshot
  grants: readonly GrantRecord[]
  versions: readonly RequestVersion[]
}): string | null {
  if (request.state !== 'pending') return null
  const before = previousVersion(request, versions)
  const grant = grants.findLast((row) => row.version === request.version - 1 && row.voided_at !== null)
  if (before === undefined || grant === undefined) return null
  const moneyChanged = before.amount_minor !== request.amountMinor || before.currency !== request.currency
  const header = moneyChanged
      ? before.currency !== request.currency
        ? `${formatAmount({ minor: before.amount_minor, currency: before.currency })} -> ${formatAmount({ minor: request.amountMinor, currency: request.currency })}`
        : request.currency === 'USD'
        ? `${formatAmount({ minor: before.amount_minor, currency: before.currency })} -> ${bareAmount(request.amountMinor, request.currency)}`
        : `${bareAmount(before.amount_minor, before.currency)} -> ${formatAmount({ minor: request.amountMinor, currency: request.currency })}`
      : changedFields({ request, versions })
          .map((part) => part.split(' ')[0])
          .join(' and ') + ' changed'
  return `[VOIDED: ${header}] #${request.id} | approval #${termsId(grant.terms_hash)} is void | new terms #${termsId(request.termsHash)} | pending again\n${TEST_DATA_LINE}`
}

function revokedGrant(request: RequestSnapshot, grants: readonly GrantRecord[]): GrantRecord | undefined {
  return grants.findLast((row) => row.version === request.version && row.revoked_at !== null)
}

function activeGrant(request: RequestSnapshot, grants: readonly GrantRecord[]): GrantRecord | undefined {
  return grants.find(
    (row) =>
      row.version === request.version &&
      row.consumed_at === null &&
      row.revoked_at === null &&
      row.voided_at === null,
  )
}

/** The keyboard of a card edit; a card with no buttons carries none. */
export function cardKeyboard(request: RequestSnapshot): InlineKeyboardButton[][] | undefined {
  const buttons = cardButtons(request)
  return buttons.length === 0 ? undefined : buttons
}

export const cardRefusalText = {
  notApprover: 'Refused: only the approver can hold or ask why.',
  staleTerms: 'Refused: the terms changed. The card is updated.',
  alreadyDecided: 'Refused: that request was already decided.',
  alreadyConsumed: 'Refused: that request was already spent.',
  badHoldFormat: 'Refused: BAD_FORMAT. Use /hold <id> [reason], or /hold [reason] as a reply to the card.',
  unknown: (requestId: number | null): string => (requestId === null ? 'No request.' : `No request #${requestId}.`),
} as const

export function refusalText(code: RefusalCode): string {
  switch (code) {
    case 'NOT_APPROVER':
      return cardRefusalText.notApprover
    case 'STALE_TERMS':
      return cardRefusalText.staleTerms
    case 'ALREADY_DECIDED':
      return cardRefusalText.alreadyDecided
    case 'ALREADY_CONSUMED':
      return cardRefusalText.alreadyConsumed
    default:
      return `Refused: ${code}.`
  }
}

export type HoldCommand =
  | { kind: 'not_hold' }
  /** `body` is the whole text after `/hold` (empty when none). The reply target decides the id. */
  | { kind: 'hold'; body: string }

const HOLD = /^\/hold(?:@(\w+))?(?:\s+([\s\S]*))?$/i
const LEADING_ID = /^(\d+)(?:\s+([\s\S]*))?$/

/** §7 `/hold <id> [reason]`, or `/hold [reason]` as a reply to the card. */
export function parseHoldCommand({ text, botUsername }: { text: string; botUsername: string }): HoldCommand {
  const command = HOLD.exec(text.trim())
  if (command === null) return { kind: 'not_hold' }
  const addressedTo = command[1]
  if (addressedTo !== undefined && addressedTo.toLowerCase() !== botUsername.toLowerCase()) {
    return { kind: 'not_hold' }
  }
  return { kind: 'hold', body: (command[2] ?? '').trim() }
}

/**
 * §7: the id form. A reply to a request card never uses this: the whole text after `/hold`
 * is the reason and the replied card is held, even when the reason starts with a number.
 */
export function parseHoldIdForm(body: string): { id: number; reason?: string } | null {
  if (body === '') return null
  const leading = LEADING_ID.exec(body)
  if (leading === null) return null
  const id = Number(leading[1])
  if (!Number.isSafeInteger(id)) return null
  const reason = (leading[2] ?? '').trim()
  return reason === '' ? { id } : { id, reason }
}

export type CardCallback = { action: 'hold' | 'why'; requestId: number; version: number }

const CALLBACK = /^([hw]):(\d+):(\d+)$/

/** Parses `h:<id>:<version>` and `w:<id>:<version>`. Anything else is ignored. */
export function parseCallbackData(data: string | undefined): CardCallback | null {
  if (data === undefined) return null
  const match = CALLBACK.exec(data)
  if (match === null) return null
  return {
    action: match[1] === 'h' ? 'hold' : 'why',
    requestId: Number(match[2]),
    version: Number(match[3]),
  }
}

export function displayName(user: TgUser): string {
  return [user.first_name, user.last_name].filter(Boolean).join(' ')
}

export type CardOutcome =
  | { kind: 'applied'; action: 'hold' | 'why'; requestId: number }
  | { kind: 'refused'; action: 'hold' | 'why'; requestId: number; code: RefusalCode }
  | { kind: 'unknown'; action: 'hold' | 'why'; requestId: number }
  | { kind: 'ignored'; action: 'hold' | 'why'; why: string }

/** Queues one outbox row in the caller's update transaction (see `DecisionStore.runUpdate`). */
export type Enqueue = (item: OutboxEnqueue) => number

/**
 * Every function here is synchronous and only queues: the caller runs it inside the one
 * `runUpdate` transaction of the Telegram update, so the claim, the decision and every reply or
 * card edit commit together, and a redelivered update queues nothing (§7 S7-06, §4 S4-13).
 */
export type CardService = {
  postCard(input: { requestId: number; replyToMessageId?: number }, enqueue: Enqueue): void
  refresh(requestId: number, enqueue: Enqueue): void
  /** A thread reply under the request's card; it waits for the card when the card is not sent yet. */
  reply(input: { requestId: number; text: string }, enqueue: Enqueue): void
  /**
   * The one "Why?" post in the card's thread (§4 S4-30). Its message id is kept once sent, so the
   * requester's reply to it answers the why (§10 `teammate_reply`). `cardMessageId` names the card
   * copy to reply to; by default the latest sent copy, or the card once it is sent.
   */
  postWhy(input: { requestId: number; from: WhyAskedFrom; cardMessageId?: number }, enqueue: Enqueue): void
  /** The request of a replied bot card, by any of its sent copies (§7 S7-05); null for any other message. */
  repliedCardRequestId(chatId: number, replyTo: TgMessage): number | null
  handleHoldCommand(message: TgMessage, enqueue: Enqueue): CardOutcome
  handleCallback(query: TgCallbackQuery, enqueue: Enqueue, now: Date): CardOutcome
  /**
   * A decision from the paired lens (§8), queued in the lens decision's own transaction: a hold
   * gets the same HELD thread reply and card edit as a Telegram hold (S4-13, S4-20), an approve
   * edits the card to its approved state, and a why posts "Why is this needed? Reply to this message. (asked from the glasses)" through
   * `postWhy` (S4-30). A refusal queues nothing here: the lens shows the refusal itself.
   */
  afterLensDecision(input: { action: 'approve' | 'hold' | 'why' | 'cancel'; result: DecisionResult }, enqueue: Enqueue): void
  /**
   * A committed consume, queued in the consume's own transaction: the SPENT audit line (§11, S4-14)
   * and the card edit to its spent state (§5a S5a-01). A refused consume queues nothing here; its
   * one thread line comes from `afterSpendRefusal`.
   */
  afterConsume(result: DecisionResult, enqueue: Enqueue): void
  /**
   * The first refused spend of one grant and code (§12 TC77), queued in the refusal's own
   * transaction: one fixed line in the card's thread. No amount and no spender text is printed.
   */
  afterSpendRefusal(refusal: { requestId: number; code: SpendRefusalCode }, enqueue: Enqueue): void
  /** The outbox listener: keeps a sent card's message id and catches the card up if it changed. */
  cardSent: OutboxSentListener
}

/** §12 TC77: the one card-thread line for each refused spend, built by the backend. */
export const spendRefusalText: Record<SpendRefusalCode, string> = {
  ALREADY_CONSUMED: 'Spend refused: this approval was already used.',
  VOIDED_AFTER_EDIT: 'Spend refused: the approval is void after an edit.',
  HELD_AFTER_APPROVAL: 'Spend refused: the request is on hold.',
}

/** The name on a consume's audit line: the spender is the stand-in runner, not a Telegram account. */
export const RUNNER_NAME = 'stand-in runner'

/**
 * The receipt on the audit line: the first 8 characters of a long hex id or UUID, after any
 * `receipt-` prefix, like the terms and the grant. Any other id (short, not hex) shows unchanged as plain text.
 * The full id stays in the store and in the consume answer.
 */
function shortReceipt(receiptRef: string): string {
  const hex = /^(?:receipt-)?([0-9a-f]{8})(?:[0-9a-f]*|-[0-9a-f-]*)$/i.exec(receiptRef)
  return hex === null ? shownPlain(receiptRef) : (hex[1] ?? shownPlain(receiptRef))
}

/**
 * §11: `<STATE> by <name> <HH:MM>, terms #<terms_id>[, grant <grant_id short>][, receipt <receipt_ref>]`.
 * The short grant id is its first 4 characters, like `terms_id`. Names and the receipt are free
 * text, so they show as plain text. The line never says "signed" (no signature field exists).
 */
export function auditLine({
  state,
  name,
  at,
  termsHash,
  grantId,
  receiptRef,
}: {
  state: 'APPROVED' | 'SPENT' | 'VOIDED'
  name: string
  at: string
  termsHash: string
  grantId?: string
  receiptRef?: string
}): string {
  const receipt = receiptRef === undefined ? '' : `, receipt ${shortReceipt(receiptRef)}`
  const grant = grantId === undefined ? '' : `, grant ${grantId.slice(0, 4)}`
  return `${state} by ${shownPlain(name)} ${clock(at)}, terms #${termsId(termsHash)}${grant}${receipt}`
}

export function createCardService({
  store,
  approvers,
  botUsername,
  clock,
}: {
  store: DecisionStore
  approvers: readonly number[]
  botUsername: string
  clock: () => Date
}): CardService {
  function cardText(request: RequestSnapshot, override?: CardOverride): string {
    return renderCard({
      request,
      grants: store.grants(request.id),
      versions: store.versions(request.id),
      ...(override === undefined ? {} : { override }),
    })
  }

  function editCard(request: RequestSnapshot, enqueue: Enqueue, override?: CardOverride): void {
    // A card that is not sent yet has no message id; `cardSent` edits it once it is sent.
    if (request.cardMessageId === null) return
    const buttons = cardKeyboard(request)
    enqueue({
      kind: 'telegram_edit',
      chatId: request.chatId,
      messageId: request.cardMessageId,
      text: cardText(request, override),
      ...(buttons === undefined ? {} : { buttons }),
    })
  }

  function refresh(requestId: number, enqueue: Enqueue): void {
    const request = store.get(requestId)
    if (request !== null) editCard(request, enqueue)
  }

  function reply({ requestId, text }: { requestId: number; text: string }, enqueue: Enqueue): void {
    const request = store.get(requestId)
    if (request === null) return
    replyInThread(enqueue, { chatId: request.chatId, cardMessageId: request.cardMessageId, text, requestId })
  }

  /**
   * A reply for a request whose card is not sent yet waits for the card in the outbox, then goes
   * as a thread reply to it, or as a plain message when the card send failed for good (§4 S4-13).
   */
  function replyInThread(
    enqueue: Enqueue,
    {
      chatId,
      cardMessageId,
      text,
      requestId,
      whyTag,
    }: {
      chatId: number
      cardMessageId: number | null
      text: string
      requestId?: number
      whyTag?: { whyRequestId: number; whyRound: number }
    },
  ): void {
    const tag = whyTag ?? {}
    if (cardMessageId !== null) {
      enqueue({ kind: 'telegram_send', chatId, text, replyToMessageId: cardMessageId, ...tag })
      return
    }
    const waitsForCard = requestId !== undefined && store.get(requestId) !== null
    enqueue({ kind: 'telegram_send', chatId, text, ...(waitsForCard ? { afterCardOf: requestId } : {}), ...tag })
  }

  function postWhy(
    { requestId, from, cardMessageId }: { requestId: number; from: WhyAskedFrom; cardMessageId?: number },
    enqueue: Enqueue,
  ): void {
    const request = store.get(requestId)
    if (request === null) return
    replyInThread(enqueue, {
      chatId: request.chatId,
      cardMessageId: cardMessageId ?? request.cardMessageId,
      text: whyPostText(from),
      requestId,
      whyTag: { whyRequestId: requestId, whyRound: request.whyRound },
    })
  }

  function finishHold(
    enqueue: Enqueue,
    {
      result,
      requestId,
      chatId,
      cardMessageId,
      reason,
      actorName,
      now,
    }: {
      result: DecisionResult
      requestId: number
      chatId: number
      cardMessageId: number | null
      reason: string | undefined
      actorName: string
      now: Date
    },
  ): CardOutcome {
    if (result.state === 'unknown') {
      replyInThread(enqueue, { chatId, cardMessageId, requestId, text: cardRefusalText.unknown(requestId) })
      return { kind: 'unknown', action: 'hold', requestId }
    }
    if (result.code !== null) {
      replyInThread(enqueue, { chatId, cardMessageId, requestId, text: refusalText(result.code) })
      // S4-29: a stale button updates the card to the current state.
      if (result.code === 'STALE_TERMS') refresh(requestId, enqueue)
      return { kind: 'refused', action: 'hold', requestId, code: result.code }
    }
    // S4-13: the thread reply is queued before the card edit; each is retried on its own, so a
    // failed edit never loses the reply and a failed reply never loses the edit.
    const request = store.get(requestId)
    const payee = request?.payee ?? ''
    replyInThread(enqueue, {
      chatId,
      cardMessageId: request?.cardMessageId ?? cardMessageId,
      requestId,
      text: `HELD #${requestId} ${shownPlain(payee)}: ${shownPlain(reason ?? 'not now')}`,
    })
    if (request !== null) editCard(request, enqueue, { heldBy: actorName, now })
    return { kind: 'applied', action: 'hold', requestId }
  }

  function finishWhy(
    enqueue: Enqueue,
    {
      result,
      requestId,
      chatId,
      cardMessageId,
    }: { result: DecisionResult; requestId: number; chatId: number; cardMessageId: number | null },
  ): CardOutcome {
    if (result.state === 'unknown') {
      replyInThread(enqueue, { chatId, cardMessageId, text: cardRefusalText.unknown(requestId) })
      return { kind: 'unknown', action: 'why', requestId }
    }
    if (result.code !== null) {
      replyInThread(enqueue, { chatId, cardMessageId, text: refusalText(result.code) })
      // S4-29: a stale button updates the card to the current state.
      if (result.code === 'STALE_TERMS') refresh(requestId, enqueue)
      return { kind: 'refused', action: 'why', requestId, code: result.code }
    }
    postWhy({ requestId, from: 'card', ...(cardMessageId === null ? {} : { cardMessageId }) }, enqueue)
    return { kind: 'applied', action: 'why', requestId }
  }

  function postCard({ requestId, replyToMessageId }: { requestId: number; replyToMessageId?: number }, enqueue: Enqueue): void {
    const request = store.get(requestId)
    if (request === null) throw new Error(`no request ${requestId}`)
    enqueue({
      kind: 'telegram_send',
      chatId: request.chatId,
      text: cardText(request),
      buttons: cardButtons(request),
      cardRequestId: requestId,
      ...(replyToMessageId === undefined ? {} : { replyToMessageId }),
    })
  }

  const cardSent: OutboxSentListener = (item, { messageId }) => {
    const requestId = item.cardRequestId
    if (requestId === undefined) return
    store.runQueued(clock(), (enqueue) => {
      store.setCardMessageId({ requestId, cardMessageId: messageId })
      // A hold or amend that committed before the card went out could not edit it; do it now.
      const request = store.get(requestId)
      if (request === null || request.cardMessageId !== messageId) return
      const buttons = cardKeyboard(request)
      const text = cardText(request)
      if (text === item.text && JSON.stringify(buttons ?? []) === JSON.stringify(item.buttons ?? [])) return
      enqueue({
        kind: 'telegram_edit',
        chatId: request.chatId,
        messageId,
        text,
        ...(buttons === undefined ? {} : { buttons }),
      })
    })
  }

  function refuseHoldFormat(message: TgMessage & { from: TgUser }, enqueue: Enqueue): CardOutcome {
    store.recordCommandRefusal({
      at: new Date(message.date * 1000),
      code: 'BAD_FORMAT',
      actor: String(message.from.id),
      source: 'telegram',
    })
    replyInThread(enqueue, {
      chatId: message.chat.id,
      cardMessageId: message.reply_to_message?.message_id ?? null,
      text: cardRefusalText.badHoldFormat,
    })
    return { kind: 'refused', action: 'hold', requestId: 0, code: 'BAD_FORMAT' }
  }

  /**
   * §7 S7-05: the request of the replied card. A known copy resolves through `card_messages`. A copy
   * whose send answer was lost (an unknown result, then a resend) is not known by id, so the
   * replied message's own keyboard names it, when that message is from this bot.
   */
  function repliedCardRequestId(chatId: number, replyTo: TgMessage): number | null {
    const known = store.requestIdByCardMessage({ chatId, cardMessageId: replyTo.message_id })
    if (known !== null) return known
    if (!isFromBot(replyTo, botUsername)) return null
    for (const button of replyTo.reply_markup?.inline_keyboard?.flat() ?? []) {
      const callback = parseCallbackData(button.callback_data)
      if (callback !== null && store.get(callback.requestId)?.chatId === chatId) return callback.requestId
    }
    return null
  }

  function handleHoldCommand(message: TgMessage, enqueue: Enqueue): CardOutcome {
    const from = message.from
    if (message.text === undefined || from === undefined) {
      return { kind: 'ignored', action: 'hold', why: 'not a hold command' }
    }
    const command = parseHoldCommand({ text: message.text, botUsername })
    if (command.kind === 'not_hold') return { kind: 'ignored', action: 'hold', why: 'not a hold command' }

    const replyTo = message.reply_to_message
    const repliedRequestId = replyTo === undefined ? null : repliedCardRequestId(message.chat.id, replyTo)

    let requestId: number
    let reason: string | undefined
    if (repliedRequestId !== null) {
      // §7: a reply to the card holds that card; all the text after /hold is the reason.
      requestId = repliedRequestId
      reason = command.body === '' ? undefined : command.body
    } else {
      // §7: a reply to any other message uses the id form; no id is BAD_FORMAT.
      const target = parseHoldIdForm(command.body)
      if (target === null) return refuseHoldFormat({ ...message, from }, enqueue)
      requestId = target.id
      reason = target.reason
    }

    const actorName = displayName(from)
    const now = new Date(message.date * 1000)
    const result = store.hold({
      requestId,
      approver: approvers.includes(from.id),
      actor: String(from.id),
      actorName,
      source: 'telegram',
      now,
    })
    return finishHold(enqueue, {
      result,
      requestId,
      chatId: message.chat.id,
      cardMessageId: store.get(requestId)?.cardMessageId ?? null,
      reason,
      actorName,
      now,
    })
  }

  function handleCallback(query: TgCallbackQuery, enqueue: Enqueue, now: Date): CardOutcome {
    const callback = parseCallbackData(query.data)
    if (callback === null) return { kind: 'ignored', action: 'hold', why: 'unknown callback data' }

    const message = query.message
    if (message === undefined) return { kind: 'ignored', action: callback.action, why: 'no card message' }
    const chatId = message.chat.id
    const cardMessageId = message.message_id

    if (store.get(callback.requestId) === null) {
      replyInThread(enqueue, { chatId, cardMessageId, text: cardRefusalText.unknown(callback.requestId) })
      return { kind: 'unknown', action: callback.action, requestId: callback.requestId }
    }

    // A callback carries no timestamp, so the button action is stamped when it is handled.
    const common = {
      requestId: callback.requestId,
      version: callback.version,
      approver: approvers.includes(query.from.id),
      actor: String(query.from.id),
      source: 'telegram' as const,
      now,
    }
    if (callback.action === 'hold') {
      const actorName = displayName(query.from)
      const result = store.hold({ ...common, actorName })
      return finishHold(enqueue, { result, requestId: callback.requestId, chatId, cardMessageId, reason: undefined, actorName, now })
    }
    const result = store.why(common)
    return finishWhy(enqueue, { result, requestId: callback.requestId, chatId, cardMessageId })
  }

  function afterLensDecision(
    { action, result }: { action: 'approve' | 'hold' | 'why' | 'cancel'; result: DecisionResult },
    enqueue: Enqueue,
  ): void {
    if (result.code !== null || !result.applied) return
    const request = store.get(result.requestId)
    if (request === null) return
    if (action === 'why') {
      // S4-30: the same "Why?" post as the card button, in the card's thread.
      postWhy({ requestId: request.id, from: 'glasses' }, enqueue)
      return
    }
    if (action === 'hold' && result.state === 'held') {
      // The lens sends no reason, so the reply uses the same default as a bare Telegram Hold.
      replyInThread(enqueue, {
        chatId: request.chatId,
        cardMessageId: request.cardMessageId,
        requestId: request.id,
        text: `HELD #${request.id} ${shownPlain(request.payee)}: not now`,
      })
      editCard(request, enqueue)
      return
    }
    if (action === 'approve' && result.state === 'approved') {
      const grant = store.grants(request.id).find((row) => row.grant_id === result.grantId)
      if (grant !== undefined) {
        replyInThread(enqueue, {
          chatId: request.chatId,
          cardMessageId: request.cardMessageId,
          requestId: request.id,
          text: auditLine({ state: 'APPROVED', name: grant.decided_by, at: grant.decided_at, termsHash: grant.terms_hash, grantId: grant.grant_id }),
        })
      }
      editCard(request, enqueue)
    }
  }

  function afterConsume(result: DecisionResult, enqueue: Enqueue): void {
    if (result.state !== 'consumed' || result.code !== null) return
    const request = store.get(result.requestId)
    const grant = store.grants(result.requestId).find((row) => row.grant_id === result.grantId)
    if (request === null || grant === undefined || grant.consumed_at === null) return
    replyInThread(enqueue, {
      chatId: request.chatId,
      cardMessageId: request.cardMessageId,
      requestId: request.id,
      text: auditLine({
        state: 'SPENT',
        name: RUNNER_NAME,
        at: grant.consumed_at,
        termsHash: grant.terms_hash,
        grantId: grant.grant_id,
        ...(grant.receipt_ref === null ? {} : { receiptRef: grant.receipt_ref }),
      }),
    })
    // Design pack "Spent once": the latest card copy shows `[APPROVED, SPENT]` and drops its keyboard.
    editCard(request, enqueue)
  }

  function afterSpendRefusal({ requestId, code }: { requestId: number; code: SpendRefusalCode }, enqueue: Enqueue): void {
    reply({ requestId, text: spendRefusalText[code] }, enqueue)
  }

  return {
    postCard,
    refresh,
    reply,
    postWhy,
    repliedCardRequestId,
    handleHoldCommand,
    handleCallback,
    afterLensDecision,
    afterConsume,
    afterSpendRefusal,
    cardSent,
  }
}
