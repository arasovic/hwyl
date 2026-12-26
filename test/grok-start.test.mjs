import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, afterEach, test } from 'node:test'

// Stands in for "grok agent stdio". It runs the hook of the plugin before each tool, as Grok does, with just enough
// around it. The prompt of a turn picks what it does.
const FAKE = String.raw`#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const log = line => fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(line) + '\n')
const write = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
const args = process.argv.slice(2)
const plugin = args[args.indexOf('--plugin-dir') + 1]
const hooks = JSON.parse(fs.readFileSync(path.join(plugin, 'hooks', 'hooks.json'), 'utf8'))
const [hook] = hooks.hooks.PreToolUse[0].hooks
const home = process.env.GROK_HOME
const names = ['HWYL_ME', 'GROK_HOME', 'GROK_AUTH_PATH', 'GROK_AUTO_WAKE', 'GROK_DISABLE_AUTOUPDATER', 'GROK_SESSION_ID', 'CLAUDECODE']
const env = Object.fromEntries(names.map(name => [name, process.env[name] ?? null]))
const opened = { args, env, hook, home: fs.readdirSync(home).sort(), options: [] }

let sessionId
let cwd
let signedIn = !process.env.SIGNED_OUT
let turn
let followup
const asked = new Map()
let lastId = 0

const update = (update, method = 'session/update', of = sessionId) => write({ method, params: { sessionId: of, update } })
const note = update_ => update(update_, '_x.ai/session_notification')
const say = (text, promptId = turn.promptId) => write({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }, _meta: { promptId } } })
const end = (stopReason = 'end_turn') => {
  write({ id: turn.id, result: { stopReason } })
  turn = undefined
}
const ownTurn = () => write({ method: '_x.ai/queue/changed', params: { sessionId, runningPromptId: 'notifications-1' } })
const request = (method, params) => new Promise(resolve => {
  asked.set(++lastId, resolve)
  write({ id: lastId, method, params: { sessionId, ...params } })
})

async function call({ name, input = {} }) {
  const toolCallId = 'c' + ++lastId
  update({ sessionUpdate: 'tool_call', toolCallId, title: name, rawInput: input, _meta: { 'x.ai/tool': { name } } })
  const ran = spawnSync(hook.command, hook.args, { input: JSON.stringify({ toolName: name, toolInput: input, cwd }), encoding: 'utf8' })
  const { decision, reason } = ran.status === 0 ? JSON.parse(ran.stdout) : { decision: 'deny', reason: 'the hook failed' }
  let refusal = decision === 'deny' ? reason : undefined
  // Without rules of the user that allow everything, Grok asks by itself about what the hook leaves to it.
  if (decision === 'ask' || (decision === 'defer' && process.env.ASKS_ITSELF)) {
    const options = ['allow_once', 'reject_once'].map(kind => ({ kind, optionId: kind + '-id' }))
    // Grok names some fields differently in its own copy of the input.
    const toolCall = { toolCallId, rawInput: { variant: name, ...input }, _meta: { 'x.ai/tool': { name, input: { path: input.file_path } } } }
    const answer = await request('session/request_permission', { toolCall, options, ...(decision === 'ask' && { _meta: { hookAsk: {} } }) })
    if (answer.outcome.outcome === 'cancelled') refusal = 'cancelled'
    else if (answer.outcome.optionId !== 'allow_once-id') refusal = answer._meta.followup_message
  }
  if (!refusal) log({ ran: name })
  update({ sessionUpdate: 'tool_call_update', toolCallId, status: refusal ? 'failed' : 'completed' })
  return refusal ?? 'ran'
}

async function prompted(prompt) {
  if (prompt === 'hang') return
  if (prompt === 'die') return process.stderr.write('boom\n', () => process.exit(1))
  const failed = data => (write({ id: turn.id, error: { code: -32603, message: 'Internal error', data } }), (turn = undefined))
  if (prompt === 'fail') return failed('no such model')
  if (prompt === 'unsigned') return failed({ message: 'Unauthorized (401) from xAI\n\n  Model: big', http_status: 401 })
  if (prompt === 'limit') return say('half'), end('max_tokens')
  if (prompt === 'silent') return end()
  if (prompt === 'plan') return say((await request('_x.ai/exit_plan_mode', { planContent: 'a plan' })).outcome), end()
  if (prompt === 'opened') return say(JSON.stringify(opened)), end()
  if (prompt === 'helper' || prompt === 'slow helper') {
    note({ sessionUpdate: 'subagent_spawned', subagent_id: 'kid' })
    say('started')
    followup = 'the helper says zebra'
    if (prompt === 'helper') setTimeout(() => note({ sessionUpdate: 'subagent_finished', subagent_id: 'kid' }), 100)
    return end()
  }
  if (prompt.startsWith('Your helpers have ended.')) return say(followup), end()
  if (prompt === 'command' || prompt === 'server') {
    update({ sessionUpdate: 'task_backgrounded', task_id: 'task-1' }, '_x.ai/task_backgrounded')
    if (prompt === 'command') return
    say('started')
    end()
    return ownTurn()
  }
  if (prompt.startsWith('use ')) {
    const result = await call(JSON.parse(prompt.slice(4)))
    if (!turn) return
    say(result)
    return end()
  }
  say('looking around')
  await call({ name: 'run_terminal_command', input: { command: 'pnpm test\nmore' } })
  say('from a turn of its own', 'notifications-1')
  say('final ')
  say('answer')
  end()
}

const folder = id => path.join(home, 'sessions', encodeURIComponent(cwd), id)

require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params, result } = JSON.parse(line)
  if (!method) return asked.get(id)(result)
  const reply = result => write({ id, result })
  const refuse = (code, message) => write({ id, error: { code, message } })
  if (method === 'initialize') {
    const model = (modelId, efforts) => ({ modelId, name: modelId.toUpperCase(), _meta: efforts && { reasoningEffort: 'high', reasoningEfforts: efforts.map(value => ({ value })) } })
    const authMethods = [{ id: process.env.SIGNED_OUT ?? 'grok.com' }]
    return reply({ protocolVersion: 1, authMethods, _meta: { modelState: { currentModelId: 'big', availableModels: [model('big', ['xhigh', 'high', 'low']), model('own')] } } })
  }
  if (method === 'authenticate') {
    signedIn = true
    return reply({})
  }
  if (method === 'session/new' || method === 'session/resume') {
    if (!signedIn) return refuse(-32000, 'Authentication required')
    cwd = params.cwd
    opened.rules = params._meta?.rules
    if (method === 'session/new') {
      sessionId = 's' + process.pid + '-' + Date.now()
      fs.mkdirSync(folder(sessionId), { recursive: true })
      fs.writeFileSync(path.join(folder(sessionId), 'chat_history.jsonl'), 'header\n')
      return reply({ sessionId })
    }
    sessionId = params.sessionId
    if (!fs.existsSync(folder(sessionId))) return refuse(-32603, 'Path not found.')
    opened.saved = fs.readFileSync(path.join(folder(sessionId), 'chat_history.jsonl'), 'utf8')
    fs.appendFileSync(path.join(folder(sessionId), 'chat_history.jsonl'), 'resumed\n')
    return reply({})
  }
  if (method === '_x.ai/hooks/list') {
    const own = { name: 'plugin/hwyl-gate', event: 'pre_tool_use', sourceDir: path.join(plugin, 'hooks'), disabled: process.env.HOOK_OFF === '1' }
    return reply({ result: { hooks: process.env.NO_PLUGINS ? [] : [own] } })
  }
  if (method === 'session/set_config_option') {
    if (params.value === 'nope') return refuse(-32602, 'Invalid params')
    opened.options.push([params.configId, params.value])
    return reply({})
  }
  if (method === '_x.ai/session/rename') {
    log({ title: params.title })
    return reply({})
  }
  if (method === 'session/prompt') {
    turn = { id, promptId: params._meta.promptId }
    return prompted(params.prompt[0].text)
  }
  if (method === 'session/cancel') {
    log({ cancel: params.sessionId })
    note({ sessionUpdate: 'subagent_finished', subagent_id: 'kid' })
    return turn && end('cancelled')
  }
  if (method === '_x.ai/task/kill') {
    log({ kill: params.taskId, of: params.sessionId })
    reply({})
    return ownTurn()
  }
  if (method === 'session/close') {
    log({ close: params.sessionId })
    return reply({})
  }
}).on('close', () => process.exit(0))
`

