import type { CardService } from './card.ts'
import type { OutboxSentListener } from './outbox.ts'
import type { DecisionStore } from './store.ts'
import type { TgMessage } from './telegram.ts'

/**
 * The why flow (§4 S4-30, §10 `teammate_reply`). The approver asks "Why?" from the card button or
 * the lens menu; the bot posts it in the card's thread. The original requester's first reply to the
 * card (any copy) or to that "Why?" message is kept, as one line, for the lens L7 screen.
 */
export type WhyAskedFrom = 'card' | 'glasses'

export function whyPostText(from: WhyAskedFrom): string {
  return from === 'card' ? 'Why? (asked from the card)' : 'Why? (asked from the glasses)'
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
  | { kind: 'ignored'; why: 'not the requester' | 'no why asked' | 'reply already kept' | 'empty reply' }

export type WhyService = {
  /**
   * A plain message that replies to the bot's card or "Why?" message. Null when it replies to
   * neither, so the caller treats it as any other message. Synchronous: it runs inside the
   * update's one `runUpdate` transaction, so a redelivered update never reaches it (§7 S7-06).
   */
  handleReply(message: TgMessage): WhyReplyOutcome | null
  /** The outbox listener: keeps a sent "Why?" message's id, the way `cardSent` keeps a card's. */
  whySent: OutboxSentListener
}

export function createWhyService({ store, cards }: { store: DecisionStore; cards: CardService }): WhyService {
  function repliedRequestId(message: TgMessage): number | null {
    const replyTo = message.reply_to_message
    if (replyTo === undefined) return null
    const chatId = message.chat.id
    return (
      cards.repliedCardRequestId(chatId, replyTo) ??
      store.requestIdByWhyMessage({ chatId, messageId: replyTo.message_id })
    )
  }

  function handleReply(message: TgMessage): WhyReplyOutcome | null {
    const requestId = repliedRequestId(message)
    if (requestId === null) return null
    const request = store.get(requestId)
    if (request === null) return null
    if (message.from === undefined || request.requester !== String(message.from.id)) {
      return { kind: 'ignored', why: 'not the requester' }
    }
    // §8: a reply counts only after the "Why?"; the first one is kept until a decision or amend.
    if (!request.whyAsked) return { kind: 'ignored', why: 'no why asked' }
    if (request.teammateReply !== null) return { kind: 'ignored', why: 'reply already kept' }
    const reply = teammateReplyLine(message.text ?? '')
    if (reply === null) return { kind: 'ignored', why: 'empty reply' }
    store.setTeammateReply({ requestId, reply })
    return { kind: 'teammate_reply', requestId }
  }

  const whySent: OutboxSentListener = (item, { messageId }) => {
    if (item.whyRequestId === undefined) return
    store.setWhyMessageId({ requestId: item.whyRequestId, messageId })
  }

  return { handleReply, whySent }
}
