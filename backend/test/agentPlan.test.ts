import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_TASK, messagesRequest } from '../src/agentPlan.ts'

test('agent default task asks for a USDC payment to Northwind Hosting', () => {
  assert.equal(
    DEFAULT_TASK,
    'Task: pay Northwind Hosting 12 USDC for the December server renewal. Test data on a test network only. Use currency USDC. Submit the one payment with the submit_spend_request tool.',
  )
  const request = messagesRequest()
  assert.equal(request.messages[0]?.content, DEFAULT_TASK)
  const schema = request.tools[0]?.input_schema.properties.currency
  assert.deepEqual(schema?.enum, ['USD', 'USDC'], 'the tool schema still allows both')
})
