import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'

import { connect } from '../lib/acp.mjs'

// The two ways to tell messages apart. The length in the header counts bytes, not letters.
const FRAMINGS = {
  'on a line': { pack: body => body + '\n', unpack: text => text },
  'behind a header': {
    hasHeaders: true,
    pack: body => `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    unpack(text) {
      const [head, body] = text.split('\r\n\r\n')
      assert.equal(head, 'Content-Length: ' + Buffer.byteLength(body))
      return body
    },
  },
}

for (const [where, { hasHeaders, pack, unpack }] of Object.entries(FRAMINGS)) {
  // Stands in for the process of a tool. "say" writes a message of its side, "heard" is what Hwyl wrote.
  function start(options) {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null })
    const acp = connect(child, { name: 'Tool', hasHeaders, ...options })
    return {
      child,
      acp,
      say: message => child.stdout.write(pack(JSON.stringify(message))),
      heard: async () => JSON.parse(unpack(String((await once(child.stdin, 'data'))[0]))),
    }
  }

  test(`${where}: a request that Hwyl does not know, or cannot answer, gets an error and no result`, async () => {
    const answers = {
      known: () => ({ outcome: 'yes' }),
      empty: () => null,
      unknown: () => undefined,
      broken: () => { throw new Error('boom') },
      late: async () => { throw new Error('boom later') },
    }
    const { say, heard } = start({ onRequest: method => answers[method]() })
    for (const [method, reply] of Object.entries({
      known: { result: { outcome: 'yes' } },
      empty: { result: null },
      unknown: { error: { code: -32601, message: 'Hwyl does not support unknown' } },
      broken: { error: { code: -32603, message: 'boom' } },
      late: { error: { code: -32603, message: 'boom later' } },
    })) {
      say({ jsonrpc: '2.0', id: method, method })
      assert.deepEqual(await heard(), { jsonrpc: '2.0', id: method, ...reply })
    }
  })

  test(`${where}: each answer reaches its request, however the bytes are cut`, async () => {
    const news = []
    const { child, acp, heard } = start({ onNotification: (method, params) => news.push([method, { text: params.text }]) })
    const text = 'ü, 你 and 🙂\nand a line'
    const first = acp.request('first', { text })
    assert.deepEqual(await heard(), { jsonrpc: '2.0', id: 1, method: 'first', params: { text } })
    const second = acp.request('second')
    assert.deepEqual(await heard(), { jsonrpc: '2.0', id: 2, method: 'second' })
    // Two that are nobody's, one that Hwyl cannot work on, news, a failure and an answer, all in one piece and then byte by byte.
    const messages = [{ id: 7, result: 'nobody asked' }, { method: 'news' }, { method: 'news', params: { text } }, { id: 2, error: { code: 5, message: text, data: { text } } }, { id: 1, result: { text } }]
    const bytes = Buffer.from(pack('no JSON') + messages.map(message => pack(JSON.stringify(message))).join(''))
    second.catch(() => {})
    child.stdout.write(bytes)
    await assert.rejects(second, { message: text, code: 5, data: { text } })
    assert.deepEqual(await first, { text })
    const third = acp.request('third')
    for (const byte of Buffer.from(pack(JSON.stringify({ method: 'news', params: { text } })) + pack(JSON.stringify({ id: 3, result: { text } })))) child.stdout.write(Buffer.from([byte]))
    assert.deepEqual(await third, { text })
    assert.deepEqual(news, [['news', { text }], ['news', { text }]])
  })

  test(`${where}: when the process ends, what waits gets the reason, and so does what comes later`, async () => {
    for (const [reason, end] of Object.entries({
      'Tool stopped: boom': child => (child.stderr.write('boom\n'), child.emit('close')),
      'Tool stopped: exit code 3': child => ((child.exitCode = 3), child.emit('close')),
      'Tool stopped: exit code SIGKILL': child => ((child.signalCode = 'SIGKILL'), child.emit('close')),
      'could not start Tool: no such file': child => child.emit('error', new Error('no such file')),
      // A command that it left running holds the pipes open, so they never close.
      'Tool stopped: exit code 0': child => ((child.exitCode = 0), child.emit('exit')),
    })) {
      const { child, acp } = start()
      const waiting = acp.request('first')
      waiting.catch(() => {})
      assert.equal(acp.gone(), undefined)
      end(child)
      // The timer behind it does not keep Hwyl open, so something else must here.
      assert.equal(await Promise.race([acp.exited, sleep(5000, 'it goes on', { ref: true })]), reason)
      assert.equal(acp.gone(), reason)
      await assert.rejects(waiting, { message: reason })
      await assert.rejects(acp.request('second'), { message: reason })
    }
  })
}

test('a header can hold more than the length, and one without a length is passed over', async () => {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() })
  const { request } = connect(child, { name: 'Tool', hasHeaders: true })
  const answers = [request('first'), request('second')]
  const bodies = [1, 2].map(id => JSON.stringify({ id, result: id }))
  child.stdout.write(`Content-Type: x\r\ncontent-length:${bodies[0].length}\r\n\r\n${bodies[0]}Content-Type: x\r\n\r\nContent-Length: ${bodies[1].length}\r\nContent-Type: x\r\n\r\n${bodies[1]}`)
  assert.deepEqual(await Promise.all(answers), [1, 2])
})
