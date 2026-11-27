import type { GrantRecord, RefusalCode } from './contract.ts'
import { clock } from './copy.ts'
import { formatAmount } from './money.ts'
import type { DecisionResult, DecisionStore, RequestSnapshot } from './store.ts'
import type { InlineKeyboardButton, TelegramPort, TgCallbackQuery, TgMessage, TgUser } from './telegram.ts'
import { termsId } from './terms.ts'

/**
 * The bot's own request card (§11, design pack "The Telegram request card"). One card per request,
 * edited in place. The keyboard has Hold and Why only: Telegram has no approve path at all.
 */
export const TEST_DATA_LINE = 'Test data. No real payments.'

export function holdCallbackData(requestId: number, version: number): string {
  return `h:${requestId}:${version}`
}

export function whyCallbackData(requestId: number, version: number): string {
  return `w:${requestId}:${version}`
}

/** §12 W2: digits only, so a free-text payee or reason never enters `callback_data`. */
export function cardButtons(request: RequestSnapshot): InlineKeyboardButton[][] {
  return [
    [
      { text: 'Hold', callback_data: holdCallbackData(request.id, request.version) },
      { text: 'Why', callback_data: whyCallbackData(request.id, request.version) },
    ],
  ]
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
  override = {},
}: {
  request: RequestSnapshot
  grants: readonly GrantRecord[]
  override?: CardOverride
}): string {
  const amount = formatAmount({ minor: request.amountMinor, currency: request.currency })
  const id = request.id
  const terms = termsId(request.termsHash)
  const kind = cardKind(request, grants)

  switch (kind) {
    case 'pending':
      return `[PENDING] #${id} | ${amount} -> ${request.payee} | ${request.reason} | from ${request.requesterName} ${clock(request.createdAt)} | terms #${terms}\n${TEST_DATA_LINE}`
    case 'approved': {
      const grant = activeGrant(request, grants)
      return `[APPROVED] #${id} | ${amount} -> ${request.payee} | by ${grant?.decided_by ?? request.requesterName} ${clock(grant?.decided_at ?? request.createdAt)} | terms #${terms}`
    }
    case 'consumed': {
      const grant = grants.findLast(
        (row) => row.version === request.version && row.consumed_at !== null,
      )
      return `[APPROVED, SPENT] #${id} | ${amount} -> ${request.payee} | grant used ${clock(grant?.consumed_at ?? request.createdAt)}`
    }
    case 'held':
      return `[HELD] #${id} | ${amount} -> ${request.payee} | by ${override.heldBy ?? 'the approver'} ${clock((override.now ?? new Date()).toISOString())}`
    case 'held_before_spend':
      return `[HELD BEFORE SPEND] #${id} | ${amount} -> ${request.payee} | approval withdrawn ${clock((override.now ?? new Date()).toISOString())}`
    case 'refused':
      return `[REFUSED] #${id} | ${amount} -> ${request.payee} | terms #${terms}`
  }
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

/** `Hold`/`Why` stay on the card while an action is still possible; final cards drop the keyboard. */
export function cardKeyboard(request: RequestSnapshot): InlineKeyboardButton[][] | undefined {
  return request.state === 'consumed' || request.state === 'refused' ? undefined : cardButtons(request)
}

export const cardRefusalText = {
  notApprover: 'Refused: only the approver can hold or ask why.',
  staleTerms: 'Refused: the terms changed. The card is updated.',
  alreadyDecided: 'Refused: that request was already decided.',
  alreadyConsumed: 'Refused: that request was already spent.',
  unknown: (requestId: number | null): string => (requestId === null ? 'No request.' : `No request #${requestId}.`),
} as const

function refusalText(code: RefusalCode): string {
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
  | { kind: 'hold'; id?: number; reason?: string }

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
  const body = (command[2] ?? '').trim()
  if (body === '') return { kind: 'hold' }
  const leading = LEADING_ID.exec(body)
  if (leading === null) return { kind: 'hold', reason: body }
  const reason = (leading[2] ?? '').trim()
  return reason === '' ? { kind: 'hold', id: Number(leading[1]) } : { kind: 'hold', id: Number(leading[1]), reason }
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

export type CardService = {
  postCard(input: { requestId: number; replyToMessageId?: number }): Promise<number>
  refresh(requestId: number): Promise<void>
  handleHoldCommand(message: TgMessage): Promise<CardOutcome>
  handleCallback(query: TgCallbackQuery): Promise<CardOutcome>
}

export function createCardService({
  store,
  telegram,
  approvers,
  botUsername,
}: {
  store: DecisionStore
  telegram: TelegramPort
  approvers: readonly number[]
  botUsername: string
}): CardService {
  async function editCard(request: RequestSnapshot, override?: CardOverride): Promise<void> {
    if (request.cardMessageId === null) return
    await telegram.editMessageText({
      chatId: request.chatId,
      messageId: request.cardMessageId,
      text: renderCard({ request, grants: store.grants(request.id), ...(override === undefined ? {} : { override }) }),
      buttons: cardKeyboard(request),
    })
  }

  async function refresh(requestId: number): Promise<void> {
    const request = store.get(requestId)
    if (request !== null) await editCard(request)
  }

  async function replyInThread({
    chatId,
    cardMessageId,
    text,
  }: {
    chatId: number
    cardMessageId: number | null
    text: string
  }): Promise<void> {
    await telegram.sendMessage({
      chatId,
      text,
      ...(cardMessageId === null ? {} : { replyToMessageId: cardMessageId }),
    })
  }

  async function finishHold({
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
  }): Promise<CardOutcome> {
    if (result.state === 'unknown') {
      await replyInThread({ chatId, cardMessageId, text: cardRefusalText.unknown(requestId) })
      return { kind: 'unknown', action: 'hold', requestId }
    }
    if (result.code !== null) {
      await replyInThread({ chatId, cardMessageId, text: refusalText(result.code) })
      // S4-29: a stale button updates the card to the current state.
      if (result.code === 'STALE_TERMS') await refresh(requestId)
      return { kind: 'refused', action: 'hold', requestId, code: result.code }
    }
    const request = store.get(requestId)
    if (request !== null) await editCard(request, { heldBy: actorName, now })
    await replyInThread({ chatId, cardMessageId, text: `HELD: ${reason ?? 'not now'}` })
    return { kind: 'applied', action: 'hold', requestId }
  }

  async function finishWhy({
    result,
    requestId,
    chatId,
    cardMessageId,
  }: {
    result: DecisionResult
    requestId: number
    chatId: number
    cardMessageId: number | null
  }): Promise<CardOutcome> {
    if (result.state === 'unknown') {
      await replyInThread({ chatId, cardMessageId, text: cardRefusalText.unknown(requestId) })
      return { kind: 'unknown', action: 'why', requestId }
    }
    if (result.code !== null) {
      await replyInThread({ chatId, cardMessageId, text: refusalText(result.code) })
      // S4-29: a stale button updates the card to the current state.
      if (result.code === 'STALE_TERMS') await refresh(requestId)
      return { kind: 'refused', action: 'why', requestId, code: result.code }
    }
    await replyInThread({ chatId, cardMessageId, text: 'Why? (asked from the card)' })
    return { kind: 'applied', action: 'why', requestId }
  }

  return {
    async postCard({ requestId, replyToMessageId }) {
      const request = store.get(requestId)
      if (request === null) throw new Error(`no request ${requestId}`)
      const { messageId } = await telegram.sendMessage({
        chatId: request.chatId,
        text: renderCard({ request, grants: store.grants(requestId) }),
        buttons: cardButtons(request),
        ...(replyToMessageId === undefined ? {} : { replyToMessageId }),
      })
      store.setCardMessageId({ requestId, cardMessageId: messageId })
      return messageId
    },

    refresh,

    async handleHoldCommand(message) {
      if (message.text === undefined || message.from === undefined) {
        return { kind: 'ignored', action: 'hold', why: 'not a hold command' }
      }
      const command = parseHoldCommand({ text: message.text, botUsername })
      if (command.kind === 'not_hold') return { kind: 'ignored', action: 'hold', why: 'not a hold command' }

      const replyTo = message.reply_to_message
      const requestId =
        command.id ??
        (replyTo === undefined
          ? null
          : store.requestIdByCardMessage({ chatId: message.chat.id, cardMessageId: replyTo.message_id }))
      if (requestId === null) {
        await replyInThread({
          chatId: message.chat.id,
          cardMessageId: null,
          text: 'Refused: use /hold <id> [reason] or reply to the card.',
        })
        return { kind: 'ignored', action: 'hold', why: 'no request in the command' }
      }

      const actorName = displayName(message.from)
      const now = new Date(message.date * 1000)
      const result = store.hold({
        requestId,
        approver: approvers.includes(message.from.id),
        actor: String(message.from.id),
        source: 'telegram',
        now,
      })
      const request = store.get(requestId)
      return finishHold({
        result,
        requestId,
        chatId: message.chat.id,
        cardMessageId: request?.cardMessageId ?? null,
        reason: command.reason,
        actorName,
        now,
      })
    },

    async handleCallback(query) {
      const callback = parseCallbackData(query.data)
      await telegram.answerCallbackQuery({ callbackQueryId: query.id })
      if (callback === null) return { kind: 'ignored', action: 'hold', why: 'unknown callback data' }

      const message = query.message
      if (message === undefined) return { kind: 'ignored', action: callback.action, why: 'no card message' }
      const chatId = message.chat.id
      const cardMessageId = message.message_id
      // A callback carries no timestamp, so the button action is stamped when it is handled.
      const now = new Date()
      const actorName = displayName(query.from)

      if (store.get(callback.requestId) === null) {
        await replyInThread({ chatId, cardMessageId, text: cardRefusalText.unknown(callback.requestId) })
        return { kind: 'unknown', action: callback.action, requestId: callback.requestId }
      }

      const common = {
        requestId: callback.requestId,
        version: callback.version,
        approver: approvers.includes(query.from.id),
        actor: String(query.from.id),
        source: 'telegram' as const,
        now,
      }
      if (callback.action === 'hold') {
        const result = store.hold(common)
        return finishHold({
          result,
          requestId: callback.requestId,
          chatId,
          cardMessageId,
          reason: undefined,
          actorName,
          now,
        })
      }
      const result = store.why(common)
      return finishWhy({ result, requestId: callback.requestId, chatId, cardMessageId })
    },
  }
}
