import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseRequestCommand } from '../backend/src/requestCommand.ts'
import { termsHash } from '../backend/src/terms.ts'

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

/** Hash the terms the spender means to pay, with the backend's own §7 parser and §2 hash. */
export function hashTerms(text: string): string {
  const command = parseRequestCommand({ text: `/request ${text}`, botUsername: '' })
  if (command.kind !== 'terms') throw new Error('the terms must be "<amount> <currency> to <payee>: <reason>"')
  return termsHash(command.terms)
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
  const usage = 'usage: spender grant <id> --terms "<amount> <currency> to <payee>: <reason>" | spender consume <id> [--again]'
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
