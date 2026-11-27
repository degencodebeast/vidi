import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { log } from './log.ts'
import { lensVersion, lensView } from './lensView.ts'
import type { Store } from './store.ts'

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
  'access-control-max-age': '86400',
} as const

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
function serveLens({ store, req, res, after }: { store: Store; req: IncomingMessage; res: ServerResponse; after: string | null }): void {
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

export function startHttp({ store, port }: { store: Store; port: number }): Server {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS)
      res.end()
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/health') return json(res, 200, { ok: true })
    if (req.method === 'GET' && url.pathname === '/api/lens') return serveLens({ store, req, res, after: url.searchParams.get('after') })
    json(res, 404, { state: 'unknown' })
  })
  server.listen(port, '127.0.0.1', () => log('info', 'http.listening', { port }))
  return server
}
