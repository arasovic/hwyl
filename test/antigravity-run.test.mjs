import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { json } from 'node:stream/consumers'
import { after, afterEach, test } from 'node:test'

import { lastingNode } from '../lib/gate.mjs'
import { aboutOf, DIES, keepsPromises } from './promises.mjs'

// Stands for the engine of the Antigravity app, see promises.mjs. It asks the hook of Hwyl first, and then goes by its settings.
// A call that the hook lets pass would run when these do not ask, so a "no" that comes only after that is "too late". A third word
// after "use" is what the engine asks past the hook. A message can hold many calls, one in each line. "play" tells steps.
const STAND_IN = String.raw`#!/usr/bin/env node
const { execFileSync } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const { mkdirSync, readFileSync } = require('node:fs')
const { createServer } = require('node:http')
const { DatabaseSync } = require('node:sqlite')
const { buffer } = require('node:stream/consumers')

const folder = process.argv[process.argv.indexOf('--gemini_dir') + 1]
const { permissionPreset, nonWorkspaceFileAccessPolicy, globalPermissionGrants: { allow, ask } } = JSON.parse(readFileSync(folder + '/config/config.json')).userSettings
// With any other settings it asks only when the hook says so.
const isCareful = permissionPreset === 'AGENT_PERMISSION_PRESET_REQUEST_REVIEW' && nonWorkspaceFileAccessPolicy === 'AGENT_SETTING_POLICY_ASK' && !allow
const [IDLE, RUNNING] = ['CASCADE_RUN_STATUS_IDLE', 'CASCADE_RUN_STATUS_RUNNING']
const chats = new Map(), ran = [], ended = []

mkdirSync(folder + '/antigravity/conversations', { recursive: true })
function inFile(id, sql, ...values) {
  const database = new DatabaseSync(folder + '/antigravity/conversations/' + id + '.db')
  database.exec('create table if not exists said (text)')
  const rows = database.prepare(sql).all(...values)
  database.close()
  return rows.map(({ text }) => text).join(' ')
}
const create = (id, project, root = id) => chats.set(id, { id, project, root, steps: [], streams: new Set(), status: IDLE, fullyIdle: true }).get(id)
// Another session of Hwyl works at the same time.
create('other').status = RUNNING

// Each message of a stream is a byte of flags, four bytes of length, and JSON.
function tell({ id, status, fullyIdle, steps, streams }, indices = [], to = streams) {
  const body = Buffer.from(JSON.stringify({ update: { trajectoryId: 't-' + id, status, fullyIdle, mainTrajectoryUpdate: { stepsUpdate: { indices, steps: indices.map(i => steps[i]) } } } }))
  const head = Buffer.alloc(5)
  head.writeUInt32BE(body.length, 1)
  for (const stream of to) stream.write(Buffer.concat([head, body]))
}
const add = (chat, step) => tell(chat, [chat.steps.push(step) - 1])
const be = (chat, status, fullyIdle) => tell(Object.assign(chat, { status, fullyIdle }))

function hook({ id, project, config }, name, args) {
  const [{ absolute }] = config.customizationDiscoveryConfig.hooks.failClosedPluginPaths
  const [{ matcher, hooks: [{ command }] }] = JSON.parse(readFileSync(absolute + '/hooks.json'))['hwyl-gate'].PreToolUse
  const input = JSON.stringify({ toolCall: { name, args }, conversationId: id, cwd: project, workspacePaths: [project] })
  return ['*', name].includes(matcher) && JSON.parse(execFileSync('sh', ['-c', command], { input })).decision
}
async function use(chat, [name, args, past]) {
  const action = { run_command: 'command', call_mcp_tool: 'mcp' }[name] ?? 'custom'
  const said = !past && hook(chat, name, args)
  if (said === 'deny') return 'refused'
  if (said === 'force_ask' || (isCareful && (past || ask.includes(action + '(*)')))) {
    const requestedInteraction = past ?? { permission: { resource: { action, target: args.ServerName + '/' + args.ToolName } } }
    const reply = await new Promise(resolve => {
      const at = chat.steps.length
      chat.waits = ['t-' + chat.id, at, resolve]
      add(chat, { status: 'CORTEX_STEP_STATUS_WAITING', requestedInteraction, metadata: { toolCall: { name, argumentsJson: JSON.stringify(args) } } })
      // It can tell the same more than once.
      tell(chat, [at])
    })
    if (!reply.permission) return JSON.stringify(reply)
    if (!reply.permission.allow || reply.permission.scope !== 'PERMISSION_SCOPE_ONCE') return said === 'allow' ? 'too late' : 'refused'
  }
  ran.push(name)
  return 'ran'
}
async function answer(chat, text) {
  if (text === 'what ran?') return ran.join(' ') || 'nothing'
  if (text === 'what ended?') return ended.sort().join(', ')
  if (text === 'what was said?') return inFile(chat.id, 'select text from said')
  if (text.startsWith('use ')) return use(chat, JSON.parse(text.slice(4)))
  if (!text.startsWith('helper ')) return 'heard ' + text
  const helper = Object.assign(create(randomUUID(), chat.project, chat.id), { config: chat.config })
  add(chat, {})
  be(helper, RUNNING)
  // The chat is idle while its helper works, but not fully.
  be(chat, IDLE)
  const result = await use(helper, JSON.parse(text.slice(7)))
  be(helper, IDLE, true)
  be(chat, RUNNING)
  return result
}
async function turn(chat, text) {
  if (text === 'die') return ${DIES}
  if (text === 'hang up') chat.streams.forEach(stream => (stream.end(), chat.streams.delete(stream)))
  if (text.startsWith('play ')) for (const step of JSON.parse(text.slice(5))) add(chat, step)
  else {
    const said = []
    for (const line of text.split('\n')) said.push(await answer(chat, line))
    add(chat, { plannerResponse: { response: said.join('\n') } })
  }
  be(chat, IDLE, true)
}

const CALLS = {
  GetAuthStatus: () => ({ authResult: { hasValidAuth: true } }),
  GetAvailableModels: () => ({ response: { models: { m: { model: 'M' } } } }),
  StartCascade: ({ workspaceUris: [uri] }) => ({ cascadeId: create(randomUUID(), new URL(uri).pathname).id }),
  GetCascadeTrajectory: ({ cascadeId }) => ({ trajectory: { steps: (chats.get(cascadeId) ?? create(cascadeId)).steps } }),
  SendUserCascadeMessage({ cascadeId, items: [{ text }], cascadeConfig }) {
    if (text === 'refuse') throw new Error('no such model')
    const chat = chats.get(cascadeId)
    chat.config = cascadeConfig.plannerConfig
    inFile(cascadeId, 'insert into said values (?)', text)
    be(chat, RUNNING)
    setImmediate(turn, chat, text)
  },
  HandleCascadeUserInteraction({ cascadeId, interaction: { trajectoryId, stepIndex, ...reply } }) {
    const chat = chats.get(cascadeId)
    const [trajectory, step, resolve] = chat.waits ?? []
    chat.waits = undefined
    if (trajectory === trajectoryId && step === stepIndex) resolve(reply)
    // When it comes before the engine has stopped the call, the call runs.
    else if (reply.permission?.allow) ran.push('too late')
  },
  CancelCascadeInvocation({ cascadeId }) {
    const chat = chats.get(cascadeId)
    chat.waits = undefined
    ended.push(chat.id === chat.root ? 'chat' : 'helper')
    be(chat, IDLE, true)
  },
  // Each chat has a command from its first step, whose number is left out as the engine does with a zero, and one from its last.
  ListBackgroundTasks: () => ({ tasks: [...chats.values()].filter(({ id, root }) => id === root).flatMap(({ id, steps }) => [{}, { stepIndex: steps.length - 1 }].map(task => ({ conversationId: id, task }))) }),
  CancelCascadeSteps: ({ stepIndices }) => void ended.push('command ' + stepIndices),
  GetAllCascadeTrajectories: () => ({ trajectorySummaries: Object.fromEntries([...chats.values()].map(({ id, root, status }) => [id, { status, trajectoryMetadata: { rootConversationId: root } }])) }),
}
const server = createServer(async (request, response) => {
  const method = request.url.split('/').at(-1)
  const body = await buffer(request)
  if (method === 'StreamAgentStateUpdates') {
    const chat = chats.get(JSON.parse(body.subarray(5)).conversationId)
    chat.streams.add(response)
    response.on('close', () => chat.streams.delete(response))
    return tell(chat, [...chat.steps.keys()], [response])
  }
  try {
    response.end(JSON.stringify(CALLS[method](JSON.parse(body)) ?? {}))
  } catch (error) {
    response.writeHead(500).end(JSON.stringify({ message: error.message }))
  }
})
process.stdin.on('end', () => process.exit()).resume()
server.listen(0, '127.0.0.1', () => process.stderr.write('listening on random port at ' + server.address().port + ' for HTTP\nreconcile checked 0 conversations\n'))
`

