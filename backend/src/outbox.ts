import type { DatabaseSync } from 'node:sqlite'
import { REFUSAL_CODES, REFUSAL_SOURCES, type RefusalCode, type RefusalRecord, type RefusalSource } from './contract.ts'
import { log } from './log.ts'
import type { InlineKeyboardButton } from './telegram.ts'

export type OutboxKind = 'telegram_send' | 'telegram_edit' | 'refusal_log'
export type OutboxStatus = 'pending' | 'done' | 'failed'

/** §9: a log line carries the `refusals` row `id`, so the count can be unique ids. */
export type OutboxRefusalLine = RefusalRecord & { id: number }

/** What a decision transaction may queue. One row of each becomes one outbox row in that transaction. */
export type OutboxEnqueue =
  | {
      kind: 'telegram_send'
      chatId: number
      text: string
      replyToMessageId?: number
      buttons?: InlineKeyboardButton[][]
      /** Set on a request card, so `onSent` can keep the card's message id with the request. */
      cardRequestId?: number
      /**
       * Set on the bot's "Why?" message with the request's Why round, so `onSent` can keep its
       * message id and Telegram date for the reply match (§10).
       */
      whyRequestId?: number
      whyRound?: number
      /**
       * Set on a reply queued before the request's card is sent (§4 S4-13). It waits while a card
       * row for that request is pending; then it goes as a thread reply to the latest sent card,
       * or, when every card send failed for good, as a plain group message. It is never dropped.
       */
      afterCardOf?: number
    }
  | { kind: 'telegram_edit'; chatId: number; messageId: number; text: string; buttons?: InlineKeyboardButton[][] }
  | { kind: 'refusal_log'; record: OutboxRefusalLine }

export type OutboxTelegramSend = Extract<OutboxEnqueue, { kind: 'telegram_send' }>

export type OutboxTelegram = {
  sendMessage(input: {
    chatId: number
    text: string
    replyToMessageId?: number
    buttons?: InlineKeyboardButton[][]
  }): Promise<{ messageId: number; date?: number }>
  editMessageText(input: { chatId: number; messageId: number; text: string; buttons?: InlineKeyboardButton[][] }): Promise<unknown>
}

/** Runs after a send is marked done, with the message id (and date) Telegram gave it. A throw is logged only. */
export type OutboxSentListener = (item: OutboxTelegramSend, sent: { messageId: number; date?: number }) => void

export type OutboxLogAppender = (record: OutboxRefusalLine) => void

export type OutboxOptions = {
  telegram?: OutboxTelegram
  appendLog?: OutboxLogAppender
  onSent?: OutboxSentListener
  /**
   * A send that does not settle in this time is an unknown result (TC23). Default 45 s, above the
   * Telegram client's 40 s fetch abort, so the client gives up first and at most one fetch runs
   * for an item at a time. A shorter value lets a slow send that still succeeds go out twice.
   */
  sendTimeoutMs?: number
  /**
   * Milliseconds now (default `Date.now`). Every done, failed and retry time comes from this clock,
   * read when the result is known, so a retry wait counts from the failure. A drain without a
   * `now` also reads it to pick the due rows. Tests pass a fake clock.
   */
  clock?: () => number
}

const DEFAULT_SEND_TIMEOUT_MS = 45_000

/**
 * Race one send against a timer. A hung send must not block later rows or later drains; the
 * timeout throws with no status, so it is an unknown result and is retried with backoff. The
 * default sits above the client's fetch abort, so the fetch has ended before a retry starts.
 */
async function withTimeout<T>(send: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`telegram send timed out after ${timeoutMs} ms`)), timeoutMs)
  })
  try {
    return await Promise.race([send, timeout])
  } finally {
    clearTimeout(timer)
  }
}

export type OutboxDrainResult = {
  done: number
  failed: number
  retried: number
  skipped: number
}

const EMPTY_RESULT: OutboxDrainResult = { done: 0, failed: 0, retried: 0, skipped: 0 }

function addResults(a: OutboxDrainResult, b: OutboxDrainResult): OutboxDrainResult {
  return {
    done: a.done + b.done,
    failed: a.failed + b.failed,
    retried: a.retried + b.retried,
    skipped: a.skipped + b.skipped,
  }
}

type OutboxRow = {
  id: number
  kind: string
  payload: string
  status: string
  attempts: number
  due_at: string
  last_error: string | null
  created_at: string
  done_at: string | null
  failed_at: string | null
}

