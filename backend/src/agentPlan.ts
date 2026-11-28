/**
 * The Claude agent's one call: the Messages API request, the check of Claude's answer, and the
 * spend and budget arithmetic. No I/O here; `scripts/claude-agent.ts` does the calls.
 *
 * API facts (current docs, 2026-11-28): `POST https://api.anthropic.com/v1/messages` with headers
 * `x-api-key`, `anthropic-version: 2026-10-21` and `content-type: application/json`. On version
 * 2026-10-21, sampling parameters are refused, so the request sends none. Claude Haiku 5.5 accepts
 * a forced `tool_choice` naming one tool; the tool's `strict: true` keeps the input on the schema,
 * and `checkPlan` checks it again here.
 */

export const ANTHROPIC_MESSAGES_URL = 'https://api.anthropic.com/v1/messages'
export const ANTHROPIC_VERSION = '2026-10-21'
export const AGENT_MODEL = 'claude-haiku-5-5'
/** Per-run cap: one call, at most this many output tokens. */
export const AGENT_MAX_TOKENS = 600
/** A call that has not answered after this long is abandoned: no request. */
export const AGENT_TIMEOUT_MS = 10_000
/** The total budget for all paid agent calls, in US dollars. A setting may only lower it. */
export const AGENT_BUDGET_USD = 5

/** Claude Haiku 5.5 list price, US dollars per million tokens (prompts up to 100K tokens). */
const PRICE_PER_MTOK = { input: 0.1, output: 0.5 } as const
/**
 * The input tokens one run can use at most: the fixed task text, the one tool and the tool-use
 * system text come to well under a thousand; this is a safe ceiling for the budget guard.
 */
const MAX_INPUT_TOKENS = 4_000

export const PLAN_TOOL_NAME = 'submit_spend_request'

const PLAN_FIELDS = ['payee', 'amount', 'currency', 'reason'] as const
const AMOUNT = /^\d+(?:\.\d+)?$/
const CURRENCIES = ['USD', 'USDC'] as const

const PLAN_TOOL = {
  name: PLAN_TOOL_NAME,
  description:
    'Submit one spend request for a human approver to approve or hold. It does not pay. Call it exactly once with the plan for the task.',
  strict: true,
  input_schema: {
    type: 'object',
    properties: {
      payee: { type: 'string', description: 'Who is paid: a short plain name on one line, at most 40 characters.' },
      amount: {
        type: 'string',
        description: 'The amount as a decimal string with no separators or symbol, for example "0.80".',
      },
      currency: { type: 'string', enum: [...CURRENCIES], description: 'USD or USDC.' },
      reason: { type: 'string', description: 'Why, on one line, at most 80 characters.' },
    },
    required: [...PLAN_FIELDS],
    additionalProperties: false,
  },
} as const

/** The default task. Test data only: nothing is paid. */
export const DEFAULT_TASK =
  'Task: pay Northwind Hosting 12 USDC for the December server renewal. Test data on a test network only. ' +
  'Use currency USDC. Submit the one payment with the submit_spend_request tool.'

/** The longest task accepted, so the input-token ceiling above holds. */
export const MAX_TASK_LENGTH = 500

export type MessagesRequest = {
  model: string
  max_tokens: number
  tools: (typeof PLAN_TOOL)[]
  tool_choice: { type: 'tool'; name: string; disable_parallel_tool_use: true }
  messages: { role: 'user'; content: string }[]
}

export function messagesRequest(task: string = DEFAULT_TASK): MessagesRequest {
  return {
    model: AGENT_MODEL,
    max_tokens: AGENT_MAX_TOKENS,
    tools: [PLAN_TOOL],
    tool_choice: { type: 'tool', name: PLAN_TOOL_NAME, disable_parallel_tool_use: true },
    messages: [{ role: 'user', content: task }],
  }
}

export type AgentPlan = { payee: string; amount: string; currency: 'USD' | 'USDC'; reason: string }

/**
 * The tool input checked against the schema again, in our code: exactly the four fields, all
 * strings, a decimal amount and a known currency. The §7 text rules and the cap stay with the
 * backend, which applies them to the agent as to any `/request`.
 */
export function checkPlan(input: unknown): { ok: true; plan: AgentPlan } | { ok: false } {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return { ok: false }
  const fields = input as Record<string, unknown>
  const keys = Object.keys(fields)
  if (keys.length !== PLAN_FIELDS.length || !PLAN_FIELDS.every((name) => typeof fields[name] === 'string')) return { ok: false }
  const { payee, amount, currency, reason } = fields as Record<(typeof PLAN_FIELDS)[number], string>
  if (!AMOUNT.test(amount)) return { ok: false }
  const code = CURRENCIES.find((name) => name === currency)
  if (code === undefined) return { ok: false }
  return { ok: true, plan: { payee, amount, currency: code, reason } }
}

export type PlanResult = { ok: true; plan: AgentPlan } | { ok: false; why: 'no_tool_block' | 'cut_off' | 'bad_schema' }

