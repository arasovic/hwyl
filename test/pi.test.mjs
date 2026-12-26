import assert from 'node:assert/strict'
import { test } from 'node:test'

import { card, isQuestion, outcome } from '../connectors/pi/logic.ts'
import { isRisky } from '../lib/risky.mjs'

test('a card shows the sender and only their words', () => {
  const prompt = '[Hwyl 000000000000001-abc] @codex-2 wrote to you:\n\nfirst\n\nsecond\n\n--- Hwyl ---\nfor the agent'
  assert.deepEqual(card(prompt), { from: 'Codex-2', text: 'first\n\nsecond' })
  assert.equal(card('[Hwyl 1-a] @codex in the chat "Game page" wrote to you:\n\nhi\n\n--- Hwyl ---\nx').from, 'Codex in “Game page”')
  assert.equal(card('[Hwyl 1-a] The user wrote to everyone:\n\nhi\n\n--- Hwyl ---\nx').from, 'You')
})

test('the answer is the final text, a failed or stopped turn says why', () => {
  const content = [{ type: 'thinking' }, { type: 'text', text: 'done' }]
  assert.deepEqual(outcome({ stopReason: 'stop', content }), { status: 'answer', text: 'done' })
  assert.deepEqual(outcome({ stopReason: 'error', errorMessage: 'overloaded', content: [] }), { status: 'error', text: 'overloaded' })
  assert.equal(outcome({ stopReason: 'stop', content }, true).status, 'aborted')
  assert.equal(outcome(undefined).status, 'error')
})

test('risky commands and questions are recognised', () => {
  for (const command of ['git push', 'git -C /tmp/x push origin main', 'gh pr merge 3', 'npm publish']) assert.ok(isRisky(command), command)
  for (const command of ['git status', 'git commit -m "x"', 'npm test']) assert.ok(!isRisky(command), command)
  assert.ok(isQuestion('ok\nQUESTION FOR USER: push? [yes | no]'))
  assert.ok(!isQuestion('no question'))
})
