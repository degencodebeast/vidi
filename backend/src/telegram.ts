import { log } from './log.ts'

/** A sent message: its id, and Telegram's own `date` for it (Unix seconds) when the answer has one. */
export type TgSent = { messageId: number; date?: number }

/** The only Telegram calls the backend makes. Tests swap in a fake with the same shape. */
export type InlineKeyboardButton = { text: string; callback_data: string }

export type TelegramPort = {
  sendMessage(input: {
    chatId: number
    text: string
    replyToMessageId?: number
    buttons?: InlineKeyboardButton[][]
  }): Promise<TgSent>
  editMessageText(input: {
    chatId: number
    messageId: number
    text: string
    buttons?: InlineKeyboardButton[][]
  }): Promise<void>
  answerCallbackQuery(input: { callbackQueryId: string; text?: string }): Promise<void>
}

export type TgUser = { id: number; is_bot: boolean; first_name: string; last_name?: string; username?: string }
export type TgMessage = {
  message_id: number
  date: number
  chat: { id: number; type: string }
  from?: TgUser
  text?: string
  /** Unix time of the last edit; present only on an edited message. */
  edit_date?: number
  migrate_to_chat_id?: number
  reply_to_message?: TgMessage
  /** Telegram includes a replied message's inline keyboard, so a reply can name the card it answers. */
  reply_markup?: { inline_keyboard?: InlineKeyboardButton[][] }
}
/** A message this bot sent, as Telegram quotes it in `reply_to_message`. */
export function isFromBot(message: TgMessage, botUsername: string): boolean {
  const from = message.from
  return from?.is_bot === true && from.username?.toLowerCase() === botUsername.toLowerCase()
}

export type TgCallbackQuery = {
  id: string
  from: TgUser
  message?: TgMessage
  data?: string
}
export type TgUpdate = {
  update_id: number
  message?: TgMessage
  edited_message?: TgMessage
  callback_query?: TgCallbackQuery
}

/** Bot API `ResponseParameters`: a 429 carries `retry_after` in seconds. */
export type TgResponseParameters = { retry_after?: number; migrate_to_chat_id?: number }

export class TelegramApiError extends Error {
  readonly status: number
  readonly parameters: TgResponseParameters | undefined
  constructor({
    method,
    status,
    description,
    parameters,
  }: { method: string; status: number; description: string; parameters?: TgResponseParameters }) {
    super(`telegram ${method} failed: ${status} ${description}`)
    this.status = status
    this.parameters = parameters
  }
}

function responseParameters(payload: unknown): TgResponseParameters | undefined {
  if (!isObject(payload) || !isObject(payload.parameters)) return undefined
  const { retry_after, migrate_to_chat_id } = payload.parameters
  return {
    ...(typeof retry_after === 'number' ? { retry_after } : {}),
    ...(typeof migrate_to_chat_id === 'number' ? { migrate_to_chat_id } : {}),
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null
}

function isUpdate(v: unknown): v is TgUpdate {
  return isObject(v) && typeof v.update_id === 'number'
}

function inlineKeyboard(buttons: InlineKeyboardButton[][] | undefined): { reply_markup: unknown } {
  return { reply_markup: { inline_keyboard: buttons ?? [] } }
}

/** Bot API client. The token appears only in the request URL and never in errors or logs. */
export class TelegramClient implements TelegramPort {
  readonly #token: string
  /** The limit of one Bot API call: 40 s, longer than the 25 s long poll. Tests pass a short one. */
  readonly #callTimeoutMs: number

  constructor(token: string, { callTimeoutMs = 40_000 }: { callTimeoutMs?: number } = {}) {
    this.#token = token
    this.#callTimeoutMs = callTimeoutMs
  }

  /** `stop` ends the call at once, as well as the time limit (a getUpdates long poll on SIGTERM). */
  async #call(method: string, body: Record<string, unknown>, stop?: AbortSignal): Promise<unknown> {
    let response: Response
    const limit = AbortSignal.timeout(this.#callTimeoutMs)
    try {
      response = await fetch(`https://api.telegram.org/bot${this.#token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: stop === undefined ? limit : AbortSignal.any([limit, stop]),
      })
    } catch (error) {
      const reason = error instanceof Error ? error.name : 'unknown'
      throw new TelegramApiError({ method, status: 0, description: `network ${reason}` })
    }
    const payload: unknown = await response.json().catch(() => null)
    if (!isObject(payload) || payload.ok !== true) {
      const description = isObject(payload) && typeof payload.description === 'string' ? payload.description : 'no description'
      const parameters = responseParameters(payload)
      throw new TelegramApiError({
        method,
        status: response.status,
        description: description.replaceAll(this.#token, '<token>'),
        ...(parameters === undefined ? {} : { parameters }),
      })
    }
    return payload.result
  }

  async sendMessage({
    chatId,
    text,
    replyToMessageId,
    buttons,
  }: {
    chatId: number
    text: string
    replyToMessageId?: number
    buttons?: InlineKeyboardButton[][]
  }): Promise<TgSent> {
    const result = await this.#call('sendMessage', {
      chat_id: chatId,
      text,
      link_preview_options: { is_disabled: true },
      ...(replyToMessageId === undefined ? {} : { reply_parameters: { message_id: replyToMessageId, allow_sending_without_reply: true } }),
      ...(buttons === undefined ? {} : inlineKeyboard(buttons)),
    })
    if (!isObject(result) || typeof result.message_id !== 'number') throw new Error('sendMessage returned no message_id')
    log('info', 'telegram.sent', { chat_id: chatId, message_id: result.message_id })
    return { messageId: result.message_id, ...(typeof result.date === 'number' ? { date: result.date } : {}) }
  }

  /** Edits the bot's card in place (§11 card states). An empty keyboard removes the buttons. */
  async editMessageText({
    chatId,
    messageId,
    text,
    buttons,
  }: {
    chatId: number
    messageId: number
    text: string
    buttons?: InlineKeyboardButton[][]
  }): Promise<void> {
    await this.#call('editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text,
      link_preview_options: { is_disabled: true },
      ...inlineKeyboard(buttons),
    })
    log('info', 'telegram.edited', { chat_id: chatId, message_id: messageId })
  }

  /** Stops the callback spinner. The text is optional and shows only to the tapper. */
  async answerCallbackQuery({ callbackQueryId, text }: { callbackQueryId: string; text?: string }): Promise<void> {
    await this.#call('answerCallbackQuery', {
      callback_query_id: callbackQueryId,
      ...(text === undefined ? {} : { text }),
    })
  }

  async getUpdates({
    offset,
    timeoutSeconds,
    signal,
  }: {
    offset: number | undefined
    timeoutSeconds: number
    /** The backend's stop: it ends an open long poll at once, and its updates are never read. */
    signal?: AbortSignal
  }): Promise<TgUpdate[]> {
    const result = await this.#call(
      'getUpdates',
      {
        ...(offset === undefined ? {} : { offset }),
        timeout: timeoutSeconds,
        allowed_updates: ['message', 'edited_message', 'callback_query'],
      },
      signal,
    )
    return Array.isArray(result) ? result.filter(isUpdate) : []
  }
}
