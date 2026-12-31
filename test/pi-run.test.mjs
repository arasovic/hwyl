import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { after, test } from 'node:test'

import askExtension from '../connectors/pi/ask.ts'
import { isInstalled, models, run } from '../connectors/pi/run.mjs'

const FAKE = `#!/usr/bin/env node
const fs = require('node:fs')
const args = process.argv.slice(2)
const id = args[args.indexOf('--session-id') + 1]
const log = process.env.FAKE_LOG ?? 'no-log'
const history = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\\n').filter(Boolean) : []
const say = event => process.stdout.write(JSON.stringify(event) + '\\n')
const reply = (text, stopReason = 'stop') => say({ type: 'message_end', message: { role: 'assistant', stopReason, content: [{ type: 'text', text }] } })
const end = text => (reply(text), say({ type: 'agent_settled', aborted: isRunning = false }))
let buffer = ''
let isRunning = false
process.stdin.on('data', chunk => {
  const lines = (buffer + chunk).split('\\n')
  buffer = lines.pop()
  lines.forEach(line => handle(JSON.parse(line)))
})
function handle(command) {
  if (command.type === 'get_state') return say({ id: command.id, type: 'response', success: true, data: { sessionId: id, messageCount: history.length, model: { provider: 'shop', id: 'big' }, thinkingLevel: 'high' } })
  if (command.type === 'get_available_models') return say({ id: command.id, type: 'response', success: true, data: { models: [{ provider: 'shop', id: 'big', name: 'Big', reasoning: true, thinkingLevelMap: { off: null, xhigh: 'xhigh' } }, { provider: 'shop', id: 'small', name: 'Small', reasoning: false }] } })
  // Pi says nothing about a stop when nothing runs.
  if (command.type === 'abort') return isRunning && (reply('', 'aborted'), say({ type: 'agent_settled', aborted: !(isRunning = false) }))
  if (command.type === 'extension_ui_response') return end(command.cancelled ? 'cancelled' : 'confirmed ' + (command.confirmed ?? command.value))
  fs.appendFileSync(log, command.message + '\\n')
  say({ id: command.id, type: 'response', success: true, data: { disposition: 'started' } })
  process.stdout.write('not json\\n')
  // One that Hwyl cannot work on, as from a newer Pi.
  say({ id: 'state', type: 'response', success: true })
  // As in Pi, the run begins a moment later.
  setTimeout(begin, 20, command.message)
}
function begin(message) {
  isRunning = true
  say({ type: 'agent_start' })
  if (message === 'die') return process.stderr.write('boom'), setTimeout(() => process.exit(3), 20)
  if (message === 'ask') return say({ type: 'extension_ui_request', id: 'q', method: 'confirm', title: 'hwyl:ask', message: JSON.stringify({ command: 'echo npm publish', title: 't', detail: 'd' }) })
  if (message === 'choose') return say({ type: 'extension_ui_request', id: 'q', method: 'select', title: 'Clean up?', options: ['No', 'Yes, delete all'] })
  if (message === 'newer') return say({ type: 'extension_ui_request', id: 'q', method: 'form', title: 'Fill this in' })
  if (message === 'wait') return say({ type: 'tool_execution_start', toolName: 'read', args: { path: '/x/math.js' } })
  if (message === 'choice') return end(['--model', '--thinking'].map(name => args.includes(name) ? args[args.indexOf(name) + 1] : 'own').join(' '))
  if (message === 'args') return end(args.concat('aside=' + process.env.HWYL_ASIDE).join(' '))
  if (message === 'env') return end([process.env.HWYL_ME, process.env.CLAUDECODE, process.env.HWYL_INSTRUCTIONS].join())
  reply('a remark', 'toolUse')
  end(history.concat(message).join(' \\u2028 '))
}
`

const folder = mkdtempSync(join(tmpdir(), 'pi-run-'))
writeFileSync(join(folder, 'pi'), FAKE)
chmodSync(join(folder, 'pi'), 0o755)
after(() => rmSync(folder, { recursive: true }))

