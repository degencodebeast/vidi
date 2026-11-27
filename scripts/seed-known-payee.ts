import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { formatAmount } from '../backend/src/money.ts'
import { createSchema } from '../backend/src/schema.ts'
import { SEED_TEST_LABEL, seedKnownPayee } from '../backend/src/seedKnownPayee.ts'

const USAGE = 'usage: node scripts/seed-known-payee.ts [db-path] [group-chat-id]\n'

const dbPath = process.argv[2]?.trim() || process.env.AOH_DB_PATH?.trim() || 'data/approve-or-hold.sqlite'
const chatIdText = process.argv[3]?.trim() || process.env.TELEGRAM_GROUP_CHAT_ID?.trim()
if (!chatIdText || !/^-?\d+$/.test(chatIdText)) {
  process.stderr.write(USAGE)
  process.exit(2)
}

if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true })
const db = new DatabaseSync(dbPath)
createSchema(db)

const payee = 'Test Vendor A'
const amountMinor = 2_400_000_000
const result = seedKnownPayee(db, { chatId: Number(chatIdText), payee, amountMinor, currency: 'USDC', nextRequestId: 12 })
const row = db.prepare('SELECT amount_minor, currency FROM requests WHERE id = ?').get(result.requestId) as {
  amount_minor: number
  currency: 'USD' | 'USDC'
}
const amountDisplay = formatAmount({ minor: row.amount_minor, currency: row.currency })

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
db.close()
