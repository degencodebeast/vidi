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

/**
 * The Telegram poll loop. A 409 means a second place polls the same bot (the Mac and the VPS at
 * once). It logs one `telegram.poll_conflict` line at most once a minute and backs off; it never
 * stops the backend and never polls in a tight loop.
 */
export async function runPollLoop({
  pollOnce,
  isRunning,
  onFatal,
  now = Date.now,
  // Unref'd: after SIGTERM closes the server, a back-off wait does not hold the process open.
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref()),
  log = writeLog,
}: {
  /** One getUpdates call and the handling of its updates. */
  pollOnce: () => Promise<void>
  isRunning: () => boolean
  onFatal: () => void
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  log?: typeof writeLog
}): Promise<void> {
  let lastConflictLog: number | null = null
  while (isRunning()) {
    try {
      await pollOnce()
    } catch (error) {
      if (error instanceof TelegramApiError && error.status === 409) {
        const at = now()
        if (lastConflictLog === null || at - lastConflictLog >= POLL_CONFLICT_LOG_MS) {
          log('error', 'telegram.poll_conflict', { status: error.status, message: error.message })
          lastConflictLog = at
        }
        await sleep(POLL_CONFLICT_BACKOFF_MS)
        continue
      }
      if (error instanceof TelegramApiError && FATAL.has(error.status)) {
        log('error', 'telegram.fatal', { status: error.status, message: error.message })
        onFatal()
        return
      }
      log('warn', 'telegram.retry', { message: message(error) })
      await sleep(POLL_RETRY_MS)
    }
  }
}
