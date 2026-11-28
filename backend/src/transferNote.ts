import type { IncomingMessage, ServerResponse } from 'node:http'
import type { TransferCheck, TransferCheckResult } from './arcCheck.ts'
import type { CardService } from './card.ts'
import { declaredTooLarge, OVERSIZE_CLOSE_MS, readBounded, verifyHookSignature } from './hook.ts'
import { json, rawPath, requestIdOf } from './httpShared.ts'
import { log } from './log.ts'
import { formatAmount } from './money.ts'
import type { DecisionStore, PendingTransferNote } from './store.ts'

export type { TransferCheck } from './arcCheck.ts'

/**
 * `POST /api/requests/:id/transfer-note` (§9 NOTE_NOT_ALLOWED, TC72). The spender reports the tx
 * hash of a transfer it made for a consumed grant; the backend posts one card-thread line built
 * from fixed words and the checked hash. Signed with the spender's own secret
 * (`GG_SPENDER_SECRET`), with the hook's signing rule, 4 KB limit and close after an oversize body.
 *
 * With the chain check on (TC83), the route answers first and the line comes after one read of
 * the receipt on Arc Testnet: checked, does not match (with a TRANSFER_MISMATCH refusal), or the
 * TC72 line when the check cannot tell. With the check off, the TC72 line commits with the note.
 */

/** Fixed config: the Arc Testnet explorer, checked by hand on a real hash (2026-11-28). */
export const TRANSFER_EXPLORER_TX = 'https://explorer.testnet.arc.io/tx/'

const ROUTE = /^\/api\/requests\/([^/]*)\/transfer-note$/
/** The body: exactly these two fields. */
const BODY_FIELDS = ['grant_id', 'tx_hash'] as const
/**
 * The form of a real grant id: lower-case hex and dashes, at most 64 characters. The store makes
 * UUIDs (randomUUID). This checks the form only; the grant lookup in the store is the guard.
 */
const GRANT_ID = /^[0-9a-f-]{1,64}$/
const TX_HASH = /^0x[0-9a-fA-F]{64}$/

export type SpenderNoteOptions = {
  /** From config by name (`GG_SPENDER_SECRET`). Never logged. */
  secret: string
}

export type TransferNoteContext = {
  store: DecisionStore
  spender: SpenderNoteOptions | undefined
  cards: CardService | undefined
  now: () => Date
  /** §9 TC83: the chain check. Without it, the TC72 line commits with the note. */
  transferChecks?: TransferChecks | undefined
}

/** The TC72 line: the check is off or cannot tell. `hash` is a checked, lower-case tx hash. */
export function transferNoteLine(hash: string): string {
  return `Spender reports a transfer for this approval: tx ${hash.slice(0, 10)} ${TRANSFER_EXPLORER_TX}${hash}. Not checked by GlanceGate.`
}

/** §9 TC83: the line for each check result, built by the backend from fixed words. */
export function transferCheckLine(result: TransferCheckResult, note: Pick<PendingTransferNote, 'txHash' | 'amountMinor' | 'currency'>): string {
  const hash = note.txHash
  const tx = `tx ${hash.slice(0, 10)} ${TRANSFER_EXPLORER_TX}${hash}`
  if (result === 'match') return `Checked on Arc testnet: ${formatAmount({ minor: note.amountMinor, currency: note.currency })} sent to the payee address. ${tx}`
  if (result === 'mismatch') return `Transfer does not match this approval: ${tx}.`
  return transferNoteLine(hash)
}

export type TransferChecks = {
  /** Checks the note of this grant and posts its one line; never throws. */
  start(grantId: string): void
  /**
   * Checks every note with no recorded result (a stop came between the note and its line). Runs
   * once per backend start: a later call does nothing. Each check has the same limit, no retry.
   */
  resume(): void
  /** Resolves when no check is running. */
  idle(): Promise<void>
}

/**
 * The checks run after the route answers, one per grant at a time. The note row is already
 * stored, so a crash before the line only leaves the note pending; `resume` at start checks it.
 */
export function createTransferChecks({
  store,
  cards,
  check,
  now,
}: {
  store: DecisionStore
  cards: CardService
  check: TransferCheck
  now: () => Date
}): TransferChecks {
  const running = new Map<string, Promise<void>>()
  let resumed = false
  const run = async (note: PendingTransferNote): Promise<void> => {
    let result: TransferCheckResult
    try {
      result = await check({ txHash: note.txHash, amountMinor: note.amountMinor, currency: note.currency, consumedAt: note.consumedAt })
    } catch {
      result = 'not_checked'
    }
    const text = transferCheckLine(result, note)
    store.finishTransferNote({
      grantId: note.grantId,
      mismatch: result === 'mismatch',
      now: now(),
      post: (enqueue) => cards.reply({ requestId: note.requestId, text }, enqueue),
    })
  }
  const begin = (note: PendingTransferNote): void => {
    if (running.has(note.grantId)) return
    const job = run(note)
      .catch((error: unknown) => {
        log('error', 'transfer.check_failed', { message: error instanceof Error ? error.message : 'unknown' })
      })
      .finally(() => running.delete(note.grantId))
    running.set(note.grantId, job)
  }
  const pending = (): PendingTransferNote[] => {
    try {
      return store.pendingTransferNotes()
    } catch (error) {
      log('error', 'transfer.check_failed', { message: error instanceof Error ? error.message : 'unknown' })
      return []
    }
  }
  return {
    start(grantId) {
      const note = pending().find((item) => item.grantId === grantId)
      if (note !== undefined) begin(note)
    },
    resume() {
      if (resumed) return
      resumed = true
      for (const note of pending()) begin(note)
    },
    async idle() {
      while (running.size > 0) await Promise.all([...running.values()])
    },
  }
}

