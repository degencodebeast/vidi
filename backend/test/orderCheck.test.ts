import { test } from 'node:test'
import assert from 'node:assert/strict'
import { REFUSAL_HTTP_STATUS, type RefusalCode } from '../src/contract.ts'
import {
  emptyGate,
  reduce,
  type DecisionEvent,
  type Gate,
  type Outcome,
  type OutcomeState,
  type TimerEvent,
} from '../src/decision.ts'

const DEPTH = 8
const REQUEST_ID = 12

type TimerSearchEvent = TimerEvent & { version: number }
type SearchEvent = Exclude<DecisionEvent, TimerEvent> | TimerSearchEvent
type Reducer = (gate: Gate, event: DecisionEvent) => { gate: Gate; outcome: Outcome }

type Attempt = { id: string; version: number }

type ModelState = 'pending' | 'approving' | 'approved' | 'held' | 'consumed' | 'refused'

type ModelGrant = {
  grantId: string
  version: number
  termsHash: string
  consumed: boolean
  revoked: boolean
  voided: boolean
}

/**
 * An independent model of the contract rows, kept apart from the reducer. The check advances this
 * model, compares the reducer's outcome with it, and then compares every field the store persists:
 * state, version, live attempt and each grant's ends. A reducer that keeps its own old state can
 * therefore not satisfy its own answer.
 */
type Model = {
  exists: boolean
  state: ModelState
  version: number
  termsHash: string
  liveAttemptId: string | null
  liveAttemptVersion: number | null
  grants: ModelGrant[]
}

type SearchNode = {
  model: Model
  gate: Gate
  pending: Attempt[]
  attemptsMade: number
  grantIssuedAt: Map<string, number>
  lastHoldOrAmendStep: number | null
}

type Failure = { message: string; path: string[] }

type CheckResult = {
  failure: Failure | null
  transitions: number
  states: number
  maxStep: number
  nodesAtDepth: number
  grantAnswers: Set<string>
  pairs: Set<string>
}

type Expectation = { status: number; state: OutcomeState; code: RefusalCode | null; applied: boolean }

const NO_ROW = 'no_row'
type Row = Expectation | typeof NO_ROW

function hashForVersion(version: number): string {
  return version.toString(16).padStart(2, '0').repeat(32)
}

function otherHash(termsHash: string): string {
  return termsHash === hashForVersion(1) ? hashForVersion(2) : hashForVersion(1)
}

function staleHashFor(model: Model): string {
  return model.termsHash === hashForVersion(2) ? hashForVersion(1) : hashForVersion(2)
}

function fakeAt(step: number): string {
  return new Date(Date.UTC(2026, 10, 27, 10, 0, step % 60, 0)).toISOString()
}

function refusalOutcome(code: RefusalCode, applied = false): Expectation {
  return { status: REFUSAL_HTTP_STATUS[code], state: 'refused', code, applied }
}

function semanticOutcome(status: number, state: OutcomeState, applied = false): Expectation {
  return { status, state, code: null, applied }
}

function isStale(model: Model, event: { termsHash?: string; version?: number }): boolean {
  if (event.termsHash !== undefined && event.termsHash !== model.termsHash) return true
  if (event.version !== undefined && event.version !== model.version) return true
  return false
}

function endActiveGrants(model: Model, kind: 'revoked' | 'voided'): ModelGrant[] {
  return model.grants.map((grant) => {
    if (grant.version !== model.version || grant.termsHash !== model.termsHash) return grant
    if (grant.consumed || grant.revoked || grant.voided) return grant
    return kind === 'revoked' ? { ...grant, revoked: true } : { ...grant, voided: true }
  })
}

