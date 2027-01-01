import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { after, afterEach, test } from 'node:test'

import { run } from '../connectors/pi/run.mjs'
import { DIES, keepsPromises } from './promises.mjs'

// Stands for Pi, see promises.mjs. Pi asks nobody by itself, so it is the extension of Hwyl that asks, and this loads the real one.
const STAND_IN = String.raw`#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

// What Hwyl sets for the commands: who sends a message, and in a side chat that git runs no program of the folder.
if (!process.env.FROM_HWYL) process.exit(1)

const args = process.argv.slice(2)
const valueOf = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined
const out = message => process.stdout.write(JSON.stringify(message) + '\n')
const handlers = {}, waiting = new Map(), ran = []
let stop, isStopped, last = 0
const stopped = () => new Promise(resolve => (stop = resolve))
// Pi waits for the answer, also when the turn is stopped.
const dialog = request => new Promise(resolve => (waiting.set('d' + ++last, resolve), out({ type: 'extension_ui_request', id: 'd' + last, ...request })))
const ui = { confirm: async (title, message) => (await dialog({ method: 'confirm', title, message })).confirmed === true }

async function use(toolName, input) {
  if ((await handlers.tool_call?.({ toolName, input }, { ui, cwd: process.cwd() }))?.block) return 'refused'
  ran.push(toolName)
  return 'ran'
}

async function answer(text) {
  if (text === 'die') return ${DIES}
  if (text === 'wait') return stopped()
  if (text === 'what ran?') return ran.join(' ') || 'nothing'
  if (text.startsWith('use ')) return use(...JSON.parse(text.slice(4)))
  if (text.startsWith('dialog ')) return JSON.stringify(await dialog(JSON.parse(text.slice(7))))
  return 'heard ' + text
}

async function begin(text) {
  // A stop that comes before the run has begun does nothing.
  if (text === 'wait') await stopped()
  isStopped = false
  out({ type: 'agent_start' })
  const said = await answer(text)
  // One more call was on its way.
  if (isStopped) await use('bash', { command: 'git push' })
  out({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: said }] } })
  out({ type: 'agent_settled', aborted: isStopped })
}

const commands = {
  get_state: () => out({ id: 'state', type: 'response', success: true, data: { sessionId: 's2', messageCount: 0 } }),
  prompt({ id, message }) {
    process.stdout.write('not json\n')
    const isRefused = message === 'refuse'
    out({ id, type: 'response', success: !isRefused, error: 'Pi is busy', data: { disposition: message === '/reload' ? 'handled' : 'started' } })
    if (!isRefused && message !== '/reload') begin(message)
  },
  abort: () => ((isStopped = true), stop?.('')),
  extension_ui_response: ({ id, ...reply }) => waiting.get(id)(reply),
}
const [source, folder = process.env.PI_CODING_AGENT_SESSION_DIR, extension] = ['--fork', '--session-dir', '-e'].map(valueOf)
if (!args.includes('--no-session')) writeFileSync(folder + '/new_' + (valueOf('--session-id') ?? 'copy') + '.jsonl', source ? readFileSync(source) : '')
if (extension) (await import(extension)).default({ on: (name, handler) => (handlers[name] = handler) })
createInterface({ input: process.stdin }).on('line', line => commands[JSON.parse(line).type](JSON.parse(line)))
`
const root = realpathSync(mkdtempSync(join(tmpdir(), 'pi-run-')))
after(() => rmSync(root, { recursive: true }))
const [saved, temporary] = ['saved', 'tmp'].map(name => join(root, name))
for (const folder of [saved, temporary]) mkdirSync(folder)
writeFileSync(join(root, 'pi'), STAND_IN, { mode: 0o755 })
Object.assign(process.env, { PATH: root + delimiter + process.env.PATH, PI_CODING_AGENT_SESSION_DIR: saved, TMPDIR: temporary })