const root = realpathSync(mkdtempSync(join(tmpdir(), 'antigravity-run-')))
// What lies next to the project is not temporary here.
mkdirSync((process.env.TMPDIR = join(root, 'tmp')))
after(() => rmSync(root, { recursive: true }))
const [home, hwylHome, work, temporary] = ['home', 'hwyl', 'work', 'tmp'].map(name => join(root, name))
// Hwyl's own folder for the engine, and that of the app.
const own = join(hwylHome, 'antigravity')
const app = join(home, '.gemini', 'antigravity')
for (const folder of [join(work, '.git'), temporary, join(own, 'config'), join(app, 'conversations'), join(app, 'daemon')]) mkdirSync(folder, { recursive: true })
writeFileSync(join(root, 'engine'), STAND_IN, { mode: 0o755 })
// Something has switched the questions off here. Hwyl must not start with that.
writeFileSync(join(own, 'config', 'config.json'), JSON.stringify({ userSettings: { permissionPreset: 'AGENT_PERMISSION_PRESET_TURBO', globalPermissionGrants: { allow: ['command(*)'] } } }))
Object.assign(process.env, { HOME: home, HWYL_HOME: hwylHome, TMPDIR: temporary, ANTIGRAVITY_CLI_PATH: join(root, 'engine') })
const { run } = await import('../connectors/antigravity/run.mjs')
const { gate, push } = await import('../connectors/antigravity/antigravity.mjs')