/** The next model state and the answer the contract row requires. Derived from the model only. */
function applyModel(model: Model, event: SearchEvent): { model: Model; expected: Row } {
  switch (event.type) {
    case 'approve': {
      if (isStale(model, event)) {
        if (model.state === 'consumed') return { model, expected: refusalOutcome('ALREADY_CONSUMED') }
        if (model.state === 'refused') return { model, expected: refusalOutcome('ALREADY_DECIDED') }
        return { model, expected: refusalOutcome('STALE_TERMS') }
      }
      switch (model.state) {
        case 'pending':
          return {
            model: {
              ...model,
              state: 'approving',
              liveAttemptId: event.attemptId,
              liveAttemptVersion: model.version,
            },
            expected: semanticOutcome(200, 'approving', true),
          }
        case 'approving':
        case 'approved':
        case 'held':
          return { model, expected: refusalOutcome('ALREADY_DECIDED') }
        case 'consumed':
          return { model, expected: refusalOutcome('ALREADY_CONSUMED') }
        case 'refused':
          return { model, expected: refusalOutcome('ALREADY_DECIDED') }
      }
      return { model, expected: NO_ROW }
    }
    case 'cancel': {
      if (model.state === 'approving') {
        return {
          model: { ...model, state: 'pending', liveAttemptId: null, liveAttemptVersion: null },
          expected: semanticOutcome(200, 'pending', true),
        }
      }
      return { model, expected: semanticOutcome(200, model.state, false) }
    }
    case 'hold': {
      if (isStale(model, event)) {
        if (model.state === 'consumed') return { model, expected: refusalOutcome('ALREADY_CONSUMED') }
        if (model.state === 'refused') return { model, expected: refusalOutcome('ALREADY_DECIDED') }
        return { model, expected: refusalOutcome('STALE_TERMS') }
      }
      switch (model.state) {
        case 'pending':
        case 'approving':
          return {
            model: { ...model, state: 'held', liveAttemptId: null, liveAttemptVersion: null },
            expected: semanticOutcome(200, 'held', true),
          }
        case 'approved':
          return {
            model: {
              ...model,
              state: 'held',
              liveAttemptId: null,
              liveAttemptVersion: null,
              grants: endActiveGrants(model, 'revoked'),
            },
            expected: semanticOutcome(200, 'held', true),
          }
        case 'held':
        case 'refused':
          return { model, expected: refusalOutcome('ALREADY_DECIDED') }
        case 'consumed':
          return { model, expected: refusalOutcome('ALREADY_CONSUMED') }
      }
      return { model, expected: NO_ROW }
    }
    case 'amend': {
      if (model.state === 'consumed') return { model, expected: refusalOutcome('ALREADY_CONSUMED') }
      if (model.state === 'refused') return { model, expected: refusalOutcome('ALREADY_DECIDED') }
      const toVersion = model.version + 1
      const voiding = model.state === 'approved'
      if (event.overCap) {
        return {
          model: {
            ...model,
            state: 'refused',
            version: toVersion,
            termsHash: event.termsHash,
            liveAttemptId: null,
            liveAttemptVersion: null,
            grants: voiding ? endActiveGrants(model, 'voided') : model.grants,
          },
          expected: refusalOutcome('OVER_CAP', true),
        }
      }
      return {
        model: {
          ...model,
          state: 'pending',
          version: toVersion,
          termsHash: event.termsHash,
          liveAttemptId: null,
          liveAttemptVersion: null,
          grants: voiding ? endActiveGrants(model, 'voided') : model.grants,
        },
        expected: semanticOutcome(200, 'pending', true),
      }
    }
    case 'timer': {
      if (model.state === 'approving' && model.liveAttemptId === event.attemptId) {
        const grant: ModelGrant = {
          grantId: event.grantId,
          version: model.version,
          termsHash: model.termsHash,
          consumed: false,
          revoked: false,
          voided: false,
        }
        return {
          model: {
            ...model,
            state: 'approved',
            liveAttemptId: null,
            liveAttemptVersion: null,
            grants: [...model.grants, grant],
          },
          expected: semanticOutcome(200, 'approved', true),
        }
      }
      return { model, expected: semanticOutcome(200, 'no_live_attempt', false) }
    }
    case 'consume': {
      const grant = model.grants.find((row) => row.grantId === event.grantId)
      if (grant !== undefined) {
        if (grant.consumed) return { model, expected: semanticOutcome(409, 'already_consumed') }
        if (grant.revoked) return { model, expected: semanticOutcome(409, 'held_after_approval') }
        if (grant.voided) return { model, expected: semanticOutcome(409, 'voided_after_edit') }
        if (grant.termsHash !== event.termsHash) return { model, expected: semanticOutcome(409, 'stale_terms') }
        if (model.state === 'approved' && model.termsHash === event.termsHash) {
          return {
            model: {
              ...model,
              state: 'consumed',
              grants: model.grants.map((row) =>
                row.grantId === grant.grantId ? { ...row, consumed: true } : row,
              ),
            },
            expected: semanticOutcome(200, 'consumed', true),
          }
        }
        return { model, expected: semanticOutcome(409, 'stale_terms') }
      }
      if (model.state === 'refused') return { model, expected: semanticOutcome(409, 'refused') }
      if (event.termsHash !== model.termsHash) return { model, expected: semanticOutcome(409, 'stale_terms') }
      if (model.state === 'approving') return { model, expected: semanticOutcome(409, 'approving') }
      if (model.state === 'held') return { model, expected: semanticOutcome(403, 'held') }
      return { model, expected: semanticOutcome(404, 'unknown') }
    }
    default:
      return { model, expected: NO_ROW }
  }
}

/** Contract section 5 answer order, from the model. The latest grant issued for a repeated hash decides. */
function modelCheckGrant(model: Model, termsHash: string): Row {
  if (!termsHash) return semanticOutcome(400, 'bad_request')
  if (!model.exists) return semanticOutcome(404, 'unknown')

  const consumed = model.grants.some((grant) => grant.termsHash === termsHash && grant.consumed)
  if (consumed) return semanticOutcome(409, 'already_consumed')

  if (termsHash !== model.termsHash) {
    const grant = [...model.grants].reverse().find((row) => row.termsHash === termsHash)
    if (grant !== undefined) {
      if (grant.revoked) return semanticOutcome(409, 'held_after_approval')
      if (grant.voided) return semanticOutcome(409, 'voided_after_edit')
    }
  }

  if (model.state === 'refused') return semanticOutcome(409, 'refused')

  if (termsHash === model.termsHash) {
    switch (model.state) {
      case 'pending':
      case 'approving':
        return semanticOutcome(202, 'pending')
      case 'approved':
        return semanticOutcome(200, 'granted')
      case 'held':
        return semanticOutcome(403, 'held')
      case 'consumed':
        return semanticOutcome(409, 'already_consumed')
    }
  }

  return semanticOutcome(409, 'stale_terms')
}

