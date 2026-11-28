import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import {
  CURRENCY_CAPS_MINOR,
  CURRENCY_SCALES,
  REFUSAL_CODES,
  REFUSAL_HTTP_STATUS,
  ROUTES,
  ROUTE_PARAM_KINDS,
  ROUTE_PARAM_PATTERNS,
  TERMS_HASH_ALGORITHM,
  TERMS_HASH_FIELDS,
  TERMS_HASH_SEPARATOR,
  isPathSafeParam,
  type ApproveAttempt,
  type GrantRecord,
  type LensPayload,
  type PairCode,
  type PairingRecord,
  type RefusalRecord,
  type RequestRecord,
  type RequestVersion,
} from '../src/contract.ts'
import { SCHEMA_TABLES, createSchema } from '../src/schema.ts'

function openSchema(): DatabaseSync {
  const db = new DatabaseSync(':memory:')
  createSchema(db)
  return db
}

function tableNames(db: DatabaseSync): string[] {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map((row) => row.name)
}

function columnNames(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map((row) => row.name)
}

test('schema: creates the requests, versions, grants, attempts, pairing and refusals tables', () => {
  const db = openSchema()
  const names = tableNames(db)
  for (const table of ['requests', 'request_versions', 'grants', 'approve_attempts', 'pairing', 'pair_codes', 'refusals']) {
    assert.ok(names.includes(table), `missing table ${table}`)
  }
  for (const table of SCHEMA_TABLES) {
    assert.ok(names.includes(table), `missing declared table ${table}`)
    assert.ok(columnNames(db, table).length > 0, `table ${table} has no columns`)
  }
  db.close()
})

test('§1 money: USD and USDC have the contract scales and per-request caps', () => {
  assert.deepEqual(CURRENCY_SCALES, { USD: 2, USDC: 6 })
  assert.deepEqual(CURRENCY_CAPS_MINOR, { USD: 100, USDC: 10_000_000_000 })
})

test('§2 terms hash: the canonical string is amount_minor|currency|payee_canonical|reason_canonical', () => {
  assert.equal(TERMS_HASH_ALGORITHM, 'sha256')
  assert.equal(TERMS_HASH_SEPARATOR, '|')
  assert.deepEqual([...TERMS_HASH_FIELDS], ['amount_minor', 'currency', 'payee_canonical', 'reason_canonical'])
})

