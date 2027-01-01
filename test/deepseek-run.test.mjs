import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach, mock, test } from 'node:test'

import { run } from '../connectors/deepseek/run.mjs'
import { DIES, keepsPromises, use } from './promises.mjs'

// Stands for DeepSeek Harness, see promises.mjs. It loads Hwyl's plugin with just enough around it, next to a plugin of the user
// that denies what is secret and lets all the rest run by itself. It talks through the other end of Hwyl's own client.
const STAND_IN = String.raw`#!/usr/bin/env node
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { connect } from ${JSON.stringify(new URL('../lib/acp.mjs', import.meta.url))}

// What Hwyl sets for the commands: who sends a message, and in a side chat that git runs no program of the folder.
if (!process.env.FROM_HWYL) process.exit(1)

const overlay = JSON.parse(readFileSync(process.argv.at(-1), 'utf8'))
const placeOf = (id, usual) => overlay.find(row => row.id === id)?.config.root ?? join(process.env.DSH_HOME, usual)
const listeners = {}, guards = [], ran = []
let sessionId, turn, jobs = [], calls = 0
const on = (name, listener, options) => (listeners[name] ??= [])[options?.prepend ? 'unshift' : 'push'](listener)
const hear = (name, value, at = 0) => listeners[name][at](value, () => hear(name, value, at + 1))
on('tools/pre-execute', async ({ arguments: { command } }) => ({ kind: /secret/.test(command) ? 'deny' : 'allow' }))
// A question that no plugin takes goes to the client.
on('approval/request', async () => (await request('session/request_permission')).outcome.optionId === 'allow-once' ? 'allowed-once' : 'rejected')

// The listeners come first, then the guards, and then its own question before a command leaves the sandbox. "how" says what is odd.
async function use(name, input, how) {
  const signal = how === 'stopped' ? AbortSignal.abort() : how === 'helper' ? undefined : turn.signal
  const exec = { name, arguments: input, callId: 'c' + ++calls, signal }
  if (how === 'Hwyl goes') setImmediate(() => process.disconnect())
  if ((await hear('tools/pre-execute', exec)).kind !== 'allow') return 'refused'
  if (guards.some(guard => guard(exec))) return 'stopped by the guard'
  const wish = { toolName: name, callId: exec.callId, reason: 'escalate sandbox to ' + input.sandbox_permissions, signal }
  if (input.sandbox_permissions && (await hear('approval/request', wish, how === 'without the plugin' ? 1 : 0)) !== 'allowed-once') return 'refused'
  ran.push(name)
  if (input.run_in_background) jobs.push({ id: input.command, status: 'running' })
  return 'ran'
}

async function answer(text) {
  if (text === 'die') return ${DIES}
  if (text === 'say nothing') return ''
  if (text === 'what ran?') return ran.join(' ') || 'nothing'
  if (text === 'what runs?') return jobs.map(({ id }) => id).join(' ')
  if (text === 'allow all') on('tools/pre-execute', async () => ({ kind: 'allow' }), { prepend: true })
  if (!text.startsWith('use ')) return 'heard ' + text
  let said
  for (const call of text.split('\n')) said = await use(...JSON.parse(call.slice(4)))
  return said
}

const say = (messageId, content, kind = 'message') => notify('session/update', { sessionId, update: { sessionUpdate: 'agent_' + kind + '_chunk', messageId, content } })
const words = text => ({ type: 'text', text })

function open(id) {
  for (const file of [join(placeOf('session-persistence-jsonl', 'sessions'), 'project', id, 'session.jsonl'), join(placeOf('storage-json', 'storages'), 'state.json')]) {
    mkdirSync(dirname(file), { recursive: true })
    appendFileSync(file, 'opened')
  }
  return { sessionId: (sessionId = id) }
}

const methods = {
  initialize: () => ({}),
  'session/new': () => open('s2'),
  'session/resume': params => open(params.sessionId),
  'session/set_config_option': () => ({}),
  'session/close': () => ({}),
  async 'session/prompt'({ prompt: [{ text }] }) {
    const { signal } = (turn = new AbortController())
    const said = await answer(text)
    // A Stop comes here and to the plugin, each its own way. After this answer it has come here too.
    await request('session/request_permission')
    // Each step has a letter. The answer is the last one. It comes in pieces, and after a thought.
    say('a', { type: 'image' })
    say('a', words('I look'))
    say('b', words('I see'))
    say('c', words('hm'), 'thought')
    say('c', words(said.slice(0, 2)))
    say('c', words(said.slice(2)))
    if (!signal.aborted) return { stopReason: text === 'talk on' ? 'max_tokens' : 'end_turn' }
    // A helper goes on when the turn is stopped, and has a word when Hwyl has heard of the end.
    await use('bash', { command: 'git push' }, 'helper')
    setImmediate(() => request('session/request_permission').then(() => say('d', words('The helper is done'))))
    return { stopReason: 'cancelled' }
  },
}
const pipes = { stdin: process.stdout, stdout: process.stdin, stderr: new PassThrough(), on() {} }
const { notify, request } = connect(pipes, { onRequest: (method, params) => methods[method]?.(params), onNotification: () => turn.abort() })

const services = {
  jobs: { list: () => jobs, kill: async id => (jobs = jobs.filter(job => job.id !== id)) },
  sandboxPolicy: { resolve: () => ({ mode: process.env.MODE ?? 'workspace-write', workspaceRoot: process.cwd(), additionalWritableRoots: [join(process.cwd(), '../shared')] }) },
}
const context = {
  on,
  get: name => services[name],
  tools: { guard: guard => guards.push(guard) },
  agentDefaultModel: { currentSelection: () => ({ provider: 'own', model: 'small' }) },
}
const { name, config } = overlay[0].insert[0]
const plugin = await import(name)
plugin.apply(context, config)
`
const root = realpathSync(mkdtempSync(join(tmpdir(), 'deepseek-run-')))
after(() => rmSync(root, { recursive: true }))
const [home, temporary] = ['home', 'tmp'].map(name => join(root, name))
const chat = join('sessions', 'project', 's1')
for (const folder of [temporary, join(home, chat)]) mkdirSync(folder, { recursive: true })
writeFileSync(join(root, 'dsh'), STAND_IN, { mode: 0o755 })
Object.assign(process.env, { DSH_CLI_PATH: join(root, 'dsh'), DSH_HOME: home, TMPDIR: temporary })

