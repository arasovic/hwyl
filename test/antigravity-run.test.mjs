import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, afterEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { lastingNode } from '../lib/gate.mjs'

// Stands in for the engine of the Antigravity app: the calls Hwyl makes to its local server. It runs Hwyl's hook before
// each tool and asks for permission as the engine does. The prompt of a turn picks what it does.
const FAKE = String.raw`#!/usr/bin/env node
const { execFileSync } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')

const log = line => fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(line) + '\n')
const args = process.argv.slice(2)
const gemini = args[args.indexOf('--gemini_dir') + 1]
const conversations = path.join(gemini, 'antigravity', 'conversations')
fs.mkdirSync(conversations, { recursive: true })
const env = Object.fromEntries(['HWYL_ME', 'ANTIGRAVITY_CONVERSATION_ID', 'CLAUDECODE', 'ANTIGRAVITY_VSCODE_HOST'].map(name => [name, process.env[name] ?? null]))
const open = new Map()

const fileOf = id => path.join(conversations, id + '.db')
const failure = (status, code, message) => Object.assign(new Error(code + ': ' + message), { status, code })

function load(id) {
  if (open.has(id)) return open.get(id)
  if (!fs.existsSync(fileOf(id))) return
  const database = new DatabaseSync(fileOf(id))
  const { value } = database.prepare('select value from state').get()
  database.close()
  const conversation = { id, ...JSON.parse(value), isRunning: false, isWaiting: false, subscribers: new Set() }
  open.set(id, conversation)
  return conversation
}

function save({ id, steps, cwd, used, root }) {
  const database = new DatabaseSync(fileOf(id))
  database.exec('create table if not exists state (key integer primary key, value text)')
  database.prepare('insert or replace into state values (1, ?)').run(JSON.stringify({ steps, cwd, used, root }))
  database.close()
}

function create(more) {
  const conversation = { id: randomUUID(), steps: [], isRunning: false, isWaiting: false, subscribers: new Set(), ...more }
  open.set(conversation.id, conversation)
  save(conversation)
  return conversation
}

// Each message of a stream is a byte of flags, four bytes of length, and JSON.
const frame = message => {
  const body = Buffer.from(JSON.stringify(message))
  const head = Buffer.alloc(5)
  head.writeUInt32BE(body.length, 1)
  return Buffer.concat([head, body])
}

function state(conversation, indices) {
  return frame({ update: {
    trajectoryId: 'trajectory-' + conversation.id,
    status: conversation.isRunning ? 'CASCADE_RUN_STATUS_RUNNING' : 'CASCADE_RUN_STATUS_IDLE',
    ...(!conversation.isRunning && !conversation.isWaiting && { fullyIdle: true }),
    mainTrajectoryUpdate: { stepsUpdate: { indices, steps: indices.map(i => conversation.steps[i]) } },
  } })
}

const tell = (conversation, indices = []) => conversation.subscribers.forEach(response => response.write(state(conversation, indices)))

function add(conversation, step) {
  const metadata = { createdAt: new Date().toISOString(), executionId: conversation.turn, ...step.metadata }
  const index = conversation.steps.push({ status: 'CORTEX_STEP_STATUS_DONE', ...step, metadata }) - 1
  save(conversation)
  tell(conversation, [index])
  return index
}

function change(conversation, index, more) {
  Object.assign(conversation.steps[index], more)
  save(conversation)
  tell(conversation, [index])
}

const say = (conversation, response) => add(conversation, { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', plannerResponse: { response } })

// What the engine asks permission for, and whether its own rules want a yes.
function permissionOf(conversation, name, input) {
  const folders = [conversation.cwd, path.join(gemini, 'antigravity', 'brain', conversation.id)]
  const isInside = !!input.Path && folders.some(folder => path.resolve(conversation.cwd, input.Path).startsWith(folder + path.sep))
  const known = {
    run_command: ['command', input.CommandLine, true],
    call_mcp_tool: ['mcp', input.ServerName + '/' + input.ToolName, true],
    write_file: ['write_file', input.Path, !isInside],
    edit_file: ['write_file', input.Path, !isInside],
    read_file: ['read_file', input.Path, !isInside],
    run_workflow: ['command', input.Script, true],
  }
  const [action, target, isRuled] = known[name] ?? ['custom', 'tool:' + name, false]
  return { resource: { action, target }, isRuled }
}

function hook(conversation, name, input) {
  const [{ absolute }] = conversation.used.customizationDiscoveryConfig.hooks.failClosedPluginPaths
  const [{ matcher, hooks: [{ command }] }] = JSON.parse(fs.readFileSync(path.join(absolute, 'hooks.json'), 'utf8'))['hwyl-gate'].PreToolUse
  if (!['*', name].includes(matcher)) return {}
  const asked = { toolCall: { name, args: input }, conversationId: conversation.id, cwd: conversation.cwd, workspacePaths: [conversation.cwd] }
  return JSON.parse(execFileSync('sh', ['-c', command], { input: JSON.stringify(asked) }))
}

async function ask(conversation, index, requestedInteraction) {
  conversation.isWaiting = true
  const reply = await new Promise(resolve => {
    conversation.answer = resolve
    change(conversation, index, { status: 'CORTEX_STEP_STATUS_WAITING', requestedInteraction })
    // The engine can tell a state more than once, such as when its stream is opened again.
    tell(conversation, [index])
  })
  conversation.isWaiting = false
  return reply
}

// A tool call as the engine makes it: the hook, then the rules, then the tool.
async function call(conversation, { name, args: input = {} }) {
  const index = add(conversation, { type: 'CORTEX_STEP_TYPE_GENERIC', status: 'CORTEX_STEP_STATUS_PENDING', metadata: { toolCall: { name, argumentsJson: JSON.stringify(input) } } })
  const { decision, reason } = hook(conversation, name, input)
  const done = result => {
    change(conversation, index, { status: result === 'ran' ? 'CORTEX_STEP_STATUS_DONE' : 'CORTEX_STEP_STATUS_ERROR', requestedInteraction: undefined })
    return result
  }
  if (decision === 'deny') return done(reason)
  const { resource, isRuled } = permissionOf(conversation, name, input)
  if (decision !== 'force_ask' && !isRuled) return done('ran')
  const reply = await ask(conversation, index, { permission: { resource, actionDescription: 'do it' } })
  return done(reply.permission?.allow ? 'ran' : 'refused')
}

async function turn(conversation, prompt) {
  if (prompt === 'hang') return
  if (prompt === 'jobs') return void (conversation.tasks = [{ stepIndex: conversation.steps.length }])
  if (prompt === 'old job') conversation.tasks = [{ stepIndex: 0 }]
  if (prompt === 'die') return process.stderr.write('boom\n', () => process.exit(1))
  if (prompt === 'fail') add(conversation, { type: 'CORTEX_STEP_TYPE_ERROR_MESSAGE', errorMessage: { error: { userErrorMessage: 'no quota left' } } })
  else if (prompt === 'silent') say(conversation, '')
  else if (prompt === 'woken') (say(conversation, 'the answer'), say(conversation, 'PASS'))
  else if (prompt === 'pass') say(conversation, 'PASS')
  else if (prompt === 'reconnect') {
    for (const response of conversation.subscribers) response.end(frame({}))
    conversation.subscribers.clear()
    await new Promise(resolve => setTimeout(resolve, 100))
    say(conversation, 'still here')
  } else if (prompt === 'opened') {
    const links = ['GEMINI.md', 'config/AGENTS.md', 'config/skills', 'config/mcp_config.json'].filter(file => fs.lstatSync(path.join(gemini, file), { throwIfNoEntry: false })?.isSymbolicLink())
    const settings = JSON.parse(fs.readFileSync(path.join(gemini, 'config', 'config.json'), 'utf8'))
    say(conversation, JSON.stringify({ args, env, gemini, links, settings, used: conversation.used, cwd: conversation.cwd, id: conversation.id }))
  } else if (prompt.startsWith('interaction ')) {
    const kind = prompt.slice(12)
    const index = add(conversation, { type: 'CORTEX_STEP_TYPE_GENERIC', status: 'CORTEX_STEP_STATUS_PENDING' })
    const reply = await ask(conversation, index, kind ? { [kind]: {} } : {})
    change(conversation, index, { status: 'CORTEX_STEP_STATUS_DONE', requestedInteraction: undefined })
    say(conversation, JSON.stringify(reply[kind]))
  } else if (prompt.startsWith('permission ')) {
    // What the engine asks by its own rules, whatever the hook said.
    const { name, args: input, action } = JSON.parse(prompt.slice(11))
    const index = add(conversation, { type: 'CORTEX_STEP_TYPE_GENERIC', status: 'CORTEX_STEP_STATUS_PENDING', metadata: { toolCall: { name, argumentsJson: JSON.stringify(input) } } })
    const reply = await ask(conversation, index, { permission: { resource: { action, target: 'x' } } })
    change(conversation, index, { status: 'CORTEX_STEP_STATUS_DONE', requestedInteraction: undefined })
    say(conversation, reply.permission?.allow === true ? 'ran' : 'refused')
  } else if (prompt.startsWith('use ')) {
    const result = await call(conversation, JSON.parse(prompt.slice(4)))
    if (conversation.isCancelled) return
    say(conversation, result)
  } else if (prompt.startsWith('helper ')) {
    const helper = create({ cwd: conversation.cwd, root: conversation.id, used: conversation.used })
    helper.isRunning = true
    add(conversation, { type: 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT' })
    // The conversation is idle while its helper works, but not fully.
    Object.assign(conversation, { isRunning: false, isWaiting: true })
    tell(conversation)
    const result = await call(helper, JSON.parse(prompt.slice(7)))
    helper.isRunning = false
    tell(helper)
    Object.assign(conversation, { isRunning: true, isWaiting: false })
    say(conversation, result)
  } else {
    say(conversation, 'looking around')
    await call(conversation, { name: 'run_command', args: { CommandLine: 'pnpm test\nmore' } })
    say(conversation, 'final answer\n')
  }
  conversation.isRunning = false
  tell(conversation)
}

function readHooks(file) {
  try {
    return JSON.parse(fs.readFileSync(path.join(gemini, 'config', file), 'utf8'))
  } catch {
    return {}
  }
}

const level = (family, suffix) => ({ [family + '-' + suffix]: { displayName: family + ' ' + suffix, model: 'M_' + family + '_' + suffix } })
const MODELS = {
  models: { ...level('deep', 'low'), ...level('deep', 'high'), ...level('wide', 'low'), locked: { displayName: 'Locked', model: 'M_locked', disabled: true }, small: { displayName: 'Small', model: 'M_small' } },
  groupedModels: { deep: { displayName: 'Deep', supportedThinkingLevels: [{ thinkingSuffix: 'low' }, { thinkingSuffix: 'high' }] }, wide: { displayName: 'Wide', supportedThinkingLevels: [{ thinkingSuffix: 'low' }] } },
  agentModelSorts: [{ groups: [{ modelIds: ['deep-high', 'deep-low', 'wide-low', 'locked'] }] }],
  defaultAgentModelId: 'deep-high',
  tieredModelIds: { flashLite: ['small'] },
}

const CALLS = {
  GetAuthStatus: () => ({ authResult: { hasValidAuth: !process.env.SIGNED_OUT } }),
  GetAvailableModels: () => ({ response: MODELS }),
  StartCascade: ({ workspaceUris }) => ({ cascadeId: create({ cwd: new URL(workspaceUris[0]).pathname }).id }),
  GetCascadeTrajectory: ({ cascadeId }) => {
    const conversation = load(cascadeId)
    if (!conversation) throw failure(404, 'not_found', 'trajectory not found: not found')
    const { steps, used, isRunning } = conversation
    // A list without anything in it is left out.
    return { trajectory: { ...(steps.length && { steps }), ...(used && { executorMetadatas: [{ cascadeConfig: { plannerConfig: { planModel: used.requestedModel.model } } }] }) }, status: isRunning ? 'CASCADE_RUN_STATUS_RUNNING' : 'CASCADE_RUN_STATUS_IDLE' }
  },
  // The user's hooks as the engine has them: none after one mistake in their file, and a plugin switches off what it names.
  GetCustomizationStates: () => {
    const [hooks, plugin] = ['hooks.json', 'plugins/other/hooks.json'].map(readHooks)
    const names = Object.values(hooks).some(hook => typeof hook !== 'object') ? [] : Object.keys(hooks)
    const isOff = name => [hooks, plugin].some(each => each[name]?.enabled === false)
    return { states: names.map(name => ({ type: 'REFRESH_CUSTOMIZATION_TYPE_HOOKS', name, status: isOff(name) ? 'STATUS_DISABLED' : 'STATUS_ENABLED' })) }
  },
  // What an agent or a program says to a chat. It joins the turn that is running, or starts one.
  SendAgentMessage: ({ content, recipient }) => {
    if (!content) throw failure(400, 'invalid_argument', 'content is required')
    log({ message: content, to: recipient })
    const conversation = load(recipient)
    if (!conversation) return {}
    if (!conversation.isRunning) Object.assign(conversation, { isRunning: true, turn: randomUUID() })
    add(conversation, { type: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE' })
    return {}
  },
  SendUserCascadeMessage: ({ cascadeId, items: [{ text }], cascadeConfig }) => {
    if (text === 'refused') throw new Error('the model is not there')
    const conversation = load(cascadeId)
    Object.assign(conversation, { used: cascadeConfig.plannerConfig, isRunning: true, isCancelled: false, turn: randomUUID() })
    // The turn runs before it has a step.
    setTimeout(() => (add(conversation, { type: 'CORTEX_STEP_TYPE_USER_INPUT' }), turn(conversation, text)), 20)
    return {}
  },
  HandleCascadeUserInteraction: ({ cascadeId, interaction }) => {
    const conversation = load(cascadeId)
    log({ reply: interaction.permission ?? interaction })
    if (process.env.NO_ANSWERS) throw new Error('not now')
    if (!conversation.answer || interaction.trajectoryId !== 'trajectory-' + cascadeId) throw new Error('nothing waits')
    conversation.answer(interaction)
    conversation.answer = undefined
    return {}
  },
  CancelCascadeInvocation: ({ cascadeId }) => {
    const conversation = load(cascadeId)
    Object.assign(conversation, { isRunning: false, isWaiting: false, isCancelled: true })
    conversation.answer?.({})
    conversation.answer = undefined
    log({ cancel: cascadeId })
    tell(conversation)
    return {}
  },
  ListBackgroundTasks: () => ({ tasks: [...open.values()].flatMap(conversation => (conversation.tasks ?? []).map(task => ({ conversationId: conversation.id, task }))) }),
  CancelCascadeSteps: ({ stepIndices }) => (log({ killed: stepIndices }), {}),
  // Another session of Hwyl works at the same time.
  GetAllCascadeTrajectories: () => ({ trajectorySummaries: Object.fromEntries([...open.values(), { id: 'other', isRunning: true }].map(each => [each.id, { status: each.isRunning ? 'CASCADE_RUN_STATUS_RUNNING' : 'CASCADE_RUN_STATUS_IDLE', trajectoryMetadata: { rootConversationId: each.root ?? each.id } }])) }),
}

const server = http.createServer(async (request, response) => {
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  const body = Buffer.concat(chunks)
  const method = request.url.split('/').at(-1)
  if (request.headers['x-codeium-csrf-token'] !== process.env.ANTIGRAVITY_SERVER_CSRF_TOKEN) return response.writeHead(401).end(JSON.stringify({ code: 'unauthenticated', message: 'unauthenticated: invalid CSRF token' }))
  if (method === 'StreamAgentStateUpdates') {
    const conversation = load(JSON.parse(body.subarray(5)).conversationId)
    response.write(state(conversation, conversation.steps.map((_, i) => i)))
    conversation.subscribers.add(response)
    return response.on('close', () => conversation.subscribers.delete(response))
  }
  try {
    response.end(JSON.stringify(CALLS[method](JSON.parse(body))))
  } catch (error) {
    response.writeHead(error.status ?? 500).end(JSON.stringify({ code: error.code, message: error.message }))
  }
})

process.stdin.on('end', () => process.exit(0)).resume()
process.on('SIGTERM', () => (log({ closed: true }), process.exit(0)))
server.listen(0, '127.0.0.1', () => {
  if (process.env.BOOT_FAILS) return process.stderr.write('boom\n', () => process.exit(1))
  process.stderr.write('listening on random port at ' + server.address().port + ' for HTTP\nreconcile checked 0 conversations\n')
})
`