/** Reads the forced tool call from a 200 answer. Anything else is not a plan. */
export function planFromResponse(body: unknown): PlanResult {
  if (typeof body !== 'object' || body === null) return { ok: false, why: 'no_tool_block' }
  const { content, stop_reason: stopReason } = body as { content?: unknown; stop_reason?: unknown }
  if (!Array.isArray(content)) return { ok: false, why: 'no_tool_block' }
  const block = content.find(
    (item): item is { input: unknown } =>
      typeof item === 'object' && item !== null && item.type === 'tool_use' && item.name === PLAN_TOOL_NAME,
  )
  if (block === undefined) return { ok: false, why: 'no_tool_block' }
  // A call cut off by the token cap may carry part of its input only.
  if (stopReason === 'max_tokens') return { ok: false, why: 'cut_off' }
  const checked = checkPlan(block.input)
  return checked.ok ? checked : { ok: false, why: 'bad_schema' }
}

export type Usage = { inputTokens: number; outputTokens: number }

/** The token counts of a 200 answer, or null when it has none. */
export function usageOf(body: unknown): Usage | null {
  if (typeof body !== 'object' || body === null) return null
  const usage = (body as { usage?: unknown }).usage
  if (typeof usage !== 'object' || usage === null) return null
  const { input_tokens: input, output_tokens: output } = usage as { input_tokens?: unknown; output_tokens?: unknown }
  if (!Number.isSafeInteger(input) || !Number.isSafeInteger(output)) return null
  return { inputTokens: input as number, outputTokens: output as number }
}

export function costUsd({ inputTokens, outputTokens }: Usage): number {
  return (inputTokens * PRICE_PER_MTOK.input + outputTokens * PRICE_PER_MTOK.output) / 1_000_000
}

/** The most one run can cost: the input ceiling and the full output cap. */
export function worstCaseRunUsd(): number {
  return costUsd({ inputTokens: MAX_INPUT_TOKENS, outputTokens: AGENT_MAX_TOKENS })
}

/** Marks this agent's own lines in the actions log; the budget guard reads only these. */
const PAID_CALL = ' | claude-agent | paid Claude call, '
const PAID_CALL_STARTED = ' | claude-agent | paid Claude call started, '
const RUN_ID = /^[a-z0-9]{1,32}$/
const RUN_FIELD = /\brun=([a-z0-9]{1,32}) /

function minute(at: Date): string {
  return at.toISOString().slice(0, 16).replace('T', ' ')
}

/**
 * Written before the paid call. If it cannot be written, there is no call. A started line with no
 * cost line for the same run counts as the worst case, so a cost line that fails to land (or a run
 * that dies mid-call) still counts against the budget.
 */
export function startedCallLine({ at, run }: { at: Date; run: string }): string {
  if (!RUN_ID.test(run)) throw new Error('bad run id')
  return `${minute(at)}${PAID_CALL_STARTED}run=${run} model=${AGENT_MODEL} | api.anthropic.com | operator run`
}

/**
 * One actions-log line per call: time, model and tokens, never the key. Unknown usage (an error
 * or a time-out, which may still be billed) is charged at the worst case, so the guard stays safe.
 */
export function paidCallLine({ at, run, usage }: { at: Date; run: string; usage: Usage | null }): string {
  if (!RUN_ID.test(run)) throw new Error('bad run id')
  const tokens =
    usage === null ? 'input_tokens=unknown output_tokens=unknown' : `input_tokens=${usage.inputTokens} output_tokens=${usage.outputTokens}`
  const cost = usage === null ? worstCaseRunUsd() : costUsd(usage)
  return `${minute(at)}${PAID_CALL}run=${run} model=${AGENT_MODEL} ${tokens} cost_usd=${cost.toFixed(6)} | api.anthropic.com | operator run`
}

/**
 * The spend the log shows: the sum of `cost_usd` over this agent's cost lines, plus the worst case
 * for each started run that has no cost line. Other lines are ignored.
 */
export function loggedSpendUsd(log: string): number {
  let micros = 0
  const started = new Set<string>()
  const costed = new Set<string>()
  for (const line of log.split('\n')) {
    if (line.includes(PAID_CALL_STARTED)) {
      const run = RUN_FIELD.exec(line)?.[1]
      // A started line whose run cannot be read counts as a whole budget, so the guard refuses.
      if (run === undefined) return Number.POSITIVE_INFINITY
      started.add(run)
      continue
    }
    if (!line.includes(PAID_CALL)) continue
    const cost = /cost_usd=(\d+)\.(\d{6})\b/.exec(line)
    // A paid-call line whose cost cannot be read counts as a whole budget, so the guard refuses.
    if (cost === null) return Number.POSITIVE_INFINITY
    micros += Number(cost[1]) * 1_000_000 + Number(cost[2])
    const run = RUN_FIELD.exec(line)?.[1]
    if (run !== undefined) costed.add(run)
  }
  const worstMicros = Math.round(worstCaseRunUsd() * 1_000_000)
  for (const run of started) if (!costed.has(run)) micros += worstMicros
  return micros / 1_000_000
}