test('§3 request record: every contract field exists on the record, version and approval tables', () => {
  const db = openSchema()
  const requestColumns = columnNames(db, 'requests')
  for (const column of [
    'id',
    'requester',
    'requester_kind',
    'amount_minor',
    'currency',
    'payee',
    'reason',
    'terms_hash',
    'state',
    'chat_id',
    'card_message_id',
    'request_message_id',
    'request_key',
    'created_at',
    'approve_attempt_id',
  ]) {
    assert.ok(requestColumns.includes(column), `requests is missing ${column}`)
  }

  const versionColumns = columnNames(db, 'request_versions')
  for (const column of ['request_id', 'version', 'amount_minor', 'currency', 'payee', 'reason', 'terms_hash', 'at', 'by']) {
    assert.ok(versionColumns.includes(column), `request_versions is missing ${column}`)
  }

  const approvalColumns = columnNames(db, 'grants')
  for (const column of ['grant_id', 'terms_hash', 'decided_by', 'decided_at', 'consumed_at', 'receipt_ref', 'voided_at', 'revoked_at']) {
    assert.ok(approvalColumns.includes(column), `grants is missing ${column}`)
  }

  const record = {
    id: 12,
    requester: '22',
    requester_kind: 'human',
    amount_minor: 7_800_000_000,
    currency: 'USDC',
    payee: 'Test Vendor A',
    reason: 'Q4 hosting',
    terms_hash: 'a'.repeat(64),
    state: 'approved',
    chat_id: -100,
    card_message_id: 1001,
    request_message_id: 5,
    request_key: null,
    created_at: '2026-11-27T10:00:00.000Z',
    approval: {
      grant_id: 'b'.repeat(32),
      terms_hash: 'a'.repeat(64),
      decided_by: '11',
      decided_at: '2026-11-27T10:00:05.000Z',
      consumed_at: null,
      receipt_ref: null,
    },
  } satisfies RequestRecord
  assert.equal(record.approval?.grant_id, 'b'.repeat(32))

  const version = {
    request_id: 12,
    version: 1,
    amount_minor: 7_800_000_000,
    currency: 'USDC',
    payee: 'Test Vendor A',
    reason: 'Q4 hosting',
    terms_hash: 'a'.repeat(64),
    at: '2026-11-27T10:00:00.000Z',
    by: '22',
  } satisfies RequestVersion
  assert.equal(version.version, 1)

  const grant = {
    grant_id: 'b'.repeat(32),
    request_id: 12,
    version: 1,
    terms_hash: 'a'.repeat(64),
    decided_by: '11',
    decided_at: '2026-11-27T10:00:05.000Z',
    consumed_at: null,
    receipt_ref: null,
    revoked_at: null,
    voided_at: null,
  } satisfies GrantRecord
  assert.equal(grant.request_id, 12)

  const attempt = {
    approve_attempt_id: 'c'.repeat(32),
    request_id: 12,
    version: 1,
    terms_hash: 'a'.repeat(64),
    started_at: '2026-11-27T10:00:03.000Z',
    ends_at: '2026-11-27T10:00:05.000Z',
    ended_at: '2026-11-27T10:00:05.000Z',
  } satisfies ApproveAttempt
  assert.equal(attempt.approve_attempt_id, 'c'.repeat(32))

  const pairing = { device_token: 'd'.repeat(32), approver: '11', paired_at: '2026-11-27T09:00:00.000Z' } satisfies PairingRecord
  assert.equal(pairing.approver, '11')

  const pairCode = { code: '123456', approver: '11', expires_at: '2026-11-27T09:10:00.000Z', used_at: null } satisfies PairCode
  assert.equal(pairCode.code, '123456')

  db.close()
})

test('§8 lens payload: the fixture matches the payload type', () => {
  const payload = {
    paired: true,
    queue_count: 1,
    cards: [
      {
        kind: 'human',
        id: 12,
        amount_display: '7,800 USDC',
        payee: 'Test Vendor A',
        reason: 'Q4 hosting',
        requester: 'Test requester',
        created_at_display: '14:32',
        state: 'pending',
        terms_hash: 'a'.repeat(64),
        payee_status: 'known',
        payee_last_amount_display: '2,400 USDC',
        cap_share_pct: 78,
        why_asked: false,
      },
    ],
    window: { request_id: 12, kind: 'approve', step: 1, steps: 2 },
    heard: { text: 'approve', delay_ms: 420, action: 'approve', expires_at: '2026-11-27T10:00:03.000Z' },
    last_event: {
      kind: 'approved',
      request_id: 12,
      amount_display: '7,800 USDC',
      payee: 'Test Vendor A',
      decided_at_display: '14:32',
      queue_count: 0,
    },
    last_decision: { request_id: 12, state: 'approved', decided_at_display: '14:32' },
    server_time: '2026-11-27T10:00:03.000Z',
    version: '0123456789abcdef',
  } satisfies LensPayload

  assert.equal(payload.paired, true)
  assert.equal(payload.cards[0]?.payee_status, 'known')
  assert.equal(payload.cards[0]?.cap_share_pct, 78)
  assert.equal(payload.window?.steps, 2)
  assert.equal(payload.heard?.action, 'approve')
  assert.equal(payload.last_event.kind, 'approved')
  assert.equal(payload.last_decision?.state, 'approved')
  assert.equal(payload.version, '0123456789abcdef')
})

