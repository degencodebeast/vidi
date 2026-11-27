type Level = 'info' | 'warn' | 'error'

/** One JSON line per event on stderr. Callers must never pass a token or a raw API URL. */
export function log(level: Level, event: string, fields: Record<string, string | number | boolean | null> = {}): void {
  process.stderr.write(`${JSON.stringify({ at: new Date().toISOString(), level, event, ...fields })}\n`)
}
