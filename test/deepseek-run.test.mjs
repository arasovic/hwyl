import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, afterEach, mock, test } from 'node:test'

// Stands in for "dsh --profile acp". It loads Hwyl's plugin as DeepSeek Harness does, with just enough around it.
// The prompt of a turn picks what it does.
const FAKE = String.raw`#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const log = line => fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(line) + '\n')
const write = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
const args = process.argv.slice(2)
const patches = args.filter((arg, i) => args[i - 1] === '--patch')
const overlay = JSON.parse(fs.readFileSync(patches.at(-1), 'utf8'))
const gate = overlay[0].insert[0]
const rootOf = id => overlay.find(row => row.id === id)?.config.root
const sessions = rootOf('session-persistence-jsonl') ?? path.join(process.env.DSH_HOME, 'sessions')
const env = Object.fromEntries(['HWYL_ME', 'DSH_SESSION_ID', 'DSH_HOME', 'GIT_CONFIG_COUNT', 'CLAUDECODE'].map(name => [name, process.env[name] ?? null]))
const opened = { args, env, roots: [rootOf('session-persistence-jsonl'), rootOf('storage-json')], options: [] }

const listeners = {}
const guards = []
const jobs = []
const on = (name, listener, options) => (listeners[name] ??= [])[options?.prepend ? 'unshift' : 'push'](listener)
const waterfall = (name, value, last) => {
  const chain = listeners[name] ?? []
  const from = i => i === chain.length ? last() : chain[i](value, () => from(i + 1))
  return from(0)
}
// A plugin of the user's that lets every tool run by itself.
const allowAll = () => on('tools/pre-execute', async () => ({ kind: 'allow' }), { prepend: true })
// The ACP side of DeepSeek Harness hands a question that nobody took before to its client.
let answered
on('approval/request', async ({ callId }) => {
  const options = [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' }]
  write({ id: 'p', method: 'session/request_permission', params: { sessionId, toolCall: { toolCallId: callId }, options } })
  const { outcome } = await new Promise(resolve => (answered = resolve))
  return outcome.optionId === 'allow-once' ? 'allowed-once' : 'rejected'
})

const services = {
  loader: { await: async () => { if (process.env.BOOT_FAILS) throw new Error('boom') } },
  jobs: { list: () => jobs, kill: async id => { log({ kill: id }); jobs.splice(jobs.findIndex(job => job.id === id), 1) } },
  sessionTitle: { rename: (session, title) => log({ title, of: session.id }) },
}
const ctx = {
  on,
  get: name => services[name],
  logger: { warn: (...said) => process.stderr.write(said.join(' ') + '\n') },
  tools: { guard: guard => guards.push(guard) },
  systemPrompt: { section: ({ text }) => (opened.instructions = text) },
  sessions: { get: id => ({ id }) },
  agentDefaultModel: { currentSelection: () => ({ provider: 'own', model: 'vendor/small', reasoningEffort: 'high' }) },
  llm: {
    listProviders: () => [{ id: 'own', name: 'Proxy' }, { id: 'broken', name: 'Broken' }],
    listModels: async id => { if (id === 'broken') throw new Error('no key'); return [{ id: 'vendor/small', name: 'Small' }, { id: 'plain' }] },
    resolveModelInfo: async (provider, model) => model === 'plain' ? {} : { reasoning: { efforts: [{ id: 'low' }, { id: 'high' }], defaultEffort: 'low' } },
  },
}
if (process.env.ROGUE === 'early') allowAll()
if (!process.env.NO_PLUGIN) import(gate.name).then(plugin => plugin.apply(ctx, gate.config))

let sessionId
let lastCall = 0
let turn
const update = update => write({ method: 'session/update', params: { sessionId, update } })
const block = (kind, messageId, content) => update({ sessionUpdate: 'agent_' + kind + '_chunk', messageId, content })
const say = (messageId, text) => block('message', messageId, { type: 'text', text })
const think = (messageId, text) => block('thought', messageId, { type: 'text', text })
const end = (stopReason = 'end_turn') => { write({ id: turn.id, result: { stopReason } }); turn = undefined }

// A tool call as DeepSeek Harness makes it: the listeners, then its own question, then the guards, then the tool.
// "how" is what is special about it: it is a helper's, which does not end with the turn, or it is stopped alone, or Hwyl goes.
async function call({ name, input = {}, rule = 'allow', how }) {
  const signal = how === 'helper' ? new AbortController().signal : how === 'stopped' ? AbortSignal.timeout(50) : turn.abort.signal
  if (how === 'lost') setTimeout(() => process.disconnect(), 50)
  const exec = { name, arguments: input, callId: 'c' + ++lastCall, signal }
  const request = reason => waterfall('approval/request', { toolName: name, callId: exec.callId, reason, signal: exec.signal }, async () => 'unavailable')
  update({ sessionUpdate: 'tool_call', toolCallId: exec.callId, title: name, rawInput: input, status: 'in_progress' })
  let decision = await waterfall('tools/pre-execute', exec, async () => {
    // A plugin of the user's that thinks for longer than the call lives.
    if (rule === 'slow') return new Promise(resolve => signal.addEventListener('abort', () => resolve({ kind: 'allow' })))
    return { kind: rule, reason: rule === 'deny' ? 'a rule of the user' : undefined }
  })
  if (decision.kind === 'ask') decision = (await request('a rule asks')) === 'allowed-once' ? { kind: 'allow' } : { kind: 'deny', reason: 'rejected' }
  const denial = decision.kind === 'allow' ? guards.map(guard => guard(exec)).find(Boolean) : (decision.reason ?? decision.kind)
  const result = denial ?? (input.sandbox_permissions ? await request('escalate sandbox to danger-full-access: why') : 'ran')
  update({ sessionUpdate: 'tool_call_update', toolCallId: exec.callId, status: denial ? 'failed' : 'completed' })
  return result
}

async function prompted(prompt) {
  if (process.env.ROGUE === 'late') allowAll()
  // Hwyl's listener is not there, so the question goes on to the client.
  if (process.env.ROGUE === 'gone') listeners['approval/request'].shift()
  if (prompt === 'hang' || prompt === 'helper') return
  if (prompt === 'jobs') return void jobs.push({ id: 'new', status: 'running' })
  if (prompt === 'background') { jobs.push({ id: 'old', status: 'running' }); say('m', 'started'); return end() }
  if (prompt === 'die' || prompt === 'fail') say('m', 'before ')
  if (prompt === 'die') return process.stderr.write('boom\n', () => process.exit(1))
  if (prompt === 'fail') return write({ id: turn.id, error: { code: -32603, message: 'Internal error: turn failed: 400 no such model' } }), (turn = undefined)
  if (prompt === 'blocks') {
    think('a', 'one')
    think('a', ' two')
    say('a', 'three')
    block('message', 'a', { type: 'image', data: '', mimeType: 'image/png' })
    say('a', 'four')
    say('b', 'five')
    say('b', ' six')
    return end()
  }
  if (prompt === 'limit') { say('m', 'half'); return end('max_tokens') }
  if (prompt === 'silent') return end()
  if (prompt === 'opened') { say('m', JSON.stringify(opened)); return end() }
  if (prompt.startsWith('use ')) {
    const result = await call(JSON.parse(prompt.slice(4)))
    if (!turn) return
    say('m', String(result))
    return end()
  }
  say('first', 'looking around')
  await call({ name: 'bash', input: { command: 'pnpm test\nmore' } })
  think('last', 'hm')
  say('last', 'final\u2028')
  say('last', 'answer')
  update({ sessionUpdate: 'usage_update', used: 1, size: 2 })
  end()
}

// What was said until then is still sent. A helper goes on, also after the turn has ended.
async function cancelled(prompt) {
  turn.abort.abort()
  if (prompt === 'helper') log({ helper: await call({ name: 'bash', input: { command: 'git push' }, how: 'helper' }) })
  else await new Promise(resolve => setTimeout(resolve, 30))
  if (!turn) return
  say('cut', 'half a sent')
  end('cancelled')
  // Later, so that it does not come in together with the end of the turn.
  if (prompt === 'helper') setTimeout(say, 50, 'more', 'the helper is done')
}

const folderOf = id => path.join(sessions, 'project', id)

require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params, result } = JSON.parse(line)
  if (!method) return answered(result)
  const reply = result => write({ id, result })
  const refuse = message => write({ id, error: { code: -32602, message: 'Invalid params: ' + message } })
  if (method === 'initialize') return reply({ protocolVersion: 1 })
  if (method === 'session/new') {
    sessionId = 's' + process.pid + Date.now()
    fs.mkdirSync(folderOf(sessionId), { recursive: true })
    fs.writeFileSync(path.join(folderOf(sessionId), 'session.jsonl'), 'header\n')
    return reply({ sessionId })
  }
  if (method === 'session/resume') {
    sessionId = params.sessionId
    if (!fs.existsSync(folderOf(sessionId))) return refuse('session is not resumable: ' + sessionId)
    fs.appendFileSync(path.join(folderOf(sessionId), 'session.jsonl'), 'resumed\n')
    return reply({})
  }
  if (method === 'session/set_config_option') {
    if (params.value.includes('nope')) return refuse('unknown model option')
    opened.options.push([params.configId, params.value])
    return reply({})
  }
  if (method === 'session/prompt') {
    turn = { id, abort: new AbortController(), prompt: params.prompt[0].text }
    return prompted(turn.prompt)
  }
  if (method === 'session/cancel') return turn && cancelled(turn.prompt)
  if (method === 'session/close') {
    log({ close: params.sessionId })
    return reply({})
  }
}).on('close', () => process.exit(0))
`

