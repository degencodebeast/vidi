import { test } from 'node:test'
import assert from 'node:assert/strict'
import { actionForKey, checkSimUrl, KEY_BYTES } from '../../scripts/input-bridge.ts'

test('input bridge: right arrow and PageDown tap', () => {
  assert.equal(actionForKey(KEY_BYTES.right), 'click')
  assert.equal(actionForKey(KEY_BYTES.pageDown), 'click')
})

test('input bridge: left arrow and PageUp swipe', () => {
  assert.equal(actionForKey(KEY_BYTES.left), 'down')
  assert.equal(actionForKey(KEY_BYTES.pageUp), 'down')
})

test('input bridge: other keys do nothing, Ctrl+C exits', () => {
  assert.equal(actionForKey('a'), null)
  assert.equal(actionForKey('\u001b[A'), null)
  assert.equal(actionForKey(''), null)
  assert.equal(actionForKey(KEY_BYTES.ctrlC), 'exit')
})

test('input bridge: SIM_URL must be on 127.0.0.1 or localhost', () => {
  assert.equal(checkSimUrl('http://127.0.0.1:9898'), true)
  assert.equal(checkSimUrl('http://localhost:9898'), true)
  assert.equal(checkSimUrl('http://example.com:9898'), false)
  assert.equal(checkSimUrl('http://127.0.0.1.evil.com:9898'), false)
  assert.equal(checkSimUrl('http://192.168.1.5:9898'), false)
  assert.equal(checkSimUrl('not a url'), false)
})