let count = 0
async function open(extra = {}) {
  const seen = { asked: [], sessions: [], activity: [], events: [] }
  const env = { PATH: `${folder}${delimiter}${process.env.PATH}`, FAKE_LOG: join(folder, `log-${extra.log ?? ++count}`), HWYL_ME: 'pi' }
  const agent = await run({
    cwd: folder,
    env,
    instructions: 'rules',
    ask: async question => (seen.asked.push(question), extra.isYes ?? false),
    onSession: id => seen.sessions.push(id),
    onActivity: text => seen.activity.push(text),
    onEvent: ({ type }) => seen.events.push(type),
    session: extra.session,
    isAside: extra.isAside,
    model: extra.model,
    effort: extra.effort,
  })
  return { agent, seen }
}

test('a turn resolves with the final message, then the session is reported once', async () => {
  process.env.CLAUDECODE = '1'
  const { agent, seen } = await open()
  assert.deepEqual(seen.sessions, [])
  assert.deepEqual(await agent.send('one'), { status: 'answer', text: 'one' })
  assert.deepEqual(seen.events, ['message_end', 'message_end', 'agent_settled'])
  assert.deepEqual(await agent.send('env'), { status: 'answer', text: 'pi,,rules' })
  assert.equal(seen.sessions.length, 1)
  await agent.close()
})

