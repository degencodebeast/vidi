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

/** `scheme://authority` of an absolute-form request target (RFC 9112 §3.2.2). */
const ABSOLUTE_ORIGIN = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#]*/
/** A `.` or `..` segment, plain or percent-encoded, which `new URL` would resolve away. */
const DOT_SEGMENT = /^(?:\.|%2e){1,2}$/i
const DIGITS = /^\d+$/

/**
 * The raw request path: the origin of an absolute-form target and the query cut off, and no
 * normalising, so a dot segment or a backslash is still there to refuse.
 */
export function rawPath(req: IncomingMessage): string {
  const raw = (req.url ?? '/').replace(ABSOLUTE_ORIGIN, '')
  const query = raw.indexOf('?')
  return query === -1 ? raw : raw.slice(0, query)
}

/**
 * §12 W5: a path `new URL` would rewrite before any route sees it. That is a `.` or `..` segment
 * (also `%2e`), or a backslash anywhere, because `new URL` reads `\` as `/` and then resolves the
 * dot segments it makes (`/api/x\..\pair` becomes `/api/pair`).
 */
export function hasUnsafePathSegment(path: string): boolean {
  return path.includes('\\') || path.split('/').some((segment) => DOT_SEGMENT.test(segment))
}

/** Every 15-digit number is a safe integer; 16 digits or more could round to another id. */
const MAX_ID_DIGITS = 15

/**
 * §12 W5: a route id is digits only, else `null` (400). An id of 16 or more digits names no request
 * this store could hold, so it is `'unknown'` (404) before any Number conversion (S4-34, S5-10).
 */
export function requestIdOf(raw: string): number | 'unknown' | null {
  if (!DIGITS.test(raw)) return null
  if (raw.length > MAX_ID_DIGITS) return 'unknown'
  return Number(raw)
}