const OUTBOX_TABLE = `
  CREATE TABLE IF NOT EXISTS outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL CHECK (kind IN ('telegram_send', 'telegram_edit', 'refusal_log')),
    payload TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    due_at TEXT NOT NULL,
    last_error TEXT,
    created_at TEXT NOT NULL,
    done_at TEXT,
    failed_at TEXT,
    sent_message_id INTEGER
  );

  CREATE INDEX IF NOT EXISTS outbox_pending_due ON outbox (status, due_at);
`

/** The decision store calls this before it writes its first outbox row; the schema stays its own. */
export function createOutboxTable(db: DatabaseSync): void {
  db.exec(OUTBOX_TABLE)
  const columns = new Set((db.prepare('PRAGMA table_info(outbox)').all() as { name: string }[]).map((column) => column.name))
  if (!columns.has('sent_message_id')) db.exec('ALTER TABLE outbox ADD COLUMN sent_message_id INTEGER')
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null
}

function numberField(source: Record<string, unknown>, key: string): number | null {
  const value = source[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  const record = asRecord(error)
  if (record !== null) {
    if (typeof record.description === 'string') return record.description
    if (typeof record.message === 'string') return record.message
  }
  return String(error)
}

type FailureAction = 'retry' | 'failed' | 'done'

type FailureClass = {
  action: FailureAction
  status: number | null
  /** A fixed wait from Telegram (a 429 `retry_after`); null means use the backoff schedule. */
  retryAfterMs: number | null
  /** True for an unknown result (no status, status 0, any 5xx, an unnamed 400): back off. */
  backoff: boolean
  reason: string
}

/** At most 10 tries, i.e. the first attempt plus nine backoff waits (TC23). */
const MAX_TRIES = 10
const BACKOFF_BASE_MS = 1_000
const BACKOFF_CAP_MS = 60_000

/**
 * The wait after the `nextAttempt`-th failed try: 1s, 2s, 4s ... capped at 60s, so ten tries
 * span about four to five minutes (TC23). Tests pass a clock, so nothing really sleeps.
 */
function backoffDelayMs(nextAttempt: number): number {
  const doublings = Math.max(0, nextAttempt - 1)
  return Math.min(BACKOFF_BASE_MS * 2 ** doublings, BACKOFF_CAP_MS)
}

/**
 * Telegram failure rules (TC23): a 429 waits for `retry_after`; a 400 that names a permanent
 * error and a 403 fail at once and are never retried; "message is not modified" on a card edit
 * counts as done. An unknown result (a throw with no status, status 0, any 5xx, or an unnamed
 * 400) is retried with backoff until the try limit. Everything else is retried with backoff too.
 */
function classifyTelegramFailure(error: unknown): FailureClass {
  const record = asRecord(error)
  const status =
    record === null ? null : (numberField(record, 'status') ?? numberField(record, 'statusCode'))
  const description = messageOf(error)
  const lower = description.toLowerCase()
  const parameters = record === null ? null : asRecord(record.parameters)
  const retrySeconds =
    (record === null ? null : (numberField(record, 'retry_after') ?? numberField(record, 'retryAfter'))) ??
    (parameters === null ? null : numberField(parameters, 'retry_after'))

  if (lower.includes('message is not modified')) {
    return { action: 'done', status, retryAfterMs: null, backoff: false, reason: description }
  }
  if (status === 429) {
    return { action: 'retry', status, retryAfterMs: (retrySeconds ?? 1) * 1_000, backoff: false, reason: description }
  }
  if (status === 400) {
    const permanent = lower.includes('message to edit not found') || lower.includes('chat not found')
    if (permanent) return { action: 'failed', status, retryAfterMs: null, backoff: false, reason: description }
    return { action: 'retry', status, retryAfterMs: null, backoff: true, reason: description }
  }
  if (status === 403 || status === 401 || status === 404) {
    return { action: 'failed', status, retryAfterMs: null, backoff: false, reason: description }
  }
  // Unknown result: no status, status 0, any 5xx (and anything unclassified) gets backoff.
  return { action: 'retry', status, retryAfterMs: null, backoff: true, reason: description }
}

function payloadOf(item: OutboxEnqueue): Record<string, unknown> {
  switch (item.kind) {
    case 'telegram_send':
      return {
        chatId: item.chatId,
        text: item.text,
        ...(item.replyToMessageId === undefined ? {} : { replyToMessageId: item.replyToMessageId }),
        ...(item.buttons === undefined ? {} : { buttons: item.buttons }),
        ...(item.cardRequestId === undefined ? {} : { cardRequestId: item.cardRequestId }),
        ...(item.whyRequestId === undefined ? {} : { whyRequestId: item.whyRequestId }),
        ...(item.whyRound === undefined ? {} : { whyRound: item.whyRound }),
        ...(item.afterCardOf === undefined ? {} : { afterCardOf: item.afterCardOf }),
      }
    case 'telegram_edit':
      return {
        chatId: item.chatId,
        messageId: item.messageId,
        text: item.text,
        ...(item.buttons === undefined ? {} : { buttons: item.buttons }),
      }
    case 'refusal_log':
      return { ...item.record }
  }
}

function parseRefusalLine(record: Record<string, unknown>): OutboxRefusalLine | null {
  const { id, at, code, http_status, request_id, actor, source } = record
  if (typeof id !== 'number' || typeof at !== 'string' || typeof code !== 'string') return null
  if (!(REFUSAL_CODES as readonly string[]).includes(code)) return null
  if (typeof http_status !== 'number' || typeof actor !== 'string' || typeof source !== 'string') return null
  if (!(REFUSAL_SOURCES as readonly string[]).includes(source)) return null
  const refusalCode = code as RefusalCode
  const refusalSource = source as RefusalSource
  if (typeof request_id === 'number') {
    return { id, at, code: refusalCode, http_status, request_id, actor, source: refusalSource }
  }
  return { id, at, code: refusalCode, http_status, actor, source: refusalSource }
}

function buttonsField(record: Record<string, unknown>): InlineKeyboardButton[][] | undefined | null {
  const value = record.buttons
  if (value === undefined) return undefined
  if (!Array.isArray(value)) return null
  for (const buttonRow of value) {
    if (!Array.isArray(buttonRow)) return null
    for (const button of buttonRow) {
      const field = asRecord(button)
      if (field === null || typeof field.text !== 'string' || typeof field.callback_data !== 'string') return null
    }
  }
  return value as InlineKeyboardButton[][]
}

function parsePayload(row: OutboxRow): OutboxEnqueue | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(row.payload)
  } catch {
    return null
  }
  const record = asRecord(parsed)
  if (record === null) return null

  if (row.kind === 'telegram_send') {
    const chatId = numberField(record, 'chatId')
    const text = record.text
    const buttons = buttonsField(record)
    if (chatId === null || typeof text !== 'string' || buttons === null) return null
    const replyToMessageId = numberField(record, 'replyToMessageId')
    const cardRequestId = numberField(record, 'cardRequestId')
    const whyRequestId = numberField(record, 'whyRequestId')
    const whyRound = numberField(record, 'whyRound')
    const afterCardOf = numberField(record, 'afterCardOf')
    return {
      kind: 'telegram_send',
      chatId,
      text,
      ...(replyToMessageId === null ? {} : { replyToMessageId }),
      ...(buttons === undefined ? {} : { buttons }),
      ...(cardRequestId === null ? {} : { cardRequestId }),
      ...(whyRequestId === null ? {} : { whyRequestId }),
      ...(whyRound === null ? {} : { whyRound }),
      ...(afterCardOf === null ? {} : { afterCardOf }),
    }
  }
  if (row.kind === 'telegram_edit') {
    const chatId = numberField(record, 'chatId')
    const messageId = numberField(record, 'messageId')
    const text = record.text
    const buttons = buttonsField(record)
    if (chatId === null || messageId === null || typeof text !== 'string' || buttons === null) return null
    return { kind: 'telegram_edit', chatId, messageId, text, ...(buttons === undefined ? {} : { buttons }) }
  }
  if (row.kind === 'refusal_log') {
    const line = parseRefusalLine(record)
    return line === null ? null : { kind: 'refusal_log', record: line }
  }
  return null
}

