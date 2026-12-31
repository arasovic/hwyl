import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, afterEach, test } from 'node:test'

// Stands in for "copilot --headless". The prompt of a turn picks what it does.
const FAKE = String.raw`#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const home = process.env.COPILOT_HOME
const read = (name, fallback) => fs.existsSync(path.join(home, name)) ? JSON.parse(fs.readFileSync(path.join(home, name), 'utf8')) : fallback
const log = line => fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(line) + '\n')
const write = message => { const body = JSON.stringify({ jsonrpc: '2.0', ...message }); process.stdout.write('Content-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body) }
const pause = () => new Promise(resolve => setTimeout(resolve, 50))
const pending = new Map()
let lastId = 0
const request = (method, params) => new Promise(resolve => { pending.set('s' + ++lastId, resolve); write({ id: 's' + lastId, method, params }) })
let sessionId
let opened
let tasks = []
let isRunning = false
let isCrossing = false
const event = (type, data = {}, more) => write({ method: 'session.event', params: { sessionId, event: { type, data, ...more } } })
const say = (content, phase, more) => event('assistant.message', { content, phase }, more)
const idle = aborted => { isRunning = false; event('assistant.idle', { aborted }); event('session.idle', { aborted }) }
const done = text => { say(text); idle() }
const task = (id, type, more) => ({ id, type, status: 'running', startedAt: new Date().toISOString(), ...more })
const hook = (hookType, input) => process.env.NO_HOOKS ? undefined : request('hooks.invoke', { sessionId, hookType, input })
const permit = permissionRequest => new Promise(resolve => {
  const requestId = 'p' + ++lastId
  pending.set(requestId, result => { log({ permission: result.kind }); resolve(result) })
  event('permission.requested', { requestId, permissionRequest })
})

// A tool call as Copilot makes it: the hook first, then the request that follows from what the hook said. "kind" and "more"
// stand for a request that comes another way, or says more.
async function use({ toolName, toolArgs, kind, more }) {
  const toolCallId = 'c' + ++lastId
  const before = (await hook('preToolUse', { toolName, toolArgs, toolCallId }))?.result?.output?.permissionDecision
  if (before === 'deny') return { hook: before }
  event('tool.execution_start', { toolName, arguments: toolArgs })
  const usual = { bash: 'shell', view: 'read', create: 'write' }[toolName] ?? 'custom-tool'
  const asked = kind ?? (before === 'ask' ? 'hook' : usual)
  const request = asked === 'shell' ? { fullCommandText: toolArgs.command } : { toolName, toolArgs }
  const { kind: result } = await permit({ kind: asked, toolCallId, ...request, ...more })
  event('tool.execution_complete')
  return { hook: before, result }
}

async function turn(prompt) {
  await hook('userPromptSubmitted', { prompt })
  event('user.message', { content: prompt })
  if (prompt === 'late') await pause()
  isRunning = true
  event('assistant.turn_start')
  isCrossing = prompt === 'crossing'
  if (['hang', 'late', 'crossing'].includes(prompt)) return
  if (prompt === 'die') return process.stderr.write('boom\n', () => process.exit(1))
  if (prompt === 'fail') { event('session.error', { message: '400 no such model' }); return idle() }
  if (prompt === 'silent') return idle()
  // A request in a form that Hwyl does not know, as from a newer Copilot.
  if (prompt === 'newer') return done((await permit()).kind)
  if (prompt === 'leftover') return void (tasks = [task('old', 'shell', { startedAt: '2020-01-01T00:00:00Z' }), task('new', 'shell')])
  if (prompt === 'server') { tasks = [task('dev', 'shell')]; say('the server runs'); return event('assistant.idle') }
  if (prompt === 'agents') {
    tasks = [task('helper', 'agent')]
    say('helpers started')
    event('assistant.idle')
    await pause()
    tasks = []
    return done('helpers are done')
  }
  if (prompt === 'opened') return done(JSON.stringify({ ...opened, home, args: process.argv.slice(2), env: [process.env.HWYL_ME, process.env.CLAUDECODE ?? null, process.env.COPILOT_ALLOW_ALL ?? null] }))
  if (prompt.startsWith('use ')) return done(JSON.stringify(await use(JSON.parse(prompt.slice(4)))))
  event('tool.execution_start', { toolName: 'bash', arguments: { command: 'pnpm test\nmore' } })
  event('tool.execution_complete')
  say('looking\u2028around', 'commentary')
  say('final\u2028answer', 'final_answer')
  say('from a subagent', 'final_answer', { agentId: 'sub' })
  event('assistant.idle', {}, { agentId: 'sub' })
  say('afterthought', 'commentary')
  idle()
}

function open(method, params) {
  sessionId = params.sessionId
  opened = { method, params }
  const folder = path.join(home, 'session-state', sessionId)
  if (method === 'session.resume' && !fs.existsSync(folder)) return false
  fs.mkdirSync(folder, { recursive: true })
  fs.appendFileSync(path.join(folder, 'events.jsonl'), '{"type":"' + method + '"}\n')
  // Not an event of the session, though it carries its id.
  write({ method: 'session.lifecycle', params: { type: 'session.updated', sessionId } })
  return true
}

async function handle({ id, method, params, result, error }) {
  if (!method) return pending.get(id)({ result, error })
  const reply = result => write({ id, result })
  const refuse = message => write({ id, error: { code: -32000, message } })
  if (method === 'connect') return reply({ ok: true })
  if (method === 'models.list') return process.env.GITHUB_MODELS ? reply({ models: JSON.parse(process.env.GITHUB_MODELS) }) : refuse('no login')
  if (method === 'providers.config.read') return reply(read('providers.json', { providers: [], models: [] }))
  if (method === 'user.settings.get') return reply({ settings: read('settings.json', {}) })
  if (method === 'permissions.folderTrust.checkTrust') return reply({ trusted: params.path === process.env.TRUSTED })
  if (method === 'session.create' || method === 'session.resume') {
    if (!open(method, params)) return refuse('Session not found')
    await hook('sessionStart', {})
    return reply({ sessionId })
  }
  if (method === 'session.send') {
    reply({ messageId: 'm' })
    return turn(params.prompt)
  }
  if (method === 'session.permissions.handlePendingPermissionRequest') {
    pending.get(params.requestId)(params.result)
    return reply({ success: true })
  }
  if (method === 'session.abort') {
    log({ abort: isRunning })
    reply({ success: true })
    // A request that was on its way when the abort came.
    if (isCrossing) await permit({ kind: 'shell', toolCallId: 'c', fullCommandText: 'touch x' })
    // As Copilot does: an abort before the run has begun gets no end.
    if (isRunning) idle(true)
    return
  }
  if (method === 'session.tasks.list') return reply({ tasks })
  if (method === 'session.tasks.cancel') {
    log({ cancel: params.id })
    tasks = tasks.filter(task => task.id !== params.id)
    return reply({ cancelled: true })
  }
  if (method === 'session.detach') {
    log({ detach: params.sessionId })
    return reply({ success: true })
  }
  refuse('unknown ' + method)
}

let buffer = Buffer.alloc(0)
process.stdin.on('data', chunk => {
  buffer = Buffer.concat([buffer, chunk])
  for (;;) {
    const head = buffer.indexOf('\r\n\r\n')
    const end = head + 4 + Number(/Content-Length: (\d+)/.exec(buffer.subarray(0, head))?.[1])
    if (head < 0 || buffer.length < end) return
    const message = JSON.parse(buffer.subarray(head + 4, end))
    buffer = buffer.subarray(end)
    handle(message)
  }
})
process.stdin.on('end', () => process.exit(0))
`

