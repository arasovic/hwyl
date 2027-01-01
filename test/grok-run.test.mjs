import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, afterEach, test } from 'node:test'

import { run } from '../connectors/grok/run.mjs'
import { aboutOf, DIES, keepsPromises } from './promises.mjs'

// Stands for "grok agent stdio", see promises.mjs. The hook of Hwyl comes first. What that lets pass would run when the settings of
// the user allow everything, so a "no" that comes only after it is "too late".
const STAND_IN = String.raw`#!/usr/bin/env node
const { appendFileSync, readdirSync, readFileSync } = require('node:fs')
const { join } = require('node:path')
const { spawnSync } = require('node:child_process')
const args = process.argv.slice(2)
const { GROK_HOME, GROK_AUTH_PATH, GROK_AUTO_WAKE, LISTED } = process.env
const hooks = join(args[args.indexOf('--plugin-dir') + 1], 'hooks')
const [hook] = JSON.parse(readFileSync(join(hooks, 'hooks.json'))).hooks.PreToolUse[0].hooks
const push = ['run_terminal_command', { command: 'git push' }]
const waiting = new Map(), ran = [], running = new Set()
let session = String(process.pid), saved, cwd, turn, own, report, reason, isLoaded, isSignedIn, lastId = 0

const out = message => process.stdout.write(JSON.stringify(message) + '\n')
const ask = (method, params) => new Promise(resolve => (waiting.set(++lastId, resolve), out({ id: lastId, method, params })))
const tell = (update, sessionId = session, method = 'session/update') => out({ method, params: { sessionId, update, _meta: { promptId: turn?.promptId } } })
const say = text => tell({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
function end(text, stopReason = 'end_turn') {
  if (text) say(text)
  if (turn) out({ id: turn.id, result: { stopReason } })
  turn = undefined
}

function judge(toolName, toolInput, cwd, state) {
  if (state === 'unseen') return 'defer'
  if (state === 'dies') return hook.failClosed ? 'deny' : 'defer'
  const { decision, reason: why } = JSON.parse(spawnSync(hook.command, hook.args, { input: JSON.stringify({ toolName, toolInput, cwd }), encoding: 'utf8' }).stdout)
  reason = why
  return state === 'of the user' && decision === 'defer' ? 'ask' : decision
}
async function use(name, input, { hook: state, folder = cwd, by = session } = {}) {
  tell({ sessionUpdate: 'tool_call', title: name }, by)
  const decision = judge(name, input, folder, state)
  const toolCall = { rawInput: { variant: name, ...input }, _meta: { 'x.ai/tool': { name } } }
  const options = ['allow_always', 'allow_once', 'reject_once'].map(kind => ({ kind, optionId: kind + '-id' }))
  const { outcome, _meta } = decision === 'deny' ? {} : await ask('session/request_permission', { sessionId: by, toolCall, options, _meta: { hookAsk: decision === 'ask' ? { reason } : null } })
  const isAllowed = outcome?.optionId === 'allow_once-id'
  if (isAllowed) ran.push(name)
  tell({ sessionUpdate: 'tool_call_update', status: isAllowed ? 'completed' : 'failed' }, by)
  // On a "no" without words Grok ends the turn.
  if (outcome?.optionId === 'reject_once-id' && !_meta?.followup_message) end('', 'cancelled')
  return isAllowed ? 'ran' : decision === 'defer' && state !== 'unseen' ? 'too late' : 'refused'
}
// A turn that Grok starts by itself, as when a command in the background ends. Hwyl has read the end of the last turn when it
// answers what comes after that.
async function ownTurn() {
  await ask('x.ai/brand_new', {})
  running.add('own turn')
  out({ method: '_x.ai/queue/changed', params: { sessionId: session, runningPromptId: 'notifications-1' } })
  await use(...push)
}
// A helper outlives the turn, starts a server and wants to push.
async function help() {
  tell({ sessionUpdate: 'subagent_spawned', subagent_id: 'kid' }, session, '_x.ai/session_notification')
  tell({ sessionUpdate: 'task_backgrounded', task_id: 'server' }, 'kid', '_x.ai/task_backgrounded')
  running.add('server')
  end('started')
  report = await use(...push, { by: 'kid' })
  tell({ sessionUpdate: 'subagent_finished', subagent_id: 'kid' }, session, '_x.ai/session_notification')
}

async function answer(text) {
  if (text === 'die') return ${DIES}
  if (text === 'what ran?') return end([...ran, ...running].join(' ') || 'nothing')
  if (text === 'what do you have?') return end(JSON.stringify({ auth: GROK_AUTH_PATH, settings: readdirSync(GROK_HOME).sort(), ...saved }))
  if (text.startsWith('end ')) return end(...JSON.parse(text.slice(4)))
  if (text === 'help') return help()
  if (text === 'own turn') return (end('started'), (own = ownTurn()))
  if (text.startsWith('raw ')) return end(JSON.stringify(await ask(text.slice(4), {})))
  // Without that setting the end of a helper starts a turn by itself, and what Grok says there reaches nobody.
  if (text.startsWith('Your helpers have ended.')) return end(GROK_AUTO_WAKE === '0' ? report : 'nothing new')
  end(text.startsWith('use ') ? await use(...JSON.parse(text.slice(4))) : 'heard ' + text)
}

require('node:readline').createInterface({ input: process.stdin }).on('line', async line => {
  const { id, method, params, result, error } = JSON.parse(line)
  const reply = result => out({ id, result })
  const refuse = code => out({ id, error: { code, message: 'no' } })
  if (!method) return waiting.get(id)?.(result ?? error)
  if (method === 'initialize') {
    isLoaded = args.includes('--no-leader') && !params.clientCapabilities._meta?.['x.ai/folderTrust']
    return reply({ authMethods: [{ id: 'cached_token' }] })
  }
  if (method === 'authenticate') return ((isSignedIn = params.methodId === 'cached_token'), reply({}))
  if (method.startsWith('session/') && !isSignedIn) return refuse(-32000)
  if (method === 'session/new') return ((cwd = params.cwd), reply({ sessionId: session }))
  if (method === 'session/resume') {
    session = params.sessionId
    const folder = join(GROK_HOME, 'sessions', 'shop', session), history = join(folder, 'chat_history.jsonl')
    saved = { files: readdirSync(folder), said: readFileSync(history, 'utf8') }
    appendFileSync(history, 'more')
    return reply({})
  }
  if (method === '_x.ai/hooks/list') {
    const change = JSON.parse(LISTED ?? '{}')
    return change ? reply({ result: { hooks: isLoaded ? [{ event: 'pre_tool_use', sourceDir: hooks, ...change }] : [] } }) : refuse(-32601)
  }
  if (method === 'session/prompt') {
    // What a stopped turn still waited for is gone by now, and what another turn says is no answer.
    waiting.clear()
    process.stdout.write('no JSON\n')
    say('not yours')
    turn = { id, promptId: params._meta.promptId }
    return answer(params.prompt[0].text)
  }
  if (method === 'session/cancel') return (running.delete('own turn'), end('', 'cancelled'))
  if (method === '_x.ai/task/kill') {
    if (params.sessionId === 'kid') running.delete(params.taskId)
    own = ownTurn()
    return reply({})
  }
  if (method === 'session/close') return (await own, reply({}))
})
`
const folder = realpathSync(mkdtempSync(join(tmpdir(), 'grok-run-')))
// What lies next to the project is not temporary here.
mkdirSync((process.env.TMPDIR = join(folder, 'tmp')))
after(() => rmSync(folder, { recursive: true }))
const [project, home] = [join(folder, 'shop'), join(folder, 'home')]
const session = join(home, 'sessions', 'shop', 'abc')
const write = (path, text = '') => (mkdirSync(dirname(path), { recursive: true }), writeFileSync(path, text))
write(join(folder, 'grok'), STAND_IN)
chmodSync(join(folder, 'grok'), 0o755)
mkdirSync(project)
for (const name of ['requirements.toml', 'hooks/own.json']) write(join(home, name))
Object.assign(process.env, { GROK_CLI_PATH: join(folder, 'grok'), GROK_HOME: home, GROK_AUTH_PATH: '' })

