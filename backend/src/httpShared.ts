import type { IncomingMessage, ServerResponse } from 'node:http'

export const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type, x-device-token',
  'access-control-max-age': '86400',
} as const

export function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...CORS })
  res.end(JSON.stringify(body))
}

/**
 * Reads the request body up to `limit`. An oversize body is drained and answered with an empty
 * string, never a socket reset: the caller still gets to write its refusal and the client reads it.
 */
export function readBody(req: IncomingMessage, limit: number): Promise<string> {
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