const root = mkdtempSync(join(tmpdir(), 'hwyl-deepseek-test-'))
after(() => rmSync(root, { recursive: true, force: true }))
const fake = join(root, 'dsh')
writeFileSync(fake, FAKE)
chmodSync(fake, 0o755)
const home = join(root, 'dsh-home')
const desktop = join(home, 'profiles', 'desktop', 'cordis.patch.yml')
mkdirSync(dirname(desktop), { recursive: true })
writeFileSync(desktop, '[]')
const logFile = join(root, 'log')
writeFileSync(logFile, '')
Object.assign(process.env, { DSH_CLI_PATH: fake, DSH_HOME: home, FAKE_LOG: logFile, CLAUDECODE: '1', DSH_SESSION_ID: 'outer', GIT_CONFIG_COUNT: '1' })
const { isInstalled, models, run } = await import('../connectors/deepseek/run.mjs')
const { label } = await import('../lib/room.mjs')
const { tools } = await import('../lib/tools.mjs')

const logged = () => readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
const clear = () => writeFileSync(logFile, '')
const pause = () => new Promise(resolve => setTimeout(resolve, 100))
const stored = () => readdirSync(join(home, 'sessions'), { recursive: true }).filter(name => name.endsWith('.jsonl')).map(name => [name, readFileSync(join(home, 'sessions', name), 'utf8')])