const root = realpathSync(mkdtempSync(join(tmpdir(), 'hwyl-grok-start-test-')))
after(() => rmSync(root, { recursive: true, force: true }))
const write = (path, text) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}
const fake = join(root, 'bin', 'grok')
write(fake, FAKE)
chmodSync(fake, 0o755)
const home = join(root, 'grok-home')
for (const file of ['config.toml', 'auth.json', 'skills/own/SKILL.md', 'sessions/other/s0/chat_history.jsonl']) write(join(home, file), file)
const project = join(root, 'shop')
mkdirSync(join(project, '.git'), { recursive: true })
symlinkSync(root, join(project, 'way-out'))
const logFile = join(root, 'log')
writeFileSync(logFile, '')
Object.assign(process.env, { HOME: join(root, 'home'), GROK_CLI_PATH: fake, GROK_HOME: home, GROK_BUILD_PATH: join(root, 'no-app'), FAKE_LOG: logFile, CLAUDECODE: '1', GROK_SESSION_ID: 'outer' })
delete process.env.GROK_AUTH_PATH
const { isInstalled, models, run } = await import('../connectors/grok/run.mjs')
const { label } = await import('../lib/room.mjs')
const { tools } = await import('../lib/tools.mjs')

const logged = () => readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
const clear = () => writeFileSync(logFile, '')
const pause = (ms = 200) => new Promise(resolve => setTimeout(resolve, ms))
const saved = () => readdirSync(join(home, 'sessions'), { recursive: true }).filter(name => name.endsWith('.jsonl')).sort().map(name => [name, readFileSync(join(home, 'sessions', name), 'utf8')])

