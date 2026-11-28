import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { signHook } from '../backend/src/hook.ts'
import { parseRequestCommand } from '../backend/src/requestCommand.ts'
import { termsHash, type Terms } from '../backend/src/terms.ts'
import { payPrepared, prepareArc, type ArcAppend, type ArcClientFactory, type ArcEnv, type ArcResult } from './arcTransfer.ts'

export const RECEIPTS_DEFAULT = 'evidence/receipts.jsonl'
export const BASE_DEFAULT = 'http://127.0.0.1:8787'

/** The only HTTP status each `state` may come with (§5 and §5a). Any other pair is not trusted. */
const GRANT_STATUS: Record<string, number> = {
  pending: 202,
  granted: 200,
  held: 403,
  voided_after_edit: 409,
  stale_terms: 409,
  already_consumed: 409,
  held_after_approval: 409,
  refused: 409,
  unknown: 404,
  bad_request: 400,
  unavailable: 503,
}
const CONSUME_STATUS: Record<string, number> = {
  consumed: 200,
  already_consumed: 409,
  voided_after_edit: 409,
  stale_terms: 409,
  held: 403,
  held_after_approval: 409,
  approving: 409,
  refused: 409,
  bad_request: 400,
  unknown: 404,
  unavailable: 503,
}

export type Receipt = {
  at: string
  action: 'grant' | 'consume'
  request_id: number
  /** The `state` field of the answer, or `mismatch` / `no_answer` / `no_grant` when none can be trusted. */
  state: string
  http_status: number | null
  spent: boolean
  terms_hash?: string
  grant_id?: string
  receipt_ref?: string
  again?: boolean
  detail?: Record<string, unknown>
}

export type SpenderOptions = {
  base?: string
  receipts?: string
  /** Pause between grant polls, in milliseconds. */
  intervalMs?: number
  /** Test option only. The stand-in runner waits without a limit (§6, freeze Q5), so the default is none. */
  maxPolls?: number
  /** Called before each grant poll with its number, counting from 1. */
  onPoll?: (poll: number) => void
}

type Answer = { status: number; state: string | null; body: Record<string, unknown> }

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

async function readAnswer(res: Response): Promise<Answer> {
  let body: Record<string, unknown> = {}
  try {
    const parsed: unknown = await res.json()
    if (isObject(parsed)) body = parsed
  } catch {
    // An answer with no JSON body has no state; the caller treats it as no answer.
  }
  return { status: res.status, state: typeof body.state === 'string' ? body.state : null, body }
}

/** Trust an answer only when its `state` is known and its status is the one the table pairs with it. */
function trusted(answer: Answer, table: Record<string, number>): string | null {
  if (answer.state === null) return null
  return table[answer.state] === answer.status ? answer.state : null
}

function writeReceipt(path: string, receipt: Receipt): void {
  mkdirSync(dirname(path), { recursive: true })
  appendFileSync(path, `${JSON.stringify(receipt)}\n`)
}

function readReceipts(path: string): Receipt[] {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .flatMap((line) => {
      try {
        const parsed: unknown = JSON.parse(line)
        return isObject(parsed) ? [parsed as Receipt] : []
      } catch {
        return []
      }
    })
}

function resolve(options: SpenderOptions): { base: string; receipts: string } {
  return {
    base: options.base ?? process.env.SPENDER_BASE_URL ?? BASE_DEFAULT,
    receipts: options.receipts ?? process.env.SPENDER_RECEIPTS ?? RECEIPTS_DEFAULT,
  }
}

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

/** Parse the terms the spender means to pay with the backend's own §7 parser. */
function parseTerms(text: string): Terms {
  const command = parseRequestCommand({ text: `/request ${text}`, botUsername: '' })
  if (command.kind !== 'terms') throw new Error('the terms must be "<amount> <currency> to <payee>: <reason>"')
  return command.terms
}

/** Hash the terms the spender means to pay, with the backend's own §7 parser and §2 hash. */
export function hashTerms(text: string): string {
  return termsHash(parseTerms(text))
}

