import { randomUUID } from 'node:crypto'
import { appendFileSync, closeSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync, unlinkSync, type Stats } from 'node:fs'
import { pathToFileURL } from 'node:url'
import {
  AGENT_BUDGET_USD,
  AGENT_TIMEOUT_MS,
  ANTHROPIC_MESSAGES_URL,
  ANTHROPIC_VERSION,
  DEFAULT_TASK,
  MAX_TASK_LENGTH,
  PLAN_TOOL_NAME,
  AGENT_MODEL,
  costUsd,
  type AgentPlan,
  loggedSpendUsd,
  messagesRequest,
  paidCallLine,
  planFromResponse,
  startedCallLine,
  usageOf,
  worstCaseRunUsd,
  type MessagesRequest,
  type Usage,
} from '../backend/src/agentPlan.ts'
import { CLAUDE_AGENT_NAME } from '../backend/src/config.ts'
import { log } from '../backend/src/log.ts'
import { BASE_DEFAULT, postHookRequest } from './stand-in-agent.ts'

/**
 * A real Claude agent for the demo (test data). It asks Claude for one plan, then posts it as a
 * spend request through the signed agent hook, like any other agent. It can only request: it
 * calls no other route. Its "from" name is fixed in config, never taken from Claude's answer.
 *
 * Usage, with the settings in the environment (Node reads them; nothing here reads a file of
 * secrets): `node scripts/claude-agent.ts [--task "<text>"]`, or `--check-key` to say only whether
 * the key is set, with no call. Settings: ANTHROPIC_API_KEY, AOH_HOOK_SECRET, AOH_ACTIONS_LOG (the
 * log each paid call appends to, also read for the budget), AOH_BASE (default 127.0.0.1:8787) and
 * AOH_AGENT_BUDGET_USD (at most the total cap of 5).
 */

export type ClaudeAnswer = { status: number; body: unknown }
/** The seam the tests fill with a fake: one Messages API call. It throws on a time-out or network error. */
export type ClaudeClient = (request: { body: MessagesRequest; timeoutMs: number }) => Promise<ClaudeAnswer>

/** The real client: plain fetch, no SDK. The key goes into the header only. */
export function createClaudeClient({ apiKey, fetchImpl = fetch }: { apiKey: string; fetchImpl?: typeof fetch }): ClaudeClient {
  return async ({ body, timeoutMs }) => {
    const response = await fetchImpl(ANTHROPIC_MESSAGES_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': ANTHROPIC_VERSION },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
    let parsed: unknown = null
    try {
      parsed = await response.json()
    } catch {
      parsed = null
    }
    return { status: response.status, body: parsed }
  }
}

export type AgentStop =
  | 'no_key'
  | 'no_hook_secret'
  | 'no_actions_log'
  | 'bad_task'
  | 'bad_budget'
  | 'over_budget'
  | 'budget_locked'
  | 'timeout'
  | 'call_failed'
  | 'http_status'
  | 'no_tool_block'
  | 'cut_off'
  | 'bad_schema'
  | 'hook_unreachable'

export type AgentResult = { kind: 'requested'; status: number; body: Record<string, unknown> } | { kind: 'no_request'; why: AgentStop }

/**
 * What the run did, for the viewer: only data the run already has. It never holds the task text,
 * the key, the hook secret, a chat id or a header. On a stop it holds what exists plus `stop`.
 */
export type AgentReceipt = {
  model: string
  tool: string
  tools_offered: string[]
  plan?: AgentPlan
  cost_usd?: number
  hook?: { status: number; request_id?: number; code?: string }
  stop?: AgentStop
}

type Env = Readonly<Record<string, string | undefined>>

/** `--check-key`: says only whether the key is set. */
export function checkKeyLine(env: Env): string {
  return `ANTHROPIC_API_KEY: ${env.ANTHROPIC_API_KEY?.trim() ? 'present' : 'missing'}`
}

function setting(env: Env, name: string): string | null {
  return env[name]?.trim() || null
}

/** At most the total cap; a setting may lower it, never raise it. */
function budgetUsd(env: Env): number | null {
  const text = setting(env, 'AOH_AGENT_BUDGET_USD')
  if (text === null) return AGENT_BUDGET_USD
  if (!/^\d+(?:\.\d+)?$/.test(text)) return null
  const value = Number(text)
  return value <= AGENT_BUDGET_USD ? value : null
}

/** The log text, or null when it cannot be read (then no paid call). A missing file reads as empty. */
function readLog(path: string): string | null {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? '' : null
  }
}

