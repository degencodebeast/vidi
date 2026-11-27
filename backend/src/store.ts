import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { isCurrency, type Currency } from './money.ts'
import { termsHash, type Terms } from './terms.ts'

export type RequestState = 'pending' | 'approved' | 'held' | 'consumed'

export type StoredRequest = Terms & {
  id: number
  chatId: number
  requesterId: number
  requesterName: string
  termsHash: string
  state: RequestState
  cardMessageId: number | null
  requestMessageId: number
  createdAt: string
}

const STATES: readonly RequestState[] = ['pending', 'approved', 'held', 'consumed']
const isState = (v: unknown): v is RequestState => typeof v === 'string' && (STATES as readonly string[]).includes(v)

function toRequest(row: Record<string, unknown>): StoredRequest {
  const { currency, state } = row
  if (typeof currency !== 'string' || !isCurrency(currency) || !isState(state)) {
    throw new Error(`corrupt request row ${String(row.id)}`)
  }
  return {
    id: Number(row.id),
    chatId: Number(row.chat_id),
    requesterId: Number(row.requester_id),
    requesterName: String(row.requester_name),
    amountMinor: Number(row.amount_minor),
    currency: currency satisfies Currency,
    payee: String(row.payee),
    reason: String(row.reason),
    termsHash: String(row.terms_hash),
    state,
    cardMessageId: row.card_message_id === null ? null : Number(row.card_message_id),
    requestMessageId: Number(row.request_message_id),
    createdAt: String(row.created_at),
  }
}

export class Store {
  readonly #db: DatabaseSync

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    this.#db = new DatabaseSync(path)
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id INTEGER NOT NULL,
        requester_id INTEGER NOT NULL,
        requester_name TEXT NOT NULL,
        amount_minor INTEGER NOT NULL,
        currency TEXT NOT NULL,
        payee TEXT NOT NULL,
        reason TEXT NOT NULL,
        terms_hash TEXT NOT NULL,
        state TEXT NOT NULL,
        card_message_id INTEGER,
        request_message_id INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS processed_updates (
        update_id INTEGER PRIMARY KEY
      );
      CREATE TABLE IF NOT EXISTS request_versions (
        request_id INTEGER NOT NULL REFERENCES requests(id),
        version INTEGER NOT NULL,
        amount_minor INTEGER NOT NULL,
        currency TEXT NOT NULL,
        payee TEXT NOT NULL,
        reason TEXT NOT NULL,
        terms_hash TEXT NOT NULL,
        at TEXT NOT NULL,
        by_user_id INTEGER NOT NULL,
        PRIMARY KEY (request_id, version)
      );
    `)
  }

  createPending(input: { chatId: number; requesterId: number; requesterName: string; requestMessageId: number; terms: Terms; now: Date }): StoredRequest {
    const hash = termsHash(input.terms)
    const at = input.now.toISOString()
    const { amountMinor, currency, payee, reason } = input.terms
    this.#db.exec('BEGIN')
    try {
      const { lastInsertRowid } = this.#db
        .prepare(`INSERT INTO requests (chat_id, requester_id, requester_name, amount_minor, currency, payee, reason, terms_hash, state, request_message_id, created_at)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`)
        .run(input.chatId, input.requesterId, input.requesterName, amountMinor, currency, payee, reason, hash, input.requestMessageId, at)
      this.#db
        .prepare('INSERT INTO request_versions (request_id, version, amount_minor, currency, payee, reason, terms_hash, at, by_user_id) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?)')
        .run(lastInsertRowid, amountMinor, currency, payee, reason, hash, at, input.requesterId)
      this.#db.exec('COMMIT')
      return this.get(Number(lastInsertRowid))
    } catch (error) {
      this.#db.exec('ROLLBACK')
      throw error
    }
  }

  /** Records a Telegram update_id once. Returns false when it was already seen, so a retry is dropped. */
  claimUpdate(updateId: number): boolean {
    const { changes } = this.#db.prepare('INSERT OR IGNORE INTO processed_updates (update_id) VALUES (?)').run(updateId)
    return Number(changes) > 0
  }

  setCardMessageId({ id, cardMessageId }: { id: number; cardMessageId: number }): void {
    this.#db.prepare('UPDATE requests SET card_message_id = ? WHERE id = ?').run(cardMessageId, id)
  }

  get(id: number): StoredRequest {
    const row = this.#db.prepare('SELECT * FROM requests WHERE id = ?').get(id)
    if (!row) throw new Error(`no request ${id}`)
    return toRequest(row)
  }

  pending(): StoredRequest[] {
    return this.#db.prepare("SELECT * FROM requests WHERE state = 'pending' ORDER BY id").all().map(toRequest)
  }

  close(): void {
    this.#db.close()
  }
}