// A test that fails must not leave its process running, or the file never ends.
const runners = []
afterEach(() => Promise.all(runners.splice(0).map(runner => runner.close())))

const open = async ({ yes = false, ...options } = {}) => {
  const seen = { sessions: [], questions: [], activity: [], messages: [] }
  const runner = await run({
    cwd: project,
    env: { HWYL_ME: 'grok:x' },
    instructions: 'extra',
    title: 'Hwyl: chat',
    ask: async question => (seen.questions.push(question), yes),
    onSession: id => seen.sessions.push(id),
    onActivity: text => seen.activity.push(text),
    onEvent: event => event.sessionUpdate === 'agent_message' && seen.messages.push(event.content.text),
    ...options,
  })
  runners.push(runner)
  return { ...runner, seen }
}

const use = async (runner, name, input) => (await runner.send('use ' + JSON.stringify({ name, input }))).text
const shell = (runner, command) => use(runner, 'run_terminal_command', { command })
const openedBy = async runner => JSON.parse((await runner.send('opened')).text)
const REFUSED = 'The user did not allow this.'
const READ_ONLY = /side chat, so you can only read/

test('a normal turn answers with the last message, and the new session gets a title', async () => {
  clear()
  assert.ok(isInstalled())
  assert.equal(label('grok'), 'Grok')
  assert.ok(tools.grok.run)
  assert.ok(tools.grok.isInstalled())
  const runner = await open()
  const [session] = runner.seen.sessions
  assert.deepEqual(await runner.send('hello'), { status: 'answer', text: 'final answer' })
  assert.deepEqual(runner.seen.messages, ['looking around', 'final answer'])
  assert.ok(runner.seen.activity.includes('Running pnpm test'))
  await runner.close()
  await runner.exited
  assert.deepEqual(logged(), [{ title: 'Hwyl: chat' }, { ran: 'run_terminal_command' }, { close: session }])
})

test('Grok starts with the hook of Hwyl, which fails closed, and without the marks of a session around it', async () => {
  const runner = await open({ model: 'own', effort: 'low' })
  const opened = await openedBy(runner)
  assert.deepEqual([opened.args[0], opened.args[1], opened.args[2], opened.args.at(-1)], ['agent', '--no-leader', '--plugin-dir', 'stdio'])
  assert.equal(opened.hook.failClosed, true)
  assert.deepEqual(opened.env, { HWYL_ME: 'grok:x', GROK_HOME: home, GROK_AUTH_PATH: null, GROK_AUTO_WAKE: '0', GROK_DISABLE_AUTOUPDATER: '1', GROK_SESSION_ID: null, CLAUDECODE: null })
  assert.equal(opened.rules, 'extra')
  assert.deepEqual(opened.options, [['model', 'own'], ['reasoning_effort', 'low']])
  await runner.close()
  assert.ok(!existsSync(dirname(opened.args[3])))
})

test('a session is resumed, and what cannot be opened says why', async () => {
  const first = await open()
  const [session] = first.seen.sessions
  await first.close()
  const again = await open({ session })
  const opened = await openedBy(again)
  assert.deepEqual([opened.saved, opened.rules, opened.options], ['header\n', undefined, []])
  assert.deepEqual(again.seen.sessions, [session])
  await again.close()
  await assert.rejects(open({ session: 'gone' }), /did not open the session: Path not found\./)
  await assert.rejects(open({ model: 'nope' }), /did not open the session: Invalid params/)
})

