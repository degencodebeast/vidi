import type { CardService, Enqueue } from './card.ts'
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
  card: 'Why is this needed? Reply to this message.',
  glasses: 'Why is this needed? Reply to this message. (asked from the glasses)',
}

/** Post texts of earlier builds. A reply to one with no recorded id still gets the unmatched answer. Never sent. */
const OLD_WHY_TEXTS = ['Why?', 'Why? (asked from the card)', 'Why? (asked from the glasses)']

/** §10: the one answer to a requester's reply that the bot could not match to the open Why. */
export const WHY_UNMATCHED_TEXT = 'I could not match this reply. Reply to the newest Why? post.'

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
   * A plain message that replies to the bot's card or a recorded "Why?" message. Null when it
   * replies to neither, so the caller treats it as any other message. A requester's reply that
   * cannot be matched to the open Why gets one answer in its thread, queued with `enqueue`.
   * Synchronous: it runs inside the update's one `runUpdate` transaction, so a redelivered update
   * never reaches it and the answer goes out once (§7 S7-06).
   */
  handleReply(message: TgMessage, enqueue: Enqueue): WhyReplyOutcome | null
  /** The outbox listener: keeps a sent "Why?" message's id and Telegram date, the way `cardSent` keeps a card's id. */
  whySent: OutboxSentListener
}

/** What the reply answers: a card copy, or a recorded "Why?" post of the given Why round. */
type ReplyTarget = { via: 'card'; requestId: number } | { via: 'why'; requestId: number; round: number }

export function createWhyService({
  store,
  cards,
  botUsername,
}: {
  store: DecisionStore
  cards: CardService
  botUsername: string
}): WhyService {
  /**
   * Only a known message id counts. A "Why?" copy whose send result was lost has no recorded id
   * and is never matched by a guess (TC39).
   */
  function replyTarget(chatId: number, replyTo: TgMessage): ReplyTarget | null {
    const card = cards.repliedCardRequestId(chatId, replyTo)
    if (card !== null) return { via: 'card', requestId: card }
    const why = store.whyMessage({ chatId, messageId: replyTo.message_id })
    return why === null ? null : { via: 'why', ...why }
  }

  /** A requester with an open Why who replies to this bot's Why? text that has no recorded id. */
  function answersUnrecordedWhy(message: TgMessage, replyTo: TgMessage): boolean {
    if (message.from === undefined || !isFromBot(replyTo, botUsername)) return false
    const text = replyTo.text ?? ''
    if (!Object.values(WHY_TEXTS).includes(text) && !OLD_WHY_TEXTS.includes(text)) return false
    return store.openWhyRequestIds({ chatId: message.chat.id, requester: String(message.from.id) }).length > 0
  }

  /** The one answer in the reply's thread, through the outbox in this update's transaction. */
  function answerUnmatched(message: TgMessage, enqueue: Enqueue): void {
    enqueue({ kind: 'telegram_send', chatId: message.chat.id, text: WHY_UNMATCHED_TEXT, replyToMessageId: message.message_id })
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

  function handleReply(message: TgMessage, enqueue: Enqueue): WhyReplyOutcome | null {
    const replyTo = message.reply_to_message
    if (replyTo === undefined) return null
    const target = replyTarget(message.chat.id, replyTo)
    if (target === null) {
      if (answersUnrecordedWhy(message, replyTo)) answerUnmatched(message, enqueue)
      return null
    }
    const request = store.get(target.requestId)
    if (request === null) return null
    if (message.from === undefined || request.requester !== String(message.from.id)) {
      return { kind: 'ignored', why: 'not the requester' }
    }
    // §8: a reply counts only for the open Why; the first one is kept until a decision or amend.
    if (!request.whyAsked) return { kind: 'ignored', why: 'no why asked' }
    if (target.via === 'why' && target.round !== request.whyRound) {
      answerUnmatched(message, enqueue)
      return { kind: 'ignored', why: 'reply to a closed why' }
    }
    if (isBeforeWhy(message, replyTo, target, request.whyRound)) {
      answerUnmatched(message, enqueue)
      return { kind: 'ignored', why: 'reply before the why' }
    }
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