function mismatch(outcome: Outcome, expected: Expectation): string | null {
  if (outcome.status !== expected.status) return `status ${outcome.status}, expected ${expected.status}`
  if (outcome.state !== expected.state) return `state ${outcome.state}, expected ${expected.state}`
  if ((outcome.code ?? null) !== expected.code) {
    return `code ${outcome.code ?? 'null'}, expected ${expected.code ?? 'null'}`
  }
  if (outcome.applied !== expected.applied) return `applied ${outcome.applied}, expected ${expected.applied}`
  return null
}

/** Every field the store persists must match the model, not just the answer. */
function modelMismatch(model: Model, gate: Gate): string | null {
  if (model.exists !== gate.exists) return `exists ${gate.exists}, expected ${model.exists}`
  if (model.state !== gate.state) return `state ${gate.state}, expected ${model.state}`
  if (model.version !== gate.version) return `version ${gate.version}, expected ${model.version}`
  if (model.termsHash !== gate.termsHash) {
    return `terms hash ${gate.termsHash.slice(0, 2)}, expected ${model.termsHash.slice(0, 2)}`
  }

  const liveId = gate.liveAttempt?.attemptId ?? null
  if (liveId !== model.liveAttemptId) {
    return `live attempt ${liveId ?? 'none'}, expected ${model.liveAttemptId ?? 'none'}`
  }
  if (
    gate.liveAttempt !== null &&
    model.liveAttemptVersion !== null &&
    gate.liveAttempt.version !== model.liveAttemptVersion
  ) {
    return `live attempt version ${gate.liveAttempt.version}, expected ${model.liveAttemptVersion}`
  }

  if (gate.grants.length !== model.grants.length) {
    return `${gate.grants.length} grants, expected ${model.grants.length}`
  }
  const byId = new Map(gate.grants.map((grant) => [grant.grantId, grant]))
  for (const expected of model.grants) {
    const actual = byId.get(expected.grantId)
    if (actual === undefined) return `grant ${expected.grantId} is missing`
    if (actual.version !== expected.version) {
      return `grant ${expected.grantId} version ${actual.version}, expected ${expected.version}`
    }
    if (actual.termsHash !== expected.termsHash) return `grant ${expected.grantId} has another terms hash`
    if ((actual.consumedAt !== null) !== expected.consumed) {
      return `grant ${expected.grantId} consumed ${actual.consumedAt !== null}, expected ${expected.consumed}`
    }
    if ((actual.revokedAt !== null) !== expected.revoked) {
      return `grant ${expected.grantId} revoked ${actual.revokedAt !== null}, expected ${expected.revoked}`
    }
    if ((actual.voidedAt !== null) !== expected.voided) {
      return `grant ${expected.grantId} voided ${actual.voidedAt !== null}, expected ${expected.voided}`
    }
  }

  return null
}

function startGate(): Gate {
  const created = reduce(emptyGate(), {
    type: 'create',
    requestId: REQUEST_ID,
    termsHash: hashForVersion(1),
    at: fakeAt(0),
    valid: true,
  })
  assert.equal(created.outcome.state, 'pending')
  return created.gate
}

function startModel(): Model {
  return {
    exists: true,
    state: 'pending',
    version: 1,
    termsHash: hashForVersion(1),
    liveAttemptId: null,
    liveAttemptVersion: null,
    grants: [],
  }
}

function startNode(): SearchNode {
  const gate = startGate()
  const model = startModel()
  assert.equal(modelMismatch(model, gate), null)
  return {
    model,
    gate,
    pending: [],
    attemptsMade: 0,
    grantIssuedAt: new Map(),
    lastHoldOrAmendStep: null,
  }
}

function approveEvent(attemptId: string, termsHash: string, version: number, step: number): SearchEvent {
  return {
    type: 'approve',
    attemptId,
    termsHash,
    version,
    paired: true,
    approver: true,
    actor: 'approver',
    at: fakeAt(step + 1),
  }
}

function cancelEvent(termsHash: string, version: number): SearchEvent {
  return { type: 'cancel', termsHash, version, paired: true, approver: true }
}

function holdEvent(termsHash: string, version: number, step: number): SearchEvent {
  return {
    type: 'hold',
    termsHash,
    version,
    approver: true,
    actor: 'approver',
    source: 'lens',
    at: fakeAt(step + 1),
  }
}

function amendEvent(termsHash: string, overCap: boolean, step: number): SearchEvent {
  return {
    type: 'amend',
    termsHash,
    overCap,
    originalRequester: true,
    actor: 'requester',
    source: 'telegram',
    at: fakeAt(step + 1),
  }
}

