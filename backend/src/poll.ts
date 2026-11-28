import { log as writeLog } from './log.ts'
import { TelegramApiError } from './telegram.ts'

/** Wait after a plain poll error before the next poll. */
export const POLL_RETRY_MS = 5_000
/** Wait after a 409: another getUpdates or a webhook owns the bot, so poll again slowly. */
export const POLL_CONFLICT_BACKOFF_MS = 30_000
/** At most one `telegram.poll_conflict` line in this time. */
export const POLL_CONFLICT_LOG_MS = 60_000

/** Statuses that mean "stop and report", never retry: a bad token or a forbidden or missing bot. */
const FATAL = new Set([401, 403, 404])

const message = (error: unknown): string => (error instanceof Error ? error.message : 'unknown')

/** A wait that a stop ends at once, so a SIGTERM never waits out a back-off. */
export function stoppableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const done = (): void => {
      clearTimeout(wait)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const wait = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
  })
}

/**
 * The Telegram poll loop. A 409 means a second place polls the same bot (the Mac and the VPS at
 * once). It logs one `telegram.poll_conflict` line at most once a minute and backs off; it never
 * stops the backend and never polls in a tight loop. The loop ends when `signal` aborts, and an
 * abort during a wait ends the wait at once.
 */
export async function runPollLoop({
  pollOnce,
  signal,
  onFatal,
  now = Date.now,
  sleep = stoppableSleep,
  log = writeLog,
}: {
  /** One getUpdates call and the handling of its updates. */
  pollOnce: () => Promise<void>
  /** The backend's stop: aborted on SIGTERM, SIGINT or a fatal error. */
  signal: AbortSignal
  onFatal: () => void
  now?: () => number
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  log?: typeof writeLog
}): Promise<void> {
  let lastConflictLog: number | null = null
  while (!signal.aborted) {
    try {
      await pollOnce()
    } catch (error) {
      // A poll that the stop ended is not an error: no retry line, and the loop ends.
      if (signal.aborted) return
      if (error instanceof TelegramApiError && error.status === 409) {
        const at = now()
        if (lastConflictLog === null || at - lastConflictLog >= POLL_CONFLICT_LOG_MS) {
          log('error', 'telegram.poll_conflict', { status: error.status, message: error.message })
          lastConflictLog = at
        }
        await sleep(POLL_CONFLICT_BACKOFF_MS, signal)
        continue
      }
      if (error instanceof TelegramApiError && FATAL.has(error.status)) {
        log('error', 'telegram.fatal', { status: error.status, message: error.message })
        onFatal()
        return
      }
      log('warn', 'telegram.retry', { message: message(error) })
      await sleep(POLL_RETRY_MS, signal)
    }
  }
}