test('§9 refusal codes: every code has its contract HTTP status and log shape', () => {
  assert.deepEqual([...REFUSAL_CODES], [
    'OVER_CAP',
    'NOT_APPROVER',
    'NOT_REQUESTER',
    'NOT_ORIGINAL_REQUESTER',
    'ALREADY_DECIDED',
    'STALE_TERMS',
    'BAD_SIGNATURE',
    'BAD_FORMAT',
    'DUPLICATE_REQUEST_KEY',
    'ALREADY_CONSUMED',
    'PAIR_LOCKED',
    'NOT_PAIRED',
    'BAD_PAIR_CODE',
    'VOIDED_AFTER_EDIT',
    'HELD_AFTER_APPROVAL',
    'NOTE_NOT_ALLOWED',
    'TRANSFER_MISMATCH',
  ])
  assert.deepEqual(REFUSAL_HTTP_STATUS, {
    OVER_CAP: 422,
    NOT_APPROVER: 403,
    NOT_REQUESTER: 403,
    NOT_ORIGINAL_REQUESTER: 403,
    ALREADY_DECIDED: 409,
    STALE_TERMS: 409,
    BAD_SIGNATURE: 401,
    BAD_FORMAT: 422,
    DUPLICATE_REQUEST_KEY: 409,
    ALREADY_CONSUMED: 409,
    PAIR_LOCKED: 403,
    NOT_PAIRED: 401,
    BAD_PAIR_CODE: 401,
    VOIDED_AFTER_EDIT: 409,
    HELD_AFTER_APPROVAL: 409,
    NOTE_NOT_ALLOWED: 409,
    TRANSFER_MISMATCH: 409,
  })

  const refusal = {
    at: '2026-11-27T10:00:00.000Z',
    code: 'OVER_CAP',
    http_status: 422,
    request_id: 12,
    actor: '22',
    source: 'telegram',
  } satisfies RefusalRecord
  assert.equal(refusal.http_status, REFUSAL_HTTP_STATUS[refusal.code])

  const db = openSchema()
  assert.deepEqual(columnNames(db, 'refusals'), ['id', 'at', 'code', 'http_status', 'request_id', 'actor', 'source', 'terms_hash', 'grant_id'])
  db.close()
})

test('§12 W5 path-safe parameters: every route parameter is digits or lower-case hex', () => {
  assert.deepEqual([...ROUTE_PARAM_KINDS], ['digits', 'hex'])
  assert.equal(ROUTE_PARAM_PATTERNS.digits.test('12'), true)
  assert.equal(ROUTE_PARAM_PATTERNS.digits.test('12a'), false)
  assert.equal(ROUTE_PARAM_PATTERNS.digits.test('-1'), false)
  assert.equal(ROUTE_PARAM_PATTERNS.hex.test('0123456789abcdef'), true)
  assert.equal(ROUTE_PARAM_PATTERNS.hex.test('0123456789ABCDEF'), false)
  assert.equal(ROUTE_PARAM_PATTERNS.hex.test('not-a-hash'), false)
  assert.equal(isPathSafeParam('digits', '12'), true)
  assert.equal(isPathSafeParam('hex', '0123456789abcdef'), true)
  assert.equal(isPathSafeParam('hex', 'not a hash'), false)

  const routes = new Map(ROUTES.map((route) => [`${route.method} ${route.path}`, route]))
  assert.equal(routes.get('GET /api/lens')?.query_params.after, 'hex')
  assert.equal(routes.get('POST /api/requests/:id/decision')?.path_params.id, 'digits')
  assert.equal(routes.get('POST /api/voice')?.query_params.request_id, 'digits')
  assert.equal(routes.get('POST /api/voice')?.query_params.terms_hash, 'hex')
  assert.equal(routes.get('GET /api/requests/:id/grant')?.path_params.id, 'digits')
  assert.equal(routes.get('GET /api/requests/:id/grant')?.query_params.terms_hash, 'hex')
  assert.equal(routes.get('POST /api/requests/:id/consume')?.path_params.id, 'digits')

  for (const route of ROUTES) {
    for (const kind of [...Object.values(route.path_params), ...Object.values(route.query_params)]) {
      assert.ok((ROUTE_PARAM_KINDS as readonly string[]).includes(kind), `${route.method} ${route.path} has a free-text parameter`)
    }
  }
})
