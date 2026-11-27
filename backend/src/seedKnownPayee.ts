import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Currency } from './contract.ts'
import { canonicalPayee, termsHash } from './terms.ts'

export const SEED_REQUESTER = 'seed-test-data'
export const SEED_TEST_LABEL = '[test data] No real payments.'

export type SeedKnownPayeeInput = {
  chatId: number
  payee: string
  amountMinor: number
  currency: Currency
  /** The id the next real request should get, so seeded history sits before it (#12 by default). */
  nextRequestId?: number
  now?: Date
}

export type SeedKnownPayeeResult = {
  requestId: number
  created: boolean
  requestKey: string
  labelled: string
}

/** The highest free id below `nextRequestId`, so the seed never takes the id the demo scene expects. */
function freeIdBefore(db: DatabaseSync, nextRequestId: number): number | null {
  const exists = db.prepare('SELECT 1 FROM requests WHERE id = ?')
  for (let id = nextRequestId - 1; id >= 1; id -= 1) {
    if (exists.get(id) === undefined) return id
  }
  return null
}

/**
 * Adds one clearly labelled consumed request to `payee` in `chatId`, so a later request to the same
 * payee shows `KNOWN PAYEE`. Safe to run twice per group: the request key includes `chatId`, so each
 * group is idempotent while distinct groups (or a migrated chat id) seed independently.
 */
export function seedKnownPayee(db: DatabaseSync, input: SeedKnownPayeeInput): SeedKnownPayeeResult {
  const nextRequestId = input.nextRequestId ?? 12
  const at = (input.now ?? new Date()).toISOString()
  const { chatId, payee, amountMinor, currency } = input
  const requestKey = `seed-test-data:known-payee:${chatId}:${canonicalPayee(payee)}:${currency}:${amountMinor}`

  const existing = db.prepare('SELECT id FROM requests WHERE request_key = ?').get(requestKey) as { id: number } | undefined
  if (existing) {
    return { requestId: existing.id, created: false, requestKey, labelled: SEED_TEST_LABEL }
  }

  const reason = `${SEED_TEST_LABEL} Seeded history for a known payee.`
  const hash = termsHash({ amountMinor, currency, payee, reason })
  const grantId = createHash('sha256').update(`seed-grant:${requestKey}`).digest('hex').slice(0, 32)
  const id = freeIdBefore(db, nextRequestId)

  db.exec('BEGIN')
  try {
    const { lastInsertRowid } =
      id === null
        ? db
            .prepare(
              `INSERT INTO requests (requester, requester_kind, amount_minor, currency, payee, reason, terms_hash, state, chat_id, request_key, created_at)
               VALUES (?, 'human', ?, ?, ?, ?, ?, 'consumed', ?, ?, ?)`,
            )
            .run(SEED_REQUESTER, amountMinor, currency, payee, reason, hash, chatId, requestKey, at)
        : db
            .prepare(
              `INSERT INTO requests (id, requester, requester_kind, amount_minor, currency, payee, reason, terms_hash, state, chat_id, request_key, created_at)
               VALUES (?, ?, 'human', ?, ?, ?, ?, ?, 'consumed', ?, ?, ?)`,
            )
            .run(id, SEED_REQUESTER, amountMinor, currency, payee, reason, hash, chatId, requestKey, at)
    const requestId = Number(lastInsertRowid)
    db.prepare(
      `INSERT INTO request_versions (request_id, version, amount_minor, currency, payee, reason, terms_hash, at, "by")
       VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(requestId, amountMinor, currency, payee, reason, hash, at, SEED_REQUESTER)
    db.prepare(
      `INSERT INTO grants (grant_id, request_id, version, terms_hash, decided_by, decided_at, consumed_at, receipt_ref)
       VALUES (?, ?, 1, ?, ?, ?, ?, ?)`,
    ).run(grantId, requestId, hash, SEED_REQUESTER, at, at, SEED_REQUESTER)
    db.exec('COMMIT')
    return { requestId, created: true, requestKey, labelled: SEED_TEST_LABEL }
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}