/**
 * The outbox (§7, §9, §4 S4-13, §12 W1, TC23). Decision transactions only enqueue; this sender
 * drains after each commit (the store), every second and at start-up (`start`). A failed send
 * stays pending and is tried again, except the permanent answers above. No route reads a result
 * from here: a route answers from the committed decision.
 */
export class Outbox {
  readonly #db: DatabaseSync
  #telegram: OutboxTelegram | undefined
  #appendLog: OutboxLogAppender | undefined
  #onSent: OutboxSentListener | undefined
  #sendTimeoutMs: number
  #clock: () => number
  #draining: Promise<OutboxDrainResult> | null = null

  constructor(db: DatabaseSync, options: OutboxOptions = {}) {
    this.#db = db
    createOutboxTable(db)
    this.#telegram = options.telegram
    this.#appendLog = options.appendLog
    this.#onSent = options.onSent
    this.#sendTimeoutMs = options.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS
    this.#clock = options.clock ?? (() => Date.now())
  }

  /** Intake wires the real port and the card listener after the store exists; tests install fakes. */
  configure(options: OutboxOptions): void {
    if (options.telegram !== undefined) this.#telegram = options.telegram
    if (options.appendLog !== undefined) this.#appendLog = options.appendLog
    if (options.onSent !== undefined) this.#onSent = options.onSent
    if (options.sendTimeoutMs !== undefined) this.#sendTimeoutMs = options.sendTimeoutMs
    if (options.clock !== undefined) this.#clock = options.clock
  }