function consumeEvent(grantId: string, termsHash: string, step: number): SearchEvent {
  return {
    type: 'consume',
    grantId,
    termsHash,
    receiptRef: `receipt-${step + 1}`,
    at: fakeAt(step + 1),
  }
}

function eventsFor(node: SearchNode, step: number): SearchEvent[] {
  const model = node.model
  const nextAttemptId = `a${node.attemptsMade + 1}`
  const stale = staleHashFor(model)
  const events: SearchEvent[] = [
    approveEvent(nextAttemptId, model.termsHash, model.version, step),
    cancelEvent(model.termsHash, model.version),
    holdEvent(model.termsHash, model.version, step),
    amendEvent(hashForVersion(model.version + 1), false, step),
    amendEvent(hashForVersion(model.version + 1), true, step),
  ]

  // An amend back to the hash of an earlier version, so a later grant can share a hash with an
  // earlier one (contract section 5 step 4: the latest grant for that hash decides).
  if (model.version >= 2) {
    events.push(amendEvent(hashForVersion(model.version - 1), false, step))
  }

  for (const attempt of node.pending) {
    events.push({
      type: 'timer',
      attemptId: attempt.id,
      version: attempt.version,
      grantId: `g${model.grants.length + 1}`,
      at: fakeAt(step + 2),
    })
  }

  for (const grant of model.grants) {
    events.push(consumeEvent(grant.grantId, grant.termsHash, step))
    events.push(consumeEvent(grant.grantId, otherHash(grant.termsHash), step))
  }

  events.push(consumeEvent('g-unknown', model.termsHash, step))
  events.push(consumeEvent('g-unknown', stale, step))
  events.push(approveEvent(`${nextAttemptId}-stale`, stale, model.version, step))
  events.push(cancelEvent(stale, model.version))
  events.push(holdEvent(stale, model.version, step))

  return events
}

function describeEvent(event: SearchEvent): string {
  switch (event.type) {
    case 'approve':
      return `approve(${event.attemptId})`
    case 'cancel':
      return 'cancel'
    case 'hold':
      return 'hold'
    case 'amend':
      return event.overCap ? 'amend-over-cap' : 'amend'
    case 'timer':
      return `timer(${event.attemptId})`
    case 'consume':
      return `consume(${event.grantId},${event.termsHash.slice(0, 2)})`
    case 'why':
      return 'why'
    default:
      return event.type
  }
}

function structuralKey(node: SearchNode): string {
  const pending = node.pending
    .map((attempt) => ({ id: attempt.id, version: attempt.version }))
    .sort((left, right) => left.version - right.version || left.id.localeCompare(right.id))
  const grants = node.model.grants.map((grant) => ({
    grantId: grant.grantId,
    version: grant.version,
    termsHash: grant.termsHash,
    consumed: grant.consumed ? 1 : 0,
    revoked: grant.revoked ? 1 : 0,
    voided: grant.voided ? 1 : 0,
  }))
  return JSON.stringify({
    exists: node.model.exists,
    state: node.model.state,
    version: node.model.version,
    termsHash: node.model.termsHash,
    live: node.model.liveAttemptId,
    pending,
    grants,
  })
}

function advance(
  node: SearchNode,
  event: SearchEvent,
  model: Model,
  gate: Gate,
  outcome: Outcome,
  step: number,
): SearchNode {
  let pending = node.pending
  if (event.type === 'timer') pending = pending.filter((attempt) => attempt.id !== event.attemptId)

  let attemptsMade = node.attemptsMade
  if (event.type === 'approve' && model.liveAttemptId === event.attemptId) {
    pending = [...pending, { id: event.attemptId, version: model.version }]
    attemptsMade += 1
  }

  const grantIssuedAt = new Map(node.grantIssuedAt)
  for (const grant of model.grants) {
    if (!node.model.grants.some((before) => before.grantId === grant.grantId)) {
      grantIssuedAt.set(grant.grantId, step)
    }
  }

  let lastHoldOrAmendStep = node.lastHoldOrAmendStep
  if (outcome.applied && (event.type === 'hold' || event.type === 'amend')) {
    lastHoldOrAmendStep = step
  }

  return { model, gate, pending, attemptsMade, grantIssuedAt, lastHoldOrAmendStep }
}

