import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  CURRENCY_CAPS_MINOR,
  NOTE_REFUSAL_SOURCE,
  REFUSAL_SOURCES,
  type ApproveAttempt,
  type GrantRecord,
  type HoldSource,
  type LensEvent,
  type LensHeard,
  type RefusalCode,
  type RefusalRecord,
  type RefusalSource,
  type RequesterKind,
  type RequestVersion,
} from './contract.ts'
import {
  emptyGate,
  reduce,
  type DecisionEvent,
  type DecisionSource,
  type Gate,
  type Outcome,
  type OutcomeState,
  type RequestState as DecisionRequestState,
} from './decision.ts'
import { clock } from './copy.ts'
import { formatAmount, isCurrency, type Currency } from './money.ts'
import { Outbox, type OutboxEnqueue, type OutboxOptions } from './outbox.ts'
import { RefusalLog, refusalRecord, type RefusalLogInput } from './refusals.ts'
import { createSchema, refusalsTableSql } from './schema.ts'
import { termsHash, type Terms } from './terms.ts'

// ---------------------------------------------------------------------------------------------
// Decision store
//
// The decision module's only writer (§12 W1). Every command loads the pure `Gate` from SQLite,
// runs the reducer once, and writes the returned gate back in one transaction. Intake, the lens
// API, voice, the Telegram adapter and the grant gate call these methods; none of them writes
// request, version, attempt, grant or refusal rows itself.
// ---------------------------------------------------------------------------------------------

const APPROVE_WINDOW_MS = 2_000

const DECISION_STATES: readonly DecisionRequestState[] = [
  'pending',
  'approving',
  'approved',
  'held',
  'consumed',
  'refused',
]

function toDecisionState(value: string): DecisionRequestState {
  if (!(DECISION_STATES as readonly string[]).includes(value)) throw new Error(`corrupt request state ${value}`)
  return value as DecisionRequestState
}

function toRequesterKind(value: string): RequesterKind {
  if (value !== 'human' && value !== 'agent') throw new Error(`corrupt requester kind ${value}`)
  return value
}

function toCurrency(value: string): Currency {
  if (!isCurrency(value)) throw new Error(`corrupt currency ${value}`)
  return value
}

/**
 * §8 and §10 R6: the name a human reads on a request. An agent shows its name. A human shows the
 * stored name as typed, except a missing, blank or all-digit name (a Telegram user id), which shows
 * "someone".
 */
export function requesterDisplayName(row: {
  requester: string
  requester_name: string | null
  requester_kind: string
}): string {
  const name = row.requester_name?.trim() ?? ''
  if (row.requester_kind === 'agent') return name === '' ? row.requester : row.requester_name ?? row.requester
  if (name === '' || /^\d+$/.test(name)) return 'someone'
  return row.requester_name ?? 'someone'
}

type RequestRow = {
  id: number
  requester: string
  requester_name: string | null
  requester_kind: string
  amount_minor: number
  currency: string
  payee: string
  reason: string
  terms_hash: string
  state: string
  chat_id: number
  card_message_id: number | null
  request_message_id: number | null
  request_key: string | null
  approve_attempt_id: string | null
  why_asked: number
  teammate_reply: string | null
  why_round: number
  held_by: string | null
  held_at: string | null
  last_decision_state: string | null
  created_at: string
}

type GrantRow = {
  grant_id: string
  request_id: number
  version: number
  terms_hash: string
  decided_by: string
  decided_at: string
  consumed_at: string | null
  receipt_ref: string | null
  revoked_at: string | null
  voided_at: string | null
}

type AttemptRow = {
  approve_attempt_id: string
  request_id: number
  version: number
  terms_hash: string
  actor: string
  started_at: string
  ends_at: string
  ended_at: string | null
}

type RefusalRow = {
  at: string
  code: string
  http_status: number
  request_id: number | null
  actor: string
  source: string
}

/** §9 TC83: a transfer note whose chain check has not ended, with its grant's approved terms. */
export type PendingTransferNote = {
  grantId: string
  requestId: number
  txHash: string
  amountMinor: number
  currency: Currency
  /** The grant's consume time (TC83b): a transfer in a block well before it is no match. */
  consumedAt: Date
}

export type DecisionStoreOptions = {
  /** `refusals.log` (§9). Without it the refusal rows stay in SQLite only. */
  refusalsPath?: string | null
  /** The outbox sender's ports (TC23). Intake wires the real Telegram client; this sets the log path. */
  outbox?: OutboxOptions
  /** The per-request caps in force (config), so the lens share divides by the same cap the gate uses. Default: the frozen caps. */
  capMinor?: Record<Currency, number>
}

export type DecisionResult = Outcome & { requestId: number }

/** One Telegram update: its claim, its command and its replies commit together (§7 S7-06, TC23). */
export type UpdateBatch = {
  updateId: number
  now: Date
  /** Replies and card edits queued before the work runs; the work can enqueue more. */
  outbox?: readonly OutboxEnqueue[]
}

export type CreateRequestInput = {
  chatId: number
  requester: string
  /** Telegram display name, read from the account (§10). Falls back to `requester` when absent. */
  requesterName?: string
  requesterKind: RequesterKind
  requestMessageId?: number | null
  requestKey?: string | null
  /** Fixes the new request's id. Only the seed uses it, to place test history before the next live id. */
  requestId?: number
  /** Required for a valid create; not stored for an intake refusal. */
  terms: Terms | null
  now: Date
  valid: boolean
  refusal?: 'OVER_CAP' | 'BAD_FORMAT' | 'NOT_REQUESTER'
  actor: string
  source: RefusalSource
}

export type ApproveInput = {
  requestId: number
  attemptId: string
  termsHash: string
  version?: number
  paired: boolean
  approver: boolean
  actor: string
  source: RefusalSource
  now: Date
}

export type CancelInput = {
  requestId: number
  termsHash: string
  version?: number
  paired: boolean
  approver: boolean
  actor: string
  source: RefusalSource
  now: Date
}

export type HoldInput = {
  requestId: number
  termsHash?: string
  version?: number
  approver: boolean
  actor: string
  /** The approver's Telegram display name, stored with the hold (§10). */
  actorName?: string
  source: RefusalSource
  now: Date
}

export type WhyInput = {
  requestId: number
  termsHash?: string
  version?: number
  approver: boolean
  source: RefusalSource
  actor: string
  now: Date
}

export type AmendInput = {
  requestId: number
  terms: Terms
  overCap: boolean
  originalRequester: boolean
  actor: string
  source: RefusalSource
  now: Date
}

export type TimerInput = {
  requestId: number
  attemptId: string
  grantId: string
  now: Date
}

export type ConsumeInput = {
  requestId: number
  grantId: string
  termsHash: string
  receiptRef: string
  now: Date
  actor: string
  source: RefusalSource
}

/** A decision from the paired lens (§8). The route checked the token; `approver` is the allowlist check. */
export type LensDecisionInput = {
  requestId: number
  action: 'approve' | 'hold' | 'why' | 'cancel'
  termsHash: string
  approver: boolean
  /** The paired device's approver id, for refusal rows. */
  actor: string
  /** The approver's display name for the grant's `decided_by` and the hold's `held_by` (§10). */
  actorName?: string
  now: Date
  /** Ids for the approve; omitted, they are random. */
  attemptId?: string
  grantId?: string
  /** `voice` when the voice route applies a recognised command (§8); omitted, `lens`. */
  source?: 'lens' | 'voice'
}

/**
 * Work a lens decision queues in its own transaction after the decision, such as the card's
 * thread reply and edit. It must be synchronous and only enqueue; a throw rolls the decision back.
 */
export type LensDecisionFollowUp = (result: DecisionResult, enqueue: (item: OutboxEnqueue) => number) => void

/** §12 TC77: the refused spends that post one fixed line in the card's thread. */
export type SpendRefusalCode = Extract<LensEvent, { kind: 'spend_refused' }>['code']

/**
 * Work a first refused spend of one grant and code queues in the refusal's own transaction: the
 * card-thread line (§12 TC77). It must be synchronous and only enqueue; a throw rolls the refusal back.
 */
export type SpendRefusalFollowUp = (
  refusal: { requestId: number; code: SpendRefusalCode },
  enqueue: (item: OutboxEnqueue) => number,
) => void

/**
 * §8: the lens alerts. They are not decision results: they never replace a live one, and the
 * pair_locked quiet time (TC75b) runs from the last decision result, never from an alert.
 */
function isLensAlert(kind: LensEvent['kind']): boolean {
  return kind === 'pair_locked' || kind === 'spend_refused'
}

function isSpendRefusalCode(code: RefusalCode | null): code is SpendRefusalCode {
  return code === 'ALREADY_CONSUMED' || code === 'VOIDED_AFTER_EDIT' || code === 'HELD_AFTER_APPROVAL'
}

/** §8 L9: the paired lens shows at most one pairing alert in this time. */
export const PAIR_ALERT_GAP_MS = 30_000

/** §8: `last_event` and `heard` show for 3 seconds. */
export const LENS_SIGNAL_MS = 3_000

/**
 * The one expiry rule for `last_event` and `heard` (TC29): a slot whose `expires_at` is at or
 * before now reads as null. The store's signal read and so the lens view and the long poll use it.
 */
export function signalLive(expiresAt: string, now: Date): boolean {
  return Date.parse(expiresAt) > now.getTime()
}

export type LensSignalsRead = {
  lastEvent: LensEvent | null
  heard: LensHeard | null
  /** The earliest `expires_at` of a slot still shown, so a long poll can answer when it clears. */
  nextExpiry: string | null
}

export type PairCodeRecord = {
  code: string
  approver: string
  expiresAt: string
  usedAt: string | null
  wrongAttempts: number
}

/** §8 (TC17): after this many wrong tries the current code stops working, even for the right code. */
export const PAIR_CODE_WRONG_LIMIT = 5

export type PairedDevice = {
  deviceToken: string
  approver: string
  /** The approver's Telegram display name from their own `/pair` message (§10), when known. */
  approverName?: string
  pairedAt: string
}

function toPairedDevice(row: { device_token: string; approver: string; approver_name: string | null; paired_at: string }): PairedDevice {
  return {
    deviceToken: row.device_token,
    approver: row.approver,
    ...(row.approver_name === null ? {} : { approverName: row.approver_name }),
    pairedAt: row.paired_at,
  }
}