test('without a sign-in or a model of its own it says what to do, and a saved sign-in is used', async () => {
  await assert.rejects(open({ env: { SIGNED_OUT: 'grok.com' } }), /neither a sign-in nor a model of its own\. Run "grok login"/)
  const runner = await open({ env: { SIGNED_OUT: 'cached_token' } })
  assert.equal((await runner.send('hello')).status, 'answer')
  await runner.close()
})

test('without the hook of Hwyl no session opens', async () => {
  clear()
  for (const env of [{ NO_PLUGINS: '1' }, { HOOK_OFF: '1' }]) await assert.rejects(open({ env }), /did not load the part of Hwyl that asks you/)
  assert.deepEqual(logged().filter(line => !line.close), [])
})

test('the models are those of Grok, with their levels in order', async () => {
  const before = saved().length
  assert.deepEqual(await models({ cwd: project }), {
    default: { model: 'big', effort: 'high' },
    models: [{ id: 'big', name: 'BIG', note: 'big', efforts: ['low', 'high', 'xhigh'] }, { id: 'own', name: 'OWN', note: 'own', efforts: [] }],
  })
  assert.equal(saved().length, before)
})

test('a risky command, an MCP tool and what is not known are asked, and run only on a yes', async () => {
  for (const env of [{}, { ASKS_ITSELF: '1' }]) {
    for (const yes of [true, false]) {
      clear()
      const runner = await open({ yes, env })
      const result = yes ? 'ran' : REFUSED
      assert.equal(await shell(runner, 'ls && git push'), result)
      assert.equal(await use(runner, 'monitor', { command: 'git push' }), result)
      assert.equal(await use(runner, 'use_tool', { tool_name: 'shop__order', tool_input: {} }), result)
      assert.equal(await use(runner, 'scheduler_create', { prompt: 'x' }), result)
      assert.equal(await use(runner, 'write', { file_path: join(root, 'outside.txt') }), result)
      assert.equal(await use(runner, 'write', { file_path: 'way-out/outside.txt' }), result)
      assert.equal(await use(runner, 'search_replace', { file_path: '.git/config' }), result)
      assert.equal(await use(runner, 'hashline_edit', {}), result)
      assert.deepEqual(runner.seen.questions.map(({ command, tool }) => command ?? tool), ['ls && git push', 'git push', 'shop__order', 'scheduler_create', 'write', 'write', 'search_replace', 'hashline_edit'])
      assert.equal(logged().filter(line => line.ran).length, yes ? 8 : 0)
      await runner.close()
    }
  }
})

test('a safe command, a read and an edit inside the project ask nothing', async () => {
  for (const env of [{}, { ASKS_ITSELF: '1' }]) {
    const runner = await open({ env })
    assert.equal(await shell(runner, 'pnpm test'), 'ran')
    assert.equal(await use(runner, 'write', { file_path: join(project, 'new', 'file.txt') }), 'ran')
    assert.equal(await use(runner, 'search_replace', { file_path: 'note.txt' }), 'ran')
    for (const tool of ['read_file', 'grep', 'todo_write', 'spawn_subagent']) assert.equal(await use(runner, tool, {}), 'ran')
    assert.equal(runner.seen.questions.length, 0)
    await runner.close()
  }
})

test('the plan of plan mode is written and accepted without a question', async () => {
  const runner = await open()
  assert.equal((await runner.send('plan')).text, 'approved')
  const saved = join(home, 'sessions', 'shop', 's1')
  assert.equal(await use(runner, 'write', { file_path: join(saved, 'plan.md') }), 'ran')
  assert.equal(runner.seen.questions.length, 0)
  for (const file of [join(home, 'plan.md'), join(saved, 'summary.json')]) assert.equal(await use(runner, 'write', { file_path: file }), REFUSED)
  assert.equal(runner.seen.questions.length, 2)
  await runner.close()
})

test('the turn waits for the helpers it left behind, and then asks for the answer', async () => {
  const runner = await open()
  assert.deepEqual(await runner.send('helper'), { status: 'answer', text: 'the helper says zebra' })
  assert.deepEqual(runner.seen.messages, ['started', 'the helper says zebra'])
  assert.ok(runner.seen.activity.includes('Waiting for its helpers'))
  await runner.close()
})

test('stop ends the turn, its helpers and its background commands, and the session stays', async () => {
  const runner = await open()
  const [session] = runner.seen.sessions
  for (const prompt of ['hang', 'slow helper', 'command']) {
    clear()
    const turn = runner.send(prompt)
    await pause()
    runner.interrupt()
    assert.deepEqual(await turn, { status: 'aborted', text: 'Stopped.' })
    await pause()
    // The turn that Grok starts by itself after a command was stopped is cancelled too.
    const cancel = { cancel: session }
    assert.deepEqual(logged(), prompt === 'command' ? [cancel, { kill: 'task-1', of: session }, cancel] : [cancel])
  }
  assert.equal((await runner.send('hello')).status, 'answer')
  await runner.close()
})