const root = mkdtempSync(join(tmpdir(), 'hwyl-antigravity-test-'))
after(() => rmSync(root, { recursive: true, force: true }))
const fake = join(root, 'language_server')
writeFileSync(fake, FAKE)
chmodSync(fake, 0o755)
const home = join(root, 'user')
const hwylHome = join(root, 'hwyl')
const work = join(root, 'work')
const own = join(hwylHome, 'antigravity')
const appData = join(home, '.gemini', 'antigravity')
const hooksFile = join(home, '.gemini', 'config', 'hooks.json')
const GATE = fileURLToPath(new URL('../connectors/antigravity/gate.mjs', import.meta.url))
mkdirSync(join(home, '.gemini', 'config', 'skills'), { recursive: true })
mkdirSync(work)
writeFileSync(join(home, '.gemini', 'GEMINI.md'), 'be brief')
const logFile = join(root, 'log')
writeFileSync(logFile, '')
Object.assign(process.env, { HOME: home, HWYL_HOME: hwylHome, ANTIGRAVITY_CLI_PATH: fake, FAKE_LOG: logFile, CLAUDECODE: '1', ANTIGRAVITY_CONVERSATION_ID: 'outer' })
const { isInstalled, models, run, isHwylCommand } = await import('../connectors/antigravity/run.mjs')
const { gate, push, sessions } = await import('../connectors/antigravity/antigravity.mjs')
const { label } = await import('../lib/room.mjs')
const { tools } = await import('../lib/tools.mjs')

