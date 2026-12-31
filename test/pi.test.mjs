import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

import { proofOf } from '../lib/gate.mjs'

const home = mkdtempSync(join(tmpdir(), 'hwyl-pi-'))
after(() => rmSync(home, { recursive: true }))
process.env.HWYL_HOME = home
const [inbox, messages] = [join(home, 'inbox', 'pi-s1'), join(home, 'messages')]
mkdirSync(inbox, { recursive: true })
const post = (id, isUser) => writeFileSync(join(inbox, id + '.json'), JSON.stringify({ id, isUser, prompt: id, reply: { replyTo: id } }))

// Only Pi has what draws a message.
const url = 'data:text/javascript,export class Box {} export class Text {}'
registerHooks({ resolve: (name, context, next) => (name === '@earendil-works/pi-tui' ? { url, shortCircuit: true } : next(name, context)) })
const { default: extension } = await import('../connectors/pi/index.ts')

// The extension as Pi loads it, in a session that the user opened. They say yes or no to its questions.
function load(hasUI = true) {
  const pi = { on: {}, sent: [], asked: [], yes: false, isIdle: true }
  const ui = { notify() {}, setStatus() {}, confirm: async (...question) => (pi.asked.push(question), pi.yes) }
  const { signal } = new AbortController()
  const ctx = { mode: 'tui', hasUI, ui, cwd: home, signal, isIdle: () => pi.isIdle, hasPendingMessages: () => false, sessionManager: { getSessionId: () => 's1' } }
  extension({
    on: (name, handle) => (pi.on[name] = event => handle(event, ctx)),
    registerCommand: (name, { handler }) => (pi.hwyl = verb => handler(verb, ctx)),
    registerMessageRenderer() {},
    getSessionName() {},
    sendMessage: ({ content }) => pi.sent.push(content),
  })
  const isBlocked = async (command, toolName = 'bash') => !!(await pi.on.tool_call({ toolName, input: { command } }))?.block
  return Object.assign(pi, { signal, isBlocked })
}

test('Open Pi: each message gets one answer, also when Pi cannot work on it', t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const pi = load()
  // This one came while the session was not in Hwyl.
  post('1')
  pi.hwyl('')
  for (const id of ['2', '3', '4', '5', '6', '7']) post(id)
  // While Pi works, first for the user and then on the second message, the next one waits.
  for (const sent of [[], ['2']]) {
    pi.isIdle = false
    t.mock.timers.tick(5000)
    assert.deepEqual(pi.sent, sent)
    pi.isIdle = true
    t.mock.timers.tick(1000)
  }
  // The model fails on the third one, and the user stops the fourth one. What Pi has said by then is no answer.
  for (const [stopReason, aborted] of [['stop'], ['error'], ['stop', true]]) {
    pi.on.message_end({ message: { role: 'assistant', stopReason, content: [{ type: 'text', text: 'I look' }] } })
    pi.on.agent_settled({ aborted })
    t.mock.timers.tick(1000)
  }
  // The run of the fifth one never begins, and Pi leaves Hwyl with the sixth one.
  t.mock.timers.tick(3000)
  pi.hwyl('off')
  assert.deepEqual(pi.sent, ['2', '3', '4', '5', '6'])
  const answers = readdirSync(messages).map(name => JSON.parse(readFileSync(join(messages, name), 'utf8')))
  assert.deepEqual(answers.map(({ replyTo, status }) => replyTo + ' ' + status).sort(), ['1 error', '2 answer', '3 error', '4 aborted', '5 error', '6 aborted', '7 error'])
})

test('Open Pi: while it works for another agent, a command that needs the user does not run', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const pi = load()
  pi.hwyl('')
  const take = isUser => {
    pi.on.agent_settled({})
    post('6', isUser)
    t.mock.timers.tick(1000)
  }
  for (const [what, happen, isBlocked] of [
    ['a message of the user', () => take(true), false],
    ['one of another agent', () => take(false), true],
    ['words of another extension', () => pi.on.input({ source: 'extension' }), true],
    // They wait until this work is done.
    ['words of the user', () => ((pi.isIdle = false), pi.on.input({ source: 'interactive', streamingBehavior: 'followUp' })), true],
    ['leaving Hwyl', () => pi.hwyl('off'), true],
    ['the turn of the words of the user', () => pi.on.message_start({ message: { role: 'user' } }), false],
  ]) {
    happen()
    for (const shell of ['bash', 'powershell']) assert.equal(await pi.isBlocked('git push', shell), isBlocked, what)
  }
})

test('Open Pi: while no browser shows the page, it asks before a message to another agent, and without a user nothing goes', async t => {
  const tell = text => `hwyl tell --to claude <<'EOF'\n${text}\nEOF`
  const pi = load()
  for (const yes of [false, true]) {
    pi.yes = yes
    assert.equal(await pi.isBlocked('echo \x1b[8m\n' + tell('Change it')), !yes)
    const [, text, { signal }] = pi.asked.pop()
    // All of it, also when a control character would hide the rest.
    assert.ok(text.endsWith('\n\necho  [8m\n' + tell('Change it')), text)
    // When the turn is stopped, the question goes too.
    assert.equal(signal, pi.signal)
  }
  // Pi cuts off a question that is higher than the window, and the "Yes" and the "No" with it. So a long one says what is missing.
  for (const command of ['Line\n'.repeat(60), 'word '.repeat(600)].map(tell)) {
    await pi.isBlocked(command)
    const [, start, rest] = /^.+\n\n([^]+)\n\n(\d+) more characters are not shown here\.$/.exec(pi.asked.pop()[1])
    assert.ok(command.startsWith(start) && start.length <= 300 && start.split('\n').length <= 5, start)
    assert.equal(start.length + Number(rest), command.length)
  }
  // As with "pi -p".
  const alone = load(false)
  assert.equal(await alone.isBlocked(tell('x')), true)
  // An agent that Hwyl started works for a message that the user wrote or allowed.
  process.env.HWYL_ME = 'pi:s1'
  assert.equal(await alone.isBlocked(tell('x')), false)
  delete process.env.HWYL_ME

  // Stands for Hwyl, a moment before the browser shows the page.
  let looks = 0
  const page = { key: 'k', canProve: true }
  const server = createServer(({ url }, response) => {
    const { pathname, searchParams } = new URL(url, 'http://x.invalid')
    if (pathname === '/api/proof') return response.end(proofOf(page, searchParams.get('of')))
    response.writeHead(looks++ ? 200 : 404).end()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  page.port = server.address().port
  writeFileSync(join(home, 'page.json'), JSON.stringify(page))
  for (const each of [alone, pi]) assert.equal(await each.isBlocked(tell('x')), false)
  assert.deepEqual(pi.asked, [])
})