/** Appends one line; false when the log cannot take it. */
function appendLine(path: string, line: string): boolean {
  try {
    appendFileSync(path, `${line}\n`, 'utf8')
    return true
  } catch {
    return false
  }
}

function stop(why: AgentStop, fields: Record<string, string | number> = {}): AgentResult {
  // One log line per run that makes no request. It names the reason, never a value from the answer.
  log('warn', 'agent.no_request', { why, ...fields })
  return { kind: 'no_request', why }
}

/** How long a run waits for the budget lock, how often it tries, and when a lock counts as stale. */
const LOCK_WAIT_MS = 2_000
const LOCK_RETRY_MS = 50
const LOCK_STALE_MS = 30_000

type LockResult<T> = { kind: 'done'; value: T } | { kind: 'locked' } | { kind: 'unwritable' }

/** True when the lock at `path` is the same file as the one `fd` holds. */
function sameFile(path: string, fd: number): boolean {
  try {
    const held = fstatSync(fd)
    const now = lstatSync(path)
    return held.ino === now.ino && held.dev === now.dev
  } catch {
    return false
  }
}

/** The lock entry itself (a link is not followed), or null when there is none. */
function lockEntry(path: string): Stats | null {
  try {
    return lstatSync(path)
  } catch {
    return null
  }
}

/**
 * The lock path for a log: the log's real path plus `.lock`, so every name for one log (a link,
 * a relative path) shares one lock. The log is created first if it is missing (through a link
 * too), so the real path always exists; a log that cannot be created gives null.
 */
function lockPathFor(logPath: string): string | null {
  try {
    appendFileSync(logPath, '', 'utf8')
    return `${realpathSync(logPath)}.lock`
  } catch {
    return null
  }
}

/**
 * Runs `work` while holding the log's lock, created with the exclusive 'wx' flag, so two runs can
 * never read the log, check the budget and write their started line at the same time. A held lock
 * is tried again for at most 2 s, then the run stops; every try checks that limit. A lock whose
 * time is more than 30 s from now, either way, is left by a run that died (or by a wrong clock):
 * it is removed once, with a log line, and only if it is still the entry that was found. A run
 * removes only its own lock.
 */
async function withBudgetLock<T>(logPath: string, work: () => T): Promise<LockResult<T>> {
  const lockPath = lockPathFor(logPath)
  if (lockPath === null) return { kind: 'unwritable' }
  const deadline = Date.now() + LOCK_WAIT_MS
  let staleRemoved = false
  for (;;) {
    let fd: number
    try {
      fd = openSync(lockPath, 'wx')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return { kind: 'unwritable' }
      const found = staleRemoved ? null : lockEntry(lockPath)
      if (found !== null && Math.abs(Date.now() - found.mtimeMs) > LOCK_STALE_MS) {
        staleRemoved = true
        const again = lockEntry(lockPath)
        if (again !== null && again.ino === found.ino && again.dev === found.dev) {
          try {
            unlinkSync(lockPath)
            log('warn', 'agent.stale_lock_removed', { age_s: Math.round((Date.now() - found.mtimeMs) / 1000) })
          } catch {
            // Another run removed it first; the next try takes the lock or waits.
          }
        }
        continue
      }
      if (Date.now() >= deadline) return { kind: 'locked' }
      await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS))
      continue
    }
    try {
      return { kind: 'done', value: work() }
    } finally {
      const own = sameFile(lockPath, fd)
      closeSync(fd)
      if (own) unlinkSync(lockPath)
    }
  }
}

/** The cost the paid-call line logs: the real cost, or the worst case when the usage is unknown. */
function loggedCost(usage: Usage | null): number {
  return Number((usage === null ? worstCaseRunUsd() : costUsd(usage)).toFixed(6))
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')
}

/** One run: at most one paid call, then at most one signed hook post. */
export async function runClaudeAgent(options: RunOptions): Promise<AgentResult> {
  return (await runClaudeAgentWithReceipt(options)).result
}

type RunOptions = Parameters<typeof runClaudeAgentWithReceipt>[0]

