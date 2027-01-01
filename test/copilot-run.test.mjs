import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach, test } from 'node:test'

import { run } from '../connectors/copilot/run.mjs'
import { aboutOf, DIES, keepsPromises, use } from './promises.mjs'

// Stands for Copilot, see promises.mjs. It asks the hook of Hwyl first. A call that the hook has nothing to say about could run by
// the settings of the user, so a "no" that comes only after that is "too late". It talks through the other end of Hwyl's client.
const STAND_IN = String.raw`#!/usr/bin/env node
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { connect } from ${JSON.stringify(new URL('../lib/acp.mjs', import.meta.url))}

// What Hwyl sets for the commands: who sends a message, and in a side chat that git runs no program of the folder.
if (!process.env.FROM_HWYL) process.exit(1)

const ran = [], waiting = new Map()
let sessionId, end, isRunning, isLost, isOdd, hasHooks, tasks = [], calls = 0, turns = Promise.resolve()
const event = (type, data, agentId) => notify('session.event', { sessionId, event: { type, data, agentId } })
const hook = (hookType, input) => hasHooks ? request('hooks.invoke', { hookType, input }) : {}
const begin = (id, type, startedAt = new Date()) => tasks.push({ id, type, status: 'running', startedAt: startedAt.toISOString() })

// "more" is what else Copilot says when it asks for a reason of its own.
async function use(toolName, toolArgs, more) {
  const id = 'c' + ++calls
  const said = (await hook('preToolUse', { toolName, toolArgs, toolCallId: id })).output?.permissionDecision
  if (said === 'deny') return 'refused'
  // A yes of the hook would count more than what the user denies.
  if (said === 'allow') return 'past the rules of the user'
  const kind = more?.kind ?? (said === 'ask' ? 'hook' : { bash: 'shell', view: 'read', create: 'write', apply_patch: 'write' }[toolName])
  const permissionRequest = { kind, toolCallId: id, ...(kind === 'shell' ? { fullCommandText: toolArgs.command } : { toolName, toolArgs }), ...more }
  const isAllowed = await new Promise(resolve => (waiting.set(id, resolve), event('permission.requested', { requestId: id, permissionRequest })))
  if (isAllowed) ran.push(toolName)
  return isAllowed ? 'ran' : said || more ? 'refused' : 'too late'
}

async function answer(text) {
  const never = new Promise(() => {})
  if (!hasHooks) return never
  if (text === 'die') return ${DIES}
  if (text === 'say nothing') return
  if (text === 'what ran?') return ran.join(' ') || 'nothing'
  if (text.startsWith('use ')) return use(...JSON.parse(text.slice(4)))
  if (text === 'serve') begin('server', 'shell', new Date(0))
  isOdd = text === 'list it anew'
  if (text === 'watch') return begin('watch', 'shell'), never
  if (text === 'ask a helper') {
    begin('helper', 'agent')
    event('assistant.message', { content: 'I wait' })
    // First the agent itself rests, and then its helper, which is done.
    for (const helper of [undefined, 'helper']) {
      if (helper) tasks.pop()
      event('assistant.idle', {}, helper)
      // With the second answer Hwyl has also looked at what runs.
      for (let i = 0; i < 2; i++) await hook('subagentStart')
    }
  }
  return 'heard ' + text
}

async function turn(prompt) {
  hasHooks = prompt !== 'without hooks'
  await hook('userPromptSubmitted')
  event('user.message')
  if (isLost) return new Promise(() => {})
  isRunning = true
  event('assistant.turn_start')
  const aborted = await new Promise(resolve => {
    end = resolve
    answer(prompt).then(content => {
      // Not every model says which of its messages is the answer. Then it is the last one.
      const messages = prompt === 'ask a helper' ? [[content]] : [[content, 'final_answer'], ['Bye', 'commentary']]
      if (content) for (const [said, phase] of messages) event('assistant.message', { content: said, phase })
      if (prompt === 'fail') event('session.error', { message: 'the model is gone' })
      resolve(false)
    })
  })
  isRunning = false
  event('assistant.idle', { aborted })
  // Copilot is idle only when its commands have ended too, and a server never does.
  if (!tasks.length) event('session.idle', { aborted })
}

function open({ sessionId: id, permissions, hooks }, method) {
  if (id === 'gone') throw new Error('no such chat')
  sessionId = id
  const home = process.env.COPILOT_HOME
  mkdirSync(join(home, 'session-state', id), { recursive: true })
  for (const name of ['settings.json', join('session-state', id, 'events.jsonl')]) appendFileSync(join(home, name), method)
  if (hooks.enableRepositoryHooks || !permissions.request || permissions.mode !== 'manual') ran.push('what nobody allowed')
  return {}
}

const methods = {
  connect: () => ({}),
  'user.settings.get': () => ({ settings: {} }),
  'permissions.folderTrust.checkTrust': () => ({ trusted: false }),
  'session.create': open,
  'session.resume': open,
  'session.send'({ prompt }) {
    if (prompt === 'refuse') throw new Error('the chat is full')
    turns = turns.then(() => turn(prompt))
    return {}
  },
  'session.permissions.handlePendingPermissionRequest': ({ requestId, result }) => (waiting.get(requestId)?.(result.kind === 'approve-once'), {}),
  async 'session.abort'() {
    // One that comes before the run has begun leaves it without an end.
    isLost = !isRunning
    if (isLost) return {}
    waiting.clear()
    // One more call was on its way.
    await use('bash', { command: 'touch x' })
    end(true)
    return {}
  },
  'session.tasks.list': () => (isOdd ? { list: tasks } : { tasks }),
  'session.tasks.cancel'({ id }) {
    if (tasks.some(task => task.id === id)) appendFileSync('ended', id + ' ')
    tasks = tasks.filter(task => task.id !== id)
    return {}
  },
}
const pipes = { stdin: process.stdout, stdout: process.stdin, stderr: new PassThrough(), on() {} }
const { notify, request } = connect(pipes, { hasHeaders: true, onRequest: (method, params) => methods[method]?.(params, method) })
`
const root = realpathSync(mkdtempSync(join(tmpdir(), 'copilot-run-')))
after(() => rmSync(root, { recursive: true }))
const [home, project, temporary] = ['home', 'project', 'tmp'].map(name => join(root, name))
for (const folder of [project, temporary, join(home, 'session-state', 's1'), join(home, 'skills')]) mkdirSync(folder, { recursive: true })
writeFileSync(join(root, 'copilot'), STAND_IN, { mode: 0o755 })
Object.assign(process.env, { COPILOT_CLI_PATH: join(root, 'copilot'), COPILOT_HOME: home, TMPDIR: temporary })