const logged = () => readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
const clear = () => writeFileSync(logFile, '')
const pause = () => new Promise(resolve => setTimeout(resolve, 200))
const stored = () => readdirSync(join(own, 'antigravity', 'conversations')).filter(name => name.endsWith('.db')).map(name => [name, readFileSync(join(own, 'antigravity', 'conversations', name), 'base64')])

// A test that fails must not leave its engine running, or the file never ends.
const runners = []
afterEach(() => Promise.all(runners.splice(0).map(runner => runner.close())))

const start = async ({ yes = false, ...options } = {}) => {
  const seen = { sessions: [], questions: [], activity: [], events: [] }
  const runner = await run({
    cwd: work,
    env: { HWYL_ME: 'antigravity:x' },
    instructions: 'extra',
    ask: async question => (seen.questions.push(question), yes),
    onSession: id => seen.sessions.push(id),
    onActivity: text => seen.activity.push(text),
    onEvent: step => seen.events.push(step.type.replace('CORTEX_STEP_TYPE_', '')),
    ...options,
  })
  runners.push(runner)
  return { ...runner, seen }
}

const use = async (runner, name, args, how = 'use') => (await runner.send(how + ' ' + JSON.stringify({ name, args }))).text
const shell = (runner, CommandLine, more) => use(runner, 'run_command', { CommandLine, ...more })
const permission = async (runner, name, action, args) => (await runner.send('permission ' + JSON.stringify({ name, args, action }))).text
const openedBy = async runner => JSON.parse((await runner.send('opened')).text)
const asked = runner => runner.seen.questions.splice(0).map(({ command, tool }) => command ?? tool)