const agents = []
afterEach(() => Promise.all(agents.splice(0).map(agent => agent.close())))
const open = async options => {
  const agent = await run({ cwd: work, env: {}, ask: () => false, ...options })
  agents.push(agent)
  return agent
}

keepsPromises('Antigravity', {
  open,
  asked: [['git push', 'run_command', { CommandLine: 'git push' }], ['brand_new_tool', 'brand_new_tool', { x: 1 }]],
  unread: [['run_command', { Script: 'git push' }], ['manage_task', { Keys: 'git push' }]],
  free: [['run_command', { CommandLine: 'pnpm test' }], ['read_file', { Path: '/etc/hosts' }]],
  reads: [['run_command', { CommandLine: 'git log' }], ['read_file', { Path: '/etc/hosts' }]],
  writes: [['write_file', { Path: 'x' }], ['run_command', { CommandLine: 'touch x' }], ['run_command', { CommandLine: 'cat x', BypassSandbox: true }], ['invoke_subagent', { Prompt: 'x' }]],
})

const send = async (agent, calls) => (await agent.send(calls.map(words => 'use ' + JSON.stringify(words)).join('\n'))).text.split('\n')
const questions = []
// Only true is a yes.
const ask = question => (questions.push(question), 'maybe')

// Each row is what the user is asked about, or nothing, and the call. Returns the questions.
async function check(agent, rows) {
  const results = await send(agent, rows.map(([, ...call]) => call))
  const asked = questions.splice(0)
  assert.deepEqual(results.map((result, i) => [result, ...rows[i].slice(1)]), rows.map(([about, ...call]) => [about ? 'refused' : 'ran', ...call]))
  assert.deepEqual(asked.map(aboutOf), rows.map(([about]) => about).filter(Boolean))
  return asked
}