export type PairDeviceResult =
  | { paired: true; device: PairedDevice }
  | { paired: false; code: 'BAD_PAIR_CODE' | 'PAIR_LOCKED' }

export type RequestSnapshot = {
  id: number
  requester: string
  /** Telegram display name (§10); the id is the fallback when no name was captured. */
  requesterName: string
  requesterKind: RequesterKind
  chatId: number
  amountMinor: number
  currency: Currency
  payee: string
  reason: string
  termsHash: string
  state: DecisionRequestState
  version: number
  cardMessageId: number | null
  requestMessageId: number | null
  requestKey: string | null
  whyAsked: boolean
  /**
   * Counts the Whys opened on this request: it goes up each time `why_asked` goes from false to
   * true, so a "Why?" post names the Why it belongs to (§10). 0 for a Why opened before this count.
   */
  whyRound: number
  teammateReply: string | null
  /** The approver's Telegram display name and the moment of the hold that put the card here (§10). */
  heldBy: string | null
  heldAt: string | null
  /**
   * TC33: the request was held and an amend made it `pending` again, with no decision since. Only
   * an amend moves a held request to `pending`, and the next approve or hold replaces the stored
   * last decision, so this is read from the record and needs no flag of its own.
   */
  askedAgainAfterHold: boolean
  approveAttemptId: string | null
  createdAt: string
}

type CommandContext = {
  now: Date
  actor: string
  source: RefusalSource
}

/**
 * The reducer names the channel that produced an action for its own bookkeeping; only lens,
 * voice and Telegram can hold, why or amend today. The refusal log keeps the exact source.
 */
function toDecisionSource(source: RefusalSource): DecisionSource & HoldSource {
  return source === 'lens' || source === 'voice' ? source : 'telegram'
}

/**
 * A consume the reducer answers from a final record carries no code, but §12 W4 still requires its
 * own refusal row and §9 line. Only the four codes §9 defines for consume are mapped; the other
 * consume answers (`refused`, `approving`, `held`, `unknown`, `bad_request`) have no refusal code,
 * so they stay state-only (TC21).
 */
function consumeRefusalCode(state: OutcomeState): RefusalCode | null {
  switch (state) {
    case 'already_consumed':
      return 'ALREADY_CONSUMED'
    case 'stale_terms':
      return 'STALE_TERMS'
    case 'voided_after_edit':
      return 'VOIDED_AFTER_EDIT'
    case 'held_after_approval':
      return 'HELD_AFTER_APPROVAL'
    default:
      return null
  }
}

function isFinalState(state: string): boolean {
  return state === 'consumed' || state === 'refused'
}

function toGateGrant(row: GrantRow): Gate['grants'][number] {
  return {
    grantId: row.grant_id,
    version: Number(row.version),
    termsHash: row.terms_hash,
    decidedBy: row.decided_by,
    decidedAt: row.decided_at,
    consumedAt: row.consumed_at,
    receiptRef: row.receipt_ref,
    revokedAt: row.revoked_at,
    voidedAt: row.voided_at,
  }
}

function toGrantRecord(row: GrantRow): GrantRecord {
  return {
    grant_id: row.grant_id,
    request_id: Number(row.request_id),
    version: Number(row.version),
    terms_hash: row.terms_hash,
    decided_by: row.decided_by,
    decided_at: row.decided_at,
    consumed_at: row.consumed_at,
    receipt_ref: row.receipt_ref,
    revoked_at: row.revoked_at,
    voided_at: row.voided_at,
  }
}

function toAttempt(row: AttemptRow): ApproveAttempt {
  return {
    approve_attempt_id: row.approve_attempt_id,
    request_id: Number(row.request_id),
    version: Number(row.version),
    terms_hash: row.terms_hash,
    started_at: row.started_at,
    ends_at: row.ends_at,
    ended_at: row.ended_at,
  }
}

/**
 * The outbox table's writes (§12 W1: store.ts is the one writer to the SQLite file). The sender
 * in outbox.ts decides when a row is sent and which status, time and wait it gets (TC23, TC27);
 * this only runs the SQL. `insert` runs inside the caller's transaction, so a row commits or rolls
 * back with the decision that queued it.
 */
export class OutboxRows {
  readonly #db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.#db = db
  }

  insert(kind: OutboxEnqueue['kind'], payload: string, now: Date): number {
    const at = now.toISOString()
    if (kind === 'telegram_edit') {
      // A card ends on its newest edit: an older edit of the same message that is not sent yet
      // (one waiting for a retry included) never goes out, so it cannot land after this one.
      this.#db
        .prepare(
          `UPDATE outbox SET status = 'done', done_at = ?, last_error = 'replaced by a newer edit'
           WHERE kind = 'telegram_edit' AND status = 'pending'
             AND json_extract(payload, '$.chatId') = json_extract(?, '$.chatId')
             AND json_extract(payload, '$.messageId') = json_extract(?, '$.messageId')`,
        )
        .run(at, payload, payload)
    }
    const { lastInsertRowid } = this.#db
      .prepare('INSERT INTO outbox (kind, payload, status, attempts, due_at, created_at) VALUES (?, ?, ?, 0, ?, ?)')
      .run(kind, payload, 'pending', at, at)
    return Number(lastInsertRowid)
  }

  markDone(id: number, now: Date, sentMessageId: number | null = null): void {
    this.#db
      .prepare("UPDATE outbox SET status = 'done', done_at = ?, last_error = NULL, sent_message_id = ? WHERE id = ?")
      .run(now.toISOString(), sentMessageId, id)
  }

  markFailed(id: number, now: Date, reason: string): void {
    this.#db
      .prepare("UPDATE outbox SET status = 'failed', failed_at = ?, attempts = attempts + 1, last_error = ? WHERE id = ?")
      .run(now.toISOString(), reason, id)
  }

  /** `countsAsTry` is false for a 429: `attempts` counts only the tries that the limit covers. */
  markRetry(id: number, dueAt: Date, reason: string, countsAsTry = true): void {
    this.#db
      .prepare('UPDATE outbox SET attempts = attempts + ?, due_at = ?, last_error = ? WHERE id = ?')
      .run(countsAsTry ? 1 : 0, dueAt.toISOString(), reason, id)
  }
}

export class DecisionStore {
  readonly #db: DatabaseSync
  readonly #refusals: RefusalLog
  readonly #outbox: Outbox
  /** The caps the lens share divides by; the gate itself reads `config.capMinor`. */
  readonly capMinor: Record<Currency, number>
  #depth = 0
  /** The outermost transaction's enqueue; nested calls reuse it (see `#transaction`). */
  #enqueue: ((item: OutboxEnqueue) => number) | null = null
  /**
   * The outermost transaction's `now`: when the backend writes. A lens slot expires 3 s after this,
   * not after a decision's own time, so a `/hold` (dated by Telegram, in whole seconds) handled
   * late still shows its result for the full 3 s (§8).
   */
  #writtenAt: Date | null = null

  constructor(path: string, options: DecisionStoreOptions = {}) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    this.capMinor = options.capMinor ?? CURRENCY_CAPS_MINOR
    this.#db = new DatabaseSync(path)
    createSchema(this.#db)
    this.#migrate()
    this.#refusals = new RefusalLog(options.refusalsPath ?? null)
    const outboxOptions: OutboxOptions = { ...options.outbox }
    if (outboxOptions.appendLog === undefined && options.refusalsPath != null) {
      outboxOptions.appendLog = (record) => this.#refusals.append(record)
    }
    this.#outbox = new Outbox(this.#db, outboxOptions)
  }