  /** Called inside the decision transaction. The row commits or rolls back with the decision. */
  enqueue(item: OutboxEnqueue, now: Date): number {
    const at = now.toISOString()
    const { lastInsertRowid } = this.#db
      .prepare('INSERT INTO outbox (kind, payload, status, attempts, due_at, created_at) VALUES (?, ?, ?, 0, ?, ?)')
      .run(item.kind, JSON.stringify(payloadOf(item)), 'pending', at, at)
    return Number(lastInsertRowid)
  }

  enqueueMany(items: readonly OutboxEnqueue[], now: Date): number[] {
    return items.map((item) => this.enqueue(item, now))
  }

  /** Read back the row for tests and the report; never used to answer a route. */
  status(id: number): OutboxStatus | null {
    const row = this.#db.prepare('SELECT status FROM outbox WHERE id = ?').get(id) as { status: string } | undefined
    if (row === undefined) return null
    return row.status as OutboxStatus
  }

  attempts(id: number): number | null {
    const row = this.#db.prepare('SELECT attempts FROM outbox WHERE id = ?').get(id) as { attempts: number } | undefined
    return row === undefined ? null : Number(row.attempts)
  }

  lastError(id: number): string | null {
    const row = this.#db.prepare('SELECT last_error FROM outbox WHERE id = ?').get(id) as { last_error: string | null } | undefined
    return row === undefined ? null : row.last_error
  }