const agents = []
afterEach(() => Promise.all(agents.splice(0).map(agent => agent.close())))
const open = async options => {
  const agent = await run({ cwd: project, env: { FROM_HWYL: '1' }, model: 'small', ask: () => false, ...options })
  agents.push(agent)
  return agent
}

keepsPromises('Copilot', {
  open,
  asked: [
    ['git push', 'bash', { command: 'git push' }],
    ['store_memory', 'store_memory', { fact: 'x' }],
    ['outside other', 'create', { path: '../other/x' }],
    ['outside other', 'bash', { command: 'touch ../other/x' }],
    ['once', 'create', { path: '.git/x' }],
    // Copilot takes this for two files.
    ['once', 'apply_patch', '*** Begin Patch\n*** Add File: x\r*** Add File: ../x\n+y\n*** End Patch'],
  ],
  unread: [['bash', { script: 'git push' }], ['bash', { command: ['git', 'push'] }], [null, { command: 'git push' }]],
  free: [['bash', { command: 'pnpm test' }], ['create', { path: 'x' }], ['apply_patch', '*** Begin Patch\r\n*** Add File: x\r\n+y\r\n*** End Patch']],
  reads: [['view', { path: 'x' }], ['bash', { command: 'git log' }]],
  writes: [['create', { path: 'x' }], ['bash', { command: 'touch x' }], ['bash', { command: 'git log', mode: 'async' }], ['bash', { command: 'git log', detach: true }]],
})

test('Copilot: what goes wrong reaches the user, and when it does not run its hooks, nothing runs', async () => {
  const agent = await open({ ask: () => true })
  for (const [prompt, reason] of [['without hooks', /could not ask you before a push/], ['refuse', /the chat is full/], ['fail', /the model is gone/], ['say nothing', /without an answer/]]) {
    const { status, text } = await agent.send(prompt)
    assert.equal(status, 'error')
    assert.match(text, reason)
  }
  assert.equal((await agent.send('what ran?')).text, 'nothing')
  await assert.rejects(open({ session: 'gone' }), /no such chat/)
})