/**
 * Poll `GET /grant` with the hash of the terms until the state is not `pending`. Writes one
 * receipt for the last answer. `spent` is always false here: only consume spends.
 */
export async function runGrant(requestId: number, terms: string, options: SpenderOptions = {}): Promise<Receipt> {
  const { base, receipts } = resolve(options)
  const hash = hashTerms(terms)
  const maxPolls = options.maxPolls ?? Number.POSITIVE_INFINITY
  const intervalMs = options.intervalMs ?? 1000
  let receipt: Receipt | null = null
  for (let poll = 0; poll < maxPolls; poll += 1) {
    if (poll > 0) await sleep(intervalMs)
    options.onPoll?.(poll + 1)
    let answer: Answer
    try {
      answer = await readAnswer(await fetch(`${base}/api/requests/${requestId}/grant?terms_hash=${hash}`))
    } catch {
      receipt = { at: new Date().toISOString(), action: 'grant', request_id: requestId, state: 'no_answer', http_status: null, spent: false, terms_hash: hash }
      continue
    }
    const state = trusted(answer, GRANT_STATUS)
    if (state === null) {
      receipt = {
        at: new Date().toISOString(),
        action: 'grant',
        request_id: requestId,
        state: 'mismatch',
        http_status: answer.status,
        spent: false,
        terms_hash: hash,
        detail: answer.body,
      }
      break
    }
    receipt = {
      at: new Date().toISOString(),
      action: 'grant',
      request_id: requestId,
      state,
      http_status: answer.status,
      spent: false,
      terms_hash: hash,
      ...(state === 'granted' && typeof answer.body.grant_id === 'string' ? { grant_id: answer.body.grant_id } : {}),
      detail: answer.body,
    }
    // `unavailable` is a store error: try again. Only `pending` and `unavailable` keep polling.
    if (state !== 'pending' && state !== 'unavailable') break
  }
  const last = receipt ?? { at: new Date().toISOString(), action: 'grant' as const, request_id: requestId, state: 'no_answer', http_status: null, spent: false, terms_hash: hash }
  writeReceipt(receipts, last)
  return last
}

/**
 * `POST /consume` with the `grant_id` and `terms_hash` of the last `granted` receipt for the id.
 * Spends only on `200 {state: "consumed"}`; every other answer, or a mismatch, spends nothing.
 */
export async function runConsume(requestId: number, options: SpenderOptions & { again?: boolean } = {}): Promise<Receipt> {
  const { base, receipts } = resolve(options)
  const again = options.again === true
  const granted = readReceipts(receipts)
    .filter((line) => line.action === 'grant' && line.state === 'granted' && line.request_id === requestId)
    .at(-1)
  const at = new Date().toISOString()
  if (granted === undefined || typeof granted.grant_id !== 'string' || typeof granted.terms_hash !== 'string') {
    const receipt: Receipt = { at, action: 'consume', request_id: requestId, state: 'no_grant', http_status: null, spent: false, ...(again ? { again } : {}) }
    writeReceipt(receipts, receipt)
    return receipt
  }
  const receiptRef = `receipt-${randomUUID()}`
  const common = { action: 'consume' as const, request_id: requestId, grant_id: granted.grant_id, terms_hash: granted.terms_hash, receipt_ref: receiptRef, ...(again ? { again } : {}) }
  let receipt: Receipt
  try {
    const res = await fetch(`${base}/api/requests/${requestId}/consume`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ grant_id: granted.grant_id, terms_hash: granted.terms_hash, receipt_ref: receiptRef }),
    })
    const answer = await readAnswer(res)
    const state = trusted(answer, CONSUME_STATUS)
    receipt =
      state === null
        ? { at, ...common, state: 'mismatch', http_status: answer.status, spent: false, detail: answer.body }
        : { at, ...common, state, http_status: answer.status, spent: state === 'consumed', detail: answer.body }
  } catch {
    receipt = { at, ...common, state: 'no_answer', http_status: null, spent: false }
  }
  writeReceipt(receipts, receipt)
  return receipt
}