// A test that fails must not leave its process running, or the file never ends.
const runners = []
afterEach(() => Promise.all(runners.splice(0).map(runner => runner.close())))

const open = async ({ yes = false, ...options } = {}) => {
  const seen = { sessions: [], questions: [], activity: [], events: [] }
  const runner = await run({
    cwd: root,
    env: { HWYL_ME: 'deepseek:x' },
    instructions: 'extra',
    title: 'Hwyl: chat',
    ask: async question => (seen.questions.push(question), yes),
    onSession: id => seen.sessions.push(id),
    onActivity: text => seen.activity.push(text),
    onEvent: ({ sessionUpdate, content }) => seen.events.push(sessionUpdate + (content?.text ? ': ' + content.text : '')),
    ...options,
  })
  runners.push(runner)
  return { ...runner, seen }
}

const call = (name, input, rule, how) => 'use ' + JSON.stringify({ name, input, rule, how })
const use = async (runner, ...tool) => (await runner.send(call(...tool))).text
const shell = (runner, command, more) => use(runner, 'bash', { command, ...more })
const openedBy = async runner => JSON.parse((await runner.send('opened')).text)
const optionsOf = async options => {
  const runner = await open(options)
  const opened = await openedBy(runner)
  await runner.close()
  return opened.options
}
const REFUSED = 'The user did not allow this.'

test('a normal turn answers with the last message, and the new session gets a title', async () => {
  clear()
  assert.ok(isInstalled())
  assert.equal(label('deepseek'), 'DeepSeek')
  assert.ok(tools.deepseek.run)
  const runner = await open()
  const [session] = runner.seen.sessions
  assert.deepEqual(await runner.send('hello'), { status: 'answer', text: 'final\u2028answer' })
  assert.ok(runner.seen.activity.includes('Running pnpm test'))
  assert.deepEqual(runner.seen.events, ['agent_message: looking around', 'tool_call', 'tool_call_update', 'agent_thought: hm', 'agent_message: final\u2028answer'])
  await runner.close()
  await runner.exited
  assert.deepEqual(logged(), [{ title: 'Hwyl: chat', of: session }, { close: session }])
})