function checkInvariants(node: SearchNode, event: SearchEvent, after: Gate, outcome: Outcome): string | null {
  const before = node.gate

  if (before.state === 'consumed' || before.state === 'refused') {
    if (after.state !== before.state) return `a final state ${before.state} changed to ${after.state}`
  }

  if (before.state === 'held' && event.type !== 'amend' && after.state !== 'held') {
    return `a held request reopened by ${event.type} to ${after.state}`
  }

  if (after.version < before.version) return 'the terms version went backwards'
  if (event.type === 'amend' && outcome.applied) {
    if (after.version !== before.version + 1) return 'an applied amend did not add exactly one version'
    if (after.termsHash !== event.termsHash) return 'an applied amend did not store the new terms hash'
  }

  if (after.state !== 'approving' && after.liveAttempt !== null) {
    return 'a live approve attempt survived outside approving'
  }

  const beforeGrants = new Map(before.grants.map((grant) => [grant.grantId, grant]))
  const afterGrants = new Map(after.grants.map((grant) => [grant.grantId, grant]))
  for (const [grantId, oldGrant] of beforeGrants) {
    const newGrant = afterGrants.get(grantId)
    if (newGrant === undefined) return `grant ${grantId} was lost`
    if (oldGrant.termsHash !== newGrant.termsHash || oldGrant.version !== newGrant.version) {
      return `grant ${grantId} had its terms rewritten`
    }
    if (oldGrant.consumedAt !== null && newGrant.consumedAt !== oldGrant.consumedAt) {
      return `grant ${grantId} had consumed_at rewritten`
    }
    if (oldGrant.consumedAt !== null && newGrant.receiptRef !== oldGrant.receiptRef) {
      return `grant ${grantId} had its receipt ref rewritten`
    }
    if (oldGrant.revokedAt !== null && newGrant.revokedAt !== oldGrant.revokedAt) {
      return `grant ${grantId} had revoked_at rewritten`
    }
    if (oldGrant.voidedAt !== null && newGrant.voidedAt !== oldGrant.voidedAt) {
      return `grant ${grantId} had voided_at rewritten`
    }
    const ends = [newGrant.consumedAt, newGrant.revokedAt, newGrant.voidedAt].filter((value) => value !== null).length
    if (ends > 1) return `grant ${grantId} holds ${ends} end records`
  }

  const consumed = after.grants.filter((grant) => grant.consumedAt !== null).length
  if (consumed > 1) return `${consumed} grants were consumed on one request`

  if (event.type === 'timer' && outcome.applied) {
    if (before.liveAttempt?.attemptId !== event.attemptId) {
      return `timer of ${event.attemptId} committed while ${before.liveAttempt?.attemptId ?? 'no attempt'} was live`
    }
    if (event.version !== before.version) {
      return `timer of version ${event.version} committed at version ${before.version}`
    }
    const grant = after.grants.find((row) => row.grantId === event.grantId)
    if (grant === undefined) return 'a timer committed without issuing a grant'
    if (grant.version !== before.version || grant.termsHash !== before.termsHash) {
      return 'a new grant is not bound to the current terms'
    }
  }

  if (after.grants.length > before.grants.length && !(event.type === 'timer' && outcome.applied)) {
    return `a grant was issued by ${event.type} without a live timer commit`
  }

  if (event.type === 'consume' && outcome.state === 'consumed' && outcome.applied) {
    const grant = after.grants.find((row) => row.grantId === event.grantId)
    if (grant === undefined || grant.consumedAt === null) return 'a consume did not mark its grant'
    if (grant.receiptRef !== event.receiptRef) return 'a consume did not store its receipt ref'
    const issuedAt = node.grantIssuedAt.get(event.grantId)
    if (issuedAt === undefined) return 'a consume used a grant that was never issued'
    if (node.lastHoldOrAmendStep !== null && node.lastHoldOrAmendStep > issuedAt) {
      return 'a consume succeeded after a later hold or amend'
    }
  }

  if (event.type === 'cancel' && !outcome.applied) {
    if (JSON.stringify(after) !== JSON.stringify(before)) return 'a cancel outside the window changed the gate'
  }

  if (event.type === 'timer' && outcome.state === 'no_live_attempt') {
    if (outcome.applied) return 'a non-live timer was applied'
    if (JSON.stringify(after) !== JSON.stringify(before)) return 'a non-live timer changed the gate'
  }

  return null
}

function checkAfterEvent(
  model: Model,
  gate: Gate,
  step: number,
  answers: Set<string>,
  reduceFn: Reducer,
): string | null {
  const hashes = new Set<string>()
  for (let version = 1; version <= model.version + 1; version += 1) hashes.add(hashForVersion(version))
  for (const grant of model.grants) hashes.add(grant.termsHash)

  for (const termsHash of hashes) {
    const result = reduceFn(gate, { type: 'check_grant', termsHash })
    const expected = modelCheckGrant(model, termsHash)
    if (expected === NO_ROW) return `no grant row for ${model.state} and ${termsHash.slice(0, 2)}`
    const difference = mismatch(result.outcome, expected)
    if (difference !== null) return `check grant ${termsHash.slice(0, 2)}: ${difference}`
    answers.add(`${result.outcome.status}/${result.outcome.state}`)
    if (expected.state === 'granted') {
      if (result.outcome.grantId === undefined) return 'a granted answer carried no grant id'
      const again = reduceFn(gate, { type: 'check_grant', termsHash })
      if (again.outcome.grantId !== result.outcome.grantId) return 'a repeated grant check changed the grant id'
    }
  }

  const bad = reduceFn(gate, { type: 'check_grant', termsHash: '' })
  const badExpected = modelCheckGrant(model, '')
  if (badExpected === NO_ROW) return 'no grant row for an empty hash'
  const badDifference = mismatch(bad.outcome, badExpected)
  if (badDifference !== null) return `check grant bad_request: ${badDifference}`
  answers.add(`${bad.outcome.status}/${bad.outcome.state}`)

  const unknown = reduceFn(emptyGate(), { type: 'check_grant', termsHash: hashForVersion(1) })
  if (unknown.outcome.status !== 404 || unknown.outcome.state !== 'unknown') {
    return `check grant on no request: ${unknown.outcome.status}/${unknown.outcome.state}`
  }
  answers.add('404/unknown')

  const badConsume = reduceFn(gate, consumeEvent('', model.termsHash, step))
  if (badConsume.outcome.status !== 400 || badConsume.outcome.state !== 'bad_request') {
    return `consume bad_request: ${badConsume.outcome.status}/${badConsume.outcome.state}`
  }

  const unknownConsume = reduceFn(emptyGate(), consumeEvent('g', hashForVersion(1), step))
  if (unknownConsume.outcome.status !== 404 || unknownConsume.outcome.state !== 'unknown') {
    return `consume on no request: ${unknownConsume.outcome.status}/${unknownConsume.outcome.state}`
  }

  return null
}

