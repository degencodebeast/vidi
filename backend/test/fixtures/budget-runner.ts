import { runClaudeAgent } from '../../../scripts/claude-agent.ts'

/**
 * One agent run in its own process, for the budget race test: a fake Claude client and a fake
 * hook, no network. Every process spins until the same start time, then runs at once.
 */
const [logPath = '', startAt = '0', budget = '0.0007'] = process.argv.slice(2)
while (Date.now() < Number(startAt)) {
  // Spin so the runs line up.
}
const result = await runClaudeAgent({
  env: {
    ANTHROPIC_API_KEY: 'fake-not-a-key',
    AOH_HOOK_SECRET: 'y'.repeat(40),
    AOH_ACTIONS_LOG: logPath,
    AOH_AGENT_BUDGET_USD: budget,
  },
  clientFor: () => async () => {
    await new Promise((resolve) => setTimeout(resolve, 300))
    return {
      status: 200,
      body: {
        stop_reason: 'tool_use',
        usage: { input_tokens: 4000, output_tokens: 600 },
        content: [{ type: 'tool_use', name: 'submit_spend_request', input: { payee: 'P', amount: '0.10', currency: 'USD', reason: 'r' } }],
      },
    }
  },
  fetchImpl: (async () => new Response('{"state":"pending","request_id":1}', { status: 201 })) as typeof fetch,
})
process.stdout.write(`${JSON.stringify(result)}\n`)
