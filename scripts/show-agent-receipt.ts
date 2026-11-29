import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

/**
 * Prints the receipt of one Claude agent run (test data) as five plain lines. It reads the JSON that
 * `scripts/claude-agent.ts` prints, from stdin or from a file argument. It prints only receipt
 * fields, invents nothing and runs nothing: no network, no key, no environment setting.
 *
 * Usage: `node scripts/claude-agent.ts | node scripts/show-agent-receipt.ts`
 */

const REQUEST_TOOL = 'submit_spend_request'
const MAX_VALUE = 90

type Json = Record<string, unknown>

function object(value: unknown): Json | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : null
}

/** One value as one line of text: control characters become spaces, and it is cut at 90 characters. */
function cut(value: unknown): string {
  const text = String(value).replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, ' ')
  const points = Array.from(text)
  return points.length > MAX_VALUE ? `${points.slice(0, MAX_VALUE - 1).join('')}…` : text
}

export function renderReceipt(run: unknown, { color = false }: { color?: boolean } = {}): string {
  const receipt = object(object(run)?.receipt)
  if (receipt === null) throw new Error('no receipt in the input')
  const bold = (text: string) => (color ? `\u001b[1m${text}\u001b[0m` : text)
  const red = (text: string) => (color ? `\u001b[31m${text}\u001b[0m` : text)

  const cost = typeof receipt.cost_usd === 'number' && Number.isFinite(receipt.cost_usd) ? `, USD ${receipt.cost_usd.toFixed(6)}` : ''
  const model = `model: ${cut(receipt.model ?? 'unknown')}${cost}`

  const offered = Array.isArray(receipt.tools_offered) ? receipt.tools_offered.map(cut) : []
  const onlyRequestTool = offered.length === 1 && offered[0] === REQUEST_TOOL
  const tools = `tools it has: ${offered.length === 0 ? 'none' : offered.join(', ')}${onlyRequestTool ? ' (no approve tool)' : ''}`

  const plan = object(receipt.plan)
  const call =
    plan === null
      ? 'tool call: none'
      : `tool call: ${receipt.tool === undefined ? 'unknown tool' : cut(receipt.tool)}(${(['payee', 'amount', 'currency', 'reason'] as const)
          .map((field) => plan[field] === undefined ? `${field}=missing` : `${field}="${cut(plan[field])}"`)
          .join(', ')})`

  const hook = object(receipt.hook)
  let sent: string
  if (hook === null) {
    const none = receipt.stop === 'hook_unreachable' ? 'no answer' : 'nothing sent'
    sent = `sent to Vidi: ${none}${receipt.stop === undefined ? '' : ` (stopped: ${cut(receipt.stop)})`}`
  } else {
    const status = cut(hook.status ?? 'unknown')
    if (typeof hook.code === 'string') sent = `sent to Vidi: ${status} ${red('REFUSED')} ${cut(hook.code)}`
    else if (hook.status === 201 && typeof hook.request_id === 'number') sent = `sent to Vidi: ${status}, request #${hook.request_id}, waiting for the glasses`
    else sent = `sent to Vidi: ${status}${typeof hook.request_id === 'number' ? `, request #${hook.request_id}` : ''}`
  }

  return [`${bold('AGENT')}: Claude agent (test data)`, model, tools, call, sent].join('\n')
}

function main(argv: readonly string[]): void {
  const file = argv[0]
  let run: unknown
  try {
    run = JSON.parse(readFileSync(file ?? 0, 'utf8'))
    process.stdout.write(`${renderReceipt(run, { color: process.stdout.isTTY === true && !process.env.NO_COLOR })}\n`)
  } catch {
    process.stderr.write('show-agent-receipt: no receipt found in the input (expected the JSON from claude-agent.ts)\n')
    process.exitCode = 1
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main(process.argv.slice(2))