function runOrderCheck(reduceFn: Reducer = reduce, depth = DEPTH): CheckResult {
  const start = startNode()
  const queue: { node: SearchNode; step: number; path: string[] }[] = [
    { node: start, step: 0, path: ['create=pending'] },
  ]
  const seen = new Set<string>([structuralKey(start)])
  const grantAnswers = new Set<string>()
  const pairs = new Set<string>()
  let transitions = 0
  let states = 1
  let maxStep = 0
  let nodesAtDepth = 0
  let head = 0

  function fail(message: string, path: string[]): CheckResult {
    return { failure: { message, path }, transitions, states, maxStep, nodesAtDepth, grantAnswers, pairs }
  }

  const startFailure = checkAfterEvent(start.model, start.gate, 0, grantAnswers, reduceFn)
  if (startFailure !== null) return fail(startFailure, ['create=pending'])

  while (head < queue.length) {
    const current = queue[head] as { node: SearchNode; step: number; path: string[] }
    head += 1
    if (current.step >= depth) continue

    for (const event of eventsFor(current.node, current.step)) {
      transitions += 1
      const step = current.step + 1
      const label = describeEvent(event)
      const beforeModel = current.node.model
      const { model: nextModel, expected } = applyModel(beforeModel, event)
      pairs.add(`${beforeModel.state}/${event.type}`)

      if (expected === NO_ROW) {
        return fail(`no row for ${beforeModel.state} and ${event.type}`, [...current.path, `${label}=no_row`])
      }

      const { gate: after, outcome } = reduceFn(current.node.gate, event)

      const difference = mismatch(outcome, expected)
      if (difference !== null) {
        return fail(`${label}: ${difference}`, [...current.path, `${label}=${outcome.state}`])
      }

      const stateDifference = modelMismatch(nextModel, after)
      if (stateDifference !== null) {
        return fail(`${label}: ${stateDifference}`, [...current.path, `${label}=${outcome.state}`])
      }

      const invariant = checkInvariants(current.node, event, after, outcome)
      if (invariant !== null) {
        return fail(invariant, [...current.path, `${label}=${outcome.state}`])
      }

      if (event.type === 'consume' && expected.state === 'consumed' && outcome.grantId !== event.grantId) {
        return fail('a consume did not return the consumed grant id', [...current.path, `${label}=${outcome.state}`])
      }

      const grantFailure = checkAfterEvent(nextModel, after, step, grantAnswers, reduceFn)
      if (grantFailure !== null) {
        return fail(grantFailure, [...current.path, `${label}=${outcome.state}`])
      }

      const next = advance(current.node, event, nextModel, after, outcome, step)
      const key = structuralKey(next)
      if (!seen.has(key)) {
        seen.add(key)
        states += 1
        maxStep = Math.max(maxStep, step)
        if (step === depth) nodesAtDepth += 1
        queue.push({ node: next, step, path: [...current.path, `${label}=${outcome.state}`] })
      }
    }
  }

  return { failure: null, transitions, states, maxStep, nodesAtDepth, grantAnswers, pairs }
}

function versionKeyedBug(gate: Gate, event: DecisionEvent): { gate: Gate; outcome: Outcome } {
  if (event.type === 'timer') {
    const version = (event as TimerSearchEvent).version
    if (gate.state === 'approving' && gate.liveAttempt !== null && version === gate.version) {
      const attempt = gate.liveAttempt
      const grant = {
        grantId: event.grantId,
        version: gate.version,
        termsHash: gate.termsHash,
        decidedBy: attempt.actor,
        decidedAt: event.at,
        consumedAt: null,
        receiptRef: null,
        revokedAt: null,
        voidedAt: null,
      }
      return {
        gate: { ...gate, state: 'approved', liveAttempt: null, grants: [...gate.grants, grant] },
        outcome: { status: 200, state: 'approved', code: null, applied: true, grantId: event.grantId },
      }
    }
  }
  return reduce(gate, event)
}

// Planted bugs for the self-test. Each one copies a reducer fault the adversarial review used; the
// check must go red, so the check cannot be satisfied by the reducer's own bookkeeping.