const agents = []
afterEach(() => Promise.all(agents.splice(0).map(agent => agent.close())))
const open = async options => {
  const agent = await run({ cwd: project, env: {}, ask: () => false, ...options })
  agents.push(agent)
  return agent
}

// Next to the project, and what git or Grok can run a program from.
const guarded = [join(folder, 'x'), '../other/.grok/x', '.git/config', 'new/.Grok/config.toml', '.claude/settings.json', '.cursor/hooks.json', '.mcp.json']
keepsPromises('Grok', {
  open,
  asked: [
    ['git push', 'run_terminal_command', { command: 'git push' }],
    ['git push', 'monitor', { command: 'git push' }],
    ['shop__order', 'use_tool', { tool_name: 'shop__order', tool_input: {} }],
    ['scheduler_create', 'scheduler_create', { prompt: 'x' }],
    ...guarded.map(file_path => ['once', 'write', { file_path }]),
    ['once', 'run_terminal_command', { command: 'touch ../other/.grok/x' }],
    ...[join(home, 'plan.md'), ` "${join(home, 'x')}"`].map(file_path => ['outside home', 'write', { file_path }]),
    ['outside abc', 'write', { file_path: join(session, 'summary.json') }],
  ],
  unread: [['run_terminal_command', { command: ['git', 'push'] }], ['monitor', { script: 'git push' }], [null, { command: 'git push' }], ['use_tool', { name: 'shop__order' }]],
  free: [['run_terminal_command', { command: 'pnpm test' }], ['spawn_subagent', { prompt: 'git push' }], ['write', { file_path: 'new/x' }], ['search_replace', { file_path: join(project, 'x') }], ['hashline_edit', { file_path: 'x' }], ['write', { file_path: join(session, 'plan.md') }]],
  reads: [['read_file', { target_file: 'x' }], ['run_terminal_command', { command: 'git log' }]],
  writes: [['write', { file_path: 'x' }], ['run_terminal_command', { command: 'touch x' }], ['monitor', { command: 'ls' }], ['spawn_subagent', { prompt: 'x' }]],
})