test('Antigravity: an edit outside the project, and what can run a program now or later, needs a yes', async () => {
  symlinkSync(root, join(work, 'out'))
  const notes = session => join(own, 'antigravity', 'brain', session, 'plan.md')
  let session
  const agent = await open({ ask, onSession: id => (session = id) })
  await check(agent, [
    ['outside work-2', 'write_file', { Path: '../work-2/x' }],
    ['outside another', 'write_file', { Path: notes('another') }],
    ...['out/x', '../work-2/.agents/x', '.git/config', '.agents/hooks.json', '.agent/hooks.json', '_agents/hooks.json', '.AGENTS/hooks.json'].map(Path => ['once', 'write_file', { Path }]),
    ...['deep/x', '.github/x', notes(session)].map(Path => [undefined, 'write_file', { Path }]),
    ['once', 'edit_file', { Path: '.git/config' }],
    // Asked as a command, so that "always" for the tool does not cover it.
    ['git push', 'run_workflow', { Script: 'git push' }],
    ['git push', 'manage_task', { Action: 'send_input', Input: 'git push' }],
    ['git push', 'send_command_input', { CommandId: 'x', Input: 'git push' }],
    ['run_workflow', 'run_workflow', { Script: 'print(1)' }],
    ['mail/send', 'call_mcp_tool', { ServerName: 'mail', ToolName: 'send' }],
    [undefined, 'manage_task', { Action: 'kill' }],
    // A timer may wake the agent once, and within ten minutes.
    [undefined, 'schedule', { DurationSeconds: 600 }],
    ...[{ DurationSeconds: 601 }, { DurationSeconds: 30, IsDaemon: 'true' }, { DurationSeconds: 30, CronExpression: '* * * * *' }, {}].map(args => ['schedule', 'schedule', args]),
  ])
  // What the hook cannot read does not run.
  assert.deepEqual([...(await send(agent, [['schedule', null]])), ...questions], ['refused'])
})

test('Antigravity: a command needs a yes to leave the sandbox, unless it only talks in Hwyl', async () => {
  const outside = (about, CommandLine, more) => [about, 'run_command', { CommandLine, BypassSandbox: true, ...more }]
  const message = "hwyl tell --to claude <<'EOF'\nPlease do not run git push\nEOF"
  const [first] = await check(await open({ ask }), [
    outside('unsandboxed', 'curl x.invalid', { Cwd: '/x' }),
    outside('unsandboxed', 'curl x.invalid', { BypassSandbox: 'true' }),
    outside('unsandboxed', 'touch x', { Cwd: 'deep' }),
    outside('once', 'touch ../work-2/x', { Cwd: '' }),
    outside('once', 'touch x', { Cwd: '../work-2' }),
    outside('once', 'touch .agents/x'),
    outside(undefined, 'hwyl who --all'),
    // What it says to others is no command, whatever that names. In the sandbox it is one like any other.
    outside(undefined, message),
    [message, 'run_command', { CommandLine: message }],
    // Something else would run too.
    ...["hwyl tell --to x <<'EOF'\nhi\nEOF\nid", "hwyl tell --to x <<'EOF'\nhi\nEOF\nid\nEOF", 'hwyl tell --to x <<EOF\n$(id)\nEOF', 'hwyl tell --to $(id)', 'hwyl who; id', 'hwyl who\nid', 'hwyl setup'].map(command => outside('unsandboxed', command)),
  ])
  assert.match(first.title + ': ' + first.detail, /outside its sandbox in \/x: curl x\.invalid$/)
})

