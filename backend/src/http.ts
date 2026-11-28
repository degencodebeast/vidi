import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { log } from './log.ts'
import { lensVersion, lensView, type LensPendingRequest } from './lensView.ts'
import type { Pairing } from './pairing.ts'

/** The lens needs only the pending queue; the legacy `Store` and `DecisionStore` both provide it. */
type LensStore = { pending(): readonly LensPendingRequest[] }

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type, x-device-token',
  'access-control-max-age': '86400',
} as const

const MAX_PAIR_BODY = 4_096

/** How long `GET /api/lens?after=<version>` holds an unchanged view before it answers anyway. */
const HOLD_MS = 20_000
const CHECK_MS = 250

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...CORS })
  res.end(JSON.stringify(body))
}

/**
 * Long poll for the lens. The Even Hub SDK replaces window timers in the WebView with "shadow
 * timers" that the simulator never ticks, so the app cannot poll on an interval. Instead it loops
 * on this request: the answer comes at once when the view differs from `after`, else after a change
 * or after HOLD_MS.
 */
function serveLens({ store, req, res, after }: { store: LensStore; req: IncomingMessage; res: ServerResponse; after: string | null }): void {
  const current = () => {
    const view = lensView({ pending: store.pending(), now: new Date() })
    return { ...view, version: lensVersion(view) }
  }
  const first = current()
  if (after === null || after !== first.version) return json(res, 200, first)

  const deadline = Date.now() + HOLD_MS
  const check = setInterval(() => {
    const next = current()
    if (next.version !== after || Date.now() >= deadline) {
      clearInterval(check)
      json(res, 200, next)
    }
  }, CHECK_MS)
  req.on('close', () => clearInterval(check))
}

/**
 * Reads the request body up to `limit`. An oversize body is drained and answered with an empty
 * string, never a socket reset: the caller still gets to write its refusal and the client reads it.
 */
function readBody(req: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let tooLarge = false
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > limit) {
        tooLarge = true
        chunks.length = 0
        return
      }
      if (!tooLarge) chunks.push(chunk)
    })
    req.on('end', () => resolve(tooLarge ? '' : Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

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

export function startHttp({ store, pairing, port }: { store: LensStore; pairing?: Pairing; port: number }): Server {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS)
      res.end()
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/health') return json(res, 200, { ok: true })
    if (req.method === 'GET' && url.pathname === '/api/lens') return serveLens({ store, req, res, after: url.searchParams.get('after') })
    if (req.method === 'POST' && url.pathname === '/api/pair') {
      if (pairing === undefined) return json(res, 503, { state: 'unavailable' })
      return servePair({ pairing, req, res })
    }
    json(res, 404, { state: 'unknown' })
  })
  server.listen(port, '127.0.0.1', () => log('info', 'http.listening', { port }))
  return server
}