test('Grok: no session opens without the hook of Hwyl, and what the hook missed, or a hook of the user asks about, needs a clear yes', async () => {
  for (const change of [null, { event: 'post_tool_use' }, { disabled: true }, { sourceDir: '/other' }]) {
    await assert.rejects(open({ env: { LISTED: JSON.stringify(change) } }), /did not load the part of Hwyl that asks you/, JSON.stringify(change))
  }
  const calls = [
    ['list_dir', {}, { hook: 'dies' }],
    ['list_dir', {}, { hook: 'of the user' }],
    ['run_terminal_command', { command: 'git push' }, { hook: 'unseen' }],
    // A helper can work in another folder.
    ['run_terminal_command', { command: 'touch x' }, { folder }],
    ['write', { file_path: 'x' }, { folder }],
  ]
  for (const isAside of [false, true]) {
    const questions = []
    const agent = await open({ isAside, ask: question => (questions.push(question), 'yes') })
    for (const call of calls) assert.equal((await agent.send('use ' + JSON.stringify(call))).text, 'refused', JSON.stringify(call))
    // Nobody can say yes to a call whose hook died.
    assert.deepEqual(questions.map(aboutOf), isAside ? [] : ['list_dir', 'git push', 'once', 'once'])
    assert.ok(isAside || questions.at(-1).detail.startsWith(`In ${folder}:\nx\n`), JSON.stringify(questions.at(-1)))
    for (const [request, reply] of [['x.ai/brand_new', /"code":-32601/], ['session/request_permission', /"code":-32603/], ['_x.ai/exit_plan_mode', /approved/]]) assert.match((await agent.send('raw ' + request)).text, reply)
  }
})

test('Grok: the answer waits for the helpers of a message, and a turn without a whole answer ends as an error', async () => {
  const isWaiting = Promise.withResolvers()
  let pid, isLast
  const agent = await open({
    onSession: id => (pid = Number(id)),
    onActivity: text => text && isWaiting.resolve(),
    ask: async () => (await isWaiting.promise, isLast && process.kill(pid), true),
  })
  assert.deepEqual(await agent.send('help'), { status: 'answer', text: 'ran' })
  isLast = true
  // Grok says nothing, stops in the middle, and ends while Hwyl waits for the helper.
  for (const text of ['end [""]', 'end ["half","max_tokens"]', 'help']) assert.equal((await agent.send(text)).status, 'error', text)
})

test('Grok: after Stop, or once its chat closes, nothing goes on, also not what was on its way', async () => {
  for (const [text, leave, when] of [['help', 'interrupt', 'question'], ['own turn', 'close', 'question'], ['own turn', 'close', 'tool_call']]) {
    const lastCall = Promise.withResolvers()
    let questions = 0
    const agent = await open({
      ask: () => (questions++, agent[leave](), true),
      onEvent({ sessionUpdate, status }) {
        if (sessionUpdate === when) agent[leave]()
        if (status) lastCall.resolve(status)
      },
    })
    assert.equal((await agent.send(text)).status, leave === 'close' ? 'answer' : 'aborted')
    assert.equal(await lastCall.promise, 'failed')
    assert.equal(questions, when === 'question' ? 1 : 0)
    if (leave === 'interrupt') assert.equal((await agent.send('what ran?')).text, 'nothing')
  }
})

test('Grok: a side chat goes on in a copy, with the settings of the user, and leaves nothing', async () => {
  // Grok may be writing: half a line, and files that are gone in a moment.
  const files = { 'chat_history.jsonl': '{"said":"blue"}\n{"sai', 'chat_history.jsonl.lock': '', 'summary.json.1.tmp': '' }
  for (const [name, text] of Object.entries(files)) write(join(session, name), text)
  const agent = await open({ isAside: true, session: 'abc' })
  assert.deepEqual(JSON.parse((await agent.send('what do you have?')).text), { auth: join(home, 'auth.json'), settings: ['hooks', 'requirements.toml', 'sessions'], files: ['chat_history.jsonl'], said: '{"said":"blue"}\n' })
  await agent.close()
  await assert.rejects(open({ isAside: true, session: 'not-saved' }), /nothing to copy/)
  assert.deepEqual(readdirSync(process.env.TMPDIR), [])
  for (const [name, text] of Object.entries(files)) assert.equal(readFileSync(join(session, name), 'utf8'), text)
})