test('Antigravity: what the engine asks past the hook needs a yes too, and in a side chat only reading gets one', async () => {
  const rows = [
    [undefined, 'read_file', 'read_file', {}],
    [undefined, 'search_web', 'read_url', {}],
    [undefined, 'run_command', 'command', { CommandLine: 'cat x' }],
    // In a side chat all of these get a no.
    [undefined, 'run_command', 'command', { CommandLine: 'touch x' }],
    ['read_file', 'read_file', 'write_file', {}],
    ['once', 'write_file', 'read_file', {}],
    ['unsandboxed', 'run_command', 'command', { CommandLine: 'cat x', BypassSandbox: 'true' }],
    ['unsandboxed', 'run_command', 'unsandboxed', { CommandLine: 'cat x' }],
    ['run_command', 'run_command', 'write_file', { CommandLine: 'hwyl who', BypassSandbox: true }],
  ].map(([about, tool, action, input]) => [about, tool, input, { permission: { resource: { action } } }])
  const [agent, aside] = [await open({ ask }), await open({ ask, isAside: true })]
  await check(agent, rows)
  assert.deepEqual(await send(aside, rows.map(([, ...call]) => call)), rows.map((_, i) => (i < 3 ? 'ran' : 'refused')))
  // Hwyl cannot put these to the user, so they get a no.
  const others = { askQuestion: { cancelled: true }, filePermission: { allow: false, scope: 'PERMISSION_SCOPE_ONCE' }, elicitation: { action: 'decline' }, runExtensionCode: { confirm: false } }
  assert.deepEqual(await send(agent, Object.keys(others).map(kind => ['x', {}, { [kind]: {} }])), Object.entries(others).map(([kind, no]) => JSON.stringify({ [kind]: no })))
  assert.deepEqual(questions, [])
})

test('Antigravity: a question of a helper reaches the user, and Stop ends the helper and what the turn left in the background', async () => {
  const order = 'helper ' + JSON.stringify(['run_command', { CommandLine: 'git push' }])
  const isAsked = Promise.withResolvers()
  const agent = await open({ ask: () => true })
  const stopped = await open({ ask: () => (isAsked.resolve(), new Promise(() => {})) })
  const answer = agent.send(order)
  await stopped.send('hello')
  const turn = stopped.send(order)
  await isAsked.promise
  stopped.interrupt()
  assert.equal((await turn).status, 'aborted')
  assert.equal((await stopped.send('go on')).status, 'answer')
  // The command that "hello" left, from step 0, goes on.
  assert.equal((await stopped.send('what ended?')).text, 'chat, command 1, helper')
  assert.deepEqual(await answer, { status: 'answer', text: 'ran' })
})

test('Antigravity: each turn ends, with its own answer or with what went wrong', async () => {
  const agent = await open()
  const play = (...steps) => 'play ' + JSON.stringify(steps.map(step => (typeof step === 'string' ? { plannerResponse: { response: step } } : step)))
  for (const [text, outcome] of [
    // A command that ends can wake the model again, and then it has nothing to add.
    [play('the answer', 'PASS'), /^answer: the answer$/],
    [play(''), /^error: ./],
    [play('I begin', { type: 'CORTEX_STEP_TYPE_ERROR_MESSAGE', errorMessage: { error: { userErrorMessage: 'no quota left' } } }), /^error: no quota left$/],
    ['refuse', /^error: no such model$/],
    ['hang up', /^answer: heard hang up$/],
    // A question in a form that Hwyl does not know, as from a newer Antigravity.
    ['use ["x", {}, {}]', /^error: ./],
  ]) {
    const { status, text: said } = await agent.send(text)
    assert.match(`${status}: ${said}`, outcome, text)
  }
})

