import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { handleGrantRequest } from './grantRoutes.ts'
import { CORS, json, readBody } from './httpShared.ts'
import { log } from './log.ts'
import { lensVersion, lensView, type LensPendingRequest } from './lensView.ts'
import type { Pairing } from './pairing.ts'
import type { DecisionStore } from './store.ts'

/** The lens needs only the pending queue; the legacy `Store` and `DecisionStore` both provide it. */
type LensStore = { pending(): readonly LensPendingRequest[] }

const MAX_PAIR_BODY = 4_096

/** How long `GET /api/lens?after=<version>` holds an unchanged view before it answers anyway. */
const HOLD_MS = 20_000
const CHECK_MS = 250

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

function parseTarget(target: string | undefined): URL | null {
  try {
    return new URL(target ?? '/', 'http://localhost')
  } catch {
    return null
  }
}

type Handler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>

/**
 * §12 W5: one try/catch around the whole request handler, sync throws and async rejections alike.
 * An uncaught error answers 500 and is logged; the process stays up. If the headers already left,
 * the response ends with no body.
 */
export function guarded(handler: Handler): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    void (async () => {
      try {
        await handler(req, res)
      } catch (error) {
        try {
          log('error', 'http.uncaught', { message: error instanceof Error ? error.message : 'unknown' })
          if (res.headersSent) res.end()
          else json(res, 500, { state: 'error' })
        } catch {
          res.destroy()
        }
      }
    })()
  }
}

export function startHttp({
  store,
  decisionStore,
  pairing,
  port,
}: {
  store: LensStore
  decisionStore?: DecisionStore
  pairing?: Pairing
  port: number
}): Server {
  const server = createServer(guarded((req, res) => {
    const url = parseTarget(req.url)
    // §12 W5: a target `new URL` cannot parse (`//`, `http://[`) is a bad request, not a crash.
    if (url === null) return json(res, 400, { state: 'bad_request' })
    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS)
      res.end()
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/health') return json(res, 200, { ok: true })
    if (req.method === 'GET' && url.pathname === '/api/lens') return serveLens({ store, req, res, after: url.searchParams.get('after') })
    if (decisionStore !== undefined && handleGrantRequest({ decisionStore, req, res })) return
    if (req.method === 'POST' && url.pathname === '/api/pair') {
      if (pairing === undefined) return json(res, 503, { state: 'unavailable' })
      return servePair({ pairing, req, res })
    }
    json(res, 404, { state: 'unknown' })
  }))
  server.listen(port, '127.0.0.1', () => log('info', 'http.listening', { port }))
  return server
}