const root = mkdtempSync(join(tmpdir(), 'hwyl-copilot-'))
after(() => rmSync(root, { recursive: true, force: true }))
const fake = join(root, 'copilot')
writeFileSync(fake, FAKE)
chmodSync(fake, 0o755)
const home = join(root, 'home')
const logFile = join(root, 'log')
mkdirSync(home)
writeFileSync(logFile, '')
Object.assign(process.env, { COPILOT_CLI_PATH: fake, COPILOT_HOME: home, HWYL_HOME: join(root, 'hwyl'), FAKE_LOG: logFile, CLAUDECODE: '1', COPILOT_ALLOW_ALL: 'true' })
const { cliPath } = await import('../connectors/copilot/copilot.mjs')
const { isInstalled, models, run } = await import('../connectors/copilot/run.mjs')
const { label } = await import('../lib/room.mjs')
const { tools } = await import('../lib/tools.mjs')

const file = (name, content) => writeFileSync(join(home, name), JSON.stringify(content))
const logged = () => readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
const clear = () => writeFileSync(logFile, '')
const pause = () => new Promise(resolve => setTimeout(resolve, 100))
const useOwnModel = () => file('settings.json', { model: { value: 'small' }, modelProviderId: { value: 'own' } })
// The user's own provider, saved where the CLI keeps them.
file('providers.json', {
  providers: [{ provider: { name: 'own', type: 'openai', baseUrl: 'http://127.0.0.1:1/v1' }, credentialStatus: 'absent' }, { provider: { name: 'keyed', type: 'openai', baseUrl: 'https://x.dev' }, credentialStatus: 'present' }],
  models: [{ provider: 'own', id: 'small' }, { provider: 'keyed', id: 'big' }],
})
useOwnModel()