const cancelKeepsState: Reducer = (gate, event) => {
  const result = reduce(gate, event)
  if (event.type === 'cancel' && gate.state === 'approving') return { gate, outcome: result.outcome }
  return result
}

const holdPendingNoop: Reducer = (gate, event) => {
  const result = reduce(gate, event)
  if (event.type === 'hold' && gate.state === 'pending') return { gate, outcome: result.outcome }
  return result
}

const holdApprovingKeepsAttempt: Reducer = (gate, event) => {
  const result = reduce(gate, event)
  if (event.type === 'hold' && gate.state === 'approving') return { gate, outcome: result.outcome }
  return result
}

const holdApprovedNoRevoke: Reducer = (gate, event) => {
  const result = reduce(gate, event)
  if (event.type === 'hold' && gate.state === 'approved') {
    return { gate: { ...result.gate, grants: gate.grants }, outcome: result.outcome }
  }
  return result
}

const amendAfterApproveNoVoid: Reducer = (gate, event) => {
  const result = reduce(gate, event)
  if (event.type === 'amend' && gate.state === 'approved' && !event.overCap) {
    return { gate: { ...result.gate, grants: gate.grants }, outcome: result.outcome }
  }
  return result
}

const amendHeldStaysHeld: Reducer = (gate, event) => {
  const result = reduce(gate, event)
  if (event.type === 'amend' && gate.state === 'held' && !event.overCap) {
    return { gate: { ...result.gate, state: 'held' }, outcome: result.outcome }
  }
  return result
}

const checkGrantFindFirst: Reducer = (gate, event) => {
  const result = reduce(gate, event)
  if (event.type !== 'check_grant') return result
  const termsHash = event.termsHash
  if (!termsHash || !gate.exists || termsHash === gate.termsHash) return result
  if (gate.grants.some((grant) => grant.termsHash === termsHash && grant.consumedAt !== null)) return result
  const first = gate.grants.find((grant) => grant.termsHash === termsHash)
  if (first === undefined) return result
  if (first.revokedAt !== null) {
    return { gate, outcome: { status: 409, state: 'held_after_approval', code: null, applied: false } }
  }
  if (first.voidedAt !== null) {
    return { gate, outcome: { status: 409, state: 'voided_after_edit', code: null, applied: false } }
  }
  return result
}

let cached: CheckResult | undefined

function orderCheck(): CheckResult {
  cached ??= runOrderCheck(reduce, DEPTH)
  return cached
}

function assertGreen(result: CheckResult): void {
  if (result.failure === null) return
  assert.fail(`${result.failure.message}\nshortest failing order: ${result.failure.path.join(' -> ')}`)
}

test('S5-01 a pending or approving request answers 202 pending after every event', () => {
  const result = orderCheck()
  assertGreen(result)
  assert.ok(result.grantAnswers.has('202/pending'))
})

test('S5-02 an active approval answers 200 granted with a repeatable grant id after every event', () => {
  const result = orderCheck()
  assertGreen(result)
  assert.ok(result.grantAnswers.has('200/granted'))
})

test('S5-03 a held request answers 403 held after every event', () => {
  const result = orderCheck()
  assertGreen(result)
  assert.ok(result.grantAnswers.has('403/held'))
})

test('S5-04 an approval voided by an amend answers 409 voided_after_edit after every event', () => {
  const result = orderCheck()
  assertGreen(result)
  assert.ok(result.grantAnswers.has('409/voided_after_edit'))
})

test('S5-05 a hash that was never approved answers 409 stale_terms after every event', () => {
  const result = orderCheck()
  assertGreen(result)
  assert.ok(result.grantAnswers.has('409/stale_terms'))
})

test('S5-06 a consumed grant answers 409 already_consumed after every event', () => {
  const result = orderCheck()
  assertGreen(result)
  assert.ok(result.grantAnswers.has('409/already_consumed'))
})

test('S5-07 a grant revoked by a hold answers 409 held_after_approval after every event', () => {
  const result = orderCheck()
  assertGreen(result)
  assert.ok(result.grantAnswers.has('409/held_after_approval'))
})

test('S5-08 a refused request answers 409 refused after every event', () => {
  const result = orderCheck()
  assertGreen(result)
  assert.ok(result.grantAnswers.has('409/refused'))
})

test('S5-09 no such request answers 404 unknown after every event', () => {
  const result = orderCheck()
  assertGreen(result)
  assert.ok(result.grantAnswers.has('404/unknown'))
})

test('S5-10 a missing terms hash answers 400 bad_request after every event', () => {
  const result = orderCheck()
  assertGreen(result)
  assert.ok(result.grantAnswers.has('400/bad_request'))
})