/** The same run, with the receipt of what it did. */
export async function runClaudeAgentWithReceipt({
  env,
  task = DEFAULT_TASK,
  clientFor = (apiKey) => createClaudeClient({ apiKey }),
  fetchImpl = fetch,
  now = () => new Date(),
  timeoutMs = AGENT_TIMEOUT_MS,
}: {
  env: Env
  task?: string
  clientFor?: (apiKey: string) => ClaudeClient
  /** For the hook post only. */
  fetchImpl?: typeof fetch
  now?: () => Date
  timeoutMs?: number
}): Promise<{ result: AgentResult; receipt: AgentReceipt }> {
  const receipt: AgentReceipt = { model: AGENT_MODEL, tool: PLAN_TOOL_NAME, tools_offered: messagesRequest(task).tools.map((tool) => tool.name) }
  const halt = (why: AgentStop, fields: Record<string, string | number> = {}) => {
    receipt.stop = why
    return { result: stop(why, fields), receipt }
  }
  const apiKey = setting(env, 'ANTHROPIC_API_KEY')
  if (apiKey === null) return halt('no_key')
  const hookSecret = setting(env, 'AOH_HOOK_SECRET')
  if (hookSecret === null) return halt('no_hook_secret')
  const actionsLog = setting(env, 'AOH_ACTIONS_LOG')
  if (actionsLog === null) return halt('no_actions_log')
  if (task.trim() === '' || task.length > MAX_TASK_LENGTH) return halt('bad_task')
  const budget = budgetUsd(env)
  if (budget === null) return halt('bad_budget')
  // The read, the budget check and the started line run under one lock, so runs that start at the
  // same moment are counted one after another. The lock is released once the started line is in,
  // before the paid call; from then on the started line counts the run at its worst case.
  const run = randomUUID().replaceAll('-', '').slice(0, 12)
  const gate = await withBudgetLock(actionsLog, (): 'started' | AgentStop => {
    const logged = readLog(actionsLog)
    if (logged === null) return 'no_actions_log'
    if (loggedSpendUsd(logged) + worstCaseRunUsd() > budget) return 'over_budget'
    // A log that cannot take the started line means no call.
    return appendLine(actionsLog, startedCallLine({ at: now(), run })) ? 'started' : 'no_actions_log'
  })
  if (gate.kind === 'locked') return halt('budget_locked')
  if (gate.kind === 'unwritable') return halt('no_actions_log')
  if (gate.value !== 'started') return halt(gate.value)

  // The one paid call of this run. Every attempt gets a cost line: an error or a time-out may be billed.
  let answer: ClaudeAnswer
  try {
    answer = await clientFor(apiKey)({ body: messagesRequest(task), timeoutMs })
  } catch (error) {
    appendLine(actionsLog, paidCallLine({ at: now(), run, usage: null }))
    receipt.cost_usd = loggedCost(null)
    return halt(isTimeout(error) ? 'timeout' : 'call_failed')
  }
  // If this line fails to land, the started line above still counts the run at its worst case.
  const usage = answer.status === 200 ? usageOf(answer.body) : null
  appendLine(actionsLog, paidCallLine({ at: now(), run, usage }))
  receipt.cost_usd = loggedCost(usage)
  if (answer.status !== 200) return halt('http_status', { status: answer.status })

  const plan = planFromResponse(answer.body)
  if (!plan.ok) return halt(plan.why)
  receipt.plan = plan.plan

  let posted
  try {
    posted = await postHookRequest({
      base: setting(env, 'AOH_BASE') ?? BASE_DEFAULT,
      secret: hookSecret,
      now: now(),
      fetchImpl,
      body: {
        request_key: `${CLAUDE_AGENT_NAME}-${randomUUID()}`,
        // Fixed in config: the model's answer never names the requester.
        requester: CLAUDE_AGENT_NAME,
        amount: plan.plan.amount,
        currency: plan.plan.currency,
        payee: plan.plan.payee,
        reason: plan.plan.reason,
      },
    })
  } catch {
    return halt('hook_unreachable')
  }
  const fields: Record<string, string | number> = { status: posted.status }
  if (typeof posted.body.code === 'string') fields.code = posted.body.code
  if (typeof posted.body.request_id === 'number') fields.request_id = posted.body.request_id
  log('info', 'agent.requested', fields)
  receipt.hook = { status: posted.status }
  if (typeof posted.body.request_id === 'number') receipt.hook.request_id = posted.body.request_id
  if (typeof posted.body.code === 'string') receipt.hook.code = posted.body.code
  return { result: { kind: 'requested', status: posted.status, body: posted.body }, receipt }
}

async function main(argv: readonly string[]): Promise<void> {
  if (argv.includes('--check-key')) {
    process.stdout.write(`${checkKeyLine(process.env)}\n`)
    return
  }
  const taskAt = argv.indexOf('--task')
  const task = taskAt === -1 ? DEFAULT_TASK : (argv[taskAt + 1] ?? '')
  const { result, receipt } = await runClaudeAgentWithReceipt({ env: process.env, task })
  process.stdout.write(`${JSON.stringify({ ...result, receipt })}\n`)
  if (result.kind !== 'requested' || result.status !== 201) process.exitCode = 1
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main(process.argv.slice(2))