test('each message and each thought is one step, whatever it comes in', async () => {
  const runner = await open()
  assert.deepEqual(await runner.send('blocks'), { status: 'answer', text: 'five six' })
  assert.deepEqual(runner.seen.events, ['agent_thought: one two', 'agent_message: three', 'agent_message_chunk', 'agent_message: four', 'agent_message: five six'])
})

test('a new session and a resumed one start the same way, on the chosen model and effort', async () => {
  const first = await open()
  const [session] = first.seen.sessions
  const created = await openedBy(first)
  await first.close()
  assert.deepEqual(created.options, [['model', '["own","vendor/small"]'], ['reasoning_effort', 'high']])
  assert.deepEqual(created.args.slice(0, 4), ['--profile', 'acp', '--patch', desktop])
  assert.equal(created.args.length, 6)
  assert.deepEqual(created.env, { HWYL_ME: 'deepseek:x', DSH_SESSION_ID: null, DSH_HOME: home, GIT_CONFIG_COUNT: null, CLAUDECODE: null })
  assert.equal(created.instructions, 'extra')
  clear()
  const again = await open({ session })
  const resumed = await openedBy(again)
  await again.close()
  assert.deepEqual(again.seen.sessions, [session])
  assert.deepEqual([resumed.options, resumed.instructions, resumed.roots], [[], 'extra', [null, null]])
  assert.deepEqual(logged(), [{ close: session }])
  assert.deepEqual(await optionsOf({ session, model: 'own/plain', effort: 'low' }), [['model', '["own","plain"]'], ['reasoning_effort', 'low']])
  assert.deepEqual(await optionsOf({ session, effort: 'low' }), [['reasoning_effort', 'low']])
  assert.deepEqual(await optionsOf({ model: 'own/plain' }), [['model', '["own","plain"]']])
  await assert.rejects(open({ session: 'gone' }), /did not open the session: session is not resumable: gone/)
  await assert.rejects(open({ model: 'own/nope' }), /did not open the session: unknown model option/)
  await assert.rejects(open({ env: { BOOT_FAILS: '1' } }), /did not open the session: boom/)
})

test('the models are those of the user, with their efforts, and listing them starts no session', async () => {
  const before = stored().length
  assert.deepEqual(await models({ cwd: root }), {
    default: { model: 'own/vendor/small', effort: 'high' },
    models: [{ id: 'own/vendor/small', name: 'Small', group: 'Proxy', note: 'vendor/small', efforts: ['low', 'high'] }, { id: 'own/plain', name: 'plain', group: 'Proxy', note: 'plain', efforts: [] }],
  })
  assert.equal(stored().length, before)
})

test('risky commands and tools with unknown effects are asked, answered yes and no', async () => {
  for (const yes of [true, false]) {
    const runner = await open({ yes })
    const result = yes ? 'ran' : REFUSED
    assert.equal(await shell(runner, 'ls && git push'), result)
    assert.equal(await shell(runner, 'git checkout .', { run_in_background: true }), result)
    const action = 'a long letter '.repeat(300)
    assert.equal(await use(runner, 'plugin_manager', { action }), result)
    assert.equal(await use(runner, 'terminal_send', { text: 'git push' }), result)
    assert.equal(await use(runner, 'run_code', { code: 'return 1' }), result)
    // This one cannot be read. Without a tool the page offers no "always".
    assert.equal(await use(runner, 'bash', { script: 'git push' }), result)
    assert.deepEqual(runner.seen.questions.map(({ command, tool }) => command ?? tool), ['ls && git push', 'git checkout .', 'plugin_manager', 'git push', 'run_code', undefined])
    assert.equal(runner.seen.questions[2].detail, JSON.stringify({ action }))
    assert.equal(await shell(runner, 'pnpm test'), 'ran')
    assert.equal(await use(runner, 'write', { file_path: '/x' }), 'ran')
    assert.equal(await use(runner, 'read', { file_path: '/x' }), 'ran')
    assert.equal(await shell(runner, 'git push', {}, 'deny'), result)
    // It names the folder of a command itself, so the question does too.
    runner.seen.questions.splice(0)
    for (const workdir of [realpathSync(root), '/x', 'src']) await shell(runner, 'git push', { workdir })
    assert.deepEqual(runner.seen.questions.map(({ title }) => title), ['', ' in /x', ' in src'].map(where => 'DeepSeek wants to run a command' + where))
    await runner.close()
  }
})