test('S5-07 precedence: an old hash after approve, hold and amend answers held_after_approval', () => {
  let gate = startGate()
  gate = reduce(gate, approveEvent('a1', hashForVersion(1), 1, 0)).gate
  gate = reduce(gate, { type: 'timer', attemptId: 'a1', grantId: 'g1', at: fakeAt(2) }).gate
  gate = reduce(gate, holdEvent(hashForVersion(1), 1, 2)).gate
  gate = reduce(gate, amendEvent(hashForVersion(2), false, 3)).gate

  assert.equal(gate.state, 'pending')
  assert.equal(gate.version, 2)

  const oldHash = reduce(gate, { type: 'check_grant', termsHash: hashForVersion(1) })
  assert.equal(oldHash.outcome.status, 409)
  assert.equal(oldHash.outcome.state, 'held_after_approval')

  const currentHash = reduce(gate, { type: 'check_grant', termsHash: hashForVersion(2) })
  assert.equal(currentHash.outcome.status, 202)
  assert.equal(currentHash.outcome.state, 'pending')

  const consumed = reduce(gate, consumeEvent('g1', hashForVersion(1), 4))
  assert.equal(consumed.outcome.status, 409)
  assert.equal(consumed.outcome.state, 'held_after_approval')
})

test('S5-07 latest grant decides when an amend brings back an earlier hash', () => {
  let gate = startGate()
  gate = reduce(gate, approveEvent('a1', hashForVersion(1), 1, 0)).gate
  gate = reduce(gate, { type: 'timer', attemptId: 'a1', grantId: 'g1', at: fakeAt(2) }).gate
  gate = reduce(gate, amendEvent(hashForVersion(2), false, 2)).gate
  gate = reduce(gate, amendEvent(hashForVersion(1), false, 3)).gate
  gate = reduce(gate, approveEvent('a2', hashForVersion(1), 3, 4)).gate
  gate = reduce(gate, { type: 'timer', attemptId: 'a2', grantId: 'g2', at: fakeAt(6) }).gate
  gate = reduce(gate, holdEvent(hashForVersion(1), 3, 6)).gate
  gate = reduce(gate, amendEvent(hashForVersion(2), false, 7)).gate

  assert.equal(gate.version, 4)
  assert.equal(gate.grants.length, 2)

  const oldHash = reduce(gate, { type: 'check_grant', termsHash: hashForVersion(1) })
  assert.equal(oldHash.outcome.status, 409)
  assert.equal(oldHash.outcome.state, 'held_after_approval')
})

test('order check: at most one consume per request', () => {
  const result = orderCheck()
  assertGreen(result)
  assert.ok(result.pairs.has('approved/consume'))
  assert.ok(result.pairs.has('consumed/consume'))
})

test('order check: no consume after a later hold or amend', () => {
  const result = orderCheck()
  assertGreen(result)
  assert.ok(result.pairs.has('held/consume'))
  assert.ok(result.pairs.has('pending/consume'))
})

test('order check: a commit only comes from its live attempt', () => {
  const result = orderCheck()
  assertGreen(result)
  assert.ok(result.pairs.has('approving/timer'))
})

test('order check: a held request reopens only by amend', () => {
  const result = orderCheck()
  assertGreen(result)
  assert.ok(result.pairs.has('held/amend'))
  assert.ok(result.pairs.has('held/approve'))
  assert.ok(result.pairs.has('held/hold'))
})

test('order check: no write into a final record or a finished grant', () => {
  const result = orderCheck()
  assertGreen(result)
  assert.ok(result.pairs.has('consumed/amend'))
  assert.ok(result.pairs.has('consumed/approve'))
  assert.ok(result.pairs.has('consumed/hold'))
})

test('order check: every state and event pair has a row', () => {
  const result = orderCheck()
  assertGreen(result)
  assert.ok(result.pairs.size > 0)
})

test('order check: green to depth 8', () => {
  const result = orderCheck()
  assertGreen(result)
  assert.equal(result.maxStep, 8)
  assert.ok(result.nodesAtDepth > 0, 'no order of length 8 was explored')
  assert.ok(result.transitions > 0)
})

test('order check: a version-keyed timer fails the check', () => {
  const result = runOrderCheck(versionKeyedBug, 4)
  assert.notEqual(result.failure, null)
  const message = result.failure?.message ?? ''
  assert.match(message, /timer/)
  assert.match(message, /live/)
  const order = result.failure?.path.join(' -> ') ?? ''
  assert.match(order, /approve\(a1\).*cancel.*approve\(a2\).*timer\(a1\)/)
})

test('order check catches planted reducer bugs', () => {
  const plants: { name: string; reducer: Reducer }[] = [
    { name: 'cancel keeps the state and attempt', reducer: cancelKeepsState },
    { name: 'hold in pending does not hold', reducer: holdPendingNoop },
    { name: 'hold in approving keeps the attempt live', reducer: holdApprovingKeepsAttempt },
    { name: 'hold after approve does not revoke', reducer: holdApprovedNoRevoke },
    { name: 'amend after approve does not void', reducer: amendAfterApproveNoVoid },
    { name: 'amend keeps a held request held', reducer: amendHeldStaysHeld },
    { name: 'check grant picks the first grant for a repeated hash', reducer: checkGrantFindFirst },
  ]

  for (const plant of plants) {
    const result = runOrderCheck(plant.reducer, DEPTH)
    assert.notEqual(
      result.failure,
      null,
      `${plant.name} stayed green\nshortest failing order: none`,
    )
  }
})