export type ArcOptions = {
  env: ArcEnv
  clientFor: ArcClientFactory
  postLine: (line: string) => void | Promise<void>
  transfersPath?: string
  now?: () => Date
  timeoutMs?: number
  /** The append the transfer makes to its files; tests inject a failing one. */
  append?: ArcAppend
  /** The signed transfer note (§9 TC72), sent whenever the send returned a hash. Without it, no note. */
  note?: { secret: string; fetchImpl?: typeof fetch }
}

/** The note route's answer: its HTTP status and `code`, or `no_answer`. Never a reason to send again. */
export type NoteAnswer = { status: number | null; code?: string }

/** The consume receipt (null when the spender did not call consume), what the transfer did, and the note answer. */
export type ArcConsumeResult = { receipt: Receipt | null; arc: ArcResult | { kind: 'not_sent' }; note?: NoteAnswer }

/**
 * `POST /api/requests/:id/transfer-note {grant_id, tx_hash}`, signed with the spender's own secret
 * the way the hook is signed. The backend writes the thread line; the spender sends only the ids.
 */
export async function postTransferNote({
  base,
  secret,
  requestId,
  grantId,
  txHash,
  now = new Date(),
  fetchImpl = fetch,
}: {
  base: string
  secret: string
  requestId: number
  grantId: string
  txHash: string
  now?: Date
  fetchImpl?: typeof fetch
}): Promise<NoteAnswer> {
  const raw = JSON.stringify({ grant_id: grantId, tx_hash: txHash })
  const timestamp = String(Math.floor(now.getTime() / 1000))
  try {
    const res = await fetchImpl(`${base}/api/requests/${requestId}/transfer-note`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-aoh-timestamp': timestamp, 'x-aoh-signature': signHook({ secret, timestamp, body: raw }) },
      body: raw,
      signal: AbortSignal.timeout(10_000),
    })
    const answer = await readAnswer(res)
    return typeof answer.body.code === 'string' ? { status: answer.status, code: answer.body.code } : { status: answer.status }
  } catch {
    return { status: null }
  }
}

/**
 * `consume --arc`: pay the granted terms on Arc Testnet, after a 200 consume and only then. The
 * terms must hash to the hash of the last granted receipt, so the amount sent is the granted
 * amount. A non-USDC request or terms the grant does not match: no consume and no send.
 */
export async function runConsumeArc(
  requestId: number,
  terms: string,
  options: SpenderOptions & { again?: boolean },
  arc: ArcOptions,
): Promise<ArcConsumeResult> {
  const parsed = parseTerms(terms)
  if (parsed.currency !== 'USDC') return { receipt: null, arc: { kind: 'refused', why: 'not_usdc' } }
  const { receipts } = resolve(options)
  const granted = readReceipts(receipts)
    .filter((line) => line.action === 'grant' && line.state === 'granted' && line.request_id === requestId)
    .at(-1)
  if (granted === undefined || typeof granted.grant_id !== 'string') {
    // No grant to pay: consume answers no_grant and nothing is sent.
    return { receipt: await runConsume(requestId, options), arc: { kind: 'not_sent' } }
  }
  if (granted.terms_hash !== termsHash(parsed)) {
    return { receipt: null, arc: { kind: 'refused', why: 'terms_not_granted' } }
  }
  // Every check, the RPC chain id and the token decimals included, runs before the consume, so a
  // refusal never burns the one-time grant. Then consume, then send.
  const prepared = await prepareArc({
    env: arc.env,
    requestId,
    grantId: granted.grant_id,
    clientFor: arc.clientFor,
    receiptsPath: receipts,
    ...(arc.transfersPath === undefined ? {} : { transfersPath: arc.transfersPath }),
    ...(arc.timeoutMs === undefined ? {} : { timeoutMs: arc.timeoutMs }),
    ...(arc.append === undefined ? {} : { append: arc.append }),
  })
  if (!prepared.ok) return { receipt: null, arc: prepared.result }
  const receipt = await runConsume(requestId, options)
  if (
    receipt.state !== 'consumed' ||
    receipt.http_status !== 200 ||
    !receipt.spent ||
    receipt.grant_id !== prepared.ready.grantId
  ) {
    return { receipt, arc: { kind: 'not_sent' } }
  }
  const result = await payPrepared(prepared.ready, {
    requestId,
    amountMinor: parsed.amountMinor,
    postLine: arc.postLine,
    ...(arc.now === undefined ? {} : { now: arc.now }),
  })
  // A hash means the send went out: post the note, whose link shows the real outcome, also after a
  // receipt time-out or a revert. No hash (the send itself failed): the terminal line only.
  if (result.kind === 'refused' || result.tx_hash === undefined || arc.note === undefined) return { receipt, arc: result }
  const note = await postTransferNote({
    base: resolve(options).base,
    secret: arc.note.secret,
    requestId,
    grantId: receipt.grant_id,
    txHash: result.tx_hash,
    ...(arc.now === undefined ? {} : { now: arc.now() }),
    ...(arc.note.fetchImpl === undefined ? {} : { fetchImpl: arc.note.fetchImpl }),
  })
  return { receipt, arc: result, note }
}