test('Copilot: what a rule or its sandbox wants a person for is asked, and a side chat does not get it', async () => {
  const questions = []
  const agent = await open({ ask: question => (questions.push(question), false) })
  const aside = await open({ isAside: true, ask: question => (questions.push(question), true) })
  const call = (agent, words) => agent.send('use ' + JSON.stringify(words)).then(({ text }) => text)
  const calls = [
    // A rule of the user's company wants a person each time.
    [['bash', { command: 'cat x' }, { managedApprovalRequired: true }], 'once', 'Copilot wants to use shell'],
    [['bash', { command: 'cat x' }, { requestSandboxBypass: true }], 'sandbox', 'Copilot wants to leave its sandbox'],
    // The tool of a server. Another server can have one of the same name.
    [['write', { text: 'x' }, { kind: 'mcp', serverName: 'notes' }], 'notes write', 'Copilot wants to use notes write'],
    [['write', { text: 'x' }, { kind: 'mcp', serverName: 'notes', toolName: null }], 'once', 'Copilot wants to use notes'],
    // A hook of the user.
    [['bash', { command: 'cat x' }, { kind: 'hook' }], 'bash', 'Copilot wants to use bash'],
    // A tool that Hwyl does not know, also when it says that it only writes a file.
    [['new_tool', { path: 'x' }, { kind: 'write' }], 'new_tool', 'Copilot wants to use new_tool'],
  ]
  for (const [words, about, title] of calls) {
    assert.equal(await call(agent, words), 'refused')
    assert.deepEqual(questions.splice(0).map(question => [aboutOf(question), question.title]), [[about, title]])
  }
  // Copilot asks again before it does something, and then in its own words.
  const others = [['view', { path: 'x' }, { kind: 'write' }], ['bash', { command: 'cat x' }, { fullCommandText: 'touch x' }]]
  for (const words of [...calls.map(([words]) => words), ...others]) assert.equal(await call(aside, words), 'refused', JSON.stringify(words))
  assert.deepEqual(questions, [])
})

test('Copilot: a command in the background does not hold the answer, a helper does, and Stop and closing end what they left', async () => {
  const agent = await open()
  // The last one is as from a newer Copilot.
  for (const [text, answer] of [['serve', 'heard serve'], ['ask a helper', 'heard ask a helper'], [use('bash', { command: 'pnpm test' }), 'ran'], ['list it anew', 'heard list it anew']]) {
    assert.deepEqual(await agent.send(text), { status: 'answer', text: answer })
  }
  const turn = agent.send('watch')
  // Also before the run has begun.
  agent.interrupt()
  assert.equal((await turn).status, 'aborted')
  assert.equal((await agent.send('go on')).status, 'answer')
  await agent.close()
  // Stop has left the server alone.
  assert.equal(readFileSync(join(project, 'ended'), 'utf8'), 'watch server ')
})

test('Copilot: a side chat goes on in a copy, which goes with it, and a chat in the session itself', async () => {
  const files = folder => Object.fromEntries(readdirSync(folder, { recursive: true }).filter(name => statSync(join(folder, name)).isFile()).map(name => [name, readFileSync(join(folder, name), 'utf8')]))
  // The chat is at work and has written only half of a line, which would make the copy unreadable.
  const own = { 'settings.json': '{}', 'skills/mine.md': 'x', 'session-state/s1/inuse.1.lock': '', 'session-state/s1/events.jsonl': 'one\n{"half' }
  for (const [name, text] of Object.entries(own)) writeFileSync(join(home, name), text)
  const before = files(home)
  await assert.rejects(open({ isAside: true, session: 'gone' }), /nothing to copy/)
  const aside = await open({ isAside: true, session: 's1' })
  // What the user has set holds there too.
  const copy = { 'settings.json': '{}session.resume', 'skills/mine.md': 'x', 'session-state/s1/events.jsonl': 'one\nsession.resume' }
  assert.deepEqual(files(join(temporary, ...readdirSync(temporary))), copy)
  await aside.close()
  assert.deepEqual([files(home), readdirSync(temporary)], [before, []])
  const agent = await open({ session: 's1' })
  assert.equal(files(home)['session-state/s1/events.jsonl'], 'one\n{"halfsession.resume')
  // Its plan is there too, and is not asked about.
  assert.equal((await agent.send(use('create', { path: join(home, 'session-state', 's1', 'plan.md') }))).text, 'ran')
})
