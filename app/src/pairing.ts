/** Pairing on the phone page (§8): the code is entered once, the device token lives in local storage. */

export const TOKEN_KEY = 'aoh.device_token'
const DEVICE_TOKEN_HEADER = 'X-Device-Token'
const SIX_DIGITS = /^\d{6}$/

/** The part of `Storage` the app uses, so a test can pass a plain object. */
export type TokenStorage = Pick<Storage, 'getItem' | 'setItem'>

export type PairFailure = 'BAD_PAIR_CODE' | 'PAIR_LOCKED' | 'BAD_CODE_FORMAT' | 'UNREACHABLE' | 'STORAGE_FAILED'
export type PairOutcome = { ok: true } | { ok: false; code: PairFailure }

/** Blocked or full storage reads as "not paired"; it never throws into the lens loop. */
export function loadToken(storage: TokenStorage): string | null {
  try {
    const token = storage.getItem(TOKEN_KEY)
    return token === null || token === '' ? null : token
  } catch {
    return null
  }
}

/** A six-digit `?code=` in the page address (a link or a rehearsal run) is offered to the pairing page. */
export function codeFromSearch(search: string): string | null {
  const code = new URLSearchParams(search).get('code')
  return code !== null && SIX_DIGITS.test(code) ? code : null
}

export function needsPairing(storage: TokenStorage): boolean {
  return loadToken(storage) === null
}

/**
 * The pairing page shows while no token is stored, and also while the lens answer is `paired: false`
 * (§8: an unknown token reads as unpaired), so a stale token never strands the approver.
 */
export function pairingPageNeeded(storage: TokenStorage, lensPaired: boolean | null): boolean {
  return needsPairing(storage) || lensPaired === false
}

export function deviceHeaders(token: string | null): Record<string, string> {
  return token === null ? {} : { [DEVICE_TOKEN_HEADER]: token }
}

/** Wraps `fetch` so every lens call sends `X-Device-Token`; the token is read at each call. */
export function authedFetch(fetchFn: typeof fetch, token: () => string | null): typeof fetch {
  return ((input: RequestInfo | URL, init: RequestInit = {}) => {
    const headers = new Headers(init.headers)
    for (const [name, value] of Object.entries(deviceHeaders(token()))) headers.set(name, value)
    return fetchFn(input, { ...init, headers })
  }) as typeof fetch
}

/**
 * `POST /api/pair {code}`. This call sends no token (§8, auth by route). Only a `200` with a token
 * is stored, and a stored token is the only thing that ends the pairing page.
 */
export async function submitCode(input: { backend: string; code: string; fetchFn: typeof fetch; storage: TokenStorage }): Promise<PairOutcome> {
  const { backend, code, fetchFn, storage } = input
  if (!SIX_DIGITS.test(code)) return { ok: false, code: 'BAD_CODE_FORMAT' }
  let status: number
  let body: unknown
  try {
    const response = await fetchFn(`${backend}/api/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code }),
      signal: AbortSignal.timeout(10_000),
    })
    status = response.status
    body = await response.json()
  } catch {
    return { ok: false, code: 'UNREACHABLE' }
  }
  const fields = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {}
  if (status === 200 && typeof fields.device_token === 'string' && fields.device_token !== '') {
    try {
      storage.setItem(TOKEN_KEY, fields.device_token)
    } catch {
      return { ok: false, code: 'STORAGE_FAILED' }
    }
    return loadToken(storage) === fields.device_token ? { ok: true } : { ok: false, code: 'STORAGE_FAILED' }
  }
  if (fields.code === 'BAD_PAIR_CODE' || fields.code === 'PAIR_LOCKED') return { ok: false, code: fields.code }
  return { ok: false, code: 'UNREACHABLE' }
}

/** Plain words for the pairing page. Test data only. */
export const PAIR_MESSAGES: Record<PairFailure, string> = {
  BAD_PAIR_CODE: 'That code did not work. Send /pair to the bot for a new code.',
  PAIR_LOCKED: 'A device is already paired. Pairing is locked.',
  BAD_CODE_FORMAT: 'Enter the 6 digits from the bot.',
  UNREACHABLE: 'Cannot reach the backend. Try again.',
  STORAGE_FAILED: 'This page cannot save the pairing. Allow local storage and try again.',
}