function flag(args: string[], name: string): string | undefined {
  const index = args.indexOf(name)
  return index === -1 ? undefined : args[index + 1]
}

function isMain(): boolean {
  const entry = process.argv[1]
  return entry !== undefined && import.meta.url === pathToFileURL(entry).href
}

if (isMain()) {
  const [command, rawId, ...rest] = process.argv.slice(2)
  const id = Number(rawId)
  const intervalFlag = flag(rest, '--interval-ms')
  const options: SpenderOptions = {
    base: flag(rest, '--base'),
    receipts: flag(rest, '--receipts'),
    ...(intervalFlag === undefined ? {} : { intervalMs: Number(intervalFlag) }),
    // The counter goes to stderr, so stdout stays one receipt line.
    onPoll: (poll) => process.stderr.write(`waiting for approval #${id} (poll ${poll})\n`),
  }
  const usage =
    'usage: spender grant <id> --terms "<amount> <currency> to <payee>: <reason>" | spender consume <id> [--again] | spender consume <id> --arc --terms "<terms>"'
  if (!Number.isSafeInteger(id) || id < 1) {
    process.stderr.write(`${usage}\n`)
    process.exit(2)
  }
  try {
    let receipt: Receipt
    if (command === 'grant') {
      const terms = flag(rest, '--terms')
      if (terms === undefined) throw new Error(usage)
      receipt = await runGrant(id, terms, options)
    } else if (command === 'consume' && rest.includes('--arc')) {
      const terms = flag(rest, '--terms')
      if (terms === undefined) throw new Error(usage)
      const { createViemArcClient } = await import('./arcViemClient.ts')
      const result = await runConsumeArc(id, terms, { ...options, again: rest.includes('--again') }, {
        env: process.env,
        clientFor: createViemArcClient,
        ...(process.env.SPENDER_ARC_TRANSFERS?.trim() ? { transfersPath: process.env.SPENDER_ARC_TRANSFERS.trim() } : {}),
        // The card-thread line comes from the backend's note route; it runs only with its secret.
        ...(process.env.GG_SPENDER_SECRET?.trim() ? { note: { secret: process.env.GG_SPENDER_SECRET.trim() } } : {}),
        // The operator's own copy of the result, on stderr.
        postLine: (line) => {
          process.stderr.write(`thread line: ${line}\n`)
        },
      })
      process.stdout.write(`${JSON.stringify(result)}\n`)
      process.exit(result.arc.kind === 'paid' ? 0 : 1)
    } else if (command === 'consume') {
      receipt = await runConsume(id, { ...options, again: rest.includes('--again') })
    } else {
      throw new Error(usage)
    }
    process.stdout.write(`${JSON.stringify(receipt)}\n`)
    process.exit(receipt.state === 'granted' || receipt.spent ? 0 : 1)
  } catch (error) {
    process.stderr.write(`spender: ${error instanceof Error ? error.message : 'failed'}\n`)
    process.exit(2)
  }
}
