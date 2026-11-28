import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cardButtons } from '../src/card.ts'
import { whyPostText } from '../src/why.ts'
import type { RequestSnapshot } from '../src/store.ts'

test('§10 the card button reads Ask why?', () => {
  const buttons = cardButtons({ id: 7, version: 3, state: 'pending' } as RequestSnapshot)
  assert.deepEqual(buttons, [[{ text: 'Hold payment', callback_data: 'h:7:3' }, { text: 'Ask why?', callback_data: 'w:7:3' }]])
})

test('S4-30 the Why post asks for a reply', () => {
  assert.equal(whyPostText('card'), 'Why is this needed? Reply to this message.')
  assert.equal(whyPostText('glasses'), 'Why is this needed? Reply to this message. (asked from the glasses)')
})