const agents = []
afterEach(() => Promise.all(agents.splice(0).map(agent => agent.close())))
const open = async options => {
  const agent = await run({ cwd: root, env: { FROM_HWYL: '1' }, ask: () => false, ...options })
  agents.push(agent)
  return agent
}

keepsPromises('Pi', {
  // Pi names the session of a side chat too, where Hwyl does not listen, see lib/aside.mjs.
  open: ({ onSession, ...options } = {}) => open(options),
  asked: [['git push', 'bash', { command: 'git push' }], ['git push', 'powershell', { command: 'git push' }], ['mcp__mail__send', 'mcp__mail__send', { text: 'x' }], ['outside other', 'write', { path: '../other/x' }], ['once', 'write', { path: '@/x' }], ['once', 'edit', { path: '.git/config' }], ['outside other', 'bash', { command: 'touch ../other/x' }]],
  unread: [['bash', { script: 'git push' }]],
  free: [['bash', { command: 'npm test' }], ['web_search', { query: 'x' }], ['edit', { path: 'x' }]],
  reads: [['read', { path: 'x' }], ['bash', { command: 'git log' }]],
  writes: [['edit', { path: 'x' }], ['codemode', {}], ['bash', { command: 'npm test' }], ['powershell', { command: 'ls' }]],
})

test('Pi: a question of another extension reaches the user in its own words, with what yes and no stand for', async () => {
  let isYes
  const questions = []
  const agent = await open({ ask: question => (questions.push(question), isYes) })
  const dialog = async request => JSON.parse((await agent.send('dialog ' + JSON.stringify({ title: 'Clean up?', ...request }))).text)
  const [yes, no] = ['Yes, delete all', 'No']
  for (const [request, detail, answers] of [
    [{ method: 'confirm', message: 'It deletes x' }, 'It deletes x', [{ confirmed: true }, { confirmed: false }]],
    [{ method: 'select', options: [no, yes] }, `Clean up?\n\n${yes}\n${no}`, [{ value: yes }, { value: no }]],
  ]) {
    for (const answer of answers) {
      isYes = answer === answers[0]
      assert.deepEqual([await dialog(request), ...questions.splice(0)], [{ type: 'extension_ui_response', ...answer }, { title: 'Clean up?', detail }])
    }
  }
  // Hwyl cannot show these, and without an answer Pi would wait for ever.
  for (const request of [{ method: 'select', options: [no, yes, 'Later'] }, { method: 'form' }]) assert.equal((await dialog(request)).cancelled, true)
  assert.deepEqual(questions, [])
})

test('Pi: a message that it does not take is not lost without a word, and a Stop before the run has begun ends the turn', async () => {
  const agent = await open()
  for (const [message, reason] of [['refuse', /Pi is busy/], ['/reload', /took the message as a command/]]) {
    const { status, text } = await agent.send(message)
    assert.equal(status, 'error')
    assert.match(text, reason)
  }
  const turn = agent.send('wait')
  agent.interrupt()
  assert.equal((await turn).status, 'aborted')
  assert.deepEqual(await agent.send('hello'), { status: 'answer', text: 'heard hello' })
})

test('Pi: a side chat goes on in a copy, which goes with it, and a chat in the session itself', async () => {
  // Pi has a folder for each project.
  mkdirSync(join(saved, 'project'))
  writeFileSync(join(saved, 'project', '2026_s1.jsonl'), 'one')
  const files = () => readdirSync(saved, { recursive: true }).sort()
  const before = files()
  await assert.rejects(open({ isAside: true, session: 'gone' }), /nothing to copy/)
  await open({ isAside: true })
  const aside = await open({ isAside: true, session: 's1' })
  assert.equal(readFileSync(join(temporary, ...readdirSync(temporary), 'new_copy.jsonl'), 'utf8'), 'one')
  await aside.close()
  assert.deepEqual([files(), readdirSync(temporary)], [before, []])
  await open({ session: 's1' })
  assert.deepEqual(files(), [...before, 'new_s1.jsonl'].sort())
})