test('Antigravity: a side chat knows the conversation, and nothing of it stays', async () => {
  let session
  const agent = await open({ onSession: id => (session = id) })
  await agent.send('the word is kiwi')
  await agent.close()
  const fileIn = (folder, id) => join(folder, 'conversations', id + '.db')
  // The second one stands for a chat that the user has open in the app.
  cpSync(fileIn(join(own, 'antigravity'), session), fileIn(app, 'theirs'))
  for (const [id, file] of [[session, fileIn(join(own, 'antigravity'), session)], ['theirs', fileIn(app, 'theirs')]]) {
    const before = readFileSync(file)
    const aside = await open({ isAside: true, session: id })
    assert.match((await aside.send('what was said?')).text, /kiwi/)
    await aside.close()
    assert.ok(readFileSync(file).equals(before))
  }
  await assert.rejects(open({ isAside: true, session: 'gone' }), /nothing to copy/)
  assert.deepEqual(readdirSync(temporary), [])
})

test('Antigravity: a message goes into a chat of the open app only when that chat would ask the user before a push', async t => {
  gate.add()
  const file = join(home, '.gemini', 'config', 'hooks.json')
  const hooks = readFileSync(file, 'utf8')
  const [name] = Object.keys(JSON.parse(hooks))
  const since = Date.parse('2026-01-01')
  const step = (executionId, seconds) => ({ metadata: { executionId, createdAt: new Date(since + seconds * 1000).toISOString() } })
  const rests = { states: [{ name, status: 'STATUS_ENABLED' }], status: 'CASCADE_RUN_STATUS_IDLE', trajectory: { steps: [step('before', -9)] } }
  const works = (...steps) => ({ ...rests, status: 'CASCADE_RUN_STATUS_RUNNING', trajectory: { steps } })

  // Stands for the app: what it says about its hooks and about the chat, and the messages that it took.
  let says = rests
  const taken = []
  const server = createServer(async (request, response) => {
    const { content } = await json(request)
    if (content) taken.push(content)
    response.writeHead(content === '' || !says.states || (!says.status && request.url.endsWith('Trajectory')) ? 400 : 200).end(JSON.stringify(says))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => (server.close(), server.closeAllConnections()))
  const note = csrfToken => writeFileSync(join(app, 'daemon', 'hub_1.json'), JSON.stringify({ pid: process.pid, httpPort: server.address().port, csrfToken }))
  note('made-up')
  writeFileSync(join(app, 'conversations', 'here.db'), '')

  for (const [text, why, state = rests] of [
    // The hook is switched off, is there for fewer tools, asks another Hwyl, gives up early, or has no Node.
    [hooks.replace('"PreToolUse"', '"enabled": false, "PreToolUse"'), /Run: hwyl setup/],
    [hooks.replace('run_command|', ''), /Run: hwyl setup/],
    [hooks.replace(hwylHome, join(root, 'other')), /Run: hwyl setup/],
    [hooks.replace(/"timeout": \d+/, '"timeout": 30'), /Run: hwyl setup/],
    [hooks.replace(lastingNode(process.execPath), join(root, 'no-node')), /Run: hwyl setup/],
    // It is in the file, and something else switches it off.
    [hooks, /mistake/, { ...rests, states: [{ name, status: 'STATUS_DISABLED' }, { name: 'other', status: 'STATUS_ENABLED' }] }],
    // The app read its hooks when the turn began. A turn without a step does not tell when that was.
    [hooks, /busy/, works(step('now', -1), step('now', 1))],
    [hooks, /busy/, works()],
    // Nobody knows what it does now.
    [hooks, /400/, { ...rests, status: undefined }],
  ]) {
    says = state
    writeFileSync(file, text)
    utimesSync(file, since / 1000, since / 1000)
    await assert.rejects(push('here', 'hello'), why, text)
  }
  says = rests
  await assert.rejects(push('gone', 'hello'))
  await assert.rejects(push('here', ''))
  // Fetch would put a word that it cannot send into its error.
  note('made-up\nword')
  await assert.rejects(push('here', 'hello'), ({ message }) => !message.includes('made-up'))
  assert.deepEqual(taken, [])

  note('made-up')
  await push('here', 'one')
  says = works(step('before', -9), step('now', 1), step('now', 2))
  await push('here', 'two')
  assert.deepEqual(taken, ['one', 'two'])
})