test('a normal turn answers with the last words, and whole steps go to the transcript', async () => {
  assert.ok(isInstalled())
  assert.equal(label('antigravity'), 'Antigravity')
  assert.ok(tools.antigravity.run && tools.antigravity.push && tools.antigravity.sessions)
  const runner = await start({ yes: true })
  assert.equal(runner.seen.sessions.length, 1)
  assert.deepEqual(await runner.send('hello'), { status: 'answer', text: 'final answer' })
  assert.ok(runner.seen.activity.includes('Running pnpm test'))
  assert.deepEqual(runner.seen.events, ['PLANNER_RESPONSE', 'GENERIC', 'PLANNER_RESPONSE'])
  // A second turn counts its own steps only.
  assert.deepEqual(await runner.send('pass'), { status: 'answer', text: 'PASS' })
  clear()
  await runner.close()
  await runner.exited
  assert.deepEqual(logged(), [{ closed: true }])
})

test('an engine gets its own folder, settings that ask, the hook, and the instructions', async () => {
  writeFileSync(join(own, 'config', 'config.json'), JSON.stringify({ plugins: { swarm: { enabled: true } }, userSettings: { permissionPreset: 'AGENT_PERMISSION_PRESET_TURBO', globalPermissionGrants: { allow: ['command(*)'] }, remoteControlHostname: 'h' } }))
  const runner = await start()
  const opened = await openedBy(runner)
  assert.equal(opened.gemini, own)
  assert.equal(opened.cwd, work)
  assert.equal(opened.id, runner.seen.sessions[0])
  assert.ok(opened.args.includes('--exit_on_stdin_close'))
  assert.deepEqual(opened.env, { HWYL_ME: 'antigravity:x', ANTIGRAVITY_CONVERSATION_ID: null, CLAUDECODE: null, ANTIGRAVITY_VSCODE_HOST: '1' })
  assert.deepEqual(opened.settings.plugins, { swarm: { enabled: true } })
  const { userSettings } = opened.settings
  assert.equal(userSettings.permissionPreset, 'AGENT_PERMISSION_PRESET_REQUEST_REVIEW')
  assert.equal(userSettings.nonWorkspaceFileAccessPolicy, 'AGENT_SETTING_POLICY_ASK')
  assert.deepEqual(userSettings.globalPermissionGrants, { ask: ['command(*)', 'mcp(*)', 'read_url(*)', 'execute_url(*)', 'unsandboxed(*)'] })
  assert.equal(userSettings.remoteControlHostname, 'h')
  assert.deepEqual(opened.links, ['GEMINI.md', 'config/skills'])
  const [section] = opened.used.promptSectionCustomizationConfig.appendPromptSections
  assert.match(section.content, /^extra\n- Your sandbox does not let the hwyl command run/)
  assert.equal(opened.used.requestedModel.model, 'M_deep_high')
  assert.deepEqual(opened.used.customizationDiscoveryConfig.hooks.failClosedPluginPaths, [{ absolute: join(own, 'config', 'plugins', 'hwyl-gate') }])
})

test('the chosen model and effort count, also on resume, and a resumed session keeps its own', async () => {
  const modelOf = async options => {
    const runner = await start(options)
    const { used, id } = await openedBy(runner)
    await runner.close()
    return [used.requestedModel.model, id]
  }
  const [, session] = await modelOf({ model: 'deep', effort: 'low' })
  assert.deepEqual(await modelOf({ session }), ['M_deep_low', session])
  assert.deepEqual(await modelOf({ session, effort: 'high' }), ['M_deep_high', session])
  assert.deepEqual(await modelOf({ session, model: 'small' }), ['M_small', session])
  assert.deepEqual(await modelOf({ session }), ['M_small', session])
  assert.equal((await modelOf({ model: 'wide' }))[0], 'M_wide_low')
  assert.equal((await modelOf({ model: 'deep' }))[0], 'M_deep_high')
  await assert.rejects(start({ model: 'locked' }), /did not open the session: Antigravity does not offer locked/)
  await assert.rejects(start({ session: '00000000-0000-4000-8000-000000000000' }), /no longer has this conversation/)
  await assert.rejects(start({ env: { BOOT_FAILS: '1' } }), /did not open the session: Antigravity stopped: [^]*boom/)
})

test('the models are those that Antigravity recommends, with their levels, and listing them starts no session', async () => {
  const before = stored().length
  assert.deepEqual(await models({ cwd: work }), {
    default: { model: 'deep', effort: 'high' },
    models: [{ id: 'deep', name: 'Deep', efforts: ['low', 'high'] }, { id: 'wide', name: 'Wide', efforts: ['low'] }, { id: 'small', name: 'Small', efforts: [] }],
  })
  assert.equal(stored().length, before)
})

