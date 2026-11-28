import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { HOOK_PATH, signHook } from '../backend/src/hook.ts'

export const BASE_DEFAULT = 'http://127.0.0.1:8787'

/** The §6 hook body. `amount` is a decimal string. */
export type HookRequestBody = {
  request_key: string
  requester: string
  amount: string
  currency: string
  payee: string
  reason: string
}

export type HookAnswer = { status: number; body: Record<string, unknown> }

/**
 * Signs one body with the shared secret (§6) and posts it to the hook. The secret goes only into
 * the HMAC; it is never sent, printed or logged. An answer that is not JSON reads as `{}`.
 */
export async function postHookRequest({
  base = BASE_DEFAULT,
  secret,
  body,
  now = new Date(),
  fetchImpl = fetch,
}: {
  base?: string
  secret: string
  body: HookRequestBody | Record<string, unknown>
  now?: Date
  fetchImpl?: typeof fetch
}): Promise<HookAnswer> {
  const raw = JSON.stringify(body)
  const timestamp = String(Math.floor(now.getTime() / 1000))
  const response = await fetchImpl(new URL(HOOK_PATH, base), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-aoh-timestamp': timestamp,
      'x-aoh-signature': signHook({ secret, timestamp, body: raw }),
    },
    body: raw,
  })
  let parsed: unknown = {}
  try {
    parsed = await response.json()
  } catch {
    parsed = {}
  }
  return { status: response.status, body: typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {} }
}

/**
 * The demo stand-in agent (test data): one budget request as `pagelog-stand-in`, the §1 example
 * "Raise my cap to USD 0.10?". Usage: `node scripts/stand-in-agent.ts [amount] [reason]`, with
 * `AOH_HOOK_SECRET` in the environment and the backend on `AOH_BASE` (default 127.0.0.1:8787).
 */
async function main(): Promise<void> {
  const secret = process.env.AOH_HOOK_SECRET?.trim()
  if (!secret) {
    process.stderr.write('AOH_HOOK_SECRET: missing\n')
    process.exitCode = 1
    return
  }
  const [amount = '0.10', reason = `Raise my cap to USD ${amount}?`] = process.argv.slice(2)
  const answer = await postHookRequest({
    base: process.env.AOH_BASE?.trim() || BASE_DEFAULT,
    secret,
    body: {
      request_key: `stand-in-${randomUUID()}`,
      requester: 'pagelog-stand-in',
      amount,
      currency: 'USD',
      payee: 'Pagelog',
      reason,
    },
  })
  process.stdout.write(`${JSON.stringify({ status: answer.status, ...answer.body })}\n`)
  if (answer.status !== 201) process.exitCode = 1
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main()
