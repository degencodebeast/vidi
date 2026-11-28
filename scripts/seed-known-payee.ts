import { formatAmount } from '../backend/src/money.ts'
import { SEED_TEST_LABEL, parseSeedArgs, seedKnownPayee } from '../backend/src/seedKnownPayee.ts'
import { DecisionStore } from '../backend/src/store.ts'

const USAGE = 'usage: node scripts/seed-known-payee.ts [db-path] [group-chat-id] [--payee NAME] [--amount USDC]\n'

const args = parseSeedArgs(process.argv.slice(2))
if (args === null) {
  process.stderr.write(USAGE)
  process.exit(2)
}
const dbPath = args.dbPath || process.env.AOH_DB_PATH?.trim() || 'data/approve-or-hold.sqlite'
const chatIdText = args.chatIdText || process.env.TELEGRAM_GROUP_CHAT_ID?.trim()
if (!chatIdText || !/^-?\d+$/.test(chatIdText)) {
  process.stderr.write(USAGE)
  process.exit(2)
}

const store = new DecisionStore(dbPath)

const { payee, amountMinor } = args
const result = seedKnownPayee(store, { chatId: Number(chatIdText), payee, amountMinor, currency: 'USDC', nextRequestId: 12 })
const row = store.get(result.requestId)
if (row === null) throw new Error('the seeded request is missing')
const amountDisplay = formatAmount({ minor: row.amountMinor, currency: row.currency })

process.stdout.write(
  `${JSON.stringify({
    ...result,
    test_data: true,
    label: SEED_TEST_LABEL,
    payee,
    amount_display: amountDisplay,
    next_request_id: 12,
  })}\n`,
)
store.close()