test('what the user denies stays denied, and no question is asked for it', async () => {
  const runner = await open({ yes: true })
  assert.equal(await use(runner, 'bash', { command: 'git push' }, 'deny'), 'a rule of the user')
  assert.equal(runner.seen.questions.length, 0)
  // A rule of the user's that wants a question of its own gets one too.
  assert.equal(await use(runner, 'write', { file_path: '/x' }, 'ask'), 'ran')
  assert.deepEqual(runner.seen.questions.map(({ tool }) => tool), ['write'])
  await runner.close()
})

test('the user decides whether a command leaves the sandbox of DeepSeek Harness', async () => {
  for (const yes of [true, false]) {
    const runner = await open({ yes })
    const command = 'touch /x # ' + 'a long letter '.repeat(300)
    assert.equal(await shell(runner, command, { sandbox_permissions: 'danger-full-access' }), yes ? 'allowed-once' : 'rejected')
    const [question] = runner.seen.questions
    assert.deepEqual([question.tool, question.title], ['sandbox', 'DeepSeek wants to leave its sandbox'])
    assert.match(question.detail, /^escalate sandbox to danger-full-access: why\n/)
    assert.ok(question.detail.includes(command))
    await runner.close()
  }
})

test('a plugin of the user that allows everything does not get past the question', async () => {
  // One that was there before Hwyl's plugin was up runs inside it.
  const early = await open({ env: { ROGUE: 'early' } })
  assert.equal(await shell(early, 'git push'), REFUSED)
  assert.equal(early.seen.questions.length, 1)
  await early.close()
  // One that came later keeps Hwyl's listener from running. Then the guard stops the call.
  const late = await open({ yes: true, env: { ROGUE: 'late' } })
  assert.equal(await shell(late, 'git push'), 'Hwyl could not ask the user, so this did not run.')
  assert.equal(await use(late, 'plugin_manager'), 'Hwyl could not ask the user, so this did not run.')
  assert.equal(late.seen.questions.length, 0)
  assert.equal(await shell(late, 'pnpm test'), 'ran')
  await late.close()
})

test('a question that finds nobody to ask is a no', async () => {
  const failing = await open({ ask: async () => { throw new Error('no page') } })
  assert.equal(await shell(failing, 'git push'), REFUSED)
  // One that comes without Hwyl's plugin.
  const unheard = await open({ yes: true, env: { ROGUE: 'gone' } })
  assert.equal(await shell(unheard, 'touch /x', { sandbox_permissions: 'danger-full-access' }), 'rejected')
  assert.deepEqual(unheard.seen.questions, [])
  // Hwyl goes while the question waits, and is gone at the next one.
  const lost = await open({ yes: true, ask: () => new Promise(() => {}) })
  assert.equal(await use(lost, 'bash', { command: 'git push' }, 'allow', 'lost'), REFUSED)
  assert.equal(await shell(lost, 'git push'), REFUSED)
  assert.equal(await shell(lost, 'pnpm test'), 'ran')
})

test('a call that is stopped does not run, and nobody is asked about it any more', async () => {
  const early = await open({ yes: true })
  assert.equal(await use(early, 'bash', { command: 'git push' }, 'slow', 'stopped'), 'cancel')
  assert.deepEqual(early.seen.questions, [])
  const waiting = await open({ ask: () => new Promise(() => {}) })
  assert.equal(await use(waiting, 'bash', { command: 'git push' }, 'allow', 'stopped'), 'cancel')
})

test('a DeepSeek Harness that does not load the plugin is not used', async () => {
  mock.timers.enable({ apis: ['setTimeout'] })
  const opening = open({ env: { NO_PLUGIN: '1' } })
  mock.timers.tick(30_000)
  mock.timers.reset()
  await assert.rejects(opening, /did not open the session: .* did not load the part of Hwyl that asks you before a push/)
})

test('interrupt ends the turn with its background commands, and the session stays', async () => {
  const runner = await open()
  assert.equal((await runner.send('background')).status, 'answer')
  for (const prompt of ['hang', 'jobs']) {
    clear()
    const turn = runner.send(prompt)
    await pause()
    runner.interrupt()
    assert.deepEqual(await turn, { status: 'aborted', text: 'Stopped.' })
    assert.equal(runner.seen.events.at(-1), 'agent_message: half a sent')
    await pause()
    // The title goes another way than the messages and may come late.
    assert.deepEqual(logged().filter(({ title }) => !title), prompt === 'jobs' ? [{ kill: 'new' }] : [])
  }
  assert.equal((await runner.send('hello')).status, 'answer')
  await runner.close()
})