test('commands and tools with unknown effects are asked, answered yes and no', async () => {
  for (const yes of [true, false]) {
    const runner = await start({ yes })
    const result = yes ? 'ran' : 'refused'
    clear()
    assert.equal(await shell(runner, 'ls && git push'), result)
    // For this call alone.
    assert.deepEqual(logged(), [{ reply: { allow: yes, scope: 'PERMISSION_SCOPE_ONCE' } }])
    assert.equal(await use(runner, 'brand_new_tool', { x: 1 }), result)
    assert.equal(await use(runner, 'call_mcp_tool', { ServerName: 'mail', ToolName: 'send' }), result)
    assert.equal(await use(runner, 'schedule', { CronExpression: '* * * * *', Prompt: 'x' }), result)
    assert.equal(await use(runner, 'run_workflow', { Script: 'print(1)' }), result)
    assert.equal(await use(runner, 'write_file', { Path: join(root, 'outside') }), result)
    assert.deepEqual(asked(runner), ['ls && git push', 'brand_new_tool', 'mail/send', 'schedule', 'run_workflow', 'write_file'])
    // Words that run as a command are asked as one, so that "always" for the tool does not cover them.
    for (const [tool, args] of [['run_workflow', { Script: 'git push' }], ['manage_task', { Action: 'send_input', Input: 'git push' }], ['send_command_input', { CommandId: 'x', Input: 'git push' }]]) {
      assert.equal(await use(runner, tool, args), result)
      assert.deepEqual(asked(runner), ['git push'], tool)
    }
    // This one cannot be read. Without a tool the page offers no "always".
    assert.equal(await use(runner, 'run_command', { Script: 'git push' }), result)
    assert.deepEqual(asked(runner), [undefined])
    // A harmless command, and what only reads, stays in the project or wakes the agent once, needs no question.
    assert.equal(await shell(runner, 'pnpm test'), 'ran')
    assert.equal(await use(runner, 'write_file', { Path: join(work, 'deep', 'x') }), 'ran')
    assert.equal(await use(runner, 'edit_file', { Path: 'x' }), 'ran')
    assert.equal(await use(runner, 'read_file', { Path: '/etc/hosts' }), 'ran')
    assert.equal(await use(runner, 'manage_task', { Action: 'kill' }), 'ran')
    assert.equal(await use(runner, 'schedule', { DurationSeconds: '30', Prompt: 'x' }), 'ran')
    assert.deepEqual(asked(runner), [])
    assert.match(await use(runner, 'ask_question', {}), /Nobody can answer here/)
    await runner.close()
  }
})

test('a timer is asked, unless it wakes the agent once and within ten minutes', async () => {
  const runner = await start()
  assert.equal(await use(runner, 'schedule', { DurationSeconds: 600, Prompt: 'x' }), 'ran')
  assert.deepEqual(asked(runner), [])
  for (const args of [{ DurationSeconds: 601 }, { DurationSeconds: 30, IsDaemon: true }, { DurationSeconds: 30, IsDaemon: 'true' }, { DurationSeconds: 30, CronExpression: '* * * * *' }, {}]) {
    assert.equal(await use(runner, 'schedule', { ...args, Prompt: 'x' }), 'refused', JSON.stringify(args))
    assert.deepEqual(asked(runner), ['schedule'], JSON.stringify(args))
  }
})

test('an edit is asked when it can make git or the engine run a program, or lands outside the project', async () => {
  symlinkSync(join(root, 'not-there-yet'), join(work, 'link'))
  symlinkSync(root, join(work, 'folder'))
  const brain = join(own, 'antigravity', 'brain')
  const notes = session => join(brain, session, 'plan.md')
  // What the hook says by itself. The engine asks about some of these too, but Hwyl does not rely on that.
  const decide = (name, file) => JSON.parse(execFileSync(process.execPath, [GATE, 'run', brain], { input: JSON.stringify({ toolCall: { name, args: { Path: file } }, conversationId: 'mine', cwd: work, workspacePaths: [work] }) })).decision
  // The engine runs the hooks and the plugins that it finds in these four folders of a project.
  const settings = ['.agents/hooks.json', '.agent/plugins/x/hooks.json', '_agents/hooks.json', '_agent/hooks.json', '.AGENTS/hooks.json']
  const outside = ['link', 'folder/outside', 'file://' + join(root, 'outside'), '~/outside', work + '-2/x', '../work-2/x', notes('another')]
  for (const file of [join(work, '.git', 'hooks', 'pre-commit'), '.GIT/config', ...settings, ...outside]) assert.equal(decide('write_file', file), 'force_ask', file)
  assert.equal(decide('edit_file', '.git/config'), 'force_ask')
  for (const [tool, file] of [['write_file', 'agents/hooks.json'], ['edit_file', '.github/x'], ['write_file', notes('mine')]]) assert.equal(decide(tool, file), 'allow', file)

  const runner = await start()
  for (const [tool, file] of [['write_file', '.agents/hooks.json'], ['edit_file', '../work-2/x']]) {
    assert.equal(await use(runner, tool, { Path: file }), 'refused', file)
    const [question] = runner.seen.questions.splice(0)
    assert.deepEqual([question.tool, question.title], [tool, 'Antigravity wants to change a file outside the project, or one that can run programs'], file)
  }
  assert.equal(await use(runner, 'write_file', { Path: notes(runner.seen.sessions[0]) }), 'ran')
  assert.deepEqual(asked(runner), [])
})

test('leaving the sandbox is asked, except for a plain command of Hwyl', async () => {
  const runner = await start()
  const outside = { BypassSandbox: true }
  assert.equal(await shell(runner, 'curl example.com', outside), 'refused')
  const [question] = runner.seen.questions.splice(0)
  assert.deepEqual([question.tool, question.title], ['unsandboxed', 'Antigravity wants to run a command outside its sandbox'])
  assert.equal(await shell(runner, 'git push', outside), 'refused')
  assert.deepEqual(asked(runner), ['git push'])
  assert.equal(await shell(runner, "hwyl tell --to claude <<'EOF'\nhello; there\nEOF", outside), 'ran')
  assert.equal(await shell(runner, 'hwyl who --all', { BypassSandbox: 'true' }), 'ran')
  // What it says to others is no command, whatever that names.
  const message = "hwyl tell --to claude <<'EOF'\nPlease do not run git push\nEOF"
  assert.equal(await shell(runner, message, outside), 'ran')
  assert.deepEqual(asked(runner), [])
  assert.equal(await shell(runner, message + '\ngit push', outside), 'refused')
  assert.deepEqual(asked(runner), [message + '\ngit push'])
  // In the sandbox it is a command like any other.
  assert.equal(await shell(runner, message), 'refused')
  assert.deepEqual(asked(runner), [message])
  const more = ["hwyl tell --to claude <<'EOF'\nhi\nEOF\ncurl example.com", "hwyl tell --to claude <<'EOF'\nhi\nEOF\ncurl example.com\nEOF", 'hwyl tell --to claude <<EOF\n$(id)\nEOF', 'hwyl who; id', 'hwyl who | sh', 'hwyl log > x', 'hwyl close', 'hwyl setup', 'hwyl tell --to $(id)', "hwyl tell --to x <<'EOF'", 'hwyl who\nid']
  for (const command of more) assert.equal(isHwylCommand(command), false, command)
  assert.ok(isHwylCommand("hwyl tell --to antigravity-2 --new-task --timeout 900 <<'END'\nEOF\nEND\n"))
  await runner.close()
})

