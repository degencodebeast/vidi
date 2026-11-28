import { log } from './log.ts'
import { parseAmount, type Currency } from './money.ts'
import { SPEECH_ENGINES, type SpeechEngine } from './stt.ts'
import type { WhisperConfigInput } from './whisper.ts'

export type Config = {
  botToken: string
  botUsername: string
  groupChatId: number
  approverUserIds: readonly number[]
  requesterUserIds: readonly number[]
  capMinor: Record<Currency, number>
  port: number
  /** The listen address, from `AOH_HOST`: loopback unless a container sets 0.0.0.0. */
  host: ListenHost
  dbPath: string
  /** §8 voice: the speech-to-text engine; Parakeet unless `AOH_SPEECH_ENGINE=whisper` (TC36). */
  speechEngine: SpeechEngine
  /** Whisper settings from `AOH_WHISPER_BINARY`, `AOH_WHISPER_MODEL`, `AOH_WHISPER_PORT`; a missing one keeps the Mac default. */
  whisper: Pick<WhisperConfigInput, 'binary' | 'model' | 'port'>
  /** §6: the agent hook's shared secret, from `AOH_HOOK_SECRET`; null keeps the hook off (503). */
  hookSecret: string | null
  /** §6: the agent names the hook accepts as `requester` (§3); anything else gets NOT_REQUESTER. */
  hookRequesters: readonly string[]
  /** §9 TC72: the spender's own note secret, from `GG_SPENDER_SECRET`; null keeps the note route off (503). */
  spenderSecret: string | null
  /** Why `spenderSecret` is null. The backend still starts; it logs this once (`warnSpenderSecret`). */
  spenderSecretProblem: SpenderSecretProblem | null
}

/** The only listen addresses the backend accepts: loopback, or every interface inside a container. */
export const LISTEN_HOSTS = ['127.0.0.1', '0.0.0.0'] as const
export type ListenHost = (typeof LISTEN_HOSTS)[number]

function listenHost(text: string): ListenHost {
  const host = LISTEN_HOSTS.find((name) => name === text)
  if (host === undefined) throw new Error(`setting AOH_HOST must be ${LISTEN_HOSTS.join(' or ')}`)
  return host
}

export type SpenderSecretProblem = 'missing' | 'too_short' | 'same_as_hook'

/** The Claude agent's requester name: the card's "from" line. Fixed here, never taken from model text. */
export const CLAUDE_AGENT_NAME = 'claude-agent'

/** §3: the agent requesters. Fixed here, never read from a request or from model text. */
export const HOOK_REQUESTERS: readonly string[] = ['pagelog', 'pagelog-stand-in', CLAUDE_AGENT_NAME]

/** A shorter shared secret is refused at start, so a guessable one never runs. */
const MIN_HOOK_SECRET_LENGTH = 32

function hookSecret(env: NodeJS.ProcessEnv): string | null {
  const value = env.AOH_HOOK_SECRET?.trim()
  if (!value) return null
  // The message names the setting only, never the value.
  if (value.length < MIN_HOOK_SECRET_LENGTH) throw new Error(`setting AOH_HOOK_SECRET is shorter than ${MIN_HOOK_SECRET_LENGTH} characters`)
  return value
}

/**
 * A note signed with the hook secret must fail (TC72), so the two may never be the same. A weak or
 * missing secret never stops the backend: the note route answers 503 and one warning names the
 * reason, never the value.
 */
function spenderSecret(env: NodeJS.ProcessEnv, hook: string | null): { secret: string | null; problem: SpenderSecretProblem | null } {
  const value = env.GG_SPENDER_SECRET?.trim()
  if (!value) return { secret: null, problem: 'missing' }
  if (value.length < MIN_HOOK_SECRET_LENGTH) return { secret: null, problem: 'too_short' }
  if (value === hook) return { secret: null, problem: 'same_as_hook' }
  return { secret: value, problem: null }
}