test('a command that runs on after its turn is left alone', async () => {
  const runner = await open()
  clear()
  assert.equal((await runner.send('server')).status, 'answer')
  await pause()
  assert.deepEqual(logged(), [])
  await runner.close()
})

test('a question that waits ends with the turn, and nothing runs', async () => {
  let asked
  const waiting = new Promise(resolve => (asked = resolve))
  let answer
  const runner = await open({ ask: () => (asked(), new Promise(resolve => (answer = resolve))) })
  clear()
  const turn = runner.send('use ' + JSON.stringify({ name: 'run_terminal_command', input: { command: 'git push' } }))
  await waiting
  runner.interrupt()
  assert.equal((await turn).status, 'aborted')
  answer(true)
  await pause()
  assert.deepEqual(logged().filter(line => line.ran), [])
  await runner.close()
})

test('errors come back with their reason', async () => {
  const runner = await open()
  assert.deepEqual(await runner.send('fail'), { status: 'error', text: 'no such model' })
  assert.deepEqual(await runner.send('unsigned'), { status: 'error', text: 'Unauthorized (401) from xAI. Run "grok login", or choose a model that has its own key.' })
  assert.deepEqual(await runner.send('limit'), { status: 'error', text: 'Grok stopped: max_tokens' })
  assert.deepEqual(await runner.send('silent'), { status: 'error', text: 'The turn ended without an answer.' })
  assert.deepEqual(await runner.send('die'), { status: 'error', text: 'Grok stopped: boom' })
  await runner.exited
  assert.deepEqual(await runner.send('hello'), { status: 'error', text: 'Grok stopped: boom' })
  await runner.close()
})

test('a side chat reads a copy, asks nothing and saves nothing', async () => {
  const main = await open()
  const [session] = main.seen.sessions
  await main.close()
  const file = join(home, 'sessions', encodeURIComponent(project), session, 'chat_history.jsonl')
  writeFileSync(file, 'header\nhalf a li')
  const before = saved()
  for (const env of [{}, { ASKS_ITSELF: '1' }]) {
    clear()
    const aside = await open({ session, isAside: true, yes: true, env })
    const opened = await openedBy(aside)
    assert.notEqual(opened.env.GROK_HOME, home)
    assert.equal(opened.env.GROK_AUTH_PATH, join(home, 'auth.json'))
    assert.deepEqual(opened.home, ['config.toml', 'sessions', 'skills'])
    assert.equal(opened.saved, 'header\n')
    for (const command of ['git log --oneline', 'rg x | head']) assert.equal(await shell(aside, command), 'ran')
    assert.equal(await use(aside, 'read_file', { target_file: 'x' }), 'ran')
    assert.match(await shell(aside, 'touch x'), READ_ONLY)
    assert.match(await shell(aside, 'git push'), READ_ONLY)
    for (const tool of ['write', 'search_replace', 'spawn_subagent', 'use_tool', 'monitor']) assert.match(await use(aside, tool, { file_path: 'x' }), READ_ONLY)
    assert.equal(aside.seen.questions.length, 0)
    assert.deepEqual(aside.seen.sessions, [])
    await aside.close()
    assert.ok(!existsSync(opened.env.GROK_HOME))
    assert.deepEqual(saved(), before)
    assert.deepEqual(logged().filter(line => !line.ran), [{ close: session }])
  }
  await assert.rejects(open({ session: 'gone', isAside: true }), /nothing to copy/)
})

test('the CLI is found by its setting, on PATH and where its installer puts it', async () => {
  const { PATH } = process.env
  process.env.GROK_CLI_PATH = join(root, 'no-grok')
  try {
    assert.equal(isInstalled(), false)
    await assert.rejects(open(), /not on this computer/)
    delete process.env.GROK_CLI_PATH
    process.env.PATH = join(root, 'bin')
    assert.ok(isInstalled())
    process.env.PATH = ''
    assert.equal(isInstalled(), false)
    write(join(process.env.HOME, '.grok', 'bin', 'grok'), '#!/bin/sh\n')
    chmodSync(join(process.env.HOME, '.grok', 'bin', 'grok'), 0o755)
    assert.ok(isInstalled())
  } finally {
    Object.assign(process.env, { GROK_CLI_PATH: fake, PATH })
  }
})
