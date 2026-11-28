import type { DatabaseSync } from 'node:sqlite'
import { REFUSAL_SOURCES } from './contract.ts'

/** The `refusals.source` CHECK list, from the §9 source list, so the two cannot drift. */
const SOURCE_CHECK = REFUSAL_SOURCES.map((source) => `'${source}'`).join(', ')

/** The `refusals` table. The store rebuilds an older one under the same columns (TC74). */
export function refusalsTableSql(name: string): string {
  return `CREATE TABLE IF NOT EXISTS ${name} (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    code TEXT NOT NULL,
    http_status INTEGER NOT NULL,
    request_id INTEGER,
    actor TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN (${SOURCE_CHECK})),
    terms_hash TEXT,
    grant_id TEXT
  );`
}

export const SCHEMA_TABLES = [
  'requests',
  'request_versions',
  'grants',
  'approve_attempts',
  'pairing',
  'pair_codes',
  'refusals',
  'processed_updates',
] as const

export const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    requester TEXT NOT NULL,
    requester_kind TEXT NOT NULL CHECK (requester_kind IN ('human', 'agent')),
    amount_minor INTEGER NOT NULL,
    currency TEXT NOT NULL CHECK (currency IN ('USD', 'USDC')),
    payee TEXT NOT NULL,
    reason TEXT NOT NULL,
    terms_hash TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending', 'approving', 'approved', 'held', 'consumed', 'refused', 'voided')),
    chat_id INTEGER NOT NULL,
    card_message_id INTEGER,
    request_message_id INTEGER,
    request_key TEXT UNIQUE,
    approve_attempt_id TEXT,
    why_asked INTEGER NOT NULL DEFAULT 0,
    teammate_reply TEXT,
    why_round INTEGER NOT NULL DEFAULT 0,
    held_by TEXT,
    held_at TEXT,
    last_decision_state TEXT,
    last_decision_at TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS request_versions (
    request_id INTEGER NOT NULL REFERENCES requests(id),
    version INTEGER NOT NULL,
    amount_minor INTEGER NOT NULL,
    currency TEXT NOT NULL CHECK (currency IN ('USD', 'USDC')),
    payee TEXT NOT NULL,
    reason TEXT NOT NULL,
    terms_hash TEXT NOT NULL,
    at TEXT NOT NULL,
    "by" TEXT NOT NULL,
    PRIMARY KEY (request_id, version)
  );

  CREATE TABLE IF NOT EXISTS grants (
    grant_id TEXT PRIMARY KEY,
    request_id INTEGER NOT NULL REFERENCES requests(id),
    version INTEGER NOT NULL,
    terms_hash TEXT NOT NULL,
    decided_by TEXT NOT NULL,
    decided_at TEXT NOT NULL,
    consumed_at TEXT,
    receipt_ref TEXT,
    revoked_at TEXT,
    voided_at TEXT,
    UNIQUE (request_id, version)
  );

  CREATE TABLE IF NOT EXISTS approve_attempts (
    approve_attempt_id TEXT PRIMARY KEY,
    request_id INTEGER NOT NULL REFERENCES requests(id),
    version INTEGER NOT NULL,
    terms_hash TEXT NOT NULL,
    actor TEXT NOT NULL DEFAULT '',
    started_at TEXT NOT NULL,
    ends_at TEXT NOT NULL,
    ended_at TEXT
  );

  CREATE TABLE IF NOT EXISTS pairing (
    device_token TEXT PRIMARY KEY,
    approver TEXT NOT NULL UNIQUE,
    paired_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS pair_codes (
    code TEXT PRIMARY KEY,
    approver TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    used_at TEXT,
    wrong_attempts INTEGER NOT NULL DEFAULT 0
  );

  ${refusalsTableSql('refusals')}

  CREATE TABLE IF NOT EXISTS processed_updates (
    update_id INTEGER PRIMARY KEY
  );

  CREATE INDEX IF NOT EXISTS requests_state_created_at ON requests (state, created_at);
  CREATE INDEX IF NOT EXISTS requests_terms_hash ON requests (terms_hash);
  CREATE INDEX IF NOT EXISTS grants_request_id ON grants (request_id);
  CREATE INDEX IF NOT EXISTS approve_attempts_request_id ON approve_attempts (request_id);
  CREATE INDEX IF NOT EXISTS refusals_code ON refusals (code);
`

export function createSchema(db: DatabaseSync): void {
  db.exec(SCHEMA_SQL)
}