type NoteBody = { grantId: string; txHash: string } | null

export function parseNoteBody(raw: string): NoteBody {
  let body: unknown
  try {
    body = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null
  const fields = body as Record<string, unknown>
  if (Object.keys(fields).length !== BODY_FIELDS.length || !BODY_FIELDS.every((name) => typeof fields[name] === 'string')) return null
  const { grant_id: grantId, tx_hash: txHash } = fields as Record<(typeof BODY_FIELDS)[number], string>
  if (!GRANT_ID.test(grantId) || !TX_HASH.test(txHash)) return null
  return { grantId, txHash: txHash.toLowerCase() }
}

function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name]
  return typeof value === 'string' ? value : undefined
}

const refused = (res: ServerResponse, status: number, code: string): void => json(res, status, { state: 'refused', code })

/** Returns false for any other route. */
export function handleTransferNote(context: TransferNoteContext, req: IncomingMessage, res: ServerResponse): boolean {
  const match = ROUTE.exec(rawPath(req))
  if (match === null) return false
  if (req.method !== 'POST') {
    req.resume()
    json(res, 404, { state: 'unknown' })
    return true
  }
  // §12 W5, as the gate routes: digits only (else 400); 16 digits or more is unknown (404).
  const requestId = requestIdOf(match[1] ?? '')
  if (requestId === null) {
    req.resume()
    json(res, 400, { state: 'bad_request' })
    return true
  }
  const { spender, cards, store } = context
  if (spender === undefined || cards === undefined) {
    req.resume()
    json(res, 503, { state: 'unavailable' })
    return true
  }
  const tooLarge = declaredTooLarge(req)
  if (tooLarge) {
    req.on('data', () => undefined)
    req.pause()
  }
  const reading = tooLarge ? Promise.resolve(null) : readBounded(req)
  reading
    .then((raw) => {
      const now = context.now()
      // S5-10, as consume: an id too long to be a stored request is unknown. The store is never
      // asked and no refusal row is written, signed or not, so no row names a rounded id.
      if (requestId === 'unknown') {
        json(res, 404, { state: 'unknown' })
        if (raw === null) setTimeout(() => req.destroy(), OVERSIZE_CLOSE_MS).unref()
        return
      }
      if (raw === null) {
        store.recordNoteRefusal({ at: now, code: 'BAD_FORMAT', requestId })
        log('info', 'note.refused', { code: 'BAD_FORMAT', why: 'too_large' })
        refused(res, 422, 'BAD_FORMAT')
        setTimeout(() => req.destroy(), OVERSIZE_CLOSE_MS).unref()
        return
      }
      const signed = verifyHookSignature({
        secret: spender.secret,
        timestamp: header(req, 'x-aoh-timestamp'),
        signature: header(req, 'x-aoh-signature'),
        rawBody: raw,
        now,
      })
      if (!signed) {
        store.recordNoteRefusal({ at: now, code: 'BAD_SIGNATURE', requestId })
        log('info', 'note.refused', { code: 'BAD_SIGNATURE' })
        return refused(res, 401, 'BAD_SIGNATURE')
      }
      const body = parseNoteBody(raw.toString('utf8'))
      if (body === null) {
        store.recordNoteRefusal({ at: now, code: 'BAD_FORMAT', requestId })
        log('info', 'note.refused', { code: 'BAD_FORMAT' })
        return refused(res, 422, 'BAD_FORMAT')
      }
      const checks = context.transferChecks
      const result = store.addTransferNote({
        requestId,
        grantId: body.grantId,
        txHash: body.txHash,
        now,
        // With the check on, the line waits for it (TC83); the note row commits now.
        ...(checks === undefined ? { post: (enqueue) => cards.reply({ requestId, text: transferNoteLine(body.txHash) }, enqueue) } : {}),
      })
      if (result === 'not_allowed') {
        log('info', 'note.refused', { code: 'NOTE_NOT_ALLOWED', request_id: requestId })
        return refused(res, 409, 'NOTE_NOT_ALLOWED')
      }
      log('info', 'note.posted', { request_id: requestId })
      json(res, 201, { state: 'noted', request_id: requestId, grant_id: body.grantId })
      // After the answer: the chain read never delays it.
      checks?.start(body.grantId)
    })
    .catch((error: unknown) => {
      log('error', 'note.failed', { message: error instanceof Error ? error.message : 'unknown' })
      if (!res.headersSent) json(res, 500, { state: 'error' })
    })
  return true
}