test('the models to choose from, and the choice', async () => {
  process.env.PATH = folder + delimiter + process.env.PATH
  assert.deepEqual(await models({ cwd: folder }), {
    default: { model: 'shop/big', effort: 'high' },
    models: [{ id: 'shop/big', name: 'Big', group: 'shop', note: 'big', efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'] }, { id: 'shop/small', name: 'Small', group: 'shop', note: 'small', efforts: [] }],
  })
  for (const [choice, text] of [[{}, 'own own'], [{ model: 'shop/small', effort: 'low' }, 'shop/small low']]) {
    const { agent } = await open(choice)
    assert.equal((await agent.send('choice')).text, text)
    await agent.close()
  }
})

test('a question is answered yes and no', async () => {
  for (const isYes of [true, false]) {
    const { agent, seen } = await open({ isYes })
    assert.equal((await agent.send('ask')).text, `confirmed ${isYes}`)
    assert.equal(seen.asked[0].command, 'echo npm publish')
    // An extension of the user asks with words of its own, and the user sees what their yes and their no stand for.
    assert.equal((await agent.send('choose')).text, `confirmed ${isYes ? 'Yes, delete all' : 'No'}`)
    assert.deepEqual(seen.asked[1], { title: 'Clean up?', detail: 'Clean up?\n\nYes, delete all\nNo' })
    // Without an answer Pi waits for one, also to a question that this Hwyl does not know.
    assert.equal((await agent.send('newer')).text, 'cancelled')
    await agent.close()
  }
})

test('interrupt aborts the turn and the session stays usable', async () => {
  // Also before the run began, where Hwyl stops it a second time. That one is not for the next turn.
  for (const isEarly of [true, false]) {
    const { agent, seen } = await open()
    const turn = agent.send('wait')
    if (isEarly) agent.interrupt()
    else setTimeout(agent.interrupt, 100)
    const next = await turn.then(({ status }) => (assert.equal(status, 'aborted'), agent.send('next')))
    await agent.close()
    assert.ok(seen.activity.includes('Reading math.js'))
    assert.equal(next.status, 'answer')
  }
})

test('a process that dies ends the turn with the reason', async () => {
  const { agent } = await open()
  assert.deepEqual(await agent.send('die'), { status: 'error', text: 'Pi stopped: boom' })
  await agent.exited
  assert.equal((await agent.send('again')).status, 'error')
  await agent.close()
})

test('resume keeps the session id and its history', async () => {
  const first = await open({ log: 'resume' })
  await first.agent.send('one')
  await first.agent.close()
  const [session] = first.seen.sessions
  const second = await open({ log: 'resume', session })
  assert.deepEqual(second.seen.sessions, [session])
  assert.equal((await second.agent.send('two')).text, 'one \u2028 two')
  await second.agent.close()
  assert.equal(readFileSync(join(folder, 'log-resume'), 'utf8'), 'one\ntwo\n')
})

test('the pi command is found on PATH', () => {
  const path = process.env.PATH
  process.env.PATH = folder
  assert.ok(isInstalled())
  process.env.PATH = join(folder, 'none')
  assert.ok(!isInstalled())
  process.env.PATH = path
})

test('the extension asks about risky commands and unknown tools only', async () => {
  const handlers = {}
  askExtension({ on: (name, handler) => (handlers[name] = handler) })
  const asked = []
  const context = { ui: { confirm: async (title, message) => (asked.push(JSON.parse(message)), false) } }
  const call = (toolName, input) => handlers.tool_call({ toolName, input }, context)
  assert.equal(await call('bash', { command: 'npm test' }), undefined)
  assert.equal(await call('web_search', { query: 'x' }), undefined)
  assert.deepEqual(await call('bash', { command: 'git push' }), { block: true, reason: 'The user said no.' })
  const mail = { text: 'a long letter '.repeat(300) }
  await call('mcp__mail__send', mail)
  assert.deepEqual(asked.map(question => question.command ?? question.tool), ['git push', 'mcp__mail__send'])
  assert.equal(asked[1].detail, JSON.stringify(mail))
  // Hwyl looks for a push where the command of today is. When Pi calls that another name, the user has to look.
  assert.equal((await call('bash', { script: 'git push' })).block, true)
  // Without a tool the page offers no "always".
  assert.deepEqual([asked[2].tool, asked[2].detail], [undefined, '{"script":"git push"}'])
})

test('a side chat is a copy in a folder of its own, which goes with it', async () => {
  const saved = join(folder, 'sessions', '--x--')
  mkdirSync(saved, { recursive: true })
  const file = join(saved, '2026-01-01T00-00-00-000Z_abc.jsonl')
  writeFileSync(file, '')
  process.env.PI_CODING_AGENT_SESSION_DIR = join(folder, 'sessions')
  const { agent } = await open({ session: 'abc', isAside: true })
  const [, source, copies] = /--fork (\S+) --session-dir (\S+) .*aside=1$/.exec((await agent.send('args')).text)
  assert.deepEqual([source, existsSync(copies)], [file, true])
  await agent.close()
  assert.deepEqual([existsSync(copies), existsSync(file)], [false, true])
  await assert.rejects(open({ session: 'gone', isAside: true }), /nothing to copy/)
  delete process.env.PI_CODING_AGENT_SESSION_DIR

  const fresh = await open({ isAside: true })
  assert.match((await fresh.agent.send('args')).text, /--no-session .*aside=1$/)
  await fresh.agent.close()
  const usual = await open()
  assert.match((await usual.agent.send('args')).text, /--session-id \S+ .*aside=$/)
  await usual.agent.close()
})

test('in a side chat the extension lets nothing through but reading, and asks nobody', async () => {
  const handlers = {}
  askExtension({ on: (name, handler) => (handlers[name] = handler) })
  process.env.HWYL_ASIDE = '1'
  const call = (toolName, input = {}) => handlers.tool_call({ toolName, input }, { ui: { confirm: () => assert.fail('it must not ask') } })
  for (const [tool, input] of [['read'], ['grep'], ['web_search'], ['bash', { command: 'git diff | head' }]]) assert.equal(await call(tool, input), undefined, tool)
  for (const [tool, input] of [['edit'], ['write'], ['codemode'], ['powershell', { command: 'ls' }], ['mcp__mail__send'], ['bash'], ['bash', { command: 'npm test' }]]) assert.equal((await call(tool, input)).block, true, tool)
  delete process.env.HWYL_ASIDE
})
