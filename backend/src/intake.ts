import type { Config } from './config.ts'
import { log } from './log.ts'
import { formatAmount } from './money.ts'
import { handlePairCommand, looksLikePairCommand, type Pairing } from './pairing.ts'
import { parseRequestCommand } from './requestCommand.ts'
import type { Store } from './store.ts'
import type { TelegramPort, TgMessage, TgUpdate } from './telegram.ts'
import { pendingCardText, refusalText } from './copy.ts'

export type IntakeOutcome =
  | { kind: 'ignored'; why: string }
  | { kind: 'refused'; code: 'BAD_FORMAT' | 'NOT_REQUESTER' | 'OVER_CAP' }
  | { kind: 'created'; requestId: number; cardMessageId: number }
  | { kind: 'chat_migrated'; newChatId: number }
  | { kind: 'pair_code'; code: string; messageId: number }
  | { kind: 'pair_refused'; code: 'NOT_APPROVER' | 'PAIR_LOCKED' }

/** Messages older than this, relative to start, are skipped so a restart never acts on stale requests. */
const STALE_SECONDS = 60

export type Intake = {
  handle(update: TgUpdate): Promise<IntakeOutcome>
  activeChatId(): number
}

export function createIntake({
  config,
  store,
  telegram,
  startedAt,
  pairing,
}: {
  config: Config
  store: Store
  telegram: TelegramPort
  startedAt: Date
  pairing?: Pairing
}): Intake {
  let chatId = config.groupChatId

  async function refuse(message: TgMessage, code: 'BAD_FORMAT' | 'NOT_REQUESTER' | 'OVER_CAP', text: string): Promise<IntakeOutcome> {
    await telegram.sendMessage({ chatId, text, replyToMessageId: message.message_id })
    log('info', 'intake.refused', { code, message_id: message.message_id })
    return { kind: 'refused', code }
  }

  async function handleMessage(message: TgMessage): Promise<IntakeOutcome> {
    if (pairing !== undefined && looksLikePairCommand(message.text ?? '')) {
      if (message.date < startedAt.getTime() / 1000 - STALE_SECONDS) return { kind: 'ignored', why: 'stale' }
      const outcome = await handlePairCommand({
        message,
        config,
        telegram,
        pairing,
        now: new Date(message.date * 1000),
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
    if (message.chat.id !== chatId) return { kind: 'ignored', why: 'other chat' }
    if (message.migrate_to_chat_id !== undefined) {
      chatId = message.migrate_to_chat_id
      log('warn', 'intake.chat_migrated', { new_chat_id: chatId })
      return { kind: 'chat_migrated', newChatId: chatId }
    }
    if (message.date < startedAt.getTime() / 1000 - STALE_SECONDS) return { kind: 'ignored', why: 'stale' }
    const from = message.from
    if (!from || from.is_bot || message.text === undefined) return { kind: 'ignored', why: 'not a user text' }

    const command = parseRequestCommand({ text: message.text, botUsername: config.botUsername })
    switch (command.kind) {
      case 'not_a_request':
        return { kind: 'ignored', why: 'not a request' }
      case 'bad_format':
        return refuse(message, 'BAD_FORMAT', refusalText.badFormat)
      case 'terms': {
        if (!config.requesterUserIds.includes(from.id)) return refuse(message, 'NOT_REQUESTER', refusalText.notRequester)
        const { terms } = command
        const cap = config.capMinor[terms.currency]
        if (terms.amountMinor > cap) {
          return refuse(message, 'OVER_CAP', refusalText.overCap({
            amount: formatAmount({ minor: terms.amountMinor, currency: terms.currency }),
            cap: formatAmount({ minor: cap, currency: terms.currency }),
          }))
        }
        const request = store.createPending({
          chatId,
          requesterId: from.id,
          requesterName: [from.first_name, from.last_name].filter(Boolean).join(' '),
          requestMessageId: message.message_id,
          terms,
          now: new Date(message.date * 1000),
        })
        const { messageId } = await telegram.sendMessage({ chatId, text: pendingCardText(request), replyToMessageId: message.message_id })
        store.setCardMessageId({ id: request.id, cardMessageId: messageId })
        log('info', 'intake.created', { request_id: request.id, card_message_id: messageId })
        return { kind: 'created', requestId: request.id, cardMessageId: messageId }
      }
      default: {
        const _exhaustive: never = command
        return _exhaustive
      }
    }
  }

  return {
    activeChatId: () => chatId,
    async handle(update) {
      if (!store.claimUpdate(update.update_id)) return { kind: 'ignored', why: 'duplicate update' }
      if (update.message) return handleMessage(update.message)
      return { kind: 'ignored', why: 'not a new message' }
    },
  }
}