  pending(now: Date = new Date(this.#clock())): number {
    const row = this.#db.prepare("SELECT count(*) AS n FROM outbox WHERE status = 'pending' AND due_at <= ?").get(now.toISOString()) as
      | { n: number }
      | undefined
    return Number(row?.n ?? 0)
  }

  /**
   * One pass. The local log is written synchronously, so a caller right after a commit sees its
   * line. Telegram rows are sent on a chained pass: a caller that arrives while a pass is running
   * waits for it and then runs its own, so a row committed during a send is not skipped and no two
   * passes send the same row. `now` (default the clock) only picks which rows are due; every
   * done, failed and retry time is read from the clock.
   */
  drain(now: Date = new Date(this.#clock())): Promise<OutboxDrainResult> {
    // `now` only picks the due rows. A caller's `now` can lag the clock (intake passes the
    // Telegram message time), so every mark reads the clock instead: a 429 wait or a backoff wait
    // then counts from when the answer came, whatever `now` the caller passed.
    const at = (): Date => new Date(this.#clock())
    let refusals: OutboxDrainResult
    try {
      refusals = this.#drainRefusals(now, at)
    } catch (error) {
      log('error', 'outbox.drain_failed', { message: messageOf(error) })
      refusals = EMPTY_RESULT
    }
    if (this.#telegram === undefined) return Promise.resolve(refusals)

    let due = 0
    try {
      const row = this.#db
        .prepare(
          "SELECT count(*) AS n FROM outbox WHERE status = 'pending' AND due_at <= ? AND kind IN ('telegram_send', 'telegram_edit')",
        )
        .get(now.toISOString()) as { n: number } | undefined
      due = Number(row?.n ?? 0)
    } catch (error) {
      log('error', 'outbox.select_failed', { message: messageOf(error) })
      return Promise.resolve(refusals)
    }
    if (due === 0) return Promise.resolve(refusals)

    const previous = this.#draining ?? Promise.resolve<OutboxDrainResult>(EMPTY_RESULT)
    const run = previous
      .then(() => this.#drainTelegram(now, at))
      .catch((error: unknown) => {
        log('error', 'outbox.drain_failed', { message: messageOf(error) })
        return EMPTY_RESULT
      })
    let tracked: Promise<OutboxDrainResult>
    tracked = run.finally(() => {
      if (this.#draining === tracked) this.#draining = null
    })
    this.#draining = tracked
    return tracked.then((sent) => addResults(refusals, sent))
  }

  /** Start-up drain plus a one-second loop (TC23). Returns the stop function. */
  start({ intervalMs = 1_000 }: { intervalMs?: number } = {}): () => void {
    const timer = setInterval(() => {
      void this.drain()
    }, intervalMs)
    timer.unref()
    void this.drain()
    let stopped = false
    return () => {
      if (stopped) return
      stopped = true
      clearInterval(timer)
    }
  }

  #drainRefusals(now: Date, at: () => Date): OutboxDrainResult {
    const result: OutboxDrainResult = { ...EMPTY_RESULT }
    if (this.#appendLog === undefined) return result
    let rows: OutboxRow[]
    try {
      rows = this.#db
        .prepare("SELECT * FROM outbox WHERE status = 'pending' AND due_at <= ? AND kind = 'refusal_log' ORDER BY id")
        .all(now.toISOString()) as OutboxRow[]
    } catch (error) {
      log('error', 'outbox.select_failed', { message: messageOf(error) })
      return result
    }
    for (const row of rows) {
      const item = parsePayload(row)
      if (item === null || item.kind !== 'refusal_log') {
        this.#markFailed(row.id, at(), 'unreadable outbox payload')
        result.failed += 1
        continue
      }
      try {
        this.#appendLog(item.record)
      } catch (error) {
        this.#markRetry(row.id, new Date(at().getTime() + 1_000), messageOf(error))
        result.retried += 1
        log('warn', 'outbox.retry', { id: row.id, kind: row.kind, reason: messageOf(error) })
        continue
      }
      this.#markDone(row.id, at())
      result.done += 1
    }
    return result
  }

  async #drainTelegram(now: Date, at: () => Date): Promise<OutboxDrainResult> {
    const result: OutboxDrainResult = { ...EMPTY_RESULT }
    const telegram = this.#telegram
    if (telegram === undefined) return result
    let rows: OutboxRow[]
    try {
      rows = this.#db
        .prepare(
          "SELECT * FROM outbox WHERE status = 'pending' AND due_at <= ? AND kind IN ('telegram_send', 'telegram_edit') ORDER BY id",
        )
        .all(now.toISOString()) as OutboxRow[]
    } catch (error) {
      log('error', 'outbox.select_failed', { message: messageOf(error) })
      return result
    }

    for (const row of rows) {
      const parsed = parsePayload(row)
      if (parsed === null || parsed.kind === 'refusal_log') {
        this.#markFailed(row.id, at(), 'unreadable outbox payload')
        result.failed += 1
        continue
      }
      let item: OutboxTelegramSend | Extract<OutboxEnqueue, { kind: 'telegram_edit' }> = parsed
      if (item.kind === 'telegram_send' && item.afterCardOf !== undefined) {
        const target = this.#cardReplyTarget(item.afterCardOf)
        if (target === 'wait') {
          // The card is still pending: no try is used, and the row stays due for the next pass.
          result.skipped += 1
          continue
        }
        const { replyToMessageId: _unthreaded, ...plain } = item
        item = target === 'plain' ? plain : { ...plain, replyToMessageId: target.messageId }
      }
      let sent: { messageId: number; date?: number } | null = null
      try {
        if (item.kind === 'telegram_send') {
          sent = await withTimeout(
            telegram.sendMessage({
              chatId: item.chatId,
              text: item.text,
              ...(item.replyToMessageId === undefined ? {} : { replyToMessageId: item.replyToMessageId }),
              ...(item.buttons === undefined ? {} : { buttons: item.buttons }),
            }),
            this.#sendTimeoutMs,
          )
        } else {
          await withTimeout(
            telegram.editMessageText({
              chatId: item.chatId,
              messageId: item.messageId,
              text: item.text,
              ...(item.buttons === undefined ? {} : { buttons: item.buttons }),
            }),
            this.#sendTimeoutMs,
          )
        }
      } catch (error) {
        const failedAt = at()
        const failure = classifyTelegramFailure(error)
        if (failure.action === 'done') {
          this.#markDone(row.id, failedAt)
          result.done += 1
          continue
        }
        if (failure.action === 'failed') {
          this.#markFailed(row.id, failedAt, failure.reason)
          result.failed += 1
          log('error', 'outbox.failed', {
            id: row.id,
            kind: row.kind,
            status: failure.status ?? 'unknown',
            reason: failure.reason,
          })
          continue
        }
        // Only an unknown result uses one of the 10 tries; a 429 only waits for `retry_after`.
        const nextAttempt = failure.backoff ? row.attempts + 1 : row.attempts
        if (failure.backoff && nextAttempt >= MAX_TRIES) {
          this.#markFailed(row.id, failedAt, failure.reason)
          result.failed += 1
          log('error', 'outbox.failed', {
            id: row.id,
            kind: row.kind,
            attempts: nextAttempt,
            status: failure.status ?? 'unknown',
            reason: failure.reason,
          })
          continue
        }
        const delayMs = failure.backoff ? backoffDelayMs(nextAttempt) : (failure.retryAfterMs ?? 0)
        this.#markRetry(row.id, new Date(failedAt.getTime() + delayMs), failure.reason, failure.backoff)
        result.retried += 1
        log('warn', 'outbox.retry', {
          id: row.id,
          kind: row.kind,
          status: failure.status ?? 'unknown',
          reason: failure.reason,
        })
        continue
      }
      this.#markDone(row.id, at(), sent?.messageId ?? null)
      result.done += 1
      if (item.kind === 'telegram_send' && sent !== null) this.#notifySent(row.id, item, sent)
    }
    return result
  }

  /** The message is out and marked done; a listener error must not send it again. */
  #notifySent(id: number, item: OutboxTelegramSend, sent: { messageId: number; date?: number }): void {
    if (this.#onSent === undefined) return
    try {
      this.#onSent(item, sent)
    } catch (error) {
      log('error', 'outbox.on_sent_failed', { id, message: messageOf(error) })
    }
  }

  #markDone(id: number, now: Date, sentMessageId: number | null = null): void {
    this.#db
      .prepare("UPDATE outbox SET status = 'done', done_at = ?, last_error = NULL, sent_message_id = ? WHERE id = ?")
      .run(now.toISOString(), sentMessageId, id)
  }

  /**
   * §10: did a "Why?" post of this request's Why round have a send with an unknown result? Then a
   * copy of it may be in the chat with an id nobody knows. Read only. `attempts` counts only the
   * tries with an unknown result, plus one for the final failure of a failed row (see `#markFailed`
   * and `#markRetry`), so a failed row needs two.
   */
  whyPostHadUnknownResult({ requestId, round }: { requestId: number; round: number }): boolean {
    const row = this.#db
      .prepare(
        `SELECT 1 FROM outbox WHERE kind = 'telegram_send'
           AND json_extract(payload, '$.whyRequestId') = ? AND json_extract(payload, '$.whyRound') = ?
           AND attempts >= CASE status WHEN 'failed' THEN 2 ELSE 1 END
         LIMIT 1`,
      )
      .get(requestId, round)
    return row !== undefined
  }

  /**
   * Where a reply that waits for its card goes (§4 S4-13): wait while any card row for the request
   * is pending; else reply to the latest card row that was sent; else (every card send failed for
   * good, or no card) send it plain. Read when the row is sent, so a card sent earlier in this
   * pass counts.
   */
  #cardReplyTarget(requestId: number): 'wait' | 'plain' | { messageId: number } {
    const cards = this.#db
      .prepare(
        "SELECT status, sent_message_id FROM outbox WHERE kind = 'telegram_send' AND json_extract(payload, '$.cardRequestId') = ? ORDER BY id DESC",
      )
      .all(requestId) as { status: string; sent_message_id: number | null }[]
    if (cards.some((card) => card.status === 'pending')) return 'wait'
    const sent = cards.find((card) => card.status === 'done' && card.sent_message_id !== null)
    return sent === undefined ? 'plain' : { messageId: Number(sent.sent_message_id) }
  }

  #markFailed(id: number, now: Date, reason: string): void {
    this.#db
      .prepare("UPDATE outbox SET status = 'failed', failed_at = ?, attempts = attempts + 1, last_error = ? WHERE id = ?")
      .run(now.toISOString(), reason, id)
  }

  /** `countsAsTry` is false for a 429: `attempts` counts only the tries that the limit covers. */
  #markRetry(id: number, dueAt: Date, reason: string, countsAsTry = true): void {
    this.#db
      .prepare('UPDATE outbox SET attempts = attempts + ?, due_at = ?, last_error = ? WHERE id = ?')
      .run(countsAsTry ? 1 : 0, dueAt.toISOString(), reason, id)
  }
}