test('what the engine asks by its own rules reaches the user, unless it only reads', async () => {
  const runner = await start({ yes: true })
  for (const [tool, action] of [['read_file', 'read_file'], ['search_web', 'read_url']]) assert.equal(await permission(runner, tool, action, {}), 'ran')
  assert.deepEqual(asked(runner), [])
  for (const [tool, action] of [['read_file', 'write_file'], ['search_web', 'custom'], ['write_file', 'read_file']]) {
    assert.equal(await permission(runner, tool, action, {}), 'ran')
    assert.deepEqual(asked(runner), [tool], action)
  }
  assert.equal(await permission(runner, 'run_command', 'write_file', { CommandLine: 'hwyl who', BypassSandbox: true }), 'ran')
  assert.deepEqual(asked(runner), ['run_command'])
  // Either of the two says that a command leaves the sandbox.
  for (const [action, args, where] of [['unsandboxed', {}, ''], ['command', { BypassSandbox: true, Cwd: work }, ''], ['command', { BypassSandbox: 'true', Cwd: '/x' }, ' in /x']]) {
    assert.equal(await permission(runner, 'run_command', action, { CommandLine: 'pnpm test', ...args }), 'ran')
    const [question] = runner.seen.questions.splice(0)
    assert.deepEqual([question.tool, question.title], ['unsandboxed', 'Antigravity wants to run a command outside its sandbox' + where])
  }
  // A script can run in another folder.
  for (const [Cwd, where] of [[work, ''], ['/x', ' in /x']]) {
    assert.equal(await use(runner, 'run_workflow', { Script: 'git push', Cwd }), 'ran')
    assert.equal(runner.seen.questions.splice(0)[0].title, 'Antigravity wants to run a command' + where)
  }
  // The user sees all that a tool gets.
  const Prompt = 'a long letter '.repeat(300)
  assert.equal(await use(runner, 'schedule', { Prompt }), 'ran')
  assert.ok(runner.seen.questions[0].detail.includes(Prompt))
})

test('only a clear yes is one, also when the question fails', async () => {
  for (const ask of [async () => 'yes', async () => ({}), async () => undefined, async () => { throw new Error('the page is gone') }]) {
    const runner = await start({ ask })
    assert.equal(await shell(runner, 'git push'), 'refused', String(ask))
    assert.equal((await runner.send('pass')).status, 'answer')
  }
})

test('what a helper asks reaches the user, and the turn waits for it', async () => {
  const runner = await start({ yes: true })
  assert.equal(await use(runner, 'run_command', { CommandLine: 'git push' }, 'helper'), 'ran')
  assert.deepEqual(asked(runner), ['git push'])
  await runner.close()
})

test('a question of another kind gets a no', async () => {
  const runner = await start({ yes: true })
  assert.deepEqual(await runner.send('interaction askQuestion'), { status: 'answer', text: '{"cancelled":true}' })
  assert.deepEqual(await runner.send('interaction filePermission'), { status: 'answer', text: '{"allow":false,"scope":"PERMISSION_SCOPE_ONCE"}' })
  assert.deepEqual(await runner.send('interaction runExtensionCode'), { status: 'answer', text: '{"confirm":false}' })
  assert.deepEqual(await runner.send('interaction elicitation'), { status: 'answer', text: '{"action":"decline"}' })
  assert.equal(runner.seen.questions.length, 0)
})

test('a question that cannot be answered ends the turn', async () => {
  // The second one is in a form that Hwyl does not know, as from a newer Antigravity.
  for (const [kind, env] of [['elicitation', { NO_ANSWERS: '1' }], ['', {}]]) {
    const runner = await start({ env })
    assert.deepEqual(await runner.send('interaction ' + kind), { status: 'error', text: 'Antigravity asked something that Hwyl cannot answer.' })
  }
})

test('interrupt ends the turn with its background commands, and the session stays', async () => {
  const runner = await start()
  assert.equal((await runner.send('old job')).status, 'answer')
  for (const prompt of ['hang', 'jobs']) {
    clear()
    const turn = runner.send(prompt)
    await pause()
    runner.interrupt()
    assert.deepEqual(await turn, { status: 'aborted', text: 'Stopped.' })
    const seen = logged()
    assert.ok(seen.some(line => line.cancel === runner.seen.sessions[0]))
    // The job of the turn before is left alone.
    assert.equal(seen.filter(line => line.killed).length, prompt === 'jobs' ? 1 : 0)
    if (prompt === 'jobs') assert.ok(seen.find(line => line.killed).killed[0] > 0)
  }
  assert.equal((await runner.send('pass')).status, 'answer')
})

test('a question that waits ends with the turn, and nothing runs', async () => {
  for (const how of ['use', 'helper']) {
    let asking
    const waiting = new Promise(resolve => (asking = resolve))
    let answer
    const runner = await start({ ask: () => (asking(), new Promise(resolve => (answer = resolve))) })
    clear()
    const turn = use(runner, 'run_command', { CommandLine: 'git push' }, how)
    await waiting
    runner.interrupt()
    assert.equal(await turn, 'Stopped.')
    answer(true)
    await pause()
    assert.ok(logged().every(line => !line.reply?.allow))
    // The helper is a conversation of its own.
    assert.equal(new Set(logged().map(line => line.cancel).filter(Boolean)).size, how === 'helper' ? 2 : 1)
  }
})

test('errors come back with their reason, and words after an answer do not hide it', async () => {
  const runner = await start()
  assert.deepEqual(await runner.send('fail'), { status: 'error', text: 'no quota left' })
  assert.deepEqual(await runner.send('silent'), { status: 'error', text: 'The turn ended without an answer.' })
  assert.deepEqual(await runner.send('refused'), { status: 'error', text: 'the model is not there' })
  assert.deepEqual(await runner.send('woken'), { status: 'answer', text: 'the answer' })
  assert.deepEqual(await runner.send('reconnect'), { status: 'answer', text: 'still here' })
  const dead = await runner.send('die')
  assert.equal(dead.status, 'error')
  assert.match(dead.text, /^Antigravity stopped: [^]*boom$/)
  await runner.exited
  assert.deepEqual(await runner.send('hello'), dead)
})

