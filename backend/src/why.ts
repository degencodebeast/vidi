import type { CardService } from './card.ts'
import type { OutboxSentListener } from './outbox.ts'
import type { DecisionStore } from './store.ts'
import { isFromBot, type TgMessage } from './telegram.ts'

/**
 * The why flow (§4 S4-30, §10 `teammate_reply`). The approver asks "Why?" from the card button or
 * the lens menu; the bot posts it in the card's thread. The original requester's first reply to the
 * card (any copy) or to that "Why?" message is kept, as one line, for the lens L7 screen.
 */
export type WhyAskedFrom = 'card' | 'glasses'

const WHY_TEXTS: Record<WhyAskedFrom, string> = {
  card: 'Why? (asked from the card)',
  glasses: 'Why? (asked from the glasses)',
}

export function whyPostText(from: WhyAskedFrom): string {
  return WHY_TEXTS[from]
}

/**
 * L7 draws the reply as `Reply: "<text>"` on one body line. The design pack aligns its lens lines
 * to about 44 characters, so the reply text keeps at most 34 (8 for `Reply: "`, 1 for the quote).
 */
export const TEAMMATE_REPLY_MAX = 34

const CUT_MARK = '...'
/** Line breaks, tabs and every other control character become one space, so the reply stays one line. */
const BREAKS = /[\s\u0000-\u001f\u007f-\u009f\u2028\u2029]+/gu
const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' })

/** The stored reply: one line, cut to fit at a whole character. Null when no text is left. */
export function teammateReplyLine(text: string): string | null {
  const line = text.replace(BREAKS, ' ').trim()
  if (line === '') return null
  const parts = Array.from(graphemes.segment(line), (part) => part.segment)
  if (parts.length <= TEAMMATE_REPLY_MAX) return line
  return parts.slice(0, TEAMMATE_REPLY_MAX - CUT_MARK.length).join('').trimEnd() + CUT_MARK
}

export type WhyReplyOutcome =
  | { kind: 'teammate_reply'; requestId: number }
  | {
      kind: 'ignored'
      why:
        | 'not the requester'
        | 'no why asked'
        | 'reply to a closed why'
        | 'reply before the why'
        | 'reply already kept'
        | 'empty reply'
    }

export type WhyService = {
  /**
   * A plain message that replies to the bot's card or "Why?" message. Null when it replies to
   * neither, so the caller treats it as any other message. Synchronous: it runs inside the
   * update's one `runUpdate` transaction, so a redelivered update never reaches it (§7 S7-06).
   */
  handleReply(message: TgMessage): WhyReplyOutcome | null
  /** The outbox listener: keeps a sent "Why?" message's id and Telegram date, the way `cardSent` keeps a card's id. */
  whySent: OutboxSentListener
}

/**
 * What the reply answers. A reply to a card must be dated from the open Why's first sent "Why?"
 * post on. A reply to a "Why?" post is after it by nature; `round` names the Why it belongs to
 * (null for a lost copy, which only ever names an open Why).
 */
type ReplyTarget =
  | { via: 'card'; requestId: number }
  | { via: 'why'; requestId: number; round: number | null }

export function createWhyService({
  store,
  cards,
  botUsername,
}: {
  store: DecisionStore
  cards: CardService
  botUsername: string
}): WhyService {
  function replyTarget(message: TgMessage, replyTo: TgMessage): ReplyTarget | null {
    const chatId = message.chat.id
    const card = cards.repliedCardRequestId(chatId, replyTo)
    if (card !== null) return { via: 'card', requestId: card }
    const why = store.whyMessage({ chatId, messageId: replyTo.message_id })
    if (why !== null) return { via: 'why', ...why }
    const lost = lostWhyCopyRequestId(message, replyTo)
    return lost === null ? null : { via: 'why', requestId: lost, round: null }
  }

  /**
   * A "Why?" copy whose send result was lost (an unknown result, then a resend) is not known by
   * id. It names a request only when it is this bot's message with a Why? text and exactly one
   * request in the chat has an open Why from this requester whose own "Why?" post had a send with
   * an unknown result. Anything else is ignored. No clock is read.
   */
  function lostWhyCopyRequestId(message: TgMessage, replyTo: TgMessage): number | null {
    if (!isFromBot(replyTo, botUsername) || message.from === undefined) return null
    if (!Object.values(WHY_TEXTS).includes(replyTo.text ?? '')) return null
    const candidates = store
      .openWhyRequestIds({ chatId: message.chat.id, requester: String(message.from.id) })
      .filter((requestId) => {
        const round = store.get(requestId)?.whyRound
        return round !== undefined && store.outbox.whyPostHadUnknownResult({ requestId, round })
      })
    return candidates.length === 1 ? (candidates[0] ?? null) : null
  }

  /**
   * §10 "after the Why?", in Telegram time only (whole seconds, so the same second counts). A card
   * reply needs a sent "Why?" post of the open Why: with none recorded yet (not sent, or a Why
   * opened before posts were recorded) it is ignored.
   */
  function isBeforeWhy(message: TgMessage, replyTo: TgMessage, target: ReplyTarget, round: number): boolean {
    if (target.via === 'why') return message.date < replyTo.date
    const posted = store.firstWhyPostDate({ requestId: target.requestId, round })
    return posted === null || message.date < posted
  }

  function handleReply(message: TgMessage): WhyReplyOutcome | null {
    const replyTo = message.reply_to_message
    if (replyTo === undefined) return null
    const target = replyTarget(message, replyTo)
    if (target === null) return null
    const request = store.get(target.requestId)
    if (request === null) return null
    if (message.from === undefined || request.requester !== String(message.from.id)) {
      return { kind: 'ignored', why: 'not the requester' }
    }
    // §8: a reply counts only for the open Why; the first one is kept until a decision or amend.
    if (!request.whyAsked) return { kind: 'ignored', why: 'no why asked' }
    if (target.via === 'why' && target.round !== null && target.round !== request.whyRound) {
      return { kind: 'ignored', why: 'reply to a closed why' }
    }
    if (isBeforeWhy(message, replyTo, target, request.whyRound)) return { kind: 'ignored', why: 'reply before the why' }
    if (request.teammateReply !== null) return { kind: 'ignored', why: 'reply already kept' }
    const reply = teammateReplyLine(message.text ?? '')
    if (reply === null) return { kind: 'ignored', why: 'empty reply' }
    store.setTeammateReply({ requestId: request.id, reply })
    return { kind: 'teammate_reply', requestId: request.id }
  }

  const whySent: OutboxSentListener = (item, { messageId, date }) => {
    if (item.whyRequestId === undefined) return
    store.setWhyMessageId({
      requestId: item.whyRequestId,
      messageId,
      round: item.whyRound ?? 0,
      sentDate: date ?? null,
    })
  }

  return { handleReply, whySent }
}