// A test that fails must not leave its process running, or the file never ends.
const runners = []
afterEach(() => Promise.all(runners.splice(0).map(runner => runner.close())))

const open = async ({ yes = false, ...options } = {}) => {
  const seen = { sessions: [], questions: [], activity: [], events: [] }
  const runner = await run({
    cwd: root,
    env: { HWYL_ME: 'copilot:x' },
    instructions: 'extra',
    title: 'Hwyl: "a"\n chat',
    ask: async question => (seen.questions.push(question), yes),
    onSession: id => seen.sessions.push(id),
    onActivity: text => seen.activity.push(text),
    onEvent: event => seen.events.push(event.type),
    ...options,
  })
  runners.push(runner)
  return { ...runner, seen }
}

const answerOf = async (runner, prompt) => JSON.parse((await runner.send(prompt)).text)
const call = (toolName, toolArgs, kind, more) => 'use ' + JSON.stringify({ toolName, toolArgs, kind, more })
const use = (runner, ...tool) => answerOf(runner, call(...tool))
const shell = (runner, command, more) => use(runner, 'bash', { command, ...more })

test('a normal turn answers with the final message', async () => {
  assert.ok(isInstalled())
  const runner = await open()
  assert.equal(runner.seen.sessions.length, 1)
  assert.deepEqual(await runner.send('hello'), { status: 'answer', text: 'final\u2028answer' })
  assert.ok(runner.seen.activity.includes('Running pnpm test'))
  assert.ok(runner.seen.events.includes('assistant.message') && !runner.seen.events.includes('user.message'))
  await runner.close()
  await runner.exited
})