  /**
   * SQLite cannot change a CHECK in place. A `refusals` table made before a source was added (the
   * `note` source, TC74) is rebuilt once with the current list: every row is copied with its id,
   * and the old id counter is kept, so no id in the log is ever given to a new row. `#migrate` adds any missing column
   * first, so the copy names the same nine columns on both sides. One transaction.
   */
  #upgradeRefusalSources(): void {
    const row = this.#db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'refusals'").get() as { sql: string } | undefined
    if (row === undefined || REFUSAL_SOURCES.every((source) => row.sql.includes(`'${source}'`))) return
    const columns = 'id, at, code, http_status, request_id, actor, source, terms_hash, grant_id'
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      const kept = this.#db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'refusals'").get() as { seq: number } | undefined
      const sequence = kept === undefined ? null : Number(kept.seq)
      this.#db.exec('DROP TABLE IF EXISTS refusals_upgrade')
      this.#db.exec(refusalsTableSql('refusals_upgrade'))
      this.#db.exec(`INSERT INTO refusals_upgrade (${columns}) SELECT ${columns} FROM refusals`)
      this.#db.exec('DROP TABLE refusals')
      this.#db.exec('ALTER TABLE refusals_upgrade RENAME TO refusals')
      this.#db.exec('CREATE INDEX IF NOT EXISTS refusals_code ON refusals (code)')
      // The copy sets the counter to the highest kept id. Put the old counter back, so the id of a
      // deleted row (which the log may still name) is never given again.
      if (sequence !== null) {
        this.#db.prepare("UPDATE sqlite_sequence SET seq = max(seq, ?) WHERE name = 'refusals'").run(sequence)
        this.#db.prepare("INSERT INTO sqlite_sequence (name, seq) SELECT 'refusals', ? WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'refusals')").run(sequence)
      }
      this.#db.exec('COMMIT')
    } catch (error) {
      this.#db.exec('ROLLBACK')
      throw error
    }
  }

  /** Keep a database created by K04's schema usable: add the lens flags and the attempt actor in place. */
  #migrate(): void {
    const columns = new Set(
      (this.#db.prepare('PRAGMA table_info(requests)').all() as { name: string }[]).map((column) => column.name),
    )
    if (!columns.has('why_asked')) this.#db.exec('ALTER TABLE requests ADD COLUMN why_asked INTEGER NOT NULL DEFAULT 0')
    if (!columns.has('teammate_reply')) this.#db.exec('ALTER TABLE requests ADD COLUMN teammate_reply TEXT')
    if (!columns.has('why_round')) this.#db.exec('ALTER TABLE requests ADD COLUMN why_round INTEGER NOT NULL DEFAULT 0')
    if (!columns.has('last_decision_state')) this.#db.exec('ALTER TABLE requests ADD COLUMN last_decision_state TEXT')
    if (!columns.has('last_decision_at')) this.#db.exec('ALTER TABLE requests ADD COLUMN last_decision_at TEXT')
    // The card and the lens show the Telegram display name (§10), so keep it with the request.
    if (!columns.has('requester_name')) this.#db.exec('ALTER TABLE requests ADD COLUMN requester_name TEXT')
    // A held card keeps the holder's display name and the stored hold time on every refresh.
    if (!columns.has('held_by')) this.#db.exec('ALTER TABLE requests ADD COLUMN held_by TEXT')
    if (!columns.has('held_at')) this.#db.exec('ALTER TABLE requests ADD COLUMN held_at TEXT')
    const attemptColumns = new Set(
      (this.#db.prepare('PRAGMA table_info(approve_attempts)').all() as { name: string }[]).map((column) => column.name),
    )
    if (!attemptColumns.has('actor')) this.#db.exec("ALTER TABLE approve_attempts ADD COLUMN actor TEXT NOT NULL DEFAULT ''")
    const pairColumns = new Set(
      (this.#db.prepare('PRAGMA table_info(pair_codes)').all() as { name: string }[]).map((column) => column.name),
    )
    if (!pairColumns.has('wrong_attempts')) {
      this.#db.exec('ALTER TABLE pair_codes ADD COLUMN wrong_attempts INTEGER NOT NULL DEFAULT 0')
    }
    if (!pairColumns.has('approver_name')) this.#db.exec('ALTER TABLE pair_codes ADD COLUMN approver_name TEXT')
    const pairingColumns = new Set(
      (this.#db.prepare('PRAGMA table_info(pairing)').all() as { name: string }[]).map((column) => column.name),
    )
    if (!pairingColumns.has('approver_name')) this.#db.exec('ALTER TABLE pairing ADD COLUMN approver_name TEXT')
    // §8 L9: when the paired lens last showed the pairing alert, for the one-per-30-s limit.
    if (!pairingColumns.has('pair_alert_at')) this.#db.exec('ALTER TABLE pairing ADD COLUMN pair_alert_at TEXT')
    // §12 TC77: one row per (request, grant, code) of a refused spend, kept for good, so the
    // card thread gets one line per grant and code however often the spender retries.
    this.#db.exec(`CREATE TABLE IF NOT EXISTS spend_refusals (
      request_id INTEGER NOT NULL,
      grant_id TEXT NOT NULL,
      code TEXT NOT NULL,
      at TEXT NOT NULL,
      lens_at TEXT,
      PRIMARY KEY (request_id, grant_id, code)
    )`)
    // §8 short-lived lens slots. Each holds one JSON payload until its `expires_at` (TC29: read lazily).
    this.#db.exec(`CREATE TABLE IF NOT EXISTS lens_signals (
      slot TEXT PRIMARY KEY CHECK (slot IN ('last_event', 'heard')),
      payload TEXT NOT NULL,
      expires_at TEXT NOT NULL
    )`)
    // TC75b: when the last decision result was set, kept across an alert that replaced it, so the
    // pair_locked quiet time still runs from that decision. NULL: no decision result yet.
    const signalColumns = new Set(
      (this.#db.prepare('PRAGMA table_info(lens_signals)').all() as { name: string }[]).map((column) => column.name),
    )
    if (!signalColumns.has('decision_at')) this.#db.exec('ALTER TABLE lens_signals ADD COLUMN decision_at TEXT')
    const refusalColumns = new Set(
      (this.#db.prepare('PRAGMA table_info(refusals)').all() as { name: string }[]).map((column) => column.name),
    )
    if (!refusalColumns.has('terms_hash')) this.#db.exec('ALTER TABLE refusals ADD COLUMN terms_hash TEXT')
    if (!refusalColumns.has('grant_id')) this.#db.exec('ALTER TABLE refusals ADD COLUMN grant_id TEXT')
    // TC74: a table made before the `note` source is rebuilt once with the current source list.
    this.#upgradeRefusalSources()
    // §9 TC72: one spender note per consumed grant, kept for good; a tx hash names one grant only.
    this.#db.exec(`CREATE TABLE IF NOT EXISTS transfer_notes (
      grant_id TEXT PRIMARY KEY,
      request_id INTEGER NOT NULL,
      tx_hash TEXT NOT NULL UNIQUE,
      noted_at TEXT NOT NULL
    )`)
    // §9 TC83: the one thread line of a note is posted after the chain check; NULL means the check
    // has not ended. A note made before this column already has its line. The column and the
    // marks go in one transaction: a stop between them would leave an old note pending, and the
    // next start would post a second line for its grant.
    const noteColumns = new Set(
      (this.#db.prepare('PRAGMA table_info(transfer_notes)').all() as { name: string }[]).map((column) => column.name),
    )
    if (!noteColumns.has('line_at')) {
      this.#db.exec('BEGIN IMMEDIATE')
      try {
        this.#db.exec('ALTER TABLE transfer_notes ADD COLUMN line_at TEXT')
        this.#db.exec('UPDATE transfer_notes SET line_at = noted_at')
        this.#db.exec('COMMIT')
      } catch (error) {
        this.#db.exec('ROLLBACK')
        throw error
      }
    }
    // TC33: a `grant` line written before the grant_id column names its grant by hash only. Give it
    // the latest grant for that request and hash issued at or before the line, the grant the
    // answer was about, so the first poll after the upgrade does not log that grant again. Lines
    // written since always carry their grant; STALE_TERMS names no grant and stays NULL. Running it
    // on every open also finishes a backfill that an earlier open did not complete.
    this.#db.exec(`
      UPDATE refusals SET grant_id = (
        SELECT g.grant_id FROM grants g
        WHERE g.request_id = refusals.request_id
          AND g.terms_hash = refusals.terms_hash
          AND g.decided_at <= refusals.at
        ORDER BY g.decided_at DESC, g.rowid DESC
        LIMIT 1
      )
      WHERE source = 'grant'
        AND grant_id IS NULL
        AND code IN ('ALREADY_CONSUMED', 'VOIDED_AFTER_EDIT', 'HELD_AFTER_APPROVAL')
    `)
    // Every sent copy of a request card (§7 S7-05): a resent card has more than one message id,
    // and a reply to any copy holds that card. The latest row is the copy that card edits target.
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS card_messages (
        chat_id INTEGER NOT NULL,
        message_id INTEGER NOT NULL,
        request_id INTEGER NOT NULL REFERENCES requests(id),
        PRIMARY KEY (chat_id, message_id)
      );
      CREATE INDEX IF NOT EXISTS card_messages_request ON card_messages (request_id);
      INSERT OR IGNORE INTO card_messages (chat_id, message_id, request_id)
        SELECT chat_id, card_message_id, id FROM requests WHERE card_message_id IS NOT NULL ORDER BY id;
    `)
    // Every sent "Why?" message (§10 teammate_reply), with the Why round it belongs to and the
    // Telegram date of the send (Unix seconds; null when the answer had none). Only Telegram
    // dates are compared with a reply's date, never the server clock.
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS why_messages (
        chat_id INTEGER NOT NULL,
        message_id INTEGER NOT NULL,
        request_id INTEGER NOT NULL REFERENCES requests(id),
        why_round INTEGER NOT NULL,
        sent_date INTEGER,
        PRIMARY KEY (chat_id, message_id)
      );
      CREATE INDEX IF NOT EXISTS why_messages_request ON why_messages (request_id, why_round);
    `)
  }

  /**
   * Every decision, its refusal row and its outbox rows commit together (TC23). The sender drains
   * after the commit, so a file append or a Telegram send can never see a rollback, and a crash
   * after the commit leaves the work in the outbox for the next drain.
   *
   * The transaction is reentrant so `runUpdate` can wrap a command and its replies without a
   * nested BEGIN: only the outermost call commits and drains. A nested call enqueues with the
   * outermost `now`, so the drain after the commit is due for every row this transaction wrote,
   * even when an inner decision runs with a later `now` (§9).
   */
  #transaction<T>(now: Date, work: (enqueue: (item: OutboxEnqueue) => number) => T): T {
    if (this.#depth > 0 && this.#enqueue !== null) return work(this.#enqueue)
    const enqueue = (item: OutboxEnqueue): number => this.#outbox.enqueue(item, now)

    this.#db.exec('BEGIN IMMEDIATE')
    this.#depth = 1
    this.#enqueue = enqueue
    this.#writtenAt = now
    let result: T
    try {
      result = work(enqueue)
      this.#db.exec('COMMIT')
    } catch (error) {
      try {
        this.#db.exec('ROLLBACK')
      } catch {
        // A failed COMMIT may already have closed the transaction.
      }
      throw error
    } finally {
      this.#depth = 0
      this.#enqueue = null
      this.#writtenAt = null
    }
    void this.#outbox.drain(now)
    return result
  }

  #load(requestId: number): Gate {
    const row = this.#db.prepare('SELECT * FROM requests WHERE id = ?').get(requestId) as RequestRow | undefined
    if (row === undefined) return emptyGate()

    const versionRow = this.#db
      .prepare('SELECT COALESCE(MAX(version), 1) AS version FROM request_versions WHERE request_id = ?')
      .get(requestId) as { version: number } | undefined
    const grants = (this.#db.prepare('SELECT * FROM grants WHERE request_id = ? ORDER BY decided_at, rowid').all(requestId) as GrantRow[]).map(
      toGateGrant,
    )
    const attemptRow =
      row.approve_attempt_id === null
        ? undefined
        : (this.#db.prepare('SELECT * FROM approve_attempts WHERE approve_attempt_id = ?').get(row.approve_attempt_id) as
            | AttemptRow
            | undefined)

    return {
      exists: true,
      requestId: row.id,
      state: toDecisionState(row.state),
      version: Number(versionRow?.version ?? 1),
      termsHash: row.terms_hash,
      liveAttempt:
        attemptRow === undefined
          ? null
          : {
              attemptId: attemptRow.approve_attempt_id,
              version: Number(attemptRow.version),
              termsHash: attemptRow.terms_hash,
              actor: attemptRow.actor,
              startedAt: attemptRow.started_at,
            },
      grants,
      lastVoid: null,
      whyAsked: Number(row.why_asked) === 1,
    }
  }

  /** Writes only the difference between two gates, and never touches a gate the reducer left alone. */
  #persist(before: Gate, after: Gate, options: { now: Date; terms?: Terms; by?: string; heldBy?: string }): void {
    if (!before.exists || before === after) return
    const at = options.now.toISOString()
    const requestId = after.requestId

    this.#db
      .prepare('UPDATE requests SET state = ?, terms_hash = ?, why_asked = ?, approve_attempt_id = ? WHERE id = ?')
      .run(
        after.state,
        after.termsHash,
        after.whyAsked ? 1 : 0,
        after.liveAttempt?.attemptId ?? null,
        requestId,
      )
    // A held card quotes the holder's display name and the stored hold time, never the clock
    // of a later refresh. An amend away from held clears both so the next hold writes its own.
    if (after.state === 'held' && before.state !== 'held') {
      this.#db
        .prepare('UPDATE requests SET held_by = ?, held_at = ? WHERE id = ?')
        .run(options.heldBy ?? null, at, requestId)
    } else if (after.state !== 'held') {
      this.#db.prepare('UPDATE requests SET held_by = NULL, held_at = NULL WHERE id = ?').run(requestId)
    }
    if (!after.whyAsked) {
      this.#db.prepare('UPDATE requests SET teammate_reply = NULL WHERE id = ?').run(requestId)
    } else if (!before.whyAsked) {
      // A new Why round; a second Why in the same round keeps it, as it keeps the first reply.
      this.#db.prepare('UPDATE requests SET why_round = why_round + 1 WHERE id = ?').run(requestId)
    }

    // §8 `last_decision`: the newest approval, hold or spend. A hold from pending has no grant
    // row, so the store keeps the time and state here, in the same transaction as the decision.
    const decidedState =
      after.state !== before.state &&
      (after.state === 'approved' || after.state === 'held' || after.state === 'consumed')
        ? after.state
        : null
    if (decidedState !== null) {
      this.#db
        .prepare('UPDATE requests SET last_decision_state = ?, last_decision_at = ? WHERE id = ?')
        .run(decidedState, at, requestId)
    }

    if (options.terms !== undefined && after.version !== before.version) {
      const { amountMinor, currency, payee, reason } = options.terms
      this.#db
        .prepare('UPDATE requests SET amount_minor = ?, currency = ?, payee = ?, reason = ? WHERE id = ?')
        .run(amountMinor, currency, payee, reason, requestId)
      this.#db
        .prepare(
          `INSERT INTO request_versions (request_id, version, amount_minor, currency, payee, reason, terms_hash, at, "by")
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(requestId, after.version, amountMinor, currency, payee, reason, after.termsHash, at, options.by ?? 'requester')
    }

    const previousAttempt = before.liveAttempt
    const nextAttempt = after.liveAttempt
    if (previousAttempt !== null && previousAttempt.attemptId !== nextAttempt?.attemptId) {
      this.#db
        .prepare('UPDATE approve_attempts SET ended_at = ? WHERE approve_attempt_id = ?')
        .run(at, previousAttempt.attemptId)
    }
    if (nextAttempt !== null && nextAttempt.attemptId !== previousAttempt?.attemptId) {
      const endsAt = new Date(new Date(nextAttempt.startedAt).getTime() + APPROVE_WINDOW_MS).toISOString()
      this.#db
        .prepare(
          `INSERT INTO approve_attempts (approve_attempt_id, request_id, version, terms_hash, actor, started_at, ends_at, ended_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
        )
        .run(
          nextAttempt.attemptId,
          requestId,
          nextAttempt.version,
          nextAttempt.termsHash,
          nextAttempt.actor,
          nextAttempt.startedAt,
          endsAt,
        )
    }

    for (const grant of after.grants) {
      const previous = before.grants.find((row) => row.grantId === grant.grantId)
      if (previous === undefined) {
        this.#db
          .prepare(
            `INSERT INTO grants (grant_id, request_id, version, terms_hash, decided_by, decided_at, consumed_at, receipt_ref, revoked_at, voided_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            grant.grantId,
            requestId,
            grant.version,
            grant.termsHash,
            grant.decidedBy,
            grant.decidedAt,
            grant.consumedAt,
            grant.receiptRef,
            grant.revokedAt,
            grant.voidedAt,
          )
        continue
      }
      if (
        previous.consumedAt !== grant.consumedAt ||
        previous.receiptRef !== grant.receiptRef ||
        previous.revokedAt !== grant.revokedAt ||
        previous.voidedAt !== grant.voidedAt
      ) {
        this.#db
          .prepare(
            'UPDATE grants SET consumed_at = ?, receipt_ref = ?, revoked_at = ?, voided_at = ? WHERE grant_id = ?',
          )
          .run(grant.consumedAt, grant.receiptRef, grant.revokedAt, grant.voidedAt, grant.grantId)
      }
    }
  }

  #recordRefusal(
    input: RefusalLogInput,
    enqueue: (item: OutboxEnqueue) => number,
    key: { termsHash?: string; grantId?: string | null } = {},
  ): void {
    const record = refusalRecord(input)
    const { lastInsertRowid } = this.#db
      .prepare(
        'INSERT INTO refusals (at, code, http_status, request_id, actor, source, terms_hash, grant_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        record.at,
        record.code,
        record.http_status,
        record.request_id ?? null,
        record.actor,
        record.source,
        key.termsHash ?? null,
        key.grantId ?? null,
      )
    // §9: the line carries the row id and is written through the outbox in this transaction.
    enqueue({ kind: 'refusal_log', record: { id: Number(lastInsertRowid), ...record } })
  }

  /**
   * §5 TC21, key changed by TC33: `GET /grant` writes one line per (`request_id`, `grant_id`, code),
   * source `grant`, for an answer about a grant; `STALE_TERMS`, which names no grant, keeps
   * (`request_id`, `terms_hash`, code). A repeat poll with the same key writes nothing, so a
   * 20-second long poll loop cannot flood the log, while a second hold of a second grant on one
   * hash logs its own line. The line is written in the same transaction as its own row.
   */
  recordGrantRefusal({
    requestId,
    termsHash,
    grantId,
    code,
    at,
    actor,
    afterSpendRefusal,
  }: {
    requestId: number
    termsHash: string
    /** The grant the answer is about; `null` (STALE_TERMS) keys the line by the hash instead. */
    grantId: string | null
    code: 'ALREADY_CONSUMED' | 'STALE_TERMS' | 'VOIDED_AFTER_EDIT' | 'HELD_AFTER_APPROVAL'
    at: Date
    actor: string
    afterSpendRefusal?: SpendRefusalFollowUp
  }): void {
    this.#transaction(at, (enqueue) => {
      // §12 TC77: keyed apart from the log line, so a spend refused first by consume and then by a
      // poll (or the other way) still posts one thread line per grant and code.
      if (grantId !== null && isSpendRefusalCode(code)) {
        this.#noteSpendRefusal({ requestId, grantId, code, now: at }, enqueue, afterSpendRefusal)
      }
      const seen =
        grantId === null
          ? this.#db
              .prepare(
                "SELECT 1 AS present FROM refusals WHERE request_id = ? AND terms_hash = ? AND code = ? AND source = 'grant' LIMIT 1",
              )
              .get(requestId, termsHash, code)
          : this.#db
              .prepare(
                "SELECT 1 AS present FROM refusals WHERE request_id = ? AND grant_id = ? AND code = ? AND source = 'grant' LIMIT 1",
              )
              .get(requestId, grantId, code)
      if (seen !== undefined) return
      this.#recordRefusal(
        { at: at.toISOString(), code, request_id: requestId, actor, source: 'grant' },
        enqueue,
        { termsHash, grantId },
      )
    })
  }

  #decide(
    requestId: number,
    event: DecisionEvent,
    context: CommandContext,
    terms?: Terms,
    options: { heldBy?: string } = {},
  ): DecisionResult {
    return this.#transaction(context.now, (enqueue) => {
      const before = this.#load(requestId)
      const { gate: after, outcome } = reduce(before, event)
      this.#persist(before, after, {
        now: context.now,
        by: context.actor,
        ...(terms === undefined ? {} : { terms }),
        ...(options.heldBy === undefined ? {} : { heldBy: options.heldBy }),
      })
      const code = outcome.code ?? (event.type === 'consume' ? consumeRefusalCode(outcome.state) : null)
      if (code !== null) {
        this.#recordRefusal(
          {
            at: context.now.toISOString(),
            code,
            ...(before.exists ? { request_id: requestId } : {}),
            actor: context.actor,
            source: context.source,
          },
          enqueue,
        )
      }
      return { ...outcome, requestId }
    })
  }

  create(input: CreateRequestInput): DecisionResult {
    if (input.valid && input.terms === null) throw new Error('a valid create needs terms')
    const hash = input.terms === null ? '' : termsHash(input.terms)

    if (!input.valid) {
      return this.#transaction(input.now, (enqueue) => {
        const { outcome } = reduce(emptyGate(), {
          type: 'create',
          requestId: 0,
          termsHash: hash,
          at: input.now.toISOString(),
          valid: false,
          refusal: input.refusal,
        })
        if (outcome.code !== null) {
          this.#recordRefusal(
            {
              at: input.now.toISOString(),
              code: outcome.code,
              actor: input.actor,
              source: input.source,
            },
            enqueue,
          )
        }
        return { ...outcome, requestId: 0 }
      })
    }

    const terms = input.terms as Terms
    return this.#transaction(input.now, () => {
      const fixedId = input.requestId
      const { lastInsertRowid } = this.#db
        .prepare(
          `INSERT INTO requests (${fixedId === undefined ? '' : 'id, '}requester, requester_name, requester_kind, amount_minor, currency, payee, reason, terms_hash, state, chat_id, request_message_id, request_key, created_at)
           VALUES (${fixedId === undefined ? '' : '?, '}?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
        )
        .run(
          ...(fixedId === undefined ? [] : [fixedId]),
          input.requester,
          input.requesterName ?? input.requester,
          input.requesterKind,
          terms.amountMinor,
          terms.currency,
          terms.payee,
          terms.reason,
          hash,
          input.chatId,
          input.requestMessageId ?? null,
          input.requestKey ?? null,
          input.now.toISOString(),
        )
      const requestId = Number(lastInsertRowid)
      this.#db
        .prepare(
          `INSERT INTO request_versions (request_id, version, amount_minor, currency, payee, reason, terms_hash, at, "by")
           VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(requestId, terms.amountMinor, terms.currency, terms.payee, terms.reason, hash, input.now.toISOString(), input.actor)

      const { gate, outcome } = reduce(emptyGate(), {
        type: 'create',
        requestId,
        termsHash: hash,
        at: input.now.toISOString(),
        valid: true,
      })
      this.#db
        .prepare('UPDATE requests SET state = ?, terms_hash = ?, why_asked = ?, approve_attempt_id = ? WHERE id = ?')
        .run(gate.state, gate.termsHash, gate.whyAsked ? 1 : 0, gate.liveAttempt?.attemptId ?? null, requestId)
      return { ...outcome, requestId }
    })
  }

  approve(input: ApproveInput): DecisionResult {
    return this.#decide(
      input.requestId,
      {
        type: 'approve',
        attemptId: input.attemptId,
        termsHash: input.termsHash,
        ...(input.version === undefined ? {} : { version: input.version }),
        paired: input.paired,
        approver: input.approver,
        actor: input.actor,
        at: input.now.toISOString(),
      },
      { now: input.now, actor: input.actor, source: input.source },
    )
  }

  cancel(input: CancelInput): DecisionResult {
    return this.#decide(
      input.requestId,
      {
        type: 'cancel',
        termsHash: input.termsHash,
        ...(input.version === undefined ? {} : { version: input.version }),
        paired: input.paired,
        approver: input.approver,
      },
      { now: input.now, actor: input.actor, source: input.source },
    )
  }

  /**
   * §8 Hold result (TC49): an accepted hold sets the lens `last_event` in its own transaction,
   * whatever the source (lens, card Hold button, `/hold`). A refusal (`NOT_APPROVER`,
   * `ALREADY_DECIDED` for a repeat hold) sets nothing here.
   */
  hold(input: HoldInput): DecisionResult {
    return this.#transaction(input.now, () => {
      const before = this.#load(input.requestId)
      const result = this.#holdDecision(input)
      if (result.code === null && result.applied) this.#setHeldEvent(before, input.now, toDecisionSource(input.source))
      return result
    })
  }

  #holdDecision(input: HoldInput): DecisionResult {
    return this.#decide(
      input.requestId,
      {
        type: 'hold',
        ...(input.termsHash === undefined ? {} : { termsHash: input.termsHash }),
        ...(input.version === undefined ? {} : { version: input.version }),
        approver: input.approver,
        actor: input.actor,
        source: toDecisionSource(input.source),
        at: input.now.toISOString(),
      },
      { now: input.now, actor: input.actor, source: input.source },
      undefined,
      input.actorName === undefined ? {} : { heldBy: input.actorName },
    )
  }

  why(input: WhyInput): DecisionResult {
    return this.#decide(
      input.requestId,
      {
        type: 'why',
        ...(input.termsHash === undefined ? {} : { termsHash: input.termsHash }),
        ...(input.version === undefined ? {} : { version: input.version }),
        approver: input.approver,
        source: toDecisionSource(input.source),
        at: input.now.toISOString(),
      },
      { now: input.now, actor: input.actor, source: input.source },
    )
  }

  amend(input: AmendInput): DecisionResult {
    return this.#decide(
      input.requestId,
      {
        type: 'amend',
        termsHash: termsHash(input.terms),
        overCap: input.overCap,
        originalRequester: input.originalRequester,
        actor: input.actor,
        source: toDecisionSource(input.source),
        at: input.now.toISOString(),
      },
      { now: input.now, actor: input.actor, source: input.source },
      input.terms,
    )
  }

  timer(input: TimerInput): DecisionResult {
    return this.#transaction(input.now, () => {
      const before = this.#load(input.requestId)
      const { gate, outcome } = reduce(before, {
        type: 'timer',
        attemptId: input.attemptId,
        grantId: input.grantId,
        at: input.now.toISOString(),
      })
      this.#persist(before, gate, { now: input.now })
      return { ...outcome, requestId: input.requestId }
    })
  }

  checkGrant(input: { requestId: number; termsHash: string }): Outcome {
    const gate = this.#load(input.requestId)
    return reduce(gate, { type: 'check_grant', termsHash: input.termsHash }).outcome
  }

  /**
   * `after` queues work in the consume's own transaction, such as the SPENT audit line (§11); it
   * must be synchronous and only enqueue, and a throw rolls the consume back.
   */
  consume(
    input: ConsumeInput,
    after?: (result: DecisionResult, enqueue: (item: OutboxEnqueue) => number) => void,
    afterSpendRefusal?: SpendRefusalFollowUp,
  ): DecisionResult {
    return this.#transaction(input.now, (enqueue) => {
      const result = this.#decide(
        input.requestId,
        {
          type: 'consume',
          grantId: input.grantId,
          termsHash: input.termsHash,
          receiptRef: input.receiptRef,
          at: input.now.toISOString(),
        },
        { now: input.now, actor: input.actor, source: input.source },
      )
      // §5a: the three spend codes come only from a grant row of this request and `grant_id`.
      const code = result.code ?? consumeRefusalCode(result.state)
      if (isSpendRefusalCode(code)) {
        this.#noteSpendRefusal({ requestId: input.requestId, grantId: input.grantId, code, now: input.now }, enqueue, afterSpendRefusal)
      }
      after?.(result, enqueue)
      return result
    })
  }

  /**
   * §12 TC77, TC77a: a refused spend of one grant and code, from consume or a grant poll, in the
   * refusal's own transaction:
   * - the first one queues the card-thread line; a later one of the same kind posts nothing;
   * - the lens `last_event` spend_refused is set at most once per grant and code, never over a
   *   live decision result. A refusal that found one sets nothing, so a later refusal of the same
   *   kind may still set it. It needs no quiet time: a spend refused after an approve is true.
   * - TC77b: over a live pair_locked alert it sets nothing either, so L9 stays, and the lens mark
   *   counts as used: that grant and code get no later lens alert.
   */
  #noteSpendRefusal(
    { requestId, grantId, code, now }: { requestId: number; grantId: string; code: SpendRefusalCode; now: Date },
    enqueue: (item: OutboxEnqueue) => number,
    afterSpendRefusal: SpendRefusalFollowUp | undefined,
  ): void {
    const { changes } = this.#db
      .prepare('INSERT OR IGNORE INTO spend_refusals (request_id, grant_id, code, at) VALUES (?, ?, ?, ?)')
      .run(requestId, grantId, code, now.toISOString())
    if (Number(changes) === 1) afterSpendRefusal?.({ requestId, code }, enqueue)

    const row = this.#db
      .prepare('SELECT lens_at FROM spend_refusals WHERE request_id = ? AND grant_id = ? AND code = ?')
      .get(requestId, grantId, code) as { lens_at: string | null }
    if (row.lens_at !== null) return
    const live = this.#liveLastEventKind(now)
    if (live !== null && !isLensAlert(live)) return
    const setAt = this.#writtenAt ?? now
    this.#db
      .prepare('UPDATE spend_refusals SET lens_at = ? WHERE request_id = ? AND grant_id = ? AND code = ?')
      .run(setAt.toISOString(), requestId, grantId, code)
    if (live === 'pair_locked') return
    this.#setSignal('last_event', { kind: 'spend_refused', request_id: requestId, code }, now)
  }

  /** The kind of the `last_event` still shown at the write time, or null. */
  #liveLastEventKind(now: Date): LensEvent['kind'] | null {
    const slot = this.#db.prepare("SELECT payload, expires_at FROM lens_signals WHERE slot = 'last_event'").get() as
      | { payload: string; expires_at: string }
      | undefined
    const at = this.#writtenAt ?? now
    if (slot === undefined || !signalLive(slot.expires_at, at)) return null
    const { kind } = JSON.parse(slot.payload) as LensEvent
    // The same read as `lensSignals`: an alert dated more than 3 s ahead reads as expired.
    if (isLensAlert(kind) && Date.parse(slot.expires_at) - at.getTime() > LENS_SIGNAL_MS) return null
    return kind
  }

  // -------------------------------------------------------------------------------------------
  // Lens decisions (§8, TC29). The route has checked the device token; these run the reducer and
  // set the lens `last_event` in the same transaction as the decision.
  // -------------------------------------------------------------------------------------------

  /**
   * One lens decision. An approve commits at once (TC29): the reducer's approve and its timer
   * commit run in one transaction, so `approving` is never stored. A store error rolls the whole
   * approve back (`pending`, no grant) and sets `last_event` `approve_failed` (S4-35), then
   * rethrows for the route to answer `503`. Hold, why and cancel are the usual commands.
   */
  lensDecision(input: LensDecisionInput, after?: LensDecisionFollowUp): DecisionResult {
    if (input.action === 'approve') return this.#approveNow(input, after)
    return this.#transaction(input.now, (enqueue) => {
      const before = this.#load(input.requestId)
      const common = { requestId: input.requestId, termsHash: input.termsHash, approver: input.approver, actor: input.actor, source: input.source ?? 'lens', now: input.now }
      const result =
        input.action === 'hold'
          ? this.hold({ ...common, ...(input.actorName === undefined ? {} : { actorName: input.actorName }) })
          : input.action === 'why'
            ? this.why(common)
            : this.cancel({ ...common, paired: true })
      // S4-32: a cancel the reducer left alone writes nothing, not even a lens slot; a why is
      // shown on the card (L7), not as a result screen.
      // An accepted hold sets its own result screen inside `hold` (TC49).
      if (result.code !== null) this.#setRefusedEvent(before, result.code, input.now)
      after?.(result, enqueue)
      return result
    })
  }

  #approveNow(input: LensDecisionInput, after?: LensDecisionFollowUp): DecisionResult {
    const at = input.now.toISOString()
    const attemptId = input.attemptId ?? randomUUID()
    const grantId = input.grantId ?? randomUUID()
    try {
      return this.#transaction(input.now, (enqueue) => {
        const before = this.#load(input.requestId)
        const opened = reduce(before, {
          type: 'approve',
          attemptId,
          termsHash: input.termsHash,
          paired: true,
          approver: input.approver,
          actor: input.actorName ?? input.actor,
          at,
        })
        if (opened.outcome.state !== 'approving') {
          // A refusal or an unknown request: the reducer left the gate alone, so only the refusal
          // row and the lens result screen are written.
          const code = opened.outcome.code
          if (code !== null) {
            this.#setRefusedEvent(before, code, input.now)
            this.#recordRefusal(
              { at, code, ...(before.exists ? { request_id: input.requestId } : {}), actor: input.actor, source: 'lens' },
              enqueue,
            )
          }
          return { ...opened.outcome, requestId: input.requestId }
        }
        // The window commit at once: the same reducer timer event the cut window would have fired.
        const committed = reduce(opened.gate, { type: 'timer', attemptId, grantId, at })
        this.#persist(before, committed.gate, { now: input.now, by: input.actor })
        this.#setApprovedEvent(input.requestId, input.now)
        const result = { ...committed.outcome, requestId: input.requestId }
        after?.(result, enqueue)
        return result
      })
    } catch (error) {
      // The approve rolled back. The lens learns it from `last_event` (fail closed, no retry). This
      // write is its own top-level transaction; if the store is down for it too, the route still
      // answers 503 from the first error, so this second failure is dropped on purpose. Only a
      // request still pending with no live grant gets it: a refused repeat approve whose refusal
      // write failed must not say "not approved" over the first approve's grant.
      try {
        this.#transaction(input.now, () => {
          const gate = this.#load(input.requestId)
          const liveGrant = gate.grants.some((row) => row.consumedAt === null && row.revokedAt === null && row.voidedAt === null)
          if (gate.exists && gate.state === 'pending' && !liveGrant) {
            this.#setSignal('last_event', { kind: 'approve_failed', request_id: input.requestId }, input.now)
          }
        })
      } catch {
        // See above: the decision error is the one the caller gets.
      }
      throw error
    }
  }

  /**
   * §6: a valid agent request through the hook. The `request_key` lookup and the create run in one
   * transaction, so two posts with the same key can never both create. A key already seen, at any
   * time and in any state, answers the first request's id and writes one DUPLICATE_REQUEST_KEY row.
   */
  createAgentRequest(
    input: Omit<CreateRequestInput, 'requestKey' | 'requesterKind' | 'valid' | 'refusal' | 'source' | 'requestId'> & {
      requestKey: string
      /** Over the per-request cap (§1): refused OVER_CAP, unless the key was already seen. */
      overCap: boolean
    },
  ): { kind: 'created'; requestId: number } | { kind: 'duplicate'; requestId: number } | { kind: 'over_cap' } {
    const { overCap, ...create } = input
    return this.#transaction(input.now, (enqueue) => {
      const seen = this.#db.prepare('SELECT id FROM requests WHERE request_key = ?').get(input.requestKey) as { id: number } | undefined
      if (seen !== undefined) {
        const requestId = Number(seen.id)
        this.#recordRefusal(
          { at: input.now.toISOString(), code: 'DUPLICATE_REQUEST_KEY', request_id: requestId, actor: input.actor, source: 'hook' },
          enqueue,
        )
        return { kind: 'duplicate', requestId }
      }
      if (overCap) {
        this.create({ ...create, terms: null, requesterKind: 'agent', valid: false, refusal: 'OVER_CAP', source: 'hook' })
        return { kind: 'over_cap' }
      }
      const { requestId } = this.create({ ...create, requesterKind: 'agent', valid: true, source: 'hook' })
      return { kind: 'created', requestId }
    })
  }

  /** §9 BAD_SIGNATURE: the hook refused a call before reading its body; one line per call. */
  recordBadSignature({ at }: { at: Date }): void {
    this.#transaction(at, (enqueue) => {
      this.#recordRefusal({ at: at.toISOString(), code: 'BAD_SIGNATURE', actor: 'unknown', source: 'hook' }, enqueue)
    })
  }

  /**
   * §9 TC72: a refused spender note (bad signature or bad format), before any note check. One
   * row and one line per call, source `note`, actor `spender`. The request id is the route's.
   */
  recordNoteRefusal({ at, code, requestId }: { at: Date; code: 'BAD_SIGNATURE' | 'BAD_FORMAT'; requestId: number }): void {
    this.#transaction(at, (enqueue) => {
      this.#recordRefusal({ at: at.toISOString(), code, request_id: requestId, actor: 'spender', source: NOTE_REFUSAL_SOURCE }, enqueue)
    })
  }

  /**
   * §9 TC72: one spender note for a consumed grant of this request. In one transaction: the grant
   * must be of `requestId` and consumed, the grant must have no note yet, and the tx hash must not
   * name another grant. Then the note row and `post`'s thread reply commit together; with no
   * `post`, the note waits for its chain check (TC83) and `finishTransferNote` posts its line.
   * Anything else is NOTE_NOT_ALLOWED, with its row and line. Reads grants; never writes one.
   */
  addTransferNote({
    requestId,
    grantId,
    txHash,
    now,
    post,
  }: {
    requestId: number
    grantId: string
    txHash: string
    now: Date
    post?: (enqueue: (item: OutboxEnqueue) => number) => void
  }): 'noted' | 'not_allowed' {
    return this.#transaction(now, (enqueue) => {
      const grant = this.#db.prepare('SELECT request_id, consumed_at FROM grants WHERE grant_id = ?').get(grantId) as
        | { request_id: number; consumed_at: string | null }
        | undefined
      const noted = this.#db.prepare('SELECT 1 FROM transfer_notes WHERE grant_id = ? OR tx_hash = ?').get(grantId, txHash) !== undefined
      if (grant === undefined || grant.request_id !== requestId || grant.consumed_at === null || noted) {
        this.#recordRefusal(
          { at: now.toISOString(), code: 'NOTE_NOT_ALLOWED', request_id: requestId, actor: 'spender', source: NOTE_REFUSAL_SOURCE },
          enqueue,
          { grantId },
        )
        return 'not_allowed'
      }
      this.#db
        .prepare('INSERT INTO transfer_notes (grant_id, request_id, tx_hash, noted_at, line_at) VALUES (?, ?, ?, ?, ?)')
        .run(grantId, requestId, txHash, now.toISOString(), post === undefined ? null : now.toISOString())
      post?.(enqueue)
      return 'noted'
    })
  }

  /**
   * §9 TC83: the notes whose chain check has not ended, with the approved terms of each grant
   * (the grant's own version). A restart runs their check again.
   */
  pendingTransferNotes(): PendingTransferNote[] {
    const rows = this.#db
      .prepare(
        `SELECT n.grant_id, n.request_id, n.tx_hash, v.amount_minor, v.currency, g.consumed_at
         FROM transfer_notes n
         JOIN grants g ON g.grant_id = n.grant_id
         JOIN request_versions v ON v.request_id = g.request_id AND v.version = g.version
         WHERE n.line_at IS NULL
         ORDER BY n.noted_at, n.grant_id`,
      )
      .all() as { grant_id: string; request_id: number; tx_hash: string; amount_minor: number; currency: string; consumed_at: string | null }[]
    return rows.map((row) => ({
      grantId: row.grant_id,
      requestId: Number(row.request_id),
      txHash: row.tx_hash,
      amountMinor: Number(row.amount_minor),
      currency: toCurrency(row.currency),
      // A noted grant is always consumed; a missing time reads as an invalid date and is not checked.
      consumedAt: new Date(row.consumed_at ?? Number.NaN),
    }))
  }

  /**
   * §9 TC83: the one thread line of a note after its chain check, once per grant. In one
   * transaction: `post`'s reply, a TRANSFER_MISMATCH row and line (source `note`) when `mismatch`,
   * and the note marked done. A note already done writes nothing and returns false.
   */
  finishTransferNote({
    grantId,
    mismatch,
    now,
    post,
  }: {
    grantId: string
    mismatch: boolean
    now: Date
    post: (enqueue: (item: OutboxEnqueue) => number) => void
  }): boolean {
    return this.#transaction(now, (enqueue) => {
      const note = this.#db.prepare('SELECT request_id, line_at FROM transfer_notes WHERE grant_id = ?').get(grantId) as
        | { request_id: number; line_at: string | null }
        | undefined
      if (note === undefined || note.line_at !== null) return false
      this.#db.prepare('UPDATE transfer_notes SET line_at = ? WHERE grant_id = ?').run(now.toISOString(), grantId)
      post(enqueue)
      if (mismatch) {
        this.#recordRefusal(
          { at: now.toISOString(), code: 'TRANSFER_MISMATCH', request_id: Number(note.request_id), actor: 'spender', source: NOTE_REFUSAL_SOURCE },
          enqueue,
          { grantId },
        )
      }
      return true
    })
  }

  /** §9 NOT_PAIRED: the route's token check refused before any request lookup; one line per call. */
  recordNotPaired({ at, actor, source }: { at: Date; actor: string; source: 'lens' | 'voice' }): void {
    this.#transaction(at, (enqueue) => {
      this.#recordRefusal({ at: at.toISOString(), code: 'NOT_PAIRED', actor, source }, enqueue)
    })
  }

  /** §8 `heard`: the last voice command, shown for 3 seconds. Voice (a later route) is its writer. */
  setHeard({ heard, now }: { heard: Omit<LensHeard, 'expires_at'>; now: Date }): void {
    this.#transaction(now, () => {
      const expiresAt = new Date(now.getTime() + LENS_SIGNAL_MS).toISOString()
      this.#setSignal('heard', { ...heard, expires_at: expiresAt }, now)
    })
  }

  /** The lens slots still shown at `now`, under the one expiry rule (`signalLive`). */
  lensSignals(now: Date): LensSignalsRead {
    const rows = this.#db.prepare('SELECT slot, payload, expires_at FROM lens_signals').all() as {
      slot: string
      payload: string
      expires_at: string
    }[]
    let lastEvent: LensEvent | null = null
    let heard: LensHeard | null = null
    let nextExpiry: string | null = null
    for (const row of rows) {
      if (!signalLive(row.expires_at, now)) continue
      // §8 L9: after a backward clock step a pair_locked slot would stay live until the clock catches up.
      // It is read as expired once its end is more than 3 s ahead, so it never shows longer than 3 s.
      // The same holds for spend_refused (TC77a: at most 5 s).
      if (row.slot === 'last_event' && Date.parse(row.expires_at) - now.getTime() > LENS_SIGNAL_MS && isLensAlert((JSON.parse(row.payload) as LensEvent).kind)) continue
      if (row.slot === 'last_event') lastEvent = JSON.parse(row.payload) as LensEvent
      if (row.slot === 'heard') heard = JSON.parse(row.payload) as LensHeard
      if (nextExpiry === null || Date.parse(row.expires_at) < Date.parse(nextExpiry)) nextExpiry = row.expires_at
    }
    return { lastEvent, heard, nextExpiry }
  }

  #setSignal(slot: 'last_event' | 'heard', payload: LensEvent | LensHeard, now: Date): void {
    const setAt = this.#writtenAt ?? now
    const expiresAt = slot === 'heard' ? (payload as LensHeard).expires_at : new Date(setAt.getTime() + LENS_SIGNAL_MS).toISOString()
    let decisionAt: string | null = null
    if (slot === 'last_event') {
      const carried = this.#lastDecisionSetAt()
      decisionAt = isLensAlert((payload as LensEvent).kind) ? (carried === null ? null : new Date(carried).toISOString()) : setAt.toISOString()
    }
    this.#db
      .prepare('INSERT OR REPLACE INTO lens_signals (slot, payload, expires_at, decision_at) VALUES (?, ?, ?, ?)')
      .run(slot, JSON.stringify(payload), expiresAt, decisionAt)
  }

  /**
   * When the last decision result on the lens was set, live or expired, or null. A result row is
   * only ever replaced, so its set time is its `expires_at` less LENS_SIGNAL_MS; an alert row
   * carries the time of the result it replaced.
   */
  #lastDecisionSetAt(): number | null {
    const slot = this.#db.prepare("SELECT payload, expires_at, decision_at FROM lens_signals WHERE slot = 'last_event'").get() as
      | { payload: string; expires_at: string; decision_at: string | null }
      | undefined
    if (slot === undefined) return null
    if (!isLensAlert((JSON.parse(slot.payload) as LensEvent).kind)) return Date.parse(slot.expires_at) - LENS_SIGNAL_MS
    return slot.decision_at === null ? null : Date.parse(slot.decision_at)
  }

  #requestFace(requestId: number): { amount_display: string; payee: string } | null {
    const row = this.#db.prepare('SELECT amount_minor, currency, payee FROM requests WHERE id = ?').get(requestId) as
      | { amount_minor: number; currency: string; payee: string }
      | undefined
    if (row === undefined) return null
    return { amount_display: formatAmount({ minor: Number(row.amount_minor), currency: toCurrency(row.currency) }), payee: row.payee }
  }

  #setApprovedEvent(requestId: number, now: Date): void {
    const face = this.#requestFace(requestId)
    if (face === null) return
    const queue = this.#db.prepare("SELECT count(*) AS n FROM requests WHERE state IN ('pending', 'approving')").get() as { n: number }
    this.#setSignal(
      'last_event',
      { kind: 'approved', request_id: requestId, ...face, decided_at_display: clock(now.toISOString()), queue_count: Number(queue.n) },
      now,
    )
  }

  /** L4 for a hold before any grant, L4a for a hold that revoked a grant before the spend. */
  #setHeldEvent(before: Gate, now: Date, source: HoldSource): void {
    const face = this.#requestFace(before.requestId)
    if (face === null) return
    const kind = before.state === 'approved' ? 'held_before_spend' : 'held'
    this.#setSignal('last_event', { kind, request_id: before.requestId, ...face, decided_at_display: clock(now.toISOString()), source }, now)
  }

  /** L6. The already-decided variant names the state and, when known, who decided and when. */
  #setRefusedEvent(before: Gate, code: RefusalCode, now: Date): void {
    if (!before.exists) return
    const fields: Record<string, string> = {}
    if (code === 'ALREADY_DECIDED') {
      fields.state = before.state
      const grant = before.grants.findLast((row) => row.version === before.version)
      if ((before.state === 'approved' || before.state === 'consumed') && grant !== undefined) {
        fields.decided_by = grant.decidedBy
        fields.decided_at_display = clock(grant.decidedAt)
      } else {
        const row = this.#db.prepare('SELECT held_by, last_decision_at FROM requests WHERE id = ?').get(before.requestId) as
          | { held_by: string | null; last_decision_at: string | null }
          | undefined
        // §10: a held request names the holder as the hold stored it (the display name).
        if (before.state === 'held' && row?.held_by) fields.decided_by = row.held_by
        if (row?.last_decision_at) fields.decided_at_display = clock(row.last_decision_at)
      }
    }
    this.#setSignal('last_event', { kind: 'refused', request_id: before.requestId, code, copy_key: code.toLowerCase(), fields }, now)
  }

  /** The sender's read side. Routes answer from the committed decision, never from an outbox row. */
  get outbox(): Outbox {
    return this.#outbox
  }

  /**
   * §7 S7-06: claim a Telegram update and queue its replies in one transaction. A duplicate is
   * dropped before any send and queues nothing, while the first reply still goes out once. The
   * caller moves `offset` only after this commits.
   */
  claimUpdate(
    updateId: number,
    items: readonly OutboxEnqueue[] = [],
    now: Date = new Date(),
  ): { claimed: boolean; ids: number[] } {
    const ids: number[] = []
    const { claimed } = this.runUpdate({ updateId, now }, (enqueue) => {
      for (const item of items) ids.push(enqueue(item))
    })
    return { claimed, ids }
  }

  /**
   * §7 S7-06, TC23: one Telegram update, its command and its replies in a single transaction. The
   * work runs only for the first delivery; a duplicate changes nothing and queues nothing. Replies
   * the work enqueues after it knows the decision commit with that decision, so `offset` can move
   * only after this returns.
   */
  runUpdate<T>(
    batch: UpdateBatch,
    work: (enqueue: (item: OutboxEnqueue) => number) => T,
  ): { claimed: boolean; result: T | null } {
    return this.#transaction(batch.now, (enqueue) => {
      const { changes } = this.#db.prepare('INSERT OR IGNORE INTO processed_updates (update_id) VALUES (?)').run(batch.updateId)
      if (Number(changes) === 0) return { claimed: false, result: null }
      for (const item of batch.outbox ?? []) enqueue(item)
      return { claimed: true, result: work(enqueue) }
    })
  }

  /**
   * Synchronous work and the outbox rows it queues, in one transaction, for a write that no
   * Telegram update carries (the card listener after a card's first send). No await inside.
   */
  runQueued<T>(now: Date, work: (enqueue: (item: OutboxEnqueue) => number) => T): T {
    return this.#transaction(now, work)
  }

  /**
   * Links one sent card message to its request. Card housekeeping only: it writes `card_messages`
   * and never a decision field, so it runs for a consumed or refused record too (§12 W4), and a
   * card sent after its request is final still answers a reply /hold (§4 evaluation order).
   */
  setCardMessageId({ requestId, cardMessageId }: { requestId: number; cardMessageId: number }): void {
    this.#transaction(new Date(), () => {
      const row = this.#db.prepare('SELECT chat_id FROM requests WHERE id = ?').get(requestId) as { chat_id: number } | undefined
      if (row === undefined) return
      this.#db
        .prepare('INSERT OR IGNORE INTO card_messages (chat_id, message_id, request_id) VALUES (?, ?, ?)')
        .run(row.chat_id, cardMessageId, requestId)
    })
  }

  /** Links one sent "Why?" message to its request and Why round. Housekeeping only, like `setCardMessageId`. */
  setWhyMessageId({
    requestId,
    messageId,
    round,
    sentDate,
  }: {
    requestId: number
    messageId: number
    round: number
    /** Telegram's `date` for the send, Unix seconds; null when the answer had none. */
    sentDate: number | null
  }): void {
    this.#transaction(new Date(), () => {
      const row = this.#db.prepare('SELECT chat_id FROM requests WHERE id = ?').get(requestId) as { chat_id: number } | undefined
      if (row === undefined) return
      this.#db
        .prepare('INSERT OR IGNORE INTO why_messages (chat_id, message_id, request_id, why_round, sent_date) VALUES (?, ?, ?, ?, ?)')
        .run(row.chat_id, messageId, requestId, round, sentDate)
    })
  }

  /** The Telegram date of the first sent "Why?" post of this Why round; null when none is recorded. */
  firstWhyPostDate({ requestId, round }: { requestId: number; round: number }): number | null {
    const row = this.#db
      .prepare('SELECT MIN(sent_date) AS sent_date FROM why_messages WHERE request_id = ? AND why_round = ?')
      .get(requestId, round) as { sent_date: number | null } | undefined
    return row?.sent_date === null || row?.sent_date === undefined ? null : Number(row.sent_date)
  }

  /**
   * The requests in a chat with an open Why from this requester (§10): a reply from them to an
   * unrecorded "Why?" copy gets the unmatched answer, never a match.
   */
  openWhyRequestIds({ chatId, requester }: { chatId: number; requester: string }): number[] {
    const rows = this.#db
      .prepare('SELECT id FROM requests WHERE chat_id = ? AND requester = ? AND why_asked = 1 ORDER BY id')
      .all(chatId, requester) as { id: number }[]
    return rows.map((row) => Number(row.id))
  }

  /** The request and Why round of a sent "Why?" message, so a reply to it can answer that Why (§10). */
  whyMessage({ chatId, messageId }: { chatId: number; messageId: number }): { requestId: number; round: number } | null {
    const row = this.#db
      .prepare('SELECT request_id, why_round FROM why_messages WHERE chat_id = ? AND message_id = ?')
      .get(chatId, messageId) as { request_id: number; why_round: number } | undefined
    return row === undefined ? null : { requestId: Number(row.request_id), round: Number(row.why_round) }
  }

  setTeammateReply({ requestId, reply }: { requestId: number; reply: string | null }): void {
    this.#transaction(new Date(), () => {
      const row = this.#db
        .prepare('SELECT state, why_asked FROM requests WHERE id = ?')
        .get(requestId) as { state: string; why_asked: number } | undefined
      // §12 W4: a consumed or refused record is final; a late reply never edits it.
      if (row === undefined || isFinalState(row.state)) return
      // §8: teammate_reply belongs only with why_asked true; after a decision or amend clears
      // the flag, a late reply changes nothing.
      if (Number(row.why_asked) !== 1) return
      this.#db.prepare('UPDATE requests SET teammate_reply = ? WHERE id = ?').run(reply, requestId)
    })
  }

  get(requestId: number): RequestSnapshot | null {
    const row = this.#db.prepare('SELECT * FROM requests WHERE id = ?').get(requestId) as RequestRow | undefined
    if (row === undefined) return null
    const versionRow = this.#db
      .prepare('SELECT COALESCE(MAX(version), 1) AS version FROM request_versions WHERE request_id = ?')
      .get(requestId) as { version: number } | undefined
    return {
      id: row.id,
      requester: row.requester,
      requesterName: requesterDisplayName(row),
      requesterKind: toRequesterKind(row.requester_kind),
      chatId: Number(row.chat_id),
      amountMinor: Number(row.amount_minor),
      currency: toCurrency(row.currency),
      payee: row.payee,
      reason: row.reason,
      termsHash: row.terms_hash,
      state: toDecisionState(row.state),
      version: Number(versionRow?.version ?? 1),
      cardMessageId: this.#latestCardMessage(requestId),
      requestMessageId: row.request_message_id,
      requestKey: row.request_key,
      whyAsked: Number(row.why_asked) === 1,
      whyRound: Number(row.why_round ?? 0),
      teammateReply: row.teammate_reply,
      heldBy: row.held_by,
      heldAt: row.held_at,
      askedAgainAfterHold: row.state === 'pending' && row.last_decision_state === 'held',
      approveAttemptId: row.approve_attempt_id,
      createdAt: row.created_at,
    }
  }

  /** Requests the lens draws: `pending` or `approving`, oldest first (§8). */
  pending(): RequestSnapshot[] {
    const rows = this.#db
      .prepare("SELECT id FROM requests WHERE state IN ('pending', 'approving') ORDER BY created_at, id")
      .all() as { id: number }[]
    return rows.map((row) => this.get(row.id)).filter((row): row is RequestSnapshot => row !== null)
  }

  /** The latest sent copy of the request's card: the one a card edit targets (§4 S4-13). */
  #latestCardMessage(requestId: number): number | null {
    const row = this.#db
      .prepare('SELECT message_id FROM card_messages WHERE request_id = ? ORDER BY rowid DESC LIMIT 1')
      .get(requestId) as { message_id: number } | undefined
    return row === undefined ? null : Number(row.message_id)
  }

  /** The request made by one `/request` message, so an edit of that message can amend it (§4 S4-27). */
  requestIdByRequestMessage({ chatId, messageId }: { chatId: number; messageId: number }): number | null {
    const row = this.#db
      .prepare('SELECT id FROM requests WHERE chat_id = ? AND request_message_id = ? ORDER BY id DESC LIMIT 1')
      .get(chatId, messageId) as { id: number } | undefined
    return row === undefined ? null : Number(row.id)
  }

  /** Resolves a `/hold` sent as a reply to any sent copy of the bot's card (§7 S7-05). */
  requestIdByCardMessage({ chatId, cardMessageId }: { chatId: number; cardMessageId: number }): number | null {
    const row = this.#db
      .prepare('SELECT request_id FROM card_messages WHERE chat_id = ? AND message_id = ?')
      .get(chatId, cardMessageId) as { request_id: number } | undefined
    return row === undefined ? null : Number(row.request_id)
  }

  grants(requestId: number): GrantRecord[] {
    return (this.#db.prepare('SELECT * FROM grants WHERE request_id = ? ORDER BY decided_at, rowid').all(requestId) as GrantRow[]).map(
      toGrantRecord,
    )
  }

  versions(requestId: number): RequestVersion[] {
    return this.#db
      .prepare('SELECT * FROM request_versions WHERE request_id = ? ORDER BY version')
      .all(requestId) as RequestVersion[]
  }

  attempts(requestId: number): ApproveAttempt[] {
    return (this.#db.prepare('SELECT * FROM approve_attempts WHERE request_id = ? ORDER BY started_at, rowid').all(requestId) as AttemptRow[]).map(
      toAttempt,
    )
  }

  refusals(): RefusalRecord[] {
    return (this.#db.prepare('SELECT * FROM refusals ORDER BY id').all() as RefusalRow[]).map((row) => ({
      at: row.at,
      code: row.code as RefusalCode,
      http_status: Number(row.http_status),
      request_id: row.request_id === null ? undefined : Number(row.request_id),
      actor: row.actor,
      source: row.source as RefusalSource,
    }))
  }

  // -------------------------------------------------------------------------------------------
  // Pairing (§8, §9): the same writer records the code, the one paired device and the refusal line.
  // -------------------------------------------------------------------------------------------

  createPairCode({
    code,
    approver,
    approverName,
    expiresAt,
  }: {
    code: string
    approver: string
    approverName?: string
    expiresAt: string
  }): void {
    this.#db
      .prepare('INSERT INTO pair_codes (code, approver, approver_name, expires_at, used_at) VALUES (?, ?, ?, ?, NULL)')
      .run(code, approver, approverName ?? null, expiresAt)
  }

  /**
   * §8: a new `/pair` replaces the old code, so only the most recently issued code is current. A
   * wrong try counts against it; `/pair` again starts a new row with its own count at zero.
   */
  currentPairCode(): PairCodeRecord | null {
    const row = this.#db.prepare('SELECT * FROM pair_codes ORDER BY rowid DESC LIMIT 1').get() as
      | { code: string; approver: string; expires_at: string; used_at: string | null; wrong_attempts: number }
      | undefined
    if (row === undefined) return null
    return {
      code: row.code,
      approver: row.approver,
      expiresAt: row.expires_at,
      usedAt: row.used_at,
      wrongAttempts: Number(row.wrong_attempts),
    }
  }

  pairedDevice(): PairedDevice | null {
    const row = this.#db.prepare('SELECT * FROM pairing ORDER BY paired_at, rowid LIMIT 1').get() as
      | { device_token: string; approver: string; approver_name: string | null; paired_at: string }
      | undefined
    return row === undefined ? null : toPairedDevice(row)
  }

  deviceByToken(deviceToken: string): PairedDevice | null {
    const row = this.#db.prepare('SELECT * FROM pairing WHERE device_token = ?').get(deviceToken) as
      | { device_token: string; approver: string; approver_name: string | null; paired_at: string }
      | undefined
    return row === undefined ? null : toPairedDevice(row)
  }

  /**
   * §8: the first successful pairing locks, so a paired request answers `PAIR_LOCKED` before the
   * code is even read. Otherwise only the current code is checked; a wrong try counts against it,
   * and once it reaches PAIR_CODE_WRONG_LIMIT the code stops working, even for the right code
   * (TC17). A new `/pair` replaces it with a row whose count starts at zero.
   */
  pairDevice({
    code,
    deviceToken,
    actor,
    now,
  }: {
    code: string
    deviceToken: string
    actor: string
    now: Date
  }): PairDeviceResult {
    return this.#transaction(now, (enqueue) => {
      const locked = this.pairedDevice()
      if (locked !== null) {
        this.#recordRefusal({ at: now.toISOString(), code: 'PAIR_LOCKED', actor, source: 'pair' }, enqueue)
        this.#setPairLockedEvent(now)
        return { paired: false, code: 'PAIR_LOCKED' } as const
      }

      const current = this.currentPairCode()
      const usable =
        current !== null &&
        current.usedAt === null &&
        Date.parse(current.expiresAt) > now.getTime() &&
        current.wrongAttempts < PAIR_CODE_WRONG_LIMIT
      if (usable && current.code === code) {
        const pairedAt = now.toISOString()
        this.#db.prepare('UPDATE pair_codes SET used_at = ? WHERE code = ?').run(pairedAt, code)
        const nameRow = this.#db.prepare('SELECT approver_name FROM pair_codes WHERE code = ?').get(code) as
          | { approver_name: string | null }
          | undefined
        const approverName = nameRow?.approver_name ?? null
        this.#db
          .prepare('INSERT INTO pairing (device_token, approver, approver_name, paired_at) VALUES (?, ?, ?, ?)')
          .run(deviceToken, current.approver, approverName, pairedAt)
        return {
          paired: true,
          device: toPairedDevice({ device_token: deviceToken, approver: current.approver, approver_name: approverName, paired_at: pairedAt }),
        } as const
      }

      // A wrong code counts against the current code until it locks; a right code after the limit
      // or an expired code answers the same way and adds no further count (the code is already dead).
      if (usable && current.code !== code) {
        this.#db.prepare('UPDATE pair_codes SET wrong_attempts = wrong_attempts + 1 WHERE code = ?').run(current.code)
      }
      this.#recordRefusal({ at: now.toISOString(), code: 'BAD_PAIR_CODE', actor, source: 'pair' }, enqueue)
      return { paired: false, code: 'BAD_PAIR_CODE' } as const
    })
  }

  /**
   * Records a refusal the `/pair` command decided, through the same log. The codes are limited to
   * the two the command can produce, so this path can never log a decision code by accident.
   */
  recordPairRefusal({
    at,
    code,
    actor,
    source,
  }: {
    at: Date
    code: 'NOT_APPROVER' | 'PAIR_LOCKED'
    actor: string
    source: RefusalSource
  }): void {
    this.#transaction(at, (enqueue) => {
      this.#recordRefusal({ at: at.toISOString(), code, actor, source }, enqueue)
      if (code === 'PAIR_LOCKED') this.#setPairLockedEvent(at)
    })
  }

  /**
   * §8 L9: a pair attempt after the lock shows the alert on the paired lens, in the refusal's own
   * transaction. It carries only the time: never the code tried, the device token or the actor.
   * Two limits keep an attempt from hiding the lens (the pair route needs no login):
   * - no alert within PAIR_ALERT_GAP_MS after a decision result (approved, held, refused, ...)
   *   was set, live or expired, so L9 never shows right after a decision; an alert (pair_locked,
   *   spend_refused) starts no quiet time, and one that replaced a result keeps that result's time;
   * - at most one alert per PAIR_ALERT_GAP_MS, from the stored time of the last one shown.
   * A limited attempt keeps its 403 and its refusal line.
   */
  #setPairLockedEvent(now: Date): void {
    const setAt = this.#writtenAt ?? now
    const decisionAt = this.#lastDecisionSetAt()
    if (decisionAt !== null && setAt.getTime() - decisionAt < PAIR_ALERT_GAP_MS) return
    const last = this.#db.prepare('SELECT pair_alert_at FROM pairing LIMIT 1').get() as { pair_alert_at: string | null } | undefined
    if (last?.pair_alert_at != null && setAt.getTime() - Date.parse(last.pair_alert_at) < PAIR_ALERT_GAP_MS) return
    this.#db.prepare('UPDATE pairing SET pair_alert_at = ?').run(setAt.toISOString())
    this.#setSignal('last_event', { kind: 'pair_locked', at_display: clock(setAt.toISOString()) }, now)
  }

  /**
   * Records a refusal a Telegram command decided before a request was reached (for example a
   * `/hold` with no id). The code is limited so this path can never log a decision code.
   */
  recordCommandRefusal({
    at,
    code,
    actor,
    source,
  }: {
    at: Date
    code: 'BAD_FORMAT'
    actor: string
    source: RefusalSource
  }): void {
    this.#transaction(at, (enqueue) => {
      this.#recordRefusal({ at: at.toISOString(), code, actor, source }, enqueue)
    })
  }

  /** Read-only access for the lens and the badges, so no other module needs a writable handle. */
  read<T>(reader: (db: DatabaseSync) => T): T {
    return reader(this.#db)
  }

  close(): void {
    this.#db.close()
  }
}
