import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'

import { connect } from '../lib/acp.mjs'

// What the tests of the tools do not show: their stand-ins write whole messages and take their pipes with them.
function start(hasHeaders) {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: 0 })
  return { child, ...connect(child, { name: 'Tool', hasHeaders }) }
}

test('a message behind a header is read when it is whole, in whatever pieces it comes', async () => {
  const text = 'ü, 你 and 🙂'
  const { child, request } = start(true)
  const answers = [request('first', { text })]
  const [head, body] = String(child.stdin.read()).split('\r\n\r\n')
  // It counts bytes, not letters.
  assert.equal(head, 'Content-Length: ' + Buffer.byteLength(body))
  assert.deepEqual(JSON.parse(body).params, { text })
  answers.push(request('second'))
  const replies = [1, 2].map(id => JSON.stringify({ id, result: text + id }))
  // A header can say more than the length, or nothing about it.
  const bytes = Buffer.from(`Content-Type: x\r\n\r\ncontent-length:${Buffer.byteLength(replies[0])}\r\n\r\n${replies[0]}Content-Type: x\r\nContent-Length: ${Buffer.byteLength(replies[1])}\r\n\r\n${replies[1]}`)
  for (const byte of bytes) child.stdout.write(Buffer.from([byte]))
  assert.deepEqual(await Promise.all(answers), [text + 1, text + 2])
})

test('a request ends with the process, also when a command that this left running holds its pipes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { child, request } = start()
  const answer = request('first')
  child.emit('exit')
  t.mock.timers.runAll()
  await assert.rejects(answer, { message: 'Tool stopped: exit code 0' })
})