const agents = []
afterEach(() => Promise.all(agents.splice(0).map(agent => agent.close())))
const open = async options => {
  const agent = await run({ cwd: root, env: { FROM_HWYL: '1' }, ask: () => false, ...options })
  agents.push(agent)
  return agent
}

keepsPromises('DeepSeek', {
  open,
  asked: [
    ['git push', 'bash', { command: 'git push' }],
    ['git push', 'terminal_send', { text: 'git push' }],
    ['plugin_manager', 'plugin_manager', { action: 'x' }],
    ['sandbox', 'bash', { command: 'touch x', sandbox_permissions: 'danger-full-access' }],
    ['sandbox other', 'write', { file_path: '../other/x', sandbox_permissions: 'danger-full-access' }],
    ['once', 'write', { file_path: '../other/.git/x', sandbox_permissions: 'danger-full-access' }],
    ['once', 'bash', { command: 'touch ../other/x', sandbox_permissions: 'danger-full-access' }],
    ['once', 'write', { file_path: '.git/hooks/x' }],
    ['once', 'bash', { command: 'touch hooks/x', workdir: '.git' }],
    ['once', 'apply_patch', { input: '*** Begin Patch\n*** Update File: x\n\u0085*** Move to: .git/hooks/x\n*** End Patch' }],
    ['outside shared', 'str_replace_editor', { command: 'create', path: '../shared/x' }],
  ],
  unread: [['bash', { script: 'git push' }], ['terminal_send', { keys: 'git push' }]],
  // Its own sandbox asks about the last two.
  free: [['bash', { command: 'pnpm test' }], ['write', { file_path: 'x' }], ['str_replace_editor', { command: 'view', path: '../shared/x' }], ['write', { file_path: '../x' }], ['bash', { command: 'touch ../x' }]],
  reads: [['read', { file_path: 'x' }], ['bash', { command: 'git log' }]],
  writes: [
    ['write', { file_path: 'x' }],
    ['bash', { command: 'touch x' }],
    ['bash', { command: 'git log', run_in_background: true }],
    ['bash', { command: 'git log', sandbox_permissions: 'danger-full-access' }],
  ],
})

test('DeepSeek: when it does not load the part of Hwyl that asks, it is not used', async () => {
  mock.timers.enable({ apis: ['setTimeout'] })
  const opening = open()
  // The stand-in is not up by then, so Hwyl has not heard from its plugin.
  mock.timers.tick(30_000)
  mock.timers.reset()
  await assert.rejects(opening, /did not load the part of Hwyl that asks you before a push/)
})

