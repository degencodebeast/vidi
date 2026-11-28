import { arcCheckFromEnv } from './arcCheck.ts'
import { loadConfig, warnSpenderSecret } from './config.ts'
import { startHttp } from './http.ts'
import { createIntake, handleUpdates, logOutcome } from './intake.ts'
import { log } from './log.ts'
import { createPairing } from './pairing.ts'
import { DecisionStore } from './store.ts'
import { TelegramApiError, TelegramClient } from './telegram.ts'
import { createTransferChecks } from './transferNote.ts'

const config = loadConfig(process.env)
// §9 TC72: a missing or weak spender secret turns the note route off (503) and is logged once.
warnSpenderSecret(config)
const [approverUserId] = config.approverUserIds
if (approverUserId === undefined) throw new Error('missing setting TELEGRAM_APPROVER_USER_ID')
// One store, one writer (§12 W1): intake, pairing, the lens and the card all use the decision module.
const decisionStore = new DecisionStore(config.dbPath, {
  refusalsPath: process.env.AOH_REFUSALS_LOG?.trim() || 'refusals.log',
  // The lens share divides by the demo cap, the same cap the gate uses.
  capMinor: config.capMinor,
})
const pairing = createPairing({ store: decisionStore, approver: String(approverUserId) })
const telegram = new TelegramClient(config.botToken)
// The intake gives the outbox its Telegram port; the outbox drains now, after every commit and
// every second, so a reply that failed or never left before a crash is sent (TC23).
const intake = createIntake({ config, store: decisionStore, telegram, startedAt: new Date(), pairing })
const stopOutbox = decisionStore.outbox.start()
// §9 TC83: the read-only Arc Testnet check of a transfer note, with the note route and the card
// service only. A missing or bad GG_ARC_* setting keeps the TC72 "Not checked" line (one warning).
const transferCheck = config.spenderSecret === null || intake.cards === undefined ? undefined : arcCheckFromEnv(process.env)
// A note whose check did not end before the last stop is checked again now; with the check off
// since then, it gets the "Not checked" line.
const transferChecks =
  intake.cards === undefined
    ? undefined
    : createTransferChecks({ store: decisionStore, cards: intake.cards, check: transferCheck ?? (async () => 'not_checked'), now: () => new Date() })
transferChecks?.resume()
// The decision store serves the lens, decision, grant and consume routes.
const server = startHttp({
  store: decisionStore,
  pairing,
  approvers: config.approverUserIds.map(String),
  ...(intake.cards === undefined ? {} : { cards: intake.cards }),
  speech: { engine: config.speechEngine },
  // One silent speech call at start, so the first voice command is not a cold start (TC18).
  warmUp: true,
  port: config.port,
  // §9 TC72: the spender's transfer note runs only with a sound secret of its own (see the warning).
  ...(config.spenderSecret === null ? {} : { spender: { secret: config.spenderSecret } }),
  ...(transferCheck === undefined || transferChecks === undefined ? {} : { transferChecks }),
  // §6: the agent hook runs only when its shared secret is set; it posts cards like intake.
  ...(config.hookSecret === null
    ? {}
    : {
        hook: {
          secret: config.hookSecret,
          requesters: config.hookRequesters,
          capMinor: config.capMinor,
          chatId: () => intake.activeChatId(),
          ...(intake.cards === undefined ? {} : { cards: intake.cards }),
        },
      }),
})

let running = true
const stop = (): void => {
  running = false
  stopOutbox()
  server.close()
  decisionStore.close()
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)

/** Statuses that mean "stop and report", never retry: bad token, forbidden, or another getUpdates or webhook owns the bot. */
const FATAL = new Set([401, 403, 404, 409])

// S7-06: `offset` moves past an update only after its transaction commits, so an update whose
// handling throws is fetched again instead of being dropped.
const cursor: { offset: number | undefined } = { offset: undefined }
while (running) {
  try {
    const updates = await telegram.getUpdates({ offset: cursor.offset, timeoutSeconds: 25 })
    await handleUpdates({
      updates,
      intake,
      cursor,
      onOutcome: logOutcome,
    })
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
log('info', 'backend.stopped')