test('a new session and a resumed one get the same policy', async () => {
  clear()
  const first = await open()
  const [session] = first.seen.sessions
  const created = await answerOf(first, 'opened')
  await first.close()
  assert.deepEqual(logged(), [{ detach: session }])
  const again = await open({ session, env: { TRUSTED: root } })
  const resumed = await answerOf(again, 'opened')
  await again.close()
  assert.deepEqual(again.seen.sessions, [session])
  assert.deepEqual([created.method, resumed.method, resumed.params.sessionId], ['session.create', 'session.resume', session])
  for (const { params, args } of [created, resumed]) {
    assert.deepEqual(args, ['--headless', '--no-auto-update', '--stdio'])
    assert.deepEqual(params.permissions, { request: true, mode: 'manual' })
    assert.equal(params.hooks.hasHandlers, true)
    assert.equal(params.enableConfigDiscovery, true)
    assert.deepEqual(params.systemMessage, { mode: 'append', content: 'extra' })
    assert.deepEqual(params.inference.providers.map(({ name }) => name), ['own'])
    assert.deepEqual(params.inference.models, [{ provider: 'own', id: 'small' }])
  }
  assert.deepEqual([created.params.model, created.params.name, created.params.hooks.enableRepositoryHooks], ['own/small', 'Hwyl:  a   chat', false])
  assert.deepEqual([resumed.params.model, resumed.params.name, resumed.params.hooks.enableRepositoryHooks], [undefined, undefined, true])
  assert.equal(created.env[0], 'copilot:x')
  assert.deepEqual(created.env.slice(1), [null, null])
  const chosen = await open({ session, model: 'own/small', effort: 'high' })
  const { params } = await answerOf(chosen, 'opened')
  assert.deepEqual([params.model, params.inference.reasoningEffort], ['own/small', 'high'])
  await chosen.close()
  await assert.rejects(open({ session: 'gone' }), /did not open the session: Session not found/)
})

