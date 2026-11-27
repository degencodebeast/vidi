import { createServer, type Server, type ServerResponse } from 'node:http'
import { log } from './log.ts'
import { lensView } from './lensView.ts'
import type { Store } from './store.ts'

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
  'access-control-max-age': '86400',
} as const

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', ...CORS })
  res.end(JSON.stringify(body))
}

export function startHttp({ store, port }: { store: Store; port: number }): Server {
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname
    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS)
      res.end()
      return
    }
    if (req.method === 'GET' && path === '/api/health') return json(res, 200, { ok: true })
    if (req.method === 'GET' && path === '/api/lens') return json(res, 200, lensView({ pending: store.pending(), now: new Date() }))
    json(res, 404, { state: 'unknown' })
  })
  server.listen(port, '127.0.0.1', () => log('info', 'http.listening', { port }))
  return server
}
