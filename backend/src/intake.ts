import { createAmendService, parseAmendCommand, type AmendOutcome } from './amend.ts'
import { createCardService, displayName, parseHoldCommand, type CardService, type Enqueue } from './card.ts'
import type { Config } from './config.ts'
import { log } from './log.ts'
import { formatAmount } from './money.ts'
import { handlePairCommand, looksLikePairCommand, type Pairing } from './pairing.ts'
import { parseRequestCommand } from './requestCommand.ts'
import type { DecisionStore } from './store.ts'
import type { TelegramPort, TgCallbackQuery, TgMessage, TgUpdate } from './telegram.ts'
import { refusalText } from './copy.ts'
import { createWhyService, type WhyReplyOutcome } from './why.ts'

export type IntakeOutcome =
  | { kind: 'ignored'; why: string }
  | { kind: 'refused'; code: 'BAD_FORMAT' | 'NOT_REQUESTER' | 'OVER_CAP' }
  | { kind: 'created'; requestId: number }
  | { kind: 'chat_migrated'; newChatId: number }
  | { kind: 'pair_code'; code: string; messageId: number }
  | { kind: 'pair_refused'; code: 'NOT_APPROVER' | 'PAIR_LOCKED' }
  | { kind: 'card'; action: 'hold' | 'why'; result: 'applied' | 'refused' | 'unknown' | 'ignored' }
  | Extract<AmendOutcome, { kind: 'amend' }>
  | WhyReplyOutcome

/** Messages older than this, relative to start, are skipped so a restart never acts on stale requests. */
const STALE_SECONDS = 60

export type Intake = {
  handle(update: TgUpdate): Promise<IntakeOutcome>
  activeChatId(): number
  /** The card service, shared with the lens routes so a lens decision edits the same card. */
  cards?: CardService
}

const DUPLICATE = { kind: 'ignored', why: 'duplicate update' } as const

/**
 * §7 S7-06: `offset` moves past an update only after its handling commits. A throw leaves the
 * cursor on that update, so the next `getUpdates` delivers it again instead of losing it.
 */
export async function handleUpdates({
  updates,
  intake,
  cursor,
  onOutcome,
}: {
  updates: readonly TgUpdate[]
  intake: Intake
  cursor: { offset: number | undefined }
  onOutcome?: (update: TgUpdate, outcome: IntakeOutcome) => void
}): Promise<void> {
  for (const update of updates) {
    const outcome = await intake.handle(update)
    cursor.offset = update.update_id + 1
    onOutcome?.(update, outcome)
  }
}

/** The one log line per update that the poll loop writes: the update id and the outcome kind, never its fields (a pair code stays out). */
export function logOutcome(update: TgUpdate, outcome: IntakeOutcome): void {
  if (outcome.kind !== 'ignored') log('info', 'intake.outcome', { update_id: update.update_id, kind: outcome.kind })
}

/**
 * Telegram intake. Each update is one `runUpdate` transaction: the `processed_updates` claim, the
 * decision and every reply or card edit (as outbox rows) commit together, and a duplicate update
 * queues nothing. Nothing here sends a message; the outbox sends after the commit (§7, §9, TC23).
 */
