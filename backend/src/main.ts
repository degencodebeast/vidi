import { loadConfig } from './config.ts'
import { startHttp } from './http.ts'
import { createIntake } from './intake.ts'
import { log } from './log.ts'
import { createPairing } from './pairing.ts'
import { DecisionStore, Store } from './store.ts'
import { TelegramApiError, TelegramClient } from './telegram.ts'

const config = loadConfig(process.env)
const [approverUserId] = config.approverUserIds
if (approverUserId === undefined) throw new Error('missing setting TELEGRAM_APPROVER_USER_ID')
const store = new Store(config.dbPath)
// The decision store is the writer for pairing, the lens routes and every refusal line. The legacy
// `Store` above stays only for the Telegram intake until the intake moves onto the decision store.
const decisionStore = new DecisionStore(config.dbPath, {
  refusalsPath: process.env.AOH_REFUSALS_LOG?.trim() || 'refusals.log',
})
const pairing = createPairing({ store: decisionStore, approver: String(approverUserId) })
const telegram = new TelegramClient(config.botToken)
const intake = createIntake({ config, store, telegram, startedAt: new Date(), pairing })
const server = startHttp({
  store: decisionStore,
  pairing,
  approvers: config.approverUserIds.map(String),
  port: config.port,
})

let running = true
const stop = (): void => {
  running = false
  server.close()
  decisionStore.close()
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)

/** Statuses that mean "stop and report", never retry: bad token, forbidden, or another getUpdates or webhook owns the bot. */
const FATAL = new Set([401, 403, 404, 409])

let offset: number | undefined
while (running) {
  try {
    const updates = await telegram.getUpdates({ offset, timeoutSeconds: 25 })
    for (const update of updates) {
      offset = update.update_id + 1
      const outcome = await intake.handle(update)
      if (outcome.kind !== 'ignored') log('info', 'intake.outcome', { update_id: update.update_id, kind: outcome.kind })
    }
  } catch (error) {
    if (error instanceof TelegramApiError && FATAL.has(error.status)) {
      log('error', 'telegram.fatal', { status: error.status, message: error.message })
      stop()
      break
    }
    log('warn', 'telegram.retry', { message: error instanceof Error ? error.message : 'unknown' })
    await new Promise(resolve => setTimeout(resolve, 5_000))
  }
}
store.close()
log('info', 'backend.stopped')