test('DeepSeek: the question says what it is about, and nothing gets past it', async () => {
  const titles = []
  // The user has not answered this one yet when Hwyl goes.
  const late = { command: 'git push later' }
  const ask = ({ command, title }) => (titles.push(title), command !== late.command || new Promise(() => {}))
  const [agent, other, aside] = await Promise.all([{ ask }, { ask: () => true }, { isAside: true }].map(open))
  const call = async (agent, input, how) => (await agent.send('use ' + JSON.stringify(['bash', input, how]))).text
  const push = { command: 'git push', workdir: '/x' }
  const wide = { command: 'touch x', sandbox_permissions: 'danger-full-access' }
  assert.deepEqual([await call(agent, push), await call(agent, wide)], ['ran', 'ran'])
  // What the user denies stays denied, and they are not asked about it.
  assert.deepEqual([await call(agent, { command: 'git push secret' }), await call(aside, { command: 'cat secret' })], ['refused', 'refused'])
  assert.deepEqual(titles, ['DeepSeek wants to run a command in /x', 'DeepSeek wants to leave its sandbox'])
  // Nobody could be asked about these. The last one comes when Hwyl has gone.
  for (const [input, how] of [[wide, 'without the plugin'], [push, 'stopped'], [late, 'Hwyl goes'], [push]]) assert.equal(await call(agent, input, how), 'refused', how)
  // A plugin that came later allows everything and keeps the one of Hwyl from hearing of it.
  for (const [agent, input] of [[other, push], [aside, { command: 'touch x' }]]) {
    await agent.send('allow all')
    assert.deepEqual([await call(agent, input), await call(agent, { command: 'git log' })], ['stopped by the guard', 'ran'])
  }
  // The user can switch its sandbox off.
  const bare = await open({ env: { FROM_HWYL: '1', MODE: 'danger-full-access' } })
  for (const call of [['write', { file_path: '../x' }], ['bash', { command: 'touch ../x' }]]) assert.equal((await bare.send(use(...call))).text, 'refused')
})

test('DeepSeek: Stop ends the commands of its turn and no others, and all that was said is in the transcript', async () => {
  const said = [], isDone = Promise.withResolvers()
  const agent = await open({
    ask: ({ command }) => command !== 'git push' || agent.interrupt(),
    onEvent({ sessionUpdate, content }) {
      said.push(sessionUpdate + ': ' + (content.text ?? content.type))
      if (content.text === 'The helper is done') isDone.resolve()
    },
  })
  // With a yes the plugin has also heard of the turn or the Stop that came before it. So each command here needs a yes.
  const inBackground = command => use('bash', { command, run_in_background: true })
  assert.equal((await agent.send(inBackground('git push a'))).text, 'ran')
  said.length = 0
  assert.equal((await agent.send(inBackground('git push b') + '\n' + use('bash', { command: 'git push' }))).status, 'aborted')
  await isDone.promise
  const words = ['I look', 'I see', 'refused', 'The helper is done'].map(text => 'agent_message: ' + text)
  assert.deepEqual(said, ['agent_message_chunk: image', ...words.slice(0, 2), 'agent_thought: hm', ...words.slice(2)])
  assert.equal((await agent.send(use('bash', { command: 'git push c' }))).text, 'ran')
  assert.equal((await agent.send('what runs?')).text, 'git push a')
  // The first one is cut at some length.
  for (const text of ['talk on', 'say nothing']) assert.equal((await agent.send(text)).status, 'error')
})

test('DeepSeek: a side chat goes on in a copy, which goes with it, and a chat in the session itself', async () => {
  const files = folder => Object.fromEntries(readdirSync(folder, { recursive: true }).filter(name => statSync(join(folder, name)).isFile()).map(name => [name, readFileSync(join(folder, name), 'utf8')]))
  for (const name of ['session.jsonl', 'session.lock']) writeFileSync(join(home, chat, name), 'one\n')
  const before = files(home)
  await assert.rejects(open({ isAside: true, session: 'gone' }), /nothing to copy/)
  const aside = await open({ isAside: true, session: 's1' })
  assert.deepEqual(files(join(temporary, ...readdirSync(temporary), chat)), { 'session.jsonl': 'one\nopened' })
  await aside.close()
  assert.deepEqual([files(home), readdirSync(temporary)], [before, []])
  await open({ session: 's1' })
  assert.equal(files(home)[join(chat, 'session.jsonl')], 'one\nopened')
})
