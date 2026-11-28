import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { CardService } from './card.ts'
import { CORS, json, readBody } from './httpShared.ts'
import { handleLensRequest, LENS_HOLD_MS } from './lensRoutes.ts'
import { log } from './log.ts'
import type { Pairing } from './pairing.ts'
import type { DecisionStore } from './store.ts'

const MAX_PAIR_BODY = 4_096

function pairCodeFromBody(raw: string): string {
  try {
    const body: unknown = JSON.parse(raw)
    return typeof body === 'object' && body !== null && typeof (body as { code?: unknown }).code === 'string'
      ? (body as { code: string }).code
      : ''
  } catch {
    return ''
  }
}

/** `POST /api/pair {code}` (§8): no token; the first paired device locks every later attempt. */
function servePair({ pairing, req, res }: { pairing: Pairing; req: IncomingMessage; res: ServerResponse }): void {
  readBody(req, MAX_PAIR_BODY)
    .then((raw) => {
      const result = pairing.pair({ code: pairCodeFromBody(raw), actor: 'unknown' })
      if (result.status === 200) return json(res, 200, { device_token: result.deviceToken })
      return json(res, result.status, { state: 'refused', code: result.code })
    })
    .catch(() => json(res, 401, { state: 'refused', code: 'BAD_PAIR_CODE' }))
}

export function startHttp({
  store,
  pairing,
  approvers,
  approverName = 'the approver',
  cards,
  port,
  now = () => new Date(),
  lensHoldMs = LENS_HOLD_MS,
}: {
  store: DecisionStore
  pairing: Pairing
  /** Telegram user ids on the approver allowlist; a paired token outside it gets `403 NOT_APPROVER`. */
  approvers: readonly string[]
  /** The name for a lens decision when the paired device has no display name (§10). */
  approverName?: string
  /** The Telegram card service, so a lens hold or approve edits the card through the outbox. */
  cards?: CardService
  port: number
  now?: () => Date
  lensHoldMs?: number
}): Server {
  const lens = { store, pairing, approvers, approverName, ...(cards === undefined ? {} : { cards }), now, holdMs: lensHoldMs }
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    // §8: every preflight answers 204 with no auth.
    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS)
      res.end()
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/health') return json(res, 200, { ok: true })
    if (handleLensRequest(lens, req, res)) return
    if (req.method === 'POST' && url.pathname === '/api/pair') return servePair({ pairing, req, res })
    json(res, 404, { state: 'unknown' })
  })
  server.listen(port, '127.0.0.1', () => log('info', 'http.listening', { port }))
  return server
}
