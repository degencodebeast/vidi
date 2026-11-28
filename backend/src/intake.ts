import { createCardService, displayName, parseHoldCommand } from './card.ts'
import type { Config } from './config.ts'
import { log } from './log.ts'
import { formatAmount } from './money.ts'
import { handlePairCommand, looksLikePairCommand, type Pairing } from './pairing.ts'
import { parseRequestCommand } from './requestCommand.ts'
import type { DecisionStore } from './store.ts'
import type { TelegramPort, TgCallbackQuery, TgMessage, TgUpdate } from './telegram.ts'
import { refusalText } from './copy.ts'

export type IntakeOutcome =
  | { kind: 'ignored'; why: string }
  | { kind: 'refused'; code: 'BAD_FORMAT' | 'NOT_REQUESTER' | 'OVER_CAP' }
  | { kind: 'created'; requestId: number; cardMessageId: number }
  | { kind: 'chat_migrated'; newChatId: number }
  | { kind: 'pair_code'; code: string; messageId: number }
  | { kind: 'pair_refused'; code: 'NOT_APPROVER' | 'PAIR_LOCKED' }
  | { kind: 'card'; action: 'hold' | 'why'; result: 'applied' | 'refused' | 'unknown' | 'ignored' }

/** Messages older than this, relative to start, are skipped so a restart never acts on stale requests. */
const STALE_SECONDS = 60

export type Intake = {
  handle(update: TgUpdate): Promise<IntakeOutcome>
  activeChatId(): number
}

const DUPLICATE = { kind: 'ignored', why: 'duplicate update' } as const

export function createIntake({
  config,
  store,
  telegram,
  startedAt,
  pairing,
}: {
  config: Config
  store: DecisionStore
  telegram: TelegramPort
  startedAt: Date
  pairing?: Pairing
}): Intake {
  let chatId = config.groupChatId
  const cards = createCardService({
    store,
    telegram,
    approvers: config.approverUserIds,
    botUsername: config.botUsername,
  })

  function requesterName(message: TgMessage): string {
    return message.from === undefined ? 'someone' : displayName(message.from)
  }

  async function claim(updateId: number): Promise<boolean> {
    return store.claimUpdate(updateId).claimed
  }

  async function refuse(
    message: TgMessage,
    updateId: number,
    code: 'BAD_FORMAT' | 'NOT_REQUESTER' | 'OVER_CAP',
    text: string,
  ): Promise<IntakeOutcome> {
    const from = message.from
    if (from === undefined) return DUPLICATE
    if (!(await claim(updateId))) return DUPLICATE
    const result = store.create({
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
    if (result.state === 'duplicate') return DUPLICATE
    await telegram.sendMessage({ chatId, text, replyToMessageId: message.message_id })
    log('info', 'intake.refused', { code, message_id: message.message_id })
    return { kind: 'refused', code }
  }

  async function handleHold(message: TgMessage, updateId: number): Promise<IntakeOutcome> {
    // S7-06: the card service claims the update inside the store transaction that holds, so a
    // failed hold is not marked done and a redelivery applies it.
    const outcome = await cards.handleHoldCommand(message, updateId)
    if (outcome.kind === 'duplicate') return DUPLICATE
    return { kind: 'card', action: 'hold', result: outcome.kind }
  }

  async function handleCallback(query: TgCallbackQuery, updateId: number): Promise<IntakeOutcome> {
    const outcome = await cards.handleCallback(query, updateId)
    if (outcome.kind === 'duplicate') return DUPLICATE
    return { kind: 'card', action: outcome.action, result: outcome.kind }
  }

  async function handleMessage(message: TgMessage, updateId: number): Promise<IntakeOutcome> {
    if (pairing !== undefined && looksLikePairCommand(message.text ?? '')) {
      if (!(await claim(updateId))) return DUPLICATE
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
    if (message.chat.id !== chatId) {
      await claim(updateId)
      return { kind: 'ignored', why: 'other chat' }
    }
    if (message.migrate_to_chat_id !== undefined) {
      if (!(await claim(updateId))) return DUPLICATE
      chatId = message.migrate_to_chat_id
      log('warn', 'intake.chat_migrated', { new_chat_id: chatId })
      return { kind: 'chat_migrated', newChatId: chatId }
    }
    if (message.date < startedAt.getTime() / 1000 - STALE_SECONDS) {
      await claim(updateId)
      return { kind: 'ignored', why: 'stale' }
    }
    const from = message.from
    if (!from || from.is_bot || message.text === undefined) {
      await claim(updateId)
      return { kind: 'ignored', why: 'not a user text' }
    }

    const hold = parseHoldCommand({ text: message.text, botUsername: config.botUsername })
    if (hold.kind === 'hold') return handleHold(message, updateId)

    const command = parseRequestCommand({ text: message.text, botUsername: config.botUsername })
    switch (command.kind) {
      case 'not_a_request':
        await claim(updateId)
        return { kind: 'ignored', why: 'not a request' }
      case 'bad_format':
        return refuse(message, updateId, 'BAD_FORMAT', refusalText.badFormat)
      case 'terms': {
        if (!config.requesterUserIds.includes(from.id)) {
          return refuse(message, updateId, 'NOT_REQUESTER', refusalText.notRequester)
        }
        const { terms } = command
        const cap = config.capMinor[terms.currency]
        if (terms.amountMinor > cap) {
          return refuse(
            message,
            updateId,
            'OVER_CAP',
            refusalText.overCap({
              amount: formatAmount({ minor: terms.amountMinor, currency: terms.currency }),
              cap: formatAmount({ minor: cap, currency: terms.currency }),
            }),
          )
        }
        if (!(await claim(updateId))) return DUPLICATE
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
        if (result.state === 'duplicate') {
          // K10: if the first card send threw, the request exists with no card id; the redelivered
          // update posts the missing card instead of dropping the request.
          const existing = result.requestId === 0 ? null : store.get(result.requestId)
          if (existing !== null && existing.cardMessageId === null) {
            const cardMessageId = await cards.postCard({ requestId: existing.id, replyToMessageId: message.message_id })
            return { kind: 'created', requestId: existing.id, cardMessageId }
          }
          return DUPLICATE
        }
        const cardMessageId = await cards.postCard({ requestId: result.requestId, replyToMessageId: message.message_id })
        log('info', 'intake.created', { request_id: result.requestId, card_message_id: cardMessageId })
        return { kind: 'created', requestId: result.requestId, cardMessageId }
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
      if (update.callback_query !== undefined) return handleCallback(update.callback_query, update.update_id)
      if (update.message) return handleMessage(update.message, update.update_id)
      return { kind: 'ignored', why: 'not a new message' }
    },
  }
}