export function createIntake({
  config,
  store,
  telegram,
  startedAt,
  pairing,
  clock = () => new Date(),
}: {
  config: Config
  store: DecisionStore
  telegram: TelegramPort
  startedAt: Date
  pairing?: Pairing
  /** Stamps each update batch and each button action (a callback has no time of its own). */
  clock?: () => Date
}): Intake {
  let chatId = config.groupChatId
  const cards = createCardService({
    store,
    approvers: config.approverUserIds,
    botUsername: config.botUsername,
    clock,
  })
  const whys = createWhyService({ store, cards, botUsername: config.botUsername })
  // The outbox sends every reply and card edit with this port, and reports each sent card's and
  // "Why?" message's id, so a later reply to it can be matched.
  store.outbox.configure({
    telegram,
    onSent: (item, sent) => {
      cards.cardSent(item, sent)
      whys.whySent(item, sent)
    },
  })
  const amends = createAmendService({ config, store, cards })

  function requesterName(message: TgMessage): string {
    return message.from === undefined ? 'someone' : displayName(message.from)
  }

  /** One update, one transaction. The work must stay synchronous: an await would end it early. */
  function inUpdate(updateId: number, work: (enqueue: Enqueue) => IntakeOutcome): IntakeOutcome {
    const { claimed, result } = store.runUpdate({ updateId, now: clock() }, work)
    return claimed && result !== null ? result : DUPLICATE
  }

  function refuse(
    message: TgMessage,
    enqueue: Enqueue,
    code: 'BAD_FORMAT' | 'NOT_REQUESTER' | 'OVER_CAP',
    text: string,
  ): IntakeOutcome {
    const from = message.from
    if (from === undefined) return { kind: 'ignored', why: 'not a user text' }
    store.create({
      chatId,
      requester: String(from.id),
      requesterName: requesterName(message),
      requesterKind: 'human',
      requestMessageId: message.message_id,
      terms: null,
      now: new Date(message.date * 1000),
      valid: false,
      refusal: code,
      actor: String(from.id),
      source: 'telegram',
    })
    enqueue({ kind: 'telegram_send', chatId, text, replyToMessageId: message.message_id })
    log('info', 'intake.refused', { code, message_id: message.message_id })
    return { kind: 'refused', code }
  }

  function handleCallback(query: TgCallbackQuery, enqueue: Enqueue): IntakeOutcome {
    const outcome = cards.handleCallback(query, enqueue, clock())
    return { kind: 'card', action: outcome.action, result: outcome.kind }
  }

  async function handlePair(message: TgMessage, updateId: number): Promise<IntakeOutcome> {
    // The pair flow (pairing.ts) still sends its own reply after the claim commits.
    const { claimed } = store.claimUpdate(updateId, [], clock())
    if (!claimed) return DUPLICATE
    if (message.date < startedAt.getTime() / 1000 - STALE_SECONDS) return { kind: 'ignored', why: 'stale' }
    if (pairing === undefined) return { kind: 'ignored', why: 'no pairing' }
    const outcome = await handlePairCommand({
      message,
      config,
      telegram,
      pairing,
      // §8 L9: the server clock, as runUpdate uses, so a late delivery still shows the alert for 3 s.
      now: clock(),
    })
    switch (outcome.kind) {
      case 'ignored':
        return { kind: 'ignored', why: outcome.why }
      case 'code':
        return { kind: 'pair_code', code: outcome.code, messageId: outcome.messageId }
      case 'refused':
        return { kind: 'pair_refused', code: outcome.code }
    }
  }

  function amendOutcome(outcome: AmendOutcome): IntakeOutcome {
    return outcome
  }

  /** §4 S4-27: an edit of the `/request` message works as an amend. */
  function handleEdited(message: TgMessage, enqueue: Enqueue): IntakeOutcome {
    if (message.chat.id !== chatId) return { kind: 'ignored', why: 'other chat' }
    if ((message.edit_date ?? message.date) < startedAt.getTime() / 1000 - STALE_SECONDS) return { kind: 'ignored', why: 'stale' }
    if (message.from === undefined || message.from.is_bot) return { kind: 'ignored', why: 'not a user text' }
    return amendOutcome(amends.handleEdit(message, enqueue))
  }

  function handleMessage(message: TgMessage, enqueue: Enqueue): IntakeOutcome {
    if (message.chat.id !== chatId) return { kind: 'ignored', why: 'other chat' }
    if (message.migrate_to_chat_id !== undefined) {
      chatId = message.migrate_to_chat_id
      log('warn', 'intake.chat_migrated', { new_chat_id: chatId })
      return { kind: 'chat_migrated', newChatId: chatId }
    }
    if (message.date < startedAt.getTime() / 1000 - STALE_SECONDS) return { kind: 'ignored', why: 'stale' }
    const from = message.from
    if (!from || from.is_bot || message.text === undefined) return { kind: 'ignored', why: 'not a user text' }

    const hold = parseHoldCommand({ text: message.text, botUsername: config.botUsername })
    if (hold.kind === 'hold') {
      const outcome = cards.handleHoldCommand(message, enqueue)
      return { kind: 'card', action: 'hold', result: outcome.kind }
    }

    if (parseAmendCommand({ text: message.text, botUsername: config.botUsername }).kind !== 'not_amend') {
      return amendOutcome(amends.handleCommand(message, enqueue))
    }

    const command = parseRequestCommand({ text: message.text, botUsername: config.botUsername })
    switch (command.kind) {
      case 'not_a_request':
        // §10: a plain reply from the requester to the card or the "Why?" answers the why.
        return whys.handleReply(message, enqueue) ?? { kind: 'ignored', why: 'not a request' }
      case 'bad_format':
        return refuse(message, enqueue, 'BAD_FORMAT', refusalText.badFormat)
      case 'terms': {
        if (!config.requesterUserIds.includes(from.id)) {
          return refuse(message, enqueue, 'NOT_REQUESTER', refusalText.notRequester)
        }
        const { terms } = command
        const cap = config.capMinor[terms.currency]
        if (terms.amountMinor > cap) {
          return refuse(
            message,
            enqueue,
            'OVER_CAP',
            refusalText.overCap({
              amount: formatAmount({ minor: terms.amountMinor, currency: terms.currency }),
              cap: formatAmount({ minor: cap, currency: terms.currency }),
            }),
          )
        }
        const result = store.create({
          chatId,
          requester: String(from.id),
          requesterName: requesterName(message),
          requesterKind: 'human',
          requestMessageId: message.message_id,
          terms,
          now: new Date(message.date * 1000),
          valid: true,
          actor: String(from.id),
          source: 'telegram',
        })
        // The card is an outbox row in this transaction, so the request never exists without it.
        cards.postCard({ requestId: result.requestId, replyToMessageId: message.message_id }, enqueue)
        log('info', 'intake.created', { request_id: result.requestId })
        return { kind: 'created', requestId: result.requestId }
      }
      default: {
        const _exhaustive: never = command
        return _exhaustive
      }
    }
  }

  return {
    cards,
    activeChatId: () => chatId,
    async handle(update) {
      const query = update.callback_query
      if (query !== undefined) {
        const outcome = inUpdate(update.update_id, (enqueue) => handleCallback(query, enqueue))
        // Stops the button spinner. It is not a message, so it is sent at once and never retried.
        try {
          await telegram.answerCallbackQuery({ callbackQueryId: query.id })
        } catch (error) {
          log('warn', 'card.answer_failed', { message: error instanceof Error ? error.message : 'unknown' })
        }
        return outcome
      }
      const message = update.message
      if (message !== undefined) {
        if (pairing !== undefined && looksLikePairCommand(message.text ?? '')) return handlePair(message, update.update_id)
        return inUpdate(update.update_id, (enqueue) => handleMessage(message, enqueue))
      }
      const edited = update.edited_message
      if (edited !== undefined) return inUpdate(update.update_id, (enqueue) => handleEdited(edited, enqueue))
      return { kind: 'ignored', why: 'not a new message' }
    },
  }
}
