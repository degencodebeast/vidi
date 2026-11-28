import { log } from './log.ts'

/** The only Telegram calls the backend makes. Tests swap in a fake with the same shape. */
export type TelegramPort = {
  sendMessage(input: { chatId: number; text: string; replyToMessageId?: number }): Promise<{ messageId: number }>
}

export type TgUser = { id: number; is_bot: boolean; first_name: string; last_name?: string }
export type TgMessage = {
  message_id: number
  date: number
  chat: { id: number; type: string }
  from?: TgUser
  text?: string
  migrate_to_chat_id?: number
}
export type TgUpdate = { update_id: number; message?: TgMessage; edited_message?: TgMessage }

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

/** Bot API client. The token appears only in the request URL and never in errors or logs. */
export class TelegramClient implements TelegramPort {
  readonly #token: string

  constructor(token: string) {
    this.#token = token
  }

  async #call(method: string, body: Record<string, unknown>): Promise<unknown> {
    let response: Response
    try {
      response = await fetch(`https://api.telegram.org/bot${this.#token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(40_000),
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

  async sendMessage({ chatId, text, replyToMessageId }: { chatId: number; text: string; replyToMessageId?: number }): Promise<{ messageId: number }> {
    const result = await this.#call('sendMessage', {
      chat_id: chatId,
      text,
      link_preview_options: { is_disabled: true },
      ...(replyToMessageId === undefined ? {} : { reply_parameters: { message_id: replyToMessageId, allow_sending_without_reply: true } }),
    })
    if (!isObject(result) || typeof result.message_id !== 'number') throw new Error('sendMessage returned no message_id')
    log('info', 'telegram.sent', { chat_id: chatId, message_id: result.message_id })
    return { messageId: result.message_id }
  }

  async getUpdates({ offset, timeoutSeconds }: { offset: number | undefined; timeoutSeconds: number }): Promise<TgUpdate[]> {
    const result = await this.#call('getUpdates', {
      ...(offset === undefined ? {} : { offset }),
      timeout: timeoutSeconds,
      allowed_updates: ['message', 'edited_message'],
    })
    return Array.isArray(result) ? result.filter(isUpdate) : []
  }
}