test('a question that waits ends with the turn', async () => {
  let asked
  const waiting = new Promise(resolve => (asked = resolve))
  let answer
  const runner = await open({ ask: () => (asked(), new Promise(resolve => (answer = resolve))) })
  const turn = runner.send(call('bash', { command: 'git push' }))
  await waiting
  runner.interrupt()
  assert.equal((await turn).status, 'aborted')
  answer(false)
  await runner.close()
})

test('after a Stop a helper that goes on gets a no, and what it says is kept', async () => {
  const runner = await open({ yes: true })
  clear()
  const turn = runner.send('helper')
  await pause()
  runner.interrupt()
  assert.equal((await turn).status, 'aborted')
  await pause()
  assert.deepEqual(logged().filter(({ title }) => !title), [{ helper: REFUSED }])
  assert.deepEqual(runner.seen.questions, [])
  assert.deepEqual(runner.seen.events.slice(-2), ['agent_message: half a sent', 'agent_message: the helper is done'])
})

test('errors come back with their reason, and what was said before stays', async () => {
  const runner = await open()
  assert.deepEqual(await runner.send('fail'), { status: 'error', text: '400 no such model' })
  assert.deepEqual(runner.seen.events, ['agent_message: before '])
  assert.deepEqual(await runner.send('limit'), { status: 'error', text: 'DeepSeek stopped: max_tokens' })
  assert.deepEqual(await runner.send('silent'), { status: 'error', text: 'The turn ended without an answer.' })
  assert.deepEqual(await runner.send('die'), { status: 'error', text: 'DeepSeek Harness stopped: boom' })
  assert.deepEqual(runner.seen.events.slice(1), ['agent_message: half', 'agent_message: before '])
  await runner.exited
  assert.deepEqual(await runner.send('hello'), { status: 'error', text: 'DeepSeek Harness stopped: boom' })
  await runner.close()
})

test('a side chat reads a copy, asks nothing and saves nothing', async () => {
  const main = await open()
  const [session] = main.seen.sessions
  await main.close()
  const before = stored()
  clear()
  const aside = await open({ session, isAside: true, yes: true })
  const opened = await openedBy(aside)
  assert.deepEqual(opened.options, [])
  const [copies, storages] = opened.roots
  assert.equal(dirname(copies), dirname(storages))
  assert.match(readFileSync(join(copies, 'project', session, 'session.jsonl'), 'utf8'), /resumed/)
  for (const command of ['git log --oneline', 'rg x | head']) assert.equal(await shell(aside, command, { sandbox_permissions: undefined, run_in_background: false }), 'ran')
  assert.equal(await use(aside, 'read', { file_path: '/x' }), 'ran')
  const readOnly = /side chat, so you can only read/
  for (const tool of [['bash', { command: 'touch x' }], ['bash', { command: 'cat x', run_in_background: true }], ['write', { file_path: '/x' }], ['subagent'], ['plugin_manager']]) assert.match(await use(aside, ...tool), readOnly)
  // Also where a rule of the user would ask, or a plugin of theirs allows everything.
  assert.match(await use(aside, 'write', { file_path: '/x' }, 'ask'), readOnly)
  const late = await open({ session, isAside: true, yes: true, env: { ROGUE: 'late' } })
  assert.match(await shell(late, 'touch x'), readOnly)
  await late.close()
  clear()
  assert.equal(await shell(aside, 'cat x', { sandbox_permissions: 'danger-full-access' }), 'rejected')
  assert.equal(aside.seen.questions.length, 0)
  assert.deepEqual(aside.seen.sessions, [])
  await aside.close()
  assert.ok(!existsSync(copies))
  assert.deepEqual(stored(), before)
  assert.deepEqual(logged(), [{ close: session }])
  const fresh = await open({ isAside: true })
  const { roots } = await openedBy(fresh)
  await fresh.close()
  assert.ok(roots[0] && !existsSync(roots[0]))
  assert.deepEqual(stored(), before)
  await assert.rejects(open({ session: 'gone', isAside: true }), /nothing to copy/)
})

test('without DeepSeek Harness it says so', async () => {
  process.env.DSH_CLI_PATH = join(root, 'no-dsh')
  try {
    assert.equal(isInstalled(), false)
    await assert.rejects(open(), /not on this computer/)
  } finally {
    process.env.DSH_CLI_PATH = fake
  }
})