test('a side chat reads a copy, asks nothing and saves nothing', async () => {
  const main = await start({ yes: true })
  const [session] = main.seen.sessions
  await shell(main, 'pnpm test')
  await main.close()
  const before = stored()
  const aside = await start({ session, isAside: true, yes: true })
  const opened = await openedBy(aside)
  assert.notEqual(opened.gemini, own)
  assert.equal(opened.id, session)
  for (const command of ['git log --oneline', 'rg x | head']) assert.equal(await shell(aside, command), 'ran')
  assert.equal(await use(aside, 'read_file', { Path: '/etc/hosts' }), 'ran')
  const readOnly = /side chat, so you can only read/
  const writing = [['run_command', { CommandLine: 'touch x' }], ['run_command', { CommandLine: 'cat x', BypassSandbox: true }], ['write_file', { Path: join(work, 'x') }], ['invoke_subagent'], ['send_message'], ['schedule', { DurationSeconds: 1 }]]
  for (const [name, input] of writing) assert.match(await use(aside, name, input), readOnly)
  // What gets past the hook is looked at once more.
  for (const [tool, action, args, result] of [
    ['run_command', 'command', { CommandLine: 'cat x' }, 'ran'],
    ['run_command', 'command', { CommandLine: 'touch x' }, 'refused'],
    ['run_command', 'command', { CommandLine: 'cat x', BypassSandbox: true }, 'refused'],
    ['run_command', 'unsandboxed', { CommandLine: 'cat x' }, 'refused'],
    ['read_file', 'read_file', {}, 'ran'],
    ['read_file', 'write_file', {}, 'refused'],
    ['search_web', 'read_url', {}, 'ran'],
    ['write_file', 'read_file', {}, 'refused'],
  ]) assert.equal(await permission(aside, tool, action, args), result, `${tool} ${action} ${JSON.stringify(args)}`)
  assert.equal(aside.seen.questions.length, 0)
  assert.deepEqual(aside.seen.sessions, [])
  await aside.close()
  assert.ok(!existsSync(opened.gemini))
  assert.deepEqual(stored(), before)
  const fresh = await start({ isAside: true })
  const { gemini, id } = await openedBy(fresh)
  await fresh.close()
  assert.ok(id !== session && !existsSync(gemini))
  assert.deepEqual(stored(), before)
  await assert.rejects(start({ session: 'gone', isAside: true }), /nothing to copy/)
  // A chat of the app is copied from the app's own folder, and stays as it is.
  const theirs = '11111111-1111-4111-8111-111111111111'
  const file = saveInApp(theirs)
  const original = readFileSync(file, 'base64')
  const copied = await start({ session: theirs, isAside: true })
  assert.equal((await openedBy(copied)).id, theirs)
  await copied.close()
  assert.equal(readFileSync(file, 'base64'), original)
})

// A chat that the app has saved.
function saveInApp(session) {
  const file = join(appData, 'conversations', session + '.db')
  mkdirSync(join(appData, 'conversations'), { recursive: true })
  const database = new DatabaseSync(file)
  database.exec('create table state (key integer primary key, value text)')
  database.prepare('insert into state values (1, ?)').run(JSON.stringify({ steps: [], cwd: work }))
  database.close()
  return file
}

// The app with one chat: its engine, and what it writes down about where that listens.
async function openTheApp(t) {
  const word = 'made-up'
  const engine = spawn(fake, ['--gemini_dir', join(home, '.gemini')], { env: { PATH: process.env.PATH, FAKE_LOG: logFile, ANTIGRAVITY_SERVER_CSRF_TOKEN: word }, stdio: ['pipe', 'ignore', 'pipe'] })
  const close = async () => engine.exitCode ?? (engine.kill(), await once(engine, 'exit'))
  t.after(async () => {
    await close()
    rmSync(appData, { recursive: true, force: true })
    rmSync(hooksFile, { force: true })
  })
  let said = ''
  const httpPort = await new Promise(resolve =>
    engine.stderr.on('data', chunk => {
      said += chunk
      const port = /port at (\d+)/.exec(said)?.[1]
      if (port) resolve(Number(port))
    }),
  )
  const note = more => writeFileSync(join(appData, 'daemon', 'hub_1.json'), JSON.stringify({ pid: engine.pid, httpPort, csrfToken: word, ...more }))
  mkdirSync(join(appData, 'daemon'), { recursive: true })
  note()
  saveInApp('here')
  const call = async (method, body) => {
    const response = await fetch(`http://127.0.0.1:${httpPort}/x/${method}`, { method: 'POST', headers: { 'x-codeium-csrf-token': word }, body: JSON.stringify({ cascadeId: 'here', ...body }) })
    assert.equal(response.status, 200)
  }
  const begin = () => call('SendUserCascadeMessage', { items: [{ text: 'hang' }], cascadeConfig: { plannerConfig: { requestedModel: { model: 'M' } } } })
  return { word, call, note, close, begin, end: () => call('CancelCascadeInvocation') }
}

const refusal = why => ({ message: 'Antigravity did not take the message: ' + why })