/** The one start-up warning for a note route that is off. Names the reason only. */
export function warnSpenderSecret(config: Pick<Config, 'spenderSecretProblem'>): void {
  if (config.spenderSecretProblem === null) return
  log('warn', 'note.route_off', { why: config.spenderSecretProblem, setting: 'GG_SPENDER_SECRET' })
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim()
  if (!value) throw new Error(`missing setting ${name}`)
  return value
}

function speechEngine(text: string): SpeechEngine {
  const engine = SPEECH_ENGINES.find((name) => name === text)
  if (engine === undefined) throw new Error(`setting AOH_SPEECH_ENGINE is not one of ${SPEECH_ENGINES.join(', ')}`)
  return engine
}

function tcpPort(text: string, name: string): number {
  const port = integer(text, name)
  if (port < 1 || port > 65_535) throw new Error(`setting ${name} is not a port from 1 to 65535`)
  return port
}

/** Linux has no Homebrew path, so a container names its own whisper-server binary, model and port. */
function whisperSettings(env: NodeJS.ProcessEnv): Config['whisper'] {
  const binary = env.AOH_WHISPER_BINARY?.trim()
  const model = env.AOH_WHISPER_MODEL?.trim()
  const port = env.AOH_WHISPER_PORT?.trim()
  return {
    ...(binary ? { binary } : {}),
    ...(model ? { model } : {}),
    ...(port ? { port: tcpPort(port, 'AOH_WHISPER_PORT') } : {}),
  }
}

/** The frozen USDC cap, section 1: 10,000 USDC in minor units. A demo setting may only lower it. */
const FROZEN_USDC_CAP_MINOR = 10_000_000_000

/** `AOH_CAP_USDC` may lower the USDC cap for a demo. Any other value refuses to start. */
function usdcCap(env: NodeJS.ProcessEnv): number {
  const text = env.AOH_CAP_USDC
  if (text === undefined) return FROZEN_USDC_CAP_MINOR
  // The same amount parser as requests: integer math, at most 6 decimals, above zero.
  const parsed = parseAmount({ text, currency: 'USDC' })
  if (!parsed.ok || parsed.minor > FROZEN_USDC_CAP_MINOR) {
    throw new Error('setting AOH_CAP_USDC must be a USDC amount above 0 and at most 10000, with up to 6 decimals')
  }
  return parsed.minor
}

function integer(text: string, name: string): number {
  if (!/^-?\d+$/.test(text)) throw new Error(`setting ${name} is not an integer`)
  return Number(text)
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const spender = spenderSecret(env, hookSecret(env))
  return {
    botToken: required(env, 'TELEGRAM_BOT_TOKEN'),
    botUsername: required(env, 'TELEGRAM_BOT_USERNAME'),
    groupChatId: integer(required(env, 'TELEGRAM_GROUP_CHAT_ID'), 'TELEGRAM_GROUP_CHAT_ID'),
    approverUserIds: [integer(required(env, 'TELEGRAM_APPROVER_USER_ID'), 'TELEGRAM_APPROVER_USER_ID')],
    requesterUserIds: [integer(required(env, 'TELEGRAM_TEST_TEAMMATE_USER_ID'), 'TELEGRAM_TEST_TEAMMATE_USER_ID')],
    // Frozen fields, section 1: 10,000 USDC and USD 1.00 per request; only the USDC cap may be lowered.
    capMinor: { USDC: usdcCap(env), USD: 100 } satisfies Record<Currency, number>,
    port: integer(env.AOH_PORT?.trim() || '8787', 'AOH_PORT'),
    host: listenHost(env.AOH_HOST?.trim() || '127.0.0.1'),
    dbPath: env.AOH_DB_PATH?.trim() || 'data/approve-or-hold.sqlite',
    speechEngine: speechEngine(env.AOH_SPEECH_ENGINE?.trim() || 'parakeet'),
    whisper: whisperSettings(env),
    hookSecret: hookSecret(env),
    hookRequesters: HOOK_REQUESTERS,
    spenderSecret: spender.secret,
    spenderSecretProblem: spender.problem,
  }
}
