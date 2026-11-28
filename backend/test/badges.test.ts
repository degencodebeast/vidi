import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { capSharePct, trustBadges } from '../src/badges.ts'
import { CURRENCY_CAPS_MINOR, type Currency } from '../src/contract.ts'
import { createSchema } from '../src/schema.ts'
import { DecisionStore } from '../src/store.ts'
import { SEED_REQUESTER, SEED_TEST_LABEL, parseSeedArgs, seedKnownPayee } from '../src/seedKnownPayee.ts'
import { termsHash } from '../src/terms.ts'

const CHAT = -100
const AT = '2026-11-27T10:00:00.000Z'

type RequestInput = {
  id?: number
  chatId?: number
  payee?: string
  amountMinor?: number
  currency?: Currency
  state?: string
  requester?: string
  reason?: string
  grant?: boolean
}

function newDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:')
  createSchema(db)
  return db
}

/** A real store on a temp file, plus a second read handle for the badge query and row checks. */
function seedFixture(): { store: DecisionStore; reader: DatabaseSync; close: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'aoh-seed-'))
  const path = join(dir, 'db.sqlite')
  const store = new DecisionStore(path)
  const reader = new DatabaseSync(path)
  return {
    store,
    reader,
    close: () => {
      reader.close()
      store.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

/** A live request through the store, as intake would create it. */
function liveRequest(store: DecisionStore, input: { chatId?: number; payee?: string; amountMinor?: number; requestId?: number }): number {
  const result = store.create({
    chatId: input.chatId ?? CHAT,
    requester: 'Test requester',
    requesterKind: 'human',
    terms: { amountMinor: input.amountMinor ?? 7_800_000_000, currency: 'USDC', payee: input.payee ?? 'Test Vendor A', reason: 'Q4 hosting' },
    now: new Date(AT),
    valid: true,
    actor: 'Test requester',
    source: 'telegram',
    ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
  })
  return result.requestId
}

/** Inserts one canonical request row (and its version and, when it reached approval, its grant). */
function addRequest(db: DatabaseSync, input: RequestInput = {}): number {
  const {
    id,
    chatId = CHAT,
    payee = 'Test Vendor A',
    amountMinor = 7_800_000_000,
    currency = 'USDC',
    state = 'pending',
    requester = 'Test requester',
    reason = 'Q4 hosting',
    grant = state === 'approved' || state === 'consumed',
  } = input
  const hash = termsHash({ amountMinor, currency, payee, reason })
  const insert =
    id === undefined
      ? db.prepare(
          `INSERT INTO requests (requester, requester_kind, amount_minor, currency, payee, reason, terms_hash, state, chat_id, created_at)
           VALUES (?, 'human', ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
      : db.prepare(
          `INSERT INTO requests (id, requester, requester_kind, amount_minor, currency, payee, reason, terms_hash, state, chat_id, created_at)
           VALUES (?, ?, 'human', ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
  const { lastInsertRowid } =
    id === undefined
      ? insert.run(requester, amountMinor, currency, payee, reason, hash, state, chatId, AT)
      : insert.run(id, requester, amountMinor, currency, payee, reason, hash, state, chatId, AT)
  const requestId = Number(lastInsertRowid)
  db.prepare(
    `INSERT INTO request_versions (request_id, version, amount_minor, currency, payee, reason, terms_hash, at, "by")
     VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(requestId, amountMinor, currency, payee, reason, hash, AT, requester)
  if (grant) {
    const grantId = createHash('sha256').update(`grant:${requestId}:${hash}`).digest('hex').slice(0, 32)
    db.prepare(
      `INSERT INTO grants (grant_id, request_id, version, terms_hash, decided_by, decided_at, consumed_at, receipt_ref, revoked_at)
       VALUES (?, ?, 1, ?, 'approver', ?, ?, ?, ?)`,
    ).run(grantId, requestId, hash, AT, state === 'consumed' ? AT : null, state === 'consumed' ? 'receipt-test' : null, state === 'held' ? AT : null)
  }
  return requestId
}

/** Amends a request: updates its current terms and appends the next version row. */
function amendRequest(
  db: DatabaseSync,
  requestId: number,
  input: { version: number; payee?: string; amountMinor?: number; currency?: Currency; reason?: string; state?: string },
): void {
  const current = db
    .prepare('SELECT requester, payee, amount_minor, currency, reason FROM requests WHERE id = ?')
    .get(requestId) as { requester: string; payee: string; amount_minor: number; currency: Currency; reason: string }
  const payee = input.payee ?? current.payee
  const amountMinor = input.amountMinor ?? current.amount_minor
  const currency = input.currency ?? current.currency
  const reason = input.reason ?? current.reason
  const hash = termsHash({ amountMinor, currency, payee, reason })
  db.prepare('UPDATE requests SET payee = ?, amount_minor = ?, currency = ?, reason = ?, terms_hash = ?, state = ? WHERE id = ?').run(
    payee,
    amountMinor,
    currency,
    reason,
    hash,
    input.state ?? 'pending',
    requestId,
  )
  db.prepare(
    `INSERT INTO request_versions (request_id, version, amount_minor, currency, payee, reason, terms_hash, at, "by")
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(requestId, input.version, amountMinor, currency, payee, reason, hash, AT, current.requester)
}

function badgesFor(db: DatabaseSync, requestId: number) {
  const row = db
    .prepare('SELECT id, chat_id, payee, amount_minor, currency FROM requests WHERE id = ?')
    .get(requestId) as { id: number; chat_id: number; payee: string; amount_minor: number; currency: Currency }
  return trustBadges(db, row)
}

function badgeFor(db: DatabaseSync, payee: string, requestId = 1_000) {
  return trustBadges(db, { id: requestId, chat_id: CHAT, payee, amount_minor: 7_800_000_000, currency: 'USDC' })
}

test('§10 payee_status: an earlier approved request to the same canonical payee in this group is known', () => {
  const db = newDb()
  addRequest(db, { id: 1, payee: 'Test Vendor A', amountMinor: 2_400_000_000, state: 'approved' })
  const subject = addRequest(db, { id: 2, payee: '  test   vendor   a ', amountMinor: 7_800_000_000 })
  const badges = badgesFor(db, subject)
  assert.equal(badges.payee_status, 'known')
  assert.equal(badges.payee_last_amount_display, '2,400 USDC')
  assert.equal(badges.cap_share_pct, 78)
  db.close()
})

test('§10 payee_status: consumed history is known; pending, refused, other-group and never-approved history is new', () => {
  const db = newDb()
  addRequest(db, { id: 1, payee: 'Vendor B', state: 'consumed' })
  addRequest(db, { id: 2, chatId: -200, payee: 'Vendor C', state: 'approved' })
  addRequest(db, { id: 3, payee: 'Vendor D', state: 'pending' })
  addRequest(db, { id: 4, payee: 'Vendor E', state: 'refused' })
  addRequest(db, { id: 5, payee: 'Vendor F', state: 'held', grant: false })

  assert.equal(badgeFor(db, 'Vendor B').payee_status, 'known')
  assert.equal(badgeFor(db, 'Vendor C').payee_status, 'new')
  assert.equal(badgeFor(db, 'Vendor D').payee_status, 'new')
  assert.equal(badgeFor(db, 'Vendor E').payee_status, 'new')
  assert.equal(badgeFor(db, 'Vendor F').payee_status, 'new')
  assert.equal(badgeFor(db, 'Never Seen').payee_status, 'new')
  assert.equal(badgeFor(db, 'Never Seen').payee_last_amount_display, undefined)
  db.close()
})

test('§10 payee_status: a request approved and then held still counts, because it reached approved', () => {
  const db = newDb()
  addRequest(db, { id: 1, payee: 'Vendor G', state: 'held', grant: true })
  assert.equal(badgeFor(db, 'Vendor G').payee_status, 'known')
  db.close()
})

test('§10 payee_last_amount_display: the latest qualifying prior request supplies the amount', () => {
  const db = newDb()
  addRequest(db, { id: 1, payee: 'Vendor H', amountMinor: 2_400_000_000, state: 'approved' })
  addRequest(db, { id: 2, payee: 'Vendor H', amountMinor: 9_999_000_000, state: 'pending' })
  addRequest(db, { id: 3, payee: 'Vendor H', amountMinor: 3_900_000_000, state: 'approved' })
  addRequest(db, { id: 4, payee: 'Vendor H', amountMinor: 8_888_000_000, state: 'refused' })
  const subject = addRequest(db, { id: 5, payee: 'Vendor H', amountMinor: 7_800_000_000 })
  const badges = badgesFor(db, subject)
  assert.equal(badges.payee_status, 'known')
  assert.equal(badges.payee_last_amount_display, '3,900 USDC')
  db.close()
})

test('§10 cap_share_pct: round(100 * amount_minor / cap_minor) for the request currency', () => {
  assert.equal(capSharePct({ amountMinor: 7_800_000_000, currency: 'USDC' }), 78)
  assert.equal(capSharePct({ amountMinor: 2_150_000_000, currency: 'USDC' }), 22)
  assert.equal(capSharePct({ amountMinor: 4_200_000_000, currency: 'USDC' }), 42)
  assert.equal(capSharePct({ amountMinor: 10, currency: 'USD' }), 10)
  assert.equal(capSharePct({ amountMinor: 8, currency: 'USD' }), 8)
  assert.equal(capSharePct({ amountMinor: 50_000_000, currency: 'USDC' }), 1)

  const db = newDb()
  const badges = badgeFor(db, 'Vendor I')
  assert.equal(badges.payee_status, 'new')
  assert.equal(badges.cap_share_pct, 78)
  db.close()
})

test('§1 per-request cap: cap_share_pct uses the USDC and USD per-request caps, never a daily cap', () => {
  assert.equal(CURRENCY_CAPS_MINOR.USDC, 10_000_000_000)
  assert.equal(CURRENCY_CAPS_MINOR.USD, 100)
  assert.equal(capSharePct({ amountMinor: CURRENCY_CAPS_MINOR.USDC, currency: 'USDC' }), 100)
  assert.equal(capSharePct({ amountMinor: CURRENCY_CAPS_MINOR.USD, currency: 'USD' }), 100)
  assert.equal(capSharePct({ amountMinor: 1_000_000_000, currency: 'USDC' }), 10)
  assert.equal(capSharePct({ amountMinor: 1, currency: 'USD' }), 1)
})

test('§10 seed: labelled history makes the next request #12 a known payee with the last amount', () => {
  const { store, reader, close } = seedFixture()
  const input = { chatId: CHAT, payee: 'Test Vendor A', amountMinor: 2_400_000_000, currency: 'USDC' as const, nextRequestId: 12, now: new Date(AT) }
  const first = seedKnownPayee(store, input)
  assert.equal(first.created, true)
  assert.ok(first.requestId < 12, 'seeded history sits before #12')
  assert.equal(first.labelled, SEED_TEST_LABEL)
  assert.match(SEED_TEST_LABEL, /test data/i)
  assert.match(SEED_TEST_LABEL, /No real payments/i)

  const seeded = store.get(first.requestId)
  assert.ok(seeded)
  assert.equal(seeded.requester, SEED_REQUESTER)
  assert.match(seeded.reason, /test data/i)
  assert.match(seeded.reason, /No real payments/i)
  assert.match(seeded.requestKey ?? '', /^seed-test-data:/)
  assert.equal(seeded.state, 'consumed')
  assert.equal(seeded.amountMinor, 2_400_000_000)
  assert.equal(seeded.currency, 'USDC')

  const subject = liveRequest(store, {})
  assert.equal(subject, 12, 'the next live request is #12')
  const badges = badgesFor(reader, subject)
  assert.equal(badges.payee_status, 'known')
  assert.equal(badges.payee_last_amount_display, '2,400 USDC')
  assert.equal(badges.cap_share_pct, 78)

  const again = seedKnownPayee(store, input)
  assert.deepEqual(again, { requestId: first.requestId, created: false, requestKey: first.requestKey, labelled: SEED_TEST_LABEL })
  const count = reader.prepare('SELECT COUNT(*) AS n FROM requests').get() as { n: number }
  assert.equal(Number(count.n), 2)
  close()
})

test('seed known payee with a chosen payee and amount keeps next request 12', () => {
  assert.deepEqual(parseSeedArgs(['db.sqlite', '-100']), { dbPath: 'db.sqlite', chatIdText: '-100', payee: 'Test Vendor A', amountMinor: 2_400_000_000 })
  const args = parseSeedArgs(['db.sqlite', '-100', '--payee', 'Northwind Hosting', '--amount', '24'])
  assert.ok(args)
  assert.equal(args.payee, 'Northwind Hosting')
  assert.equal(args.amountMinor, 24_000_000)
  assert.equal(parseSeedArgs(['--payee', 'Northwind Hosting', '--amount', '24', 'db.sqlite', '-100'])?.dbPath, 'db.sqlite')
  for (const bad of [['d', '-1', '--amount', '0'], ['d', '-1', '--amount', 'x'], ['d', '-1', '--payee'], ['d', '-1', '--payee', ' '], ['d', '-1', '--other', 'v']]) {
    assert.equal(parseSeedArgs(bad), null, bad.join(' '))
  }
  for (const bad of [['d', '-1', '--payee', '--amount', '5'], ['d', '-1', '--payee', 'A', '--payee', 'B'], ['d', '-1', '--amount', '5', '--amount', '6'], ['d', '-1', '--amount', '--payee', 'A']]) {
    assert.equal(parseSeedArgs(bad), null, bad.join(' '))
  }
  const unsafe = ['Acme: Inc', 'Bad\u0007Name', 'Line\nBreak', 'Bidi\u202Ename', 'N'.repeat(41)]
  for (const payee of unsafe) assert.equal(parseSeedArgs(['d', '-1', '--payee', payee]), null, JSON.stringify(payee))
  assert.equal(parseSeedArgs(['d', '-1', '--payee', 'N'.repeat(40)])?.payee, 'N'.repeat(40))
  assert.equal(parseSeedArgs(['d', '-1', '--amount', '10000'])?.amountMinor, 10_000_000_000)
  assert.equal(parseSeedArgs(['d', '-1', '--amount', '10000.000001']), null, 'above the USDC cap')
  const { store, reader, close } = seedFixture()
  const seeded = seedKnownPayee(store, { chatId: CHAT, payee: args.payee, amountMinor: args.amountMinor, currency: 'USDC', nextRequestId: 12, now: new Date(AT) })
  assert.ok(seeded.requestId < 12)
  const subject = liveRequest(store, { payee: 'Northwind Hosting', amountMinor: 12_000_000 })
  assert.equal(subject, 12, 'the next live request is #12')
  const badges = badgesFor(reader, subject)
  assert.equal(badges.payee_status, 'known')
  assert.equal(badges.payee_last_amount_display, '24 USDC')
  close()
})

test('§12 W1 seed: the seeded request reaches consumed through the module, so consume set the grant row', () => {
  const { store, close } = seedFixture()
  const result = seedKnownPayee(store, { chatId: CHAT, payee: 'Test Vendor A', amountMinor: 2_400_000_000, currency: 'USDC', nextRequestId: 12, now: new Date(AT) })
  const grants = store.grants(result.requestId)
  assert.equal(grants.length, 1)
  assert.equal(grants[0]?.consumed_at, AT)
  assert.equal(grants[0]?.receipt_ref, SEED_REQUESTER)
  assert.equal(store.versions(result.requestId).length, 1)
  close()
})

test('§10 seed: ids 1 to 11 all taken fails loudly instead of pushing the next live request to #13', () => {
  const { store, close } = seedFixture()
  for (let id = 1; id <= 11; id += 1) liveRequest(store, { requestId: id, payee: `Vendor ${id}` })
  assert.throws(
    () => seedKnownPayee(store, { chatId: CHAT, payee: 'Test Vendor A', amountMinor: 2_400_000_000, currency: 'USDC', nextRequestId: 12, now: new Date(AT) }),
    /no free id/i,
  )
  assert.equal(liveRequest(store, {}), 12, 'a failed seed leaves #12 for the next live request')
  close()
})

test('§10 payee_status: an approved request amended to a new payee reports the new payee as new and the old one as known', () => {
  const db = newDb()
  addRequest(db, { id: 1, payee: 'Test Vendor A', amountMinor: 2_400_000_000, state: 'approved' })
  amendRequest(db, 1, { version: 2, payee: 'Untrusted Vendor Z', state: 'pending', reason: 'Q4 hosting, vendor moved' })

  const newPayee = addRequest(db, { id: 2, payee: 'Untrusted Vendor Z', amountMinor: 7_800_000_000 })
  const newBadges = badgesFor(db, newPayee)
  assert.equal(newBadges.payee_status, 'new', 'the amended, never-approved payee is not known')
  assert.equal(newBadges.payee_last_amount_display, undefined)

  const oldPayee = addRequest(db, { id: 3, payee: 'Test Vendor A', amountMinor: 7_800_000_000 })
  const oldBadges = badgesFor(db, oldPayee)
  assert.equal(oldBadges.payee_status, 'known', 'the approved version still counts for the old payee')
  assert.equal(oldBadges.payee_last_amount_display, '2,400 USDC')
  db.close()
})

test('§10 payee_last_amount_display: an approved amount stays the approved amount after a later amend', () => {
  const db = newDb()
  addRequest(db, { id: 1, payee: 'Test Vendor A', amountMinor: 2_400_000_000, state: 'approved' })
  amendRequest(db, 1, { version: 2, amountMinor: 9_500_000_000, state: 'pending', reason: 'Q4 hosting, more space' })

  const subject = addRequest(db, { id: 2, payee: 'Test Vendor A', amountMinor: 7_800_000_000 })
  const badges = badgesFor(db, subject)
  assert.equal(badges.payee_status, 'known')
  assert.equal(badges.payee_last_amount_display, '2,400 USDC', 'never the unapproved amended amount')
  db.close()
})

test('§10 seed: two distinct groups seed independently and both see a known payee', () => {
  const { store, reader, close } = seedFixture()
  const common = { payee: 'Test Vendor A', amountMinor: 2_400_000_000, currency: 'USDC' as const, nextRequestId: 12, now: new Date(AT) }

  const groupA = seedKnownPayee(store, { ...common, chatId: -100 })
  assert.equal(groupA.created, true)
  assert.ok(groupA.requestId < 12)

  const groupB = seedKnownPayee(store, { ...common, chatId: -200 })
  assert.equal(groupB.created, true, 'a second group is not treated as an already-seeded request')
  assert.ok(groupB.requestId < 12)
  assert.notEqual(groupB.requestId, groupA.requestId)
  assert.notEqual(groupB.requestKey, groupA.requestKey)

  const subjectB = liveRequest(store, { chatId: -200 })
  assert.equal(subjectB, 12)
  const badgesB = badgesFor(reader, subjectB)
  assert.equal(badgesB.payee_status, 'known')
  assert.equal(badgesB.payee_last_amount_display, '2,400 USDC')

  const subjectA = liveRequest(store, { chatId: -100 })
  assert.equal(badgesFor(reader, subjectA).payee_status, 'known')

  const againB = seedKnownPayee(store, { ...common, chatId: -200 })
  assert.equal(againB.created, false)
  assert.equal(againB.requestId, groupB.requestId)
  close()
})