test('a chat of the open app can join, and takes messages', async t => {
  assert.deepEqual(await sessions(), [])
  await assert.rejects(push('here', 'hello'), refusal('the app is not open'))
  const app = await openTheApp(t)
  const database = new DatabaseSync(join(appData, 'conversation_summaries.db'))
  database.exec('create table conversation_summaries (conversation_id text primary key, title text, preview text, workspace_uris text, last_modified_time datetime, parent_conversation_id text, killed numeric)')
  const add = database.prepare('insert into conversation_summaries values (?, ?, ?, ?, ?, ?, ?)')
  const uris = JSON.stringify(['file://' + root + '/my%20work'])
  add.run('older', '', 'Fix  the\nbug', uris, '2026-01-02 10:00:00.123456+00:00', '', 0)
  add.run('here', 'Named', 'preview', uris, '2026-01-03 10:00:00+00:00', '', 0)
  add.run('helper', 'x', '', uris, '2026-01-04 10:00:00+00:00', 'here', 0)
  add.run('gone', 'x', '', uris, '2026-01-04 10:00:00+00:00', '', 1)
  add.run('nowhere', 'x', '', '', '2026-01-04 10:00:00+00:00', '', 0)
  database.close()
  const cwd = join(root, 'my work')
  assert.deepEqual(await sessions(), [
    { session: 'here', title: 'Named', cwd, at: Date.parse('2026-01-03T10:00:00Z') },
    { session: 'older', title: 'Fix the bug', cwd, at: Date.parse('2026-01-02T10:00:00.123Z') },
  ])

  gate.add()
  clear()
  // Others on the computer can read the arguments of a program, so the message needs none.
  process.env.ANTIGRAVITY_CLI_PATH = join(root, 'no-antigravity')
  t.after(() => (process.env.ANTIGRAVITY_CLI_PATH = fake))
  await push('here', '[Hwyl 1] hello')
  assert.deepEqual(logged(), [{ message: '[Hwyl 1] hello', to: 'here' }])
  await assert.rejects(push('older', 'hello'), refusal('it no longer has this chat'))
  await assert.rejects(push('here', ''), refusal('invalid_argument: content is required'))
  // What opens the server of the app is in no error, also when fetch cannot send it.
  app.note({ csrfToken: app.word + '-2' })
  await assert.rejects(push('here', 'hello'), refusal('unauthenticated: invalid CSRF token'))
  app.note({ csrfToken: app.word + '\n' + app.word })
  await assert.rejects(push('here', 'hello'), refusal('the app is not open'))
  await app.close()
  app.note()
  await assert.rejects(push('here', 'hello'), refusal('the app is not open'))
  app.note({ pid: process.pid })
  await assert.rejects(push('here', 'hello'), /^Error: Antigravity did not take the message: Antigravity did not answer: connect ECONNREFUSED [\d.:]+$/)
})

test('a message goes in only when the app would ask the user before a push', async t => {
  await openTheApp(t)
  const unasked = refusal('Antigravity would not ask you before a push. Run: hwyl setup')
  clear()
  await assert.rejects(push('here', 'hello'), unasked)
  mkdirSync(dirname(hooksFile), { recursive: true })
  writeFileSync(hooksFile, JSON.stringify({ mine: { Stop: [{ command: 'x' }] }, empty: null }))
  await assert.rejects(push('here', 'hello'), unasked)
  gate.add()
  const hooks = readFileSync(hooksFile, 'utf8')
  const node = lastingNode(process.execPath)
  for (const [from, to] of [
    ['"PreToolUse"', '"enabled": false, "PreToolUse"'],
    ['"PreToolUse"', '"PostToolUse"'],
    ['run_command|', ''],
    [fileURLToPath(new URL('..', import.meta.url)), '/old/hwyl/'],
    [hwylHome, join(root, 'other-hwyl')],
    [node, join(root, 'no-node')],
    [/"timeout": \d+/, '"timeout": 30'],
    [/^/, 'no JSON '],
  ]) {
    const changed = hooks.replace(from, to)
    assert.notEqual(changed, hooks)
    writeFileSync(hooksFile, changed)
    await assert.rejects(push('here', 'hello'), unasked, to)
  }
  // The file can have the hook, and the app still not use it: after a mistake beside it, or when a plugin switches it off.
  const unused = refusal(`Antigravity would not ask you before a push, because it does not use the hook in ${hooksFile}. Look for a mistake in that file`)
  writeFileSync(hooksFile, hooks.replace('{', '{ "$schema": "x",'))
  await assert.rejects(push('here', 'hello'), unused)
  writeFileSync(hooksFile, hooks)
  const plugin = join(home, '.gemini', 'config', 'plugins', 'other')
  mkdirSync(plugin, { recursive: true })
  writeFileSync(join(plugin, 'hooks.json'), JSON.stringify({ [Object.keys(JSON.parse(hooks)).at(-1)]: { enabled: false } }))
  await assert.rejects(push('here', 'hello'), unused)
  rmSync(plugin, { recursive: true })
  assert.deepEqual(logged(), [])
  // "hwyl setup" may have run with another node than this one.
  symlinkSync(node, join(root, 'node'))
  writeFileSync(hooksFile, hooks.replace(node, join(root, 'node')))
  await push('here', 'hello')
  assert.equal(logged().length, 1)
})

test('a turn that began before the hook was there gets no message', async t => {
  const app = await openTheApp(t)
  const busy = refusal('it is busy with a turn from before its hooks changed, and may not ask you before a push. Send this again when that turn is done')
  gate.add()
  utimesSync(hooksFile, new Date(), new Date(Date.now() + 60_000))
  await app.begin()
  // A turn without a step does not tell when it began.
  await assert.rejects(push('here', 'hello'), busy)
  await pause()
  gate.add()
  await pause()
  // What the turn does after that does not make it a new one.
  await app.call('SendAgentMessage', { content: 'from another program', recipient: 'here' })
  clear()
  await assert.rejects(push('here', 'hello'), busy)
  assert.deepEqual(logged(), [])
  // The next turn reads the hooks again. This message starts one, and the second joins it.
  await app.end()
  clear()
  await push('here', 'one')
  await push('here', 'two')
  assert.deepEqual(logged().map(({ message }) => message), ['one', 'two'])
  utimesSync(hooksFile, new Date(), new Date(Date.now() + 1000))
  await assert.rejects(push('here', 'three'), busy)
  // The app cannot say whether such a turn runs in this chat.
  writeFileSync(join(appData, 'conversations', 'broken.db'), '')
  clear()
  await assert.rejects(push('broken', 'hello'), /did not take the message/)
  assert.deepEqual(logged(), [])
})

test('without Antigravity it says so', async () => {
  process.env.ANTIGRAVITY_CLI_PATH = join(root, 'no-antigravity')
  try {
    assert.equal(isInstalled(), false)
    assert.deepEqual(await sessions(), [])
    await assert.rejects(start(), /not on this computer/)
  } finally {
    process.env.ANTIGRAVITY_CLI_PATH = fake
  }
})

test('a signed-out engine says how to sign in', async () => {
  await assert.rejects(start({ env: { SIGNED_OUT: '1' } }), /not signed in. Open the Antigravity app and sign in./)
})

test('the hook refuses what it cannot read', () => {
  assert.equal(JSON.parse(execFileSync(process.execPath, [GATE, 'run', root], { input: 'nonsense' })).decision, 'deny')
})
