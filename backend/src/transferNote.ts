import type { IncomingMessage, ServerResponse } from 'node:http'
import type { CardService } from './card.ts'
import { declaredTooLarge, OVERSIZE_CLOSE_MS, readBounded, verifyHookSignature } from './hook.ts'
import { json, rawPath, requestIdOf } from './httpShared.ts'
import { log } from './log.ts'
import type { DecisionStore } from './store.ts'

/**
 * `POST /api/requests/:id/transfer-note` (§9 NOTE_NOT_ALLOWED, TC72). The spender reports the tx
 * hash of a transfer it made for a consumed grant; the backend posts one card-thread line built
 * from fixed words and the checked hash. The backend does not check the chain, so the line never
 * says the transfer is paid and prints no amount. Signed with the spender's own secret
 * (`GG_SPENDER_SECRET`), with the hook's signing rule, 4 KB limit and close after an oversize body.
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
}

/** The one line the backend posts. `hash` is a checked, lower-case tx hash. */
export function transferNoteLine(hash: string): string {
  return `Spender reports a transfer for this approval: tx ${hash.slice(0, 10)} ${TRANSFER_EXPLORER_TX}${hash}. Not checked by GlanceGate.`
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
      const result = store.addTransferNote({
        requestId,
        grantId: body.grantId,
        txHash: body.txHash,
        now,
        post: (enqueue) => cards.reply({ requestId, text: transferNoteLine(body.txHash) }, enqueue),
      })
      if (result === 'not_allowed') {
        log('info', 'note.refused', { code: 'NOTE_NOT_ALLOWED', request_id: requestId })
        return refused(res, 409, 'NOTE_NOT_ALLOWED')
      }
      log('info', 'note.posted', { request_id: requestId })
      json(res, 201, { state: 'noted', request_id: requestId, grant_id: body.grantId })
    })
    .catch((error: unknown) => {
      log('error', 'note.failed', { message: error instanceof Error ? error.message : 'unknown' })
      if (!res.headersSent) json(res, 500, { state: 'error' })
    })
  return true
}