test('the models are those the user set up, also the ones only the app knows', async () => {
  const database = new DatabaseSync(join(home, 'data.db'))
  database.exec(`CREATE TABLE model_providers (id TEXT, name TEXT, type TEXT, settings_json TEXT);
    CREATE TABLE provider_models (provider_id TEXT, model_id TEXT, wire_model TEXT, display_name TEXT, max_prompt_tokens INTEGER, max_output_tokens INTEGER, wire_api_override TEXT, supported_reasoning_efforts TEXT, supports_vision INTEGER);
    CREATE TABLE app_state (key TEXT, value TEXT)`)
  const provider = database.prepare('INSERT INTO model_providers VALUES (?, ?, ?, ?)')
  provider.run('p1', 'proxy', 'custom', JSON.stringify({ baseUrl: 'http://127.0.0.1:2/v1', wireApi: 'responses', authKind: 'none', headersJson: '{"x-a":"b"}' }))
  provider.run('p2', 'paid', 'openai', JSON.stringify({ baseUrl: 'https://x.dev', authKind: 'api_key' }))
  provider.run('p3', 'GitHub Copilot', 'github_copilot', JSON.stringify({ baseUrl: '', authKind: 'none' }))
  const model = database.prepare('INSERT INTO provider_models VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
  model.run('p1', 'vendor/luna', 'vendor/luna', 'Luna', 1000, 100, null, '["low","high"]', 1)
  model.run('p1', 'other-api', null, null, null, null, 'completions', null, 0)
  model.run('p2', 'paid-model', null, null, null, null, null, null, 0)
  database.prepare('INSERT INTO app_state VALUES (?, ?)').run('copilot-selected-model', 'p1/vendor/luna')
  database.close()
  try {
    assert.deepEqual(await models({ cwd: root }), {
      default: { model: 'own/small', effort: undefined },
      models: [{ id: 'own/small', name: 'small', group: 'own', note: 'small', efforts: [] }, { id: 'p1/vendor/luna', name: 'Luna', group: 'proxy', note: 'vendor/luna', efforts: ['low', 'high'] }],
    })
    // Nothing chosen in the CLI, so the choice made in the app counts.
    file('settings.json', { effortLevel: { value: 'high' } })
    assert.deepEqual((await models({ cwd: root })).default, { model: 'p1/vendor/luna', effort: 'high' })
    const runner = await open()
    const { params } = await answerOf(runner, 'opened')
    assert.deepEqual([params.model, params.inference.reasoningEffort], ['p1/vendor/luna', 'high'])
    assert.deepEqual(params.inference.providers.at(-1), { name: 'p1', type: 'openai', baseUrl: 'http://127.0.0.1:2/v1', wireApi: 'responses', headers: { 'x-a': 'b' } })
    assert.deepEqual(params.inference.models.at(-1), { provider: 'p1', id: 'vendor/luna', name: 'Luna', wireModel: 'vendor/luna', maxPromptTokens: 1000, maxOutputTokens: 100, capabilities: { supports: { vision: true } } })
    await runner.close()
  } finally {
    rmSync(join(home, 'data.db'))
    useOwnModel()
  }
})

test('GitHub models come with their levels, and Copilot may pick one by itself', async () => {
  process.env.GITHUB_MODELS = JSON.stringify([{ id: 'gpt-x', name: 'GPT X', supportedReasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'high' }])
  file('settings.json', {})
  try {
    const offer = await models({ cwd: root })
    assert.deepEqual(offer.default, { model: 'auto', effort: undefined })
    assert.deepEqual(offer.models.slice(0, 2), [{ id: 'auto', name: 'Auto', efforts: [] }, { id: 'gpt-x', name: 'GPT X', efforts: ['low', 'high'] }])
    file('settings.json', { model: { value: 'gpt-x' } })
    assert.deepEqual((await models({ cwd: root })).default, { model: 'gpt-x', effort: 'high' })
  } finally {
    delete process.env.GITHUB_MODELS
    useOwnModel()
  }
})

test('without a model of its own it says so, and a Copilot without hooks is stopped', async () => {
  file('settings.json', {})
  try {
    await assert.rejects(open(), /has no model of its own here/)
  } finally {
    useOwnModel()
  }
  clear()
  const runner = await open({ yes: true, env: { NO_HOOKS: '1' } })
  const outcome = await runner.send(call('bash', { command: 'touch x' }))
  assert.equal(outcome.status, 'error')
  assert.match(outcome.text, /could not ask you before a push/)
  await runner.close()
  // What it still wants on the way out is a no.
  assert.deepEqual(logged().slice(0, 2), [{ abort: true }, { permission: 'reject' }])
})

test('risky commands and unknown tools are asked, answered yes and no', async () => {
  for (const yes of [true, false]) {
    const runner = await open({ yes })
    const result = yes ? 'approve-once' : 'reject'
    assert.deepEqual(await shell(runner, 'ls && git push'), { hook: 'ask', result })
    assert.deepEqual(await shell(runner, 'git checkout .', { detach: true }), { hook: 'ask', result })
    const fact = 'a long letter '.repeat(300)
    assert.deepEqual(await use(runner, 'store_memory', { fact }), { hook: 'ask', result })
    assert.deepEqual(runner.seen.questions.map(({ command, tool }) => command ?? tool), ['ls && git push', 'git checkout .', 'store_memory'])
    assert.equal(runner.seen.questions[2].detail, JSON.stringify({ fact }))
    // Without its text nobody can tell what a command does. Without a tool the page offers no "always".
    assert.deepEqual(await use(runner, 'bash', { command: ['git', 'push'] }), { hook: 'ask', result })
    assert.equal(runner.seen.questions[3].tool, undefined)
    assert.deepEqual(await shell(runner, 'pnpm test'), { result: 'approve-once' })
    assert.deepEqual(await use(runner, 'create', { path: '/x' }), { result: 'approve-once' })
    assert.equal(runner.seen.questions.length, 4)
    await runner.close()
  }
  const failing = await open({ ask: async () => { throw new Error('no page') } })
  assert.deepEqual(await shell(failing, 'git push'), { hook: 'ask', result: 'reject' })
  await failing.close()
})

test('a request that another hook or a tool outside the list raises is asked too', async () => {
  const runner = await open()
  assert.deepEqual(await shell(runner, 'touch x'), { result: 'approve-once' })
  // A hook of the user wants to be asked, and something that says it is from outside.
  assert.deepEqual(await use(runner, 'bash', { command: 'touch x' }, 'hook'), { result: 'reject' })
  assert.deepEqual(await use(runner, 'view', { path: '/x' }, 'mcp'), { result: 'reject' })
  // A tool that Hwyl does not know, also when it only says that it writes a file.
  assert.deepEqual(await use(runner, 'new_tool', { path: '/x' }, 'write'), { hook: 'ask', result: 'reject' })
  assert.deepEqual(runner.seen.questions.map(({ tool }) => tool), ['bash', 'view', 'new_tool'])
  await runner.close()
})

test('a request that Hwyl cannot read is a no', async () => {
  const runner = await open({ yes: true })
  assert.equal((await runner.send('newer')).text, 'reject')
  assert.deepEqual(runner.seen.questions, [])
  await runner.close()
})

test('what Copilot itself wants a person for is asked too, and a side chat does not get it', async () => {
  const [runner, aside] = [await open(), await open({ isAside: true, ask: () => assert.fail('it must not ask') })]
  // A rule of the user's company, which "always" must not answer, and a command that would leave the sandbox.
  const asked = [
    [{ managedApprovalRequired: true }, { tool: undefined, title: 'Copilot wants to use shell' }],
    [{ requestSandboxBypass: true }, { tool: 'sandbox', title: 'Copilot wants to leave its sandbox' }],
  ]
  for (const [more, question] of asked) {
    assert.deepEqual(await use(runner, 'bash', { command: 'cat x' }, 'shell', more), { result: 'reject' })
    assert.deepEqual(runner.seen.questions.pop(), { ...question, detail: 'cat x' })
    assert.deepEqual(await use(aside, 'bash', { command: 'cat x' }, 'shell', more), { result: 'reject' })
  }
  await runner.close()
  await aside.close()
})

test('interrupt ends the turn before and after the run has begun, and the session stays', async () => {
  const runner = await open()
  for (const prompt of ['late', 'hang']) {
    clear()
    const turn = runner.send(prompt)
    if (prompt === 'hang') await pause()
    runner.interrupt()
    assert.deepEqual(await turn, { status: 'aborted', text: 'Stopped.' })
    assert.deepEqual(logged(), [{ abort: true }])
  }
  assert.equal((await runner.send('hello')).status, 'answer')
  await runner.close()
})

test('a request that comes after Stop is a no', async () => {
  const runner = await open({ yes: true })
  clear()
  const turn = runner.send('crossing')
  await pause()
  runner.interrupt()
  assert.equal((await turn).status, 'aborted')
  assert.deepEqual(logged(), [{ abort: true }, { permission: 'reject' }])
  await runner.close()
})

test('a question that waits ends with the turn', async () => {
  let asked
  const waiting = new Promise(resolve => { asked = resolve })
  const runner = await open({ ask: () => (asked(), new Promise(() => {})) })
  const turn = runner.send(call('bash', { command: 'git push' }))
  await waiting
  runner.interrupt()
  assert.equal((await turn).status, 'aborted')
  await runner.close()
})

test('commands left behind are cancelled, on stop those of the turn and on close all', async () => {
  const runner = await open()
  const cancelled = () => logged().flatMap(({ cancel }) => cancel ?? [])
  clear()
  const turn = runner.send('leftover')
  await pause()
  runner.interrupt()
  assert.equal((await turn).status, 'aborted')
  await pause()
  assert.deepEqual([...new Set(cancelled())], ['new'])
  clear()
  await runner.close()
  assert.deepEqual(cancelled(), ['old'])
})

test('a command that keeps running does not hold the turn, agents in the background do', async () => {
  const runner = await open()
  assert.deepEqual(await runner.send('server'), { status: 'answer', text: 'the server runs' })
  assert.deepEqual(await runner.send('agents'), { status: 'answer', text: 'helpers are done' })
  await runner.close()
})

test('errors and a process that dies end the turn with an error', async () => {
  const runner = await open()
  assert.deepEqual(await runner.send('fail'), { status: 'error', text: '400 no such model' })
  assert.deepEqual(await runner.send('silent'), { status: 'error', text: 'The turn ended without an answer.' })
  assert.deepEqual(await runner.send('die'), { status: 'error', text: 'Copilot stopped: boom' })
  await runner.exited
  assert.equal((await runner.send('hello')).status, 'error')
  await runner.close()
})

test('a side chat works on a copy that goes away, and it only reads', async () => {
  mkdirSync(join(home, 'skills'), { recursive: true })
  writeFileSync(join(home, 'skills', 'mine.md'), 'x')
  const first = await open()
  const [session] = first.seen.sessions
  await first.send('hello')
  await first.close()
  const saved = join(home, 'session-state', session, 'events.jsonl')
  writeFileSync(join(home, 'session-state', session, 'inuse.1.lock'), '')
  writeFileSync(saved, readFileSync(saved, 'utf8') + '{"half')
  const before = readFileSync(saved, 'utf8')
  const sessions = readdirSync(join(home, 'session-state'))

  for (const id of [session, undefined]) {
    const runner = await open({ session: id, isAside: true, title: undefined, ask: () => assert.fail('it must not ask') })
    assert.deepEqual(runner.seen.sessions, [])
    const { method, params, home: copy } = await answerOf(runner, 'opened')
    assert.notEqual(copy, home)
    assert.equal(method, id ? 'session.resume' : 'session.create')
    assert.deepEqual(readdirSync(copy).sort(), ['providers.json', 'session-state', 'settings.json', 'skills'])
    if (id) {
      assert.deepEqual(readdirSync(join(copy, 'session-state', id)), ['events.jsonl'])
      assert.ok(!readFileSync(join(copy, 'session-state', params.sessionId, 'events.jsonl'), 'utf8').includes('half'))
    }
    assert.deepEqual(await shell(runner, 'git log | head'), { result: 'approve-once' })
    assert.deepEqual(await use(runner, 'view', { path: '/x' }), { result: 'approve-once' })
    for (const [tool, args] of [['bash', { command: 'pnpm test' }], ['bash', { command: 'ls; rm x' }], ['bash', { command: 'cat x', mode: 'async' }], ['bash', { command: 'cat x', detach: true }], ['create', { path: '/x' }], ['sql', {}], ['store_memory', {}]]) assert.deepEqual(await use(runner, tool, args), { hook: 'deny' })
    // Copilot asks again before it does something, and then in its own words.
    assert.deepEqual(await use(runner, 'view', { path: '/x' }, 'write'), { result: 'reject' })
    assert.deepEqual(await use(runner, 'bash', { command: 'cat x' }, 'shell', { fullCommandText: 'touch x' }), { result: 'reject' })
    await runner.close()
    assert.ok(!existsSync(copy))
  }
  assert.equal(readFileSync(saved, 'utf8'), before)
  assert.deepEqual(readdirSync(join(home, 'session-state')), sessions)
  assert.ok(existsSync(join(home, 'skills', 'mine.md')))
  await assert.rejects(open({ session: 'gone', isAside: true }), /nothing to copy/)
})

test('the newest CLI of the app is found, and a tool may have a name of its own', () => {
  const { HOME, PATH } = process.env
  const cache = join(root, 'user', 'Library', 'Caches', 'copilot-sdk', 'cli')
  for (const version of ['1.0.9', '1.0.10-2', '1.0.10-10']) {
    mkdirSync(join(cache, version), { recursive: true })
    writeFileSync(join(cache, version, 'copilot'), '', { mode: 0o755 })
  }
  try {
    delete process.env.COPILOT_CLI_PATH
    Object.assign(process.env, { HOME: join(root, 'user'), PATH: dirname(fake) })
    assert.equal(cliPath(), join(cache, '1.0.10-10', 'copilot'))
    process.env.HOME = join(root, 'nobody')
    assert.equal(cliPath(), fake)
    process.env.PATH = join(root, 'nothing')
    assert.equal(isInstalled(), false)
  } finally {
    Object.assign(process.env, { HOME, PATH, COPILOT_CLI_PATH: fake })
  }
  assert.equal(label('copilot'), 'Copilot')
  tools.test = { name: 'DeepSeek Harness' }
  assert.equal(label('test'), 'DeepSeek Harness')
  delete tools.test
})
