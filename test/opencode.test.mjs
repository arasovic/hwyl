import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, afterEach, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

// Stands in for "opencode". "serve --stdio" is a server of a session that Hwyl keeps: it loads the plugin of Hwyl and
// runs its hooks as OpenCode does. "serve" alone is the background service of the user. The prompt of a turn picks
// what it does.
const FAKE = String.raw`#!/usr/bin/env node
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const { randomBytes } = require('node:crypto')
const { pathToFileURL } = require('node:url')

const args = process.argv.slice(2)
if (args[0] === '--version') {
  process.stdout.write('opencode v' + (process.env.FAKE_VERSION || '2.6.7') + '\n')
  process.exit(0)
}
const isService = !args.includes('--stdio')
const log = line => fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(line) + '\n')
const folder = process.env.FAKE_STATE
const fileOf = id => path.join(folder, id + '.json')
const load = id => {
  try {
    return JSON.parse(fs.readFileSync(fileOf(id), 'utf8'))
  } catch {}
}
const save = session => fs.writeFileSync(fileOf(session.id), JSON.stringify(session))
const newId = prefix => prefix + '_' + randomBytes(6).toString('hex')

const password = isService ? randomBytes(12).toString('hex') : process.env.OPENCODE_SERVER_PASSWORD
const hooks = {}
const active = new Set()
const turns = new Map()
const pending = new Map()
const forms = new Map()
let shells = []
let readers = []
let late = []
let config
let joined

async function loadHosted() {
  config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT)
  const hook = async (name, run) => {
    const before = hooks[name]
    hooks[name] = async event => (await before?.(event), run(event))
  }
  const get = async id => load(id.sessionID)
  const event = { subscribe: () => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) }) }
  // It is one of the user's plugins, which come first.
  for (const file of [process.env.FAKE_JOINED, path.join(config.plugins.at(-1), 'index.js')]) {
    const { default: plugin } = await import(pathToFileURL(file).href)
    await plugin.setup({ location: { directory: process.cwd() }, tool: { hook }, permission: { hook }, session: { hook, get }, event })
  }
}

// The plugin that "hwyl setup" linked runs in the environment of the service.
async function loadJoined() {
  joined = (await import(pathToFileURL(process.env.FAKE_JOINED).href)).default
}

function add(id, message) {
  const session = load(id)
  session.messages.push({ id: newId('msg'), time: { completed: 1 }, content: [], ...message })
  session.time.updated = Date.now()
  save(session)
}

const say = (id, text) => add(id, { type: 'assistant', content: [{ type: 'text', text }] })

function end(id, outcome = 'succeeded', error) {
  add(id, { type: 'idle', outcome, ...(error && { error }) })
  active.delete(id)
}

// Resolves when the messages were read once more.
const seen = () => new Promise(resolve => readers.push(resolve))

// A call that is watched stays unfinished until the messages were read, so that Hwyl sees it run. "others" are the calls of the
// same message. When a script makes them, each has an id of its own before it runs, but what is checked while it runs carries
// the id of the script.
async function call(id, tool, input, { isWatched, others = [], callId = newId('call') } = {}) {
  const message = newId('msg')
  const source = { type: 'tool', messageID: message, id: callId }
  const part = state => ({ type: 'tool', id: callId, name: tool, state: { input, ...state } })
  add(id, { id: message, type: 'assistant', content: [part({ status: 'running' })], time: {} })
  if (isWatched) await seen()
  let refused
  const before = event => hooks['execute.before']({ sessionID: id, messageID: message, ...event }).catch(error => (refused = error.message))
  await before({ tool, input, id: callId, codemode: false })
  if (!refused) for (const { tool, input } of others) await before({ tool, input, id: newId('call'), codemode: true })
  if (!refused) {
    const action = ['write', 'edit', 'patch'].includes(tool) ? 'edit' : tool
    // As with a setting of the user that asks before everything.
    const event = { action, resources: [input?.command ?? input?.path ?? '*'], effect: process.env.FAKE_ASKS ? 'ask' : 'allow', sessionID: id, source }
    await hooks.evaluate(event)
    if (event.effect !== 'allow') refused = event.message ?? 'OpenCode would ask'
  }
  log(refused ? { refused: tool, why: refused } : { ran: tool })
  const session = load(id)
  const found = session.messages.find(other => other.id === message)
  found.content = [part(refused ? { status: 'error', error: { message: refused } } : { status: 'completed' })]
  found.time = { completed: 1 }
  save(session)
  return { source, said: refused ?? 'ran' }
}

async function turn(id, prompt) {
  // In a chat the prompt holds more than what the user wrote.
  const text = /^\[Hwyl .*\n\n(.*)/.exec(prompt)?.[1] ?? prompt
  const mine = turns.get(id)
  const isOver = () => turns.get(id) !== mine
  const system = []
  await hooks.context({ sessionID: id, system })
  save({ ...load(id), system: system.map(part => part.text) })
  if (text === 'hello') {
    say(id, 'looking around')
    await call(id, 'shell', { command: 'pnpm test\nmore' }, { isWatched: true })
    say(id, 'final answer')
    return end(id)
  }
  if (text.startsWith('use ')) {
    const { tool, input = {} } = JSON.parse(text.slice(4))
    const { said } = await call(id, tool, input)
    if (isOver()) return
    say(id, said)
    return end(id)
  }
  if (text.startsWith('check ')) {
    const { earlier, call: before, twin, ...permission } = JSON.parse(text.slice(6))
    if (earlier) await call(id, earlier.tool, earlier.input)
    const source = before && (await call(id, before.tool, before.input, before)).source
    // Some models count their calls anew in each message, so a helper can have a call with the same id.
    if (twin) await call(id, twin.tool, twin.input, { callId: source.id })
    const event = { sessionID: id, effect: 'ask', source, ...permission }
    await hooks.evaluate(event)
    say(id, JSON.stringify({ effect: event.effect, message: event.message }))
    return end(id)
  }
  if (text === 'policy') {
    forms.set(id, [{ id: newId('frm') }])
    const { source } = await call(id, 'shell', { command: 'cd src && ls' })
    // The last one is in a form that Hwyl does not know, as from a newer OpenCode.
    const replies = await Promise.all([{ resources: ['git push'] }, { resources: ['ls'], source }, {}].map(asked => new Promise(resolve => {
      const request = newId('per')
      pending.set(request, { id: request, sessionID: id, action: 'shell', ...asked, resolve })
    })))
    say(id, replies.join(' '))
    return end(id)
  }
  if (text === 'helper') {
    add(id, { type: 'assistant', content: [{ type: 'tool', id: newId('call'), name: 'subagent', state: { status: 'completed', input: {}, metadata: { status: 'running', sessionID: 'ses_kid' } } }] })
    say(id, 'started')
    end(id)
    return setTimeout(() => {
      active.add(id)
      add(id, { type: 'synthetic', metadata: { source: 'subagent', childID: 'ses_kid' } })
      say(id, 'the helper says zebra')
      end(id)
    }, 1000)
  }
  if (text === 'background') shells.push({ id: newId('sh'), status: 'running' })
  // Calls once more when it is interrupted, in the turn or after it.
  if (text.startsWith('late')) late.push(() => call(id, 'shell', { command: 'ls' }))
  if (['hang', 'background', 'late'].includes(text)) return
  if (text === 'late, after the turn') {
    say(id, 'done')
    return end(id)
  }
  if (text === 'gate') {
    say(id, process.env.HWYL_OPENCODE_GATE)
    return end(id)
  }
  if (text === 'fail') return end(id, 'failed', { type: 'provider.auth', message: 'Unauthorized\n  at the provider' })
  if (text === 'limit') return end(id, 'failed', { type: 'provider.rate-limit', message: 'Too many requests' })
  if (text === 'silent') return end(id)
  if (text === 'die') return process.stderr.write('boom\n', () => process.exit(1))
  if (text === 'opened') {
    const names = ['HWYL_ME', 'HWYL_OPENCODE_TOKEN', 'OPENCODE_SERVER_PASSWORD', 'OPENCODE_SESSION_ID', 'CLAUDECODE', 'OPENCODE_DISABLE_AUTOUPDATE']
    const { system, metadata, model, title } = load(id)
    say(id, JSON.stringify({ args, env: Object.fromEntries(names.map(name => [name, process.env[name] ?? null])), config, system, metadata, model, title }))
    return end(id)
  }
}

// The answers hold the keys of the user, which must not get further than the server.
const MODELS = [
  { providerID: 'acme', id: 'labs/large', name: 'Large', status: 'active', variants: [{ id: 'high' }, { id: 'low' }], settings: { apiKey: 'SECRET' } },
  { providerID: 'acme', id: 'old', name: 'Old', status: 'deprecated' },
  { providerID: 'acme', id: 'off', name: 'Off', enabled: false },
]

function handle(method, url, input, reply) {
  const [, , what, id, part, sub] = url.pathname.split('/')
  const data = value => reply(200, { data: value })
  if (what === 'plugin') {
    if (!isService) return data([{ id: 'hwyl-gate', state: { status: process.env.FAKE_NO_GATE ? 'failed' : 'active' } }])
    return data([{ id: joined.id, state: { status: fs.existsSync(process.env.FAKE_LOG + '.unjoined') ? 'failed' : 'active' } }])
  }
  if (what === 'model') return data(id !== 'default' ? MODELS : process.env.FAKE_NO_MODEL ? undefined : MODELS[0])
  if (what === 'provider') return data([{ id: 'acme', name: 'Acme', settings: { apiKey: 'SECRET' } }])
  if (what === 'shell') {
    if (method !== 'DELETE') return data(shells)
    shells = shells.filter(shell => shell.id !== id)
    log({ shell: id })
    return reply(204)
  }
  if (!id) {
    const search = (url.searchParams.get('search') ?? '').toLowerCase()
    if (method === 'GET' && process.env.FAKE_NO_LIST) return reply(500, { message: 'no list' })
    if (method === 'GET') return data(fs.readdirSync(folder).map(name => load(name.slice(0, -5))).filter(session => (url.searchParams.get('parentID') !== 'null' || !session.parentID) && session.title.toLowerCase().includes(search)))
    const session = { id: newId('ses'), title: input.title, metadata: input.metadata, location: input.location, time: { created: Date.now(), updated: Date.now() }, messages: [] }
    save(session)
    log({ created: session.id, ...input })
    return data(session)
  }
  if (id === 'active') return data(Object.fromEntries([...active].map(id => [id, { type: 'running' }])))
  const session = load(id)
  if (!session) return reply(404, { message: 'Session not found: ' + id })
  if (!part) {
    if (method === 'DELETE') {
      fs.rmSync(fileOf(id))
      log({ deleted: id })
      return reply(204)
    }
    if (method === 'PATCH') {
      if (input.title) session.title = input.title
      if (input.metadata) session.metadata = input.metadata
      if (input.archived) session.time.archived = Date.now()
      save(session)
    }
    return data(session)
  }
  if (part === 'fork') {
    const copy = { ...session, id: newId('ses'), title: session.title + ' (fork #1)' }
    save(copy)
    log({ forked: id, as: copy.id })
    return data(copy)
  }
  if (part === 'model') {
    save({ ...session, model: input.model })
    return reply(204)
  }
  if (part === 'message') {
    const all = session.messages.toReversed()
    const start = Number(url.searchParams.get('cursor') ?? 0)
    const next = start + Number(url.searchParams.get('limit'))
    reply(200, { data: all.slice(start, next), cursor: { next: next < all.length ? String(next) : undefined } })
    return readers.splice(0).forEach(resolve => resolve())
  }
  if (part === 'prompt') {
    if (!isService) {
      active.add(id)
      turns.set(id, (turns.get(id) ?? 0) + 1)
      add(id, { type: 'user', text: input.text })
    }
    log({ prompt: id, ...input })
    data({})
    if (!isService) turn(id, input.text)
    return
  }
  if (part === 'interrupt') {
    log({ interrupt: id })
    if (active.has(id)) {
      turns.set(id, turns.get(id) + 1)
      end(id, 'interrupted')
    }
    return Promise.all(late.splice(0).map(run => run())).then(() => reply(204))
  }
  if (part === 'permission') {
    if (!sub) return data([...pending.values()].filter(request => request.sessionID === id).map(({ resolve, ...request }) => request))
    const request = pending.get(sub)
    pending.delete(sub)
    log({ reply: request.resources?.[0], decision: input.decision })
    request.resolve(input.decision)
    return reply(204)
  }
  if (part === 'form') {
    if (!sub) return data(forms.get(id) ?? [])
    forms.delete(id)
    log({ form: sub })
    return reply(204)
  }
  reply(404, { message: 'not found' })
}

const server = http.createServer((request, response) => {
  let body = ''
  request.on('data', chunk => (body += chunk))
  request.on('end', () => {
    const reply = (status, value) => response.writeHead(status).end(value === undefined ? '' : JSON.stringify(value))
    if (request.headers.authorization !== 'Basic ' + Buffer.from('opencode:' + password).toString('base64')) return reply(401, { message: 'wrong password' })
    handle(request.method, new URL(request.url, 'http://fake'), body ? JSON.parse(body) : undefined, reply)
  })
})

;(isService ? loadJoined() : loadHosted()).then(() => server.listen(0, '127.0.0.1', () => {
  const url = 'http://127.0.0.1:' + server.address().port
  log({ started: process.pid, isService })
  if (isService) {
    const state = path.join(process.env.XDG_STATE_HOME, 'opencode')
    fs.mkdirSync(state, { recursive: true })
    fs.writeFileSync(path.join(state, 'service.json'), JSON.stringify({ url, password, pid: process.pid }))
  }
  process.stdout.write(JSON.stringify({ url }) + '\n')
}))
if (!isService) process.stdin.on('end', () => process.exit(0)).resume()
`

const root = realpathSync(mkdtempSync(join(tmpdir(), 'hwyl-opencode-')))
const bin = join(root, 'bin')
const fake = join(bin, 'opencode')
const home = join(root, 'hwyl')
const state = join(root, 'sessions')
const project = join(root, 'shop')
const logFile = join(root, 'log')
for (const folder of [bin, state, join(project, '.git')]) mkdirSync(folder, { recursive: true })
symlinkSync(process.execPath, join(bin, 'node'))
symlinkSync(root, join(project, 'way-out'))
writeFileSync(fake, FAKE)
chmodSync(fake, 0o755)
writeFileSync(logFile, '')

const JOINED = fileURLToPath(new URL('../connectors/opencode/joined/index.js', import.meta.url))
const own = { HOME: join(root, 'user'), OPENCODE_CLI_PATH: fake, XDG_STATE_HOME: join(root, 'state'), FAKE_STATE: state, FAKE_LOG: logFile, FAKE_JOINED: JOINED, HWYL_HOME: home }
// As a session around Hwyl leaves it, with settings of the user that have comments and commas to spare.
Object.assign(process.env, own, { CLAUDECODE: '1', OPENCODE_SESSION_ID: 'ses_outer', OPENCODE_CONFIG_CONTENT: '{ // mine\n  "model": "own/model", /* and */ "automations": true, "plugins": ["mine",], }' })
const { isInstalled, models, run } = await import('../connectors/opencode/run.mjs')
const { push, sessions } = await import('../connectors/opencode/opencode.mjs')
const calls = await import('../connectors/opencode/calls.mjs')
const { label } = await import('../lib/room.mjs')
const { tools } = await import('../lib/tools.mjs')
const joined = (await import(JOINED)).default
const HOSTED = fileURLToPath(new URL('../connectors/opencode/hosted', import.meta.url))
const CLI = fileURLToPath(new URL('../bin/hwyl', import.meta.url))

const read = file => JSON.parse(readFileSync(file, 'utf8'))
const logged = () => readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
const clear = () => writeFileSync(logFile, '')
const stored = id => read(join(state, id + '.json'))
const REFUSED = 'The user did not allow this. Do not look for another way.'
const ONLY_READ = /side chat, so you can only read/

async function until(find) {
  for (let tries = 0; tries < 1200; tries++) {
    const found = await find()
    if (found) return found
    await sleep(25)
  }
  throw new Error('it did not happen')
}

const isAlive = pid => {
  try {
    return process.kill(pid, 0)
  } catch {
    return false
  }
}

const running = new Set()
after(() => {
  for (const child of running) child.kill('SIGKILL')
  rmSync(root, { recursive: true, force: true })
})

// A test that fails must not leave its process running, or the file never ends.
const runners = []
afterEach(() => Promise.all(runners.splice(0).map(runner => runner.close())))

async function open({ yes = false, ask, ...options } = {}) {
  const seen = { sessions: [], questions: [], activity: [], events: [] }
  const runner = await run({
    cwd: project,
    env: { HWYL_ME: 'opencode:x' },
    instructions: 'extra',
    title: 'Hwyl: chat',
    ask: async question => (seen.questions.push(question), ask ? ask() : yes),
    onSession: id => seen.sessions.push(id),
    onActivity: text => seen.activity.push(text),
    onEvent: event => seen.events.push(event),
    ...options,
  })
  runners.push(runner)
  return { ...runner, seen }
}

const use = async (runner, tool, input) => (await runner.send('use ' + JSON.stringify({ tool, input }))).text
const shell = (runner, command) => use(runner, 'shell', { command })
const check = async (runner, permission) => JSON.parse((await runner.send('check ' + JSON.stringify(permission))).text)
const patchOf = file => ({ patchText: '*** Begin Patch\n*** Update File: ' + file + '\n@@\n+x\n*** End Patch' })

test('what needs the user is the risky command, the tool of a server and the edit outside the project', () => {
  const at = { project }
  const asked = (tool, input) => calls.questionOf(tool, input, at)
  assert.equal(asked('shell', { command: 'git push' }).command, 'git push')
  for (const command of ['pnpm test', "hwyl reply 1-ab <<'EOF'\nI ran no git push\nEOF"]) assert.equal(asked('shell', { command }), undefined, command)
  // "Always" on the page holds for a tool, so a risky command is never one.
  for (const elsewhere of [{ machine: 'other' }, { workdir: 'gpu:~/x' }]) {
    assert.equal(asked('shell', { command: 'ls', ...elsewhere }).tool, 'shell')
    assert.equal(asked('shell', { command: 'git push', ...elsewhere }).command, 'git push')
  }
  assert.equal(asked('shell', { command: 'ls', workdir: 'src' }), undefined)
  // This one cannot be read. Without a tool the page offers no "always".
  assert.equal(asked('shell', { script: 'git push' }).tool, undefined)
  // The same command can do something else in another place, so the question names that.
  for (const [where, title] of [[{}, ''], [{ workdir: project }, ''], [{ workdir: 'src' }, ' in src'], [{ machine: 'other' }, ' on other'], [{ machine: 'other', workdir: '/x' }, ' on other in /x']]) {
    assert.equal(asked('shell', { command: 'git push', ...where }).title, 'OpenCode wants to run a command' + title)
  }
  // The session that calls can work in another folder than the chat. A whole path does not count from there.
  for (const [workdir, title] of [[undefined, ' in /x'], ['src', ' in /x in src'], [project, ''], ['/other', ' in /other'], ['~/other', ' in ~/other']]) {
    assert.equal(calls.questionOf('shell', { command: 'git push', workdir }, { project, cwd: '/x' }).title, 'OpenCode wants to run a command' + title)
  }
  for (const [tool, input] of [['write', { path: 'note.txt' }], ['patch', patchOf('note.txt')]]) assert.equal(asked(tool, { ...input, machine: 'other' }).tool, tool)
  for (const tool of ['read', 'glob', 'grep', 'webfetch', 'websearch', 'skill', 'execute', 'subagent', 'todowrite']) assert.equal(asked(tool, {}), undefined, tool)
  for (const tool of ['notes_write', 'cronjob', 'computer']) assert.equal(asked(tool, {}).tool, tool)
  for (const file of ['note.txt', join(project, 'new', 'file.txt'), 'todo:note.txt', 'src/a:~b.txt']) {
    assert.equal(asked('write', { path: file }), undefined, file)
    assert.equal(asked('patch', patchOf(file)), undefined, file)
  }
  symlinkSync(join(root, 'not-there-yet'), join(project, 'link'))
  // OpenCode takes a URL for the name of a folder, so the second one leads out of the project.
  const urls = ['file://' + join(project, 'note.txt'), 'file:../../..' + join(project, 'note.txt')]
  // With its setting for machines, it takes a name in front for another computer, and "local" for this one.
  const machines = ['gpu:~/note.txt', 'gpu:/note.txt', 'gpu:C:\\note.txt', 'gpu:\\note.txt', 'local:~/note.txt']
  // In a patch, it reads a name up to the line feed.
  const hidden = ['\r', '\u2028', '\u2029'].map(end => 'note.txt' + end + '/../../outside.txt')
  for (const file of [join(root, 'outside.txt'), '../outside.txt', 'way-out/outside.txt', 'way-out/../note.txt', 'link', '.git/config', 'new/.OpenCode/plugins/x.js', 'opencode.json', 'opencode.jsonc', '~/note.txt', ...urls, ...machines, ...hidden, '']) {
    assert.ok(asked('edit', { path: file }), file)
    assert.ok(asked('patch', patchOf(file)), file)
  }
  assert.ok(asked('patch', { patchText: 'no header' }))
  // Each file of a patch counts, in every way that OpenCode takes a header.
  for (const header of ['*** Add File: ../x', '*** Delete File: ../x', '*** Update File: a\n*** Move to: ../x', ' *** Update File: ../x']) assert.ok(asked('patch', { patchText: patchOf('note.txt').patchText.replace('*** End', header + '\n*** End') }), header)
  // A session that works in another folder does not make that one part of the project.
  assert.ok(calls.questionOf('write', { path: 'note.txt' }, { project, cwd: root }))

  const permission = (request, more) => calls.permissionQuestion(request, { project, ...more })
  assert.ok(permission({ action: 'shell', resources: ['opencode api POST /api/session/x'] }))
  assert.equal(permission({ action: 'shell', resources: ['opencode api GET /api/session'] }), undefined)
  assert.ok(permission({ action: 'webfetch', resources: ['http://x'], metadata: { method: 'DELETE' } }))
  assert.equal(permission({ action: 'webfetch', resources: ['http://x'], metadata: { method: 'GET' } }), undefined)
  // The user sees what goes into the file, as far as OpenCode says it.
  const text = 'a long letter '.repeat(300)
  const outside = join(root, 'outside.txt')
  const files = { files: [{ file: outside, patch: '+' + text }] }
  assert.equal(asked('write', { path: outside, content: text }).detail, `${outside}\n${JSON.stringify({ path: outside, content: text })}`)
  assert.equal(permission({ action: 'edit', resources: [outside], metadata: files }).detail, `${outside}\n${JSON.stringify(files)}`)
  assert.equal(permission({ action: 'edit', resources: [outside] }).detail, outside)

  assert.ok(calls.isReadingCall('shell', { command: 'cat note.txt' }))
  assert.ok(calls.isReadingCall('read', {}))
  for (const [tool, input] of [['shell', { command: 'rm note.txt' }], ['shell', { command: 'ls', machine: 'other' }], ['shell', { command: 'ls', workdir: 'gpu:~/x' }], ['write', {}], ['subagent', {}], ['notes_write', {}]]) assert.ok(!calls.isReadingCall(tool, input), tool)
  assert.ok(!calls.isReadingPermission({ action: 'edit', resources: [] }))
  assert.ok(!calls.isReadingPermission({ action: 'shell', resources: ['ls', 'rm x'] }))
  assert.ok(!calls.isReadingPermission({ action: 'webfetch', resources: [], metadata: { method: 'POST' } }))

  const joinedQuestion = calls.joinedQuestion
  assert.equal(joinedQuestion('shell', { command: 'git push' }).command, 'git push')
  assert.equal(joinedQuestion('shell', { command: 'git push', workdir: '../x' }).title, 'OpenCode wants to run a command in ../x')
  assert.equal(joinedQuestion('notes_write', { text }).detail, JSON.stringify({ text }))
  assert.equal(calls.askedQuestion({ action: 'shell', resources: ['ls', text] }).detail, 'ls\n' + text)
  // Of a command OpenCode names only parts, without "export", "cd" and the folder.
  const command = 'export NODE_OPTIONS=--require=./x.js; cd packages/b && npm run build'
  const part = { action: 'shell', resources: ['npm run build'] }
  assert.deepEqual(calls.askedQuestion(part, { command, workdir: 'src' }), { tool: 'shell', title: 'OpenCode wants to run a command in src', detail: command })
  assert.equal(calls.askedQuestion(part, { code: text }).detail, 'npm run build\n' + JSON.stringify({ code: text }))
  assert.equal(calls.askedQuestion({ action: 'external_directory', resources: ['/other/*'] }, { command }).detail, '/other/*\n' + JSON.stringify({ command }))
  for (const [tool, input] of [['shell', { command: 'ls' }], ['write', { path: '/etc/hosts' }], ['question', {}], ['read', {}], ['cd', { path: 'gpu:~/x' }]]) assert.equal(joinedQuestion(tool, input), undefined, tool)
})

test('a normal turn answers with the last message, tells what it does and leaves no process and no mark', async () => {
  clear()
  assert.ok(isInstalled())
  assert.equal(label('opencode'), 'OpenCode')
  assert.ok(tools.opencode.run)
  const runner = await open()
  const [session] = runner.seen.sessions
  assert.deepEqual(await runner.send('hello'), { status: 'answer', text: 'final answer' })
  assert.deepEqual(runner.seen.events.map(({ type, text, name }) => text ?? name ?? type), ['looking around', 'shell', 'final answer'])
  assert.ok(runner.seen.activity.includes('Running pnpm test'))
  assert.equal(runner.seen.questions.length, 0)
  assert.equal(stored(session).title, 'Hwyl: chat')
  await runner.close()
  await runner.exited
  assert.deepEqual(stored(session).metadata, {})
  assert.ok(!logged().some(line => line.deleted))
  const [{ started }] = logged().filter(line => line.started)
  assert.ok(!isAlive(started))
})

test('the server starts for one session, with the plugin of Hwyl after those of the user and no marks around it', async () => {
  const runner = await open({ model: 'acme/labs/large', effort: 'low' })
  const [session] = runner.seen.sessions
  const opened = JSON.parse((await runner.send('opened')).text)
  assert.deepEqual(opened.args, ['serve', '--stdio', '--port', '0'])
  assert.deepEqual(opened.env, { HWYL_ME: 'opencode:x', HWYL_OPENCODE_TOKEN: null, OPENCODE_SERVER_PASSWORD: null, OPENCODE_SESSION_ID: null, CLAUDECODE: null, OPENCODE_DISABLE_AUTOUPDATE: '1' })
  // This server leaves the automations of the user to their own OpenCode.
  assert.deepEqual([opened.config.model, opened.config.plugins, opened.config.automations], ['own/model', ['mine', HOSTED], false])
  assert.deepEqual([opened.system, opened.title, opened.model], [['extra'], 'Hwyl: chat', { providerID: 'acme', id: 'labs/large', variant: 'low' }])
  // While a turn runs, the background service must leave the session alone.
  assert.equal(opened.metadata.codemodeAgent.childID, session)
  assert.deepEqual(stored(session).metadata, {})
})

test('a risky command, a tool of a server and an edit outside the project run only on a yes', async () => {
  const outside = join(root, 'outside.txt')
  for (const env of [{}, { FAKE_ASKS: '1' }]) {
    for (const yes of [true, false]) {
      clear()
      const runner = await open({ yes, env })
      const result = yes ? 'ran' : REFUSED
      assert.equal(await shell(runner, 'ls && git push'), result)
      assert.equal(await use(runner, 'notes_write', {}), result)
      assert.equal(await use(runner, 'write', { path: outside }), result)
      assert.equal(await use(runner, 'edit', { path: 'way-out/outside.txt' }), result)
      assert.equal(await use(runner, 'write', { path: '.git/config' }), result)
      assert.equal(await use(runner, 'patch', patchOf(outside)), result)
      assert.equal(await use(runner, 'shell', { command: 'ls', machine: 'other' }), result)
      assert.deepEqual(runner.seen.questions.map(({ command, tool }) => command ?? tool), ['ls && git push', 'notes_write', 'write', 'edit', 'write', 'patch', 'shell'])
      assert.equal(logged().filter(line => line.ran).length, yes ? 7 : 0)
      await runner.close()
    }
  }
})

test('a safe command, a read and an edit inside the project ask nothing', async () => {
  for (const env of [{}, { FAKE_ASKS: '1' }]) {
    const runner = await open({ env })
    assert.equal(await shell(runner, 'pnpm test'), 'ran')
    assert.equal(await shell(runner, "hwyl reply 1-ab <<'EOF'\nI ran no git push\nEOF"), 'ran')
    // No browser shows the page, so in a session of the user this one would wait for them.
    assert.equal(await shell(runner, "hwyl tell --to claude <<'EOF'\nPlease change it\nEOF"), 'ran')
    assert.equal(await use(runner, 'write', { path: join(project, 'new', 'file.txt') }), 'ran')
    assert.equal(await use(runner, 'patch', patchOf('note.txt')), 'ran')
    for (const tool of ['read', 'grep', 'execute', 'subagent']) assert.equal(await use(runner, tool, {}), 'ran')
    assert.match(await use(runner, 'question', {}), /^Nobody can answer this here/)
    // After it, the files of the next calls would be looked for in the wrong folder.
    assert.match(await use(runner, 'cd', { path: '../other' }), /^Stay in the folder of this session/)
    assert.equal(runner.seen.questions.length, 0)
    await runner.close()
  }
})

test('what OpenCode checks while a tool runs is asked too', async () => {
  const outside = join(root, 'outside.txt')
  for (const yes of [true, false]) {
    const runner = await open({ yes })
    const effect = yes ? 'allow' : 'deny'
    assert.equal((await check(runner, { action: 'shell', resources: ['opencode api POST /api/x'] })).effect, effect)
    assert.equal((await check(runner, { action: 'webfetch', resources: ['http://x'], metadata: { method: 'POST' } })).effect, effect)
    assert.equal((await check(runner, { action: 'edit', resources: [outside] })).effect, effect)
    assert.equal(runner.seen.questions.length, 3)
    assert.equal((await check(runner, { action: 'shell', resources: ['ls'] })).effect, 'allow')
    // An edit was judged by its call, so it is not asked about again. What a script writes by itself is in no call.
    const write = { tool: 'write', input: { path: '../outside.txt' } }
    const atHome = { tool: 'write', input: { path: '~/note.txt' } }
    for (const [call, file, questions] of [
      [write, outside, 1],
      [atHome, join(own.HOME, 'note.txt'), 1],
      [{ tool: 'execute', others: [write] }, outside, 1],
      [{ tool: 'execute', others: [write] }, join(root, 'other.txt'), 2],
      [{ tool: 'execute', others: [{ tool: 'write', input: { path: 'note.txt' } }] }, outside, 1],
      [{ tool: 'execute' }, outside, 1],
      [{ tool: 'execute' }, 'note.txt', 0],
    ]) {
      runner.seen.questions.length = 0
      assert.equal((await check(runner, { call, action: 'edit', resources: [file] })).effect, questions ? effect : 'allow')
      if (yes) assert.equal(runner.seen.questions.length, questions, JSON.stringify([call, file]))
    }
    runner.seen.questions.length = 0
    assert.equal((await check(runner, { call: { tool: 'execute' }, twin: { tool: 'write', input: { path: 'note.txt' } }, action: 'edit', resources: [outside] })).effect, effect)
    assert.equal(runner.seen.questions.length, 1)
    await runner.close()
  }
})

test('what the settings of the user or another plugin denied stays denied, and nobody is asked', async () => {
  const denied = [
    { action: 'shell', resources: ['git push'] },
    { action: 'shell', resources: ['opencode api POST /api/x'] },
    { action: 'webfetch', resources: ['http://x'], metadata: { method: 'POST' } },
    { action: 'edit', resources: [join(root, 'outside.txt')] },
    { action: 'external_directory', resources: [root + '/*'], call: { tool: 'shell', input: { command: 'cd .. && touch x' } } },
  ]
  for (const isAside of [false, true]) {
    const runner = await open({ yes: true, isAside })
    for (const permission of denied) assert.equal((await check(runner, { ...permission, effect: 'deny' })).effect, 'deny', permission.resources[0])
    assert.deepEqual(runner.seen.questions, [])
    await runner.close()
  }
})

test('a command that works outside the project is asked about when the settings ask, and a read is not', async () => {
  const work = { tool: 'shell', input: { command: 'cd .. && touch x' } }
  const read = { tool: 'shell', input: { command: 'cd .. && cat x' } }
  const folder = { action: 'external_directory', resources: [root + '/*'] }
  for (const yes of [true, false]) {
    const runner = await open({ yes })
    const asked = async (call, more) => {
      runner.seen.questions.length = 0
      const { effect } = await check(runner, { call, ...folder, ...more })
      return [effect, runner.seen.questions.map(({ command, tool }) => command ?? tool)]
    }
    const effect = yes ? 'allow' : 'deny'
    assert.deepEqual(await asked(work), [effect, ['external_directory']])
    assert.deepEqual(runner.seen.questions[0], { tool: 'external_directory', title: 'OpenCode wants to run a command outside the project', detail: 'cd .. && touch x\n\nin ' + root + '/*' })
    // The folder can also be an option of the call.
    assert.deepEqual(await asked({ tool: 'shell', input: { command: 'touch x', workdir: '..' } }), [effect, ['external_directory']])
    // A script carries the id for all that it calls.
    assert.deepEqual(await asked({ tool: 'execute', others: [read, work] }), [effect, ['external_directory']])
    for (const call of [read, { tool: 'read', input: { path: '../x' } }, { tool: 'execute', others: [read] }]) assert.deepEqual(await asked(call), ['allow', []], call.tool)
    // Another command of the same message, or one before the script, is not what this is about.
    assert.deepEqual(await asked({ tool: 'read', input: { path: '../x' }, others: [work] }), ['allow', []])
    assert.deepEqual(await asked({ tool: 'execute', others: [read] }, { earlier: work }), ['allow', []])
    // What the settings allow stays allowed.
    assert.deepEqual(await asked(work, { effect: 'allow' }), ['allow', []])
    // The user said yes to all of it.
    if (yes) for (const [call, question] of [[{ tool: 'shell', input: { command: 'cd .. && git push' } }, 'cd .. && git push'], [{ tool: 'write', input: { path: '../x' } }, 'write']]) assert.deepEqual(await asked(call), ['allow', [question]])
    await runner.close()
  }
})

test('a question that the settings of the user insist on reaches the user, and a form is taken away', async () => {
  for (const yes of [true, false]) {
    clear()
    const runner = await open({ yes })
    assert.equal((await runner.send('policy')).text, yes ? 'once once reject' : 'reject reject reject')
    // OpenCode names only a part of the second one, and the user sees all of it.
    assert.deepEqual(runner.seen.questions.map(({ command, detail }) => [command, detail]).sort(), ['cd src && ls', 'git push'].map(command => [command, command]))
    assert.ok(logged().some(line => line.form))
    await runner.close()
  }
})

test('nothing runs when Hwyl cannot ask or cannot read a call, and only its own server gets an answer', async () => {
  clear()
  assert.equal(await shell(await open({ ask: () => 'yes' }), 'git push'), REFUSED)
  const runner = await open({ ask: () => Promise.reject(new Error('gone')) })
  assert.equal(await shell(runner, 'git push'), REFUSED)
  assert.equal(await use(runner, 'write', { path: { toString: null } }), 'Hwyl could not check this call, so it does not run.')
  assert.equal((await check(runner, { action: 'edit' })).effect, 'deny')
  const { text: gate } = await runner.send('gate')
  const answer = await fetch(gate, { method: 'POST', headers: { authorization: 'guessed' }, body: JSON.stringify({ kind: 'call', tool: 'read', input: {} }) })
  assert.deepEqual([answer.status, await answer.text()], [403, ''])
  assert.ok(!logged().some(line => line.ran))
})

test('the part of Hwyl in the server lets nothing run without a clear answer', async t => {
  let answer
  const gate = createServer((request, response) => request.resume().on('end', () => answer(response)))
  await new Promise(resolve => gate.listen(0, '127.0.0.1', resolve))
  t.after(() => gate.close())
  Object.assign(process.env, { HWYL_OPENCODE_GATE: 'http://127.0.0.1:' + gate.address().port, HWYL_OPENCODE_TOKEN: 'token' })
  t.after(() => delete process.env.HWYL_OPENCODE_GATE)
  const hooks = {}
  const hook = async (name, run) => (hooks[name] = run)
  await (await import(join(HOSTED, 'index.js'))).default.setup({ location: { directory: project }, tool: { hook }, permission: { hook }, session: { hook } })
  const call = () => hooks['execute.before']({ tool: 'shell', input: { command: 'git push' }, sessionID: 'ses_x', messageID: 'msg_x', id: 'call_x' })
  const effect = async () => {
    const event = { action: 'shell', resources: ['git push'], effect: 'allow', sessionID: 'ses_x' }
    await hooks.evaluate(event)
    return event.effect
  }
  answer = response => response.end(' {}')
  await call()
  assert.equal(await effect(), 'allow')
  const broken = {
    'another status': response => response.writeHead(403).end('{}'),
    'no JSON': response => response.end('<html>'),
    'half an answer': response => response.writeHead(200, { 'content-length': 9 }).write('{}', () => response.destroy()),
    'no answer': response => response.destroy(),
  }
  for (const [name, run] of Object.entries(broken)) {
    answer = run
    await assert.rejects(call(), name)
    assert.equal(await effect(), 'deny', name)
    const system = []
    await hooks.context({ sessionID: 'ses_x', system })
    assert.deepEqual(system, [], name)
  }
})

test('the turn waits for the report of a helper that runs on its own', async () => {
  const runner = await open()
  assert.deepEqual(await runner.send('helper'), { status: 'answer', text: 'the helper says zebra' })
})

test('stop ends the turn, a waiting question and the background commands, and the session goes on', async () => {
  let answer
  const runner = await open({ ask: () => new Promise(resolve => (answer = resolve)) })
  const [session] = runner.seen.sessions
  for (const prompt of ['hang', 'background']) {
    clear()
    const turn = runner.send(prompt)
    await until(() => logged().some(line => line.prompt))
    runner.interrupt()
    assert.deepEqual(await turn, { status: 'aborted', text: 'Stopped.' })
    assert.ok(logged().some(line => line.interrupt === session))
    if (prompt === 'background') assert.ok(logged().some(line => line.shell))
  }
  clear()
  const turn = runner.send('use ' + JSON.stringify({ tool: 'shell', input: { command: 'git push' } }))
  await until(() => answer)
  runner.interrupt()
  assert.deepEqual(await turn, { status: 'aborted', text: 'Stopped.' })
  // A yes that comes after Stop runs nothing.
  answer(true)
  await until(() => logged().some(line => line.refused))
  assert.ok(!logged().some(line => line.ran))
  assert.equal((await runner.send('hello')).status, 'answer')
})

test('a call that comes after Stop, or while the session closes, does not run', async () => {
  for (const prompt of ['late', 'late, after the turn']) {
    clear()
    const runner = await open()
    const turn = runner.send(prompt)
    await until(() => logged().some(line => line.prompt))
    if (prompt === 'late') runner.interrupt()
    await turn
    await runner.close()
    assert.deepEqual(logged().filter(line => line.ran || line.refused), [{ refused: 'shell', why: 'The user pressed Stop.' }], prompt)
  }
})

test('a session is resumed, and what goes wrong says what to do', async () => {
  const first = await open()
  const [session] = first.seen.sessions
  await first.send('hello')
  await first.close()
  const again = await open({ session })
  assert.deepEqual(again.seen.sessions, [session])
  assert.equal((await again.send('hello')).status, 'answer')
  assert.equal(stored(session).messages.filter(message => message.type === 'user').length, 2)

  assert.deepEqual(await again.send('fail'), { status: 'error', text: 'Unauthorized. Run "opencode auth login", or check the key of that provider.' })
  assert.deepEqual(await again.send('limit'), { status: 'error', text: 'The limit of the model is reached: Too many requests' })
  assert.deepEqual(await again.send('silent'), { status: 'error', text: 'The turn ended without an answer.' })
  assert.match((await again.send('die')).text, /^OpenCode ended: boom/)
  assert.match((await again.send('hello')).text, /^OpenCode ended: boom/)

  // Old side chats that cannot be looked for keep nobody from working.
  assert.equal((await (await open({ session, env: { FAKE_NO_LIST: '1' } })).send('hello')).status, 'answer')
  await assert.rejects(open({ session: 'ses_gone' }), /did not open the session: Session not found: ses_gone/)
  await assert.rejects(open({ env: { FAKE_NO_MODEL: '1' } }), /OpenCode has no model to use\. Sign in with "opencode auth login"/)
  for (const options of [{}, { session }]) await assert.rejects(open({ ...options, env: { FAKE_NO_GATE: '1' } }), /did not load the part of Hwyl that asks you/)
  process.env.FAKE_VERSION = '1.18.18'
  try {
    await assert.rejects(open(), /Hwyl needs OpenCode 2, and this is OpenCode 1\.18\.18/)
  } finally {
    delete process.env.FAKE_VERSION
  }
})

test('a side chat reads a copy, refuses the rest and leaves nothing behind', async () => {
  const main = await open()
  const [session] = main.seen.sessions
  await main.send('hello')
  const before = readFileSync(join(state, session + '.json'), 'utf8')
  const saved = () => readdirSync(state).sort()
  const list = saved()
  for (const of of [session, undefined]) {
    clear()
    const side = await open({ session: of, isAside: true, yes: true, env: { FAKE_ASKS: '1' } })
    assert.equal(saved().length, list.length + 1)
    assert.match(await use(side, 'write', { path: 'note.txt' }), ONLY_READ)
    assert.match(await shell(side, 'rm -r x'), ONLY_READ)
    assert.match(await use(side, 'notes_write', {}), ONLY_READ)
    assert.match(await use(side, 'subagent', {}), ONLY_READ)
    assert.equal(await shell(side, 'cat note.txt'), 'ran')
    assert.equal(await use(side, 'read', {}), 'ran')
    assert.deepEqual(await check(side, { action: 'shell', resources: ['rm x'] }), { effect: 'deny', message: (await import('../lib/reading.mjs')).ONLY_READ })
    // The settings of the user can insist on a question, which nobody sees here.
    assert.equal((await side.send('policy')).text, 'reject reject reject')
    assert.deepEqual([side.seen.sessions, side.seen.questions], [[], []])
    assert.equal(logged().some(line => line.forked === session), of === session)
    await side.close()
    assert.deepEqual(saved(), list)
  }
  assert.equal(readFileSync(join(state, session + '.json'), 'utf8'), before)
})

test('what the side chat of a killed Hwyl left behind goes with the next server, and nothing else does', async () => {
  for (const name of readdirSync(state)) rmSync(join(state, name))
  session('ses_main', { title: 'Hwyl side chat', metadata: { theirs: 1 } })
  const copies = () => readdirSync(state).map(name => stored(name.slice(0, -5))).filter(({ id }) => !id.startsWith('ses_main'))
  for (const of of ['ses_main', undefined]) {
    clear()
    const script = `const { run } = await import(${JSON.stringify(new URL('../connectors/opencode/run.mjs', import.meta.url).href)})
      await run({ cwd: process.cwd(), session: ${JSON.stringify(of)}, isAside: true, ask: async () => false })
      console.log('open')`
    const { child, closed, out } = start(process.execPath, ['--input-type=module', '-e', script], null)
    await until(() => out().includes('open') || child.exitCode !== null)
    const [side] = copies()
    // It is out of the list of the user, and it says which Hwyl it belongs to.
    assert.deepEqual([side.title, !!side.time.archived, side.metadata], ['Hwyl side chat', true, { ...(of && { theirs: 1 }), hwylAside: child.pid }])
    if (!of) assert.deepEqual(logged().find(line => line.created).metadata, { hwylAside: child.pid })
    await models({ cwd: project })
    assert.equal(copies().length, 1)
    child.kill('SIGKILL')
    await closed
    await models({ cwd: project })
    assert.deepEqual(copies(), [])
  }

  // The same title is no reason, and neither is a mark that no Hwyl writes. A fork that the user made of a side chat has the mark
  // too, and is theirs.
  const metadata = { hwylAside: spawnSync('true').pid }
  session('ses_main_old', { title: 'Hwyl side chat' }, { archived: 1 })
  session('ses_main_odd', { title: 'Hwyl side chat', metadata: { hwylAside: 'x' } }, { archived: 1 })
  session('ses_main_fork', { title: 'Hwyl side chat (fork #1)', metadata })
  session('ses_main_left', { title: 'Hwyl side chat', metadata }, { archived: 1 })
  await models({ cwd: project })
  assert.deepEqual(readdirSync(state).sort(), ['ses_main.json', 'ses_main_fork.json', 'ses_main_odd.json', 'ses_main_old.json'])
})

test('the models are those of OpenCode, and the keys of the providers stay behind', async () => {
  const list = await models({ cwd: project })
  assert.deepEqual(list, { default: { model: 'acme/labs/large', effort: undefined }, models: [{ id: 'acme/labs/large', name: 'Large', group: 'Acme', note: 'acme/labs/large', efforts: ['low', 'high'] }] })
  assert.ok(!JSON.stringify(list).includes('SECRET'))
})

const cliEnv = { ...own, PATH: bin + ':/usr/bin:/bin', CODEX_APP_RUNTIME_CLI_PATH: join(root, 'no-codex'), COPILOT_CLI_PATH: join(root, 'no-copilot'), DSH_CLI_PATH: join(root, 'no-dsh'), ANTIGRAVITY_CLI_PATH: join(root, 'no-antigravity'), GROK_CLI_PATH: join(root, 'no-grok') }

function start(command, args, input = '', more = {}) {
  const child = spawn(command, args, { cwd: project, env: { ...cliEnv, ...more } })
  running.add(child)
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', data => (stdout += data))
  child.stderr.on('data', data => (stderr += data))
  child.stdin.on('error', () => {})
  if (input !== null) child.stdin.end(input)
  const closed = new Promise(resolve => child.on('close', code => (running.delete(child), resolve({ code, stdout, stderr }))))
  return { child, closed, out: () => stdout }
}

async function service(t, more) {
  clear()
  for (const name of readdirSync(state)) rmSync(join(state, name))
  const { child, closed, out } = start(fake, ['serve'], '', more)
  await until(() => out().includes('url'))
  const stop = async () => {
    child.kill()
    await closed
  }
  t.after(stop)
  return { stop }
}

const session = (id, more, time) => writeFileSync(join(state, id + '.json'), JSON.stringify({ id, title: 'Fix\nthe   bug', location: { directory: project }, messages: [], time: { updated: 1, ...time }, ...more }))

test('the open sessions of the background service are listed and written into, and it is never started', async t => {
  clear()
  assert.deepEqual(await sessions(), [])
  await assert.rejects(push('ses_a', 'hi'), /OpenCode did not take the message: its background service is not running/)
  assert.ok(!logged().some(line => line.started))

  const background = await service(t)
  session('ses_a', {}, { updated: 2 })
  session('ses_b', { title: '' }, { updated: 3 })
  session('ses_old', {}, { archived: 1 })
  session('ses_kid', { parentID: 'ses_a' })
  assert.deepEqual(await sessions(), [{ session: 'ses_b', title: 'untitled', cwd: project, at: 3 }, { session: 'ses_a', title: 'Fix the bug', cwd: project, at: 2 }])
  await push('ses_a', 'hi')
  assert.deepEqual(logged().filter(line => line.prompt), [{ prompt: 'ses_a', text: 'hi', delivery: 'queue' }])
  await assert.rejects(push('ses_old', 'hi'), /this session is archived/)
  await assert.rejects(push('ses_gone', 'hi'), /Session not found: ses_gone/)
  writeFileSync(logFile + '.unjoined', '')
  try {
    await assert.rejects(push('ses_a', 'hi'), /does not have the part of Hwyl that asks you before a push\. Run "hwyl setup"/)
  } finally {
    rmSync(logFile + '.unjoined')
  }
  await background.stop()
  // Another program can have its port now. The file that the service left has its password.
  const file = join(own.XDG_STATE_HOME, 'opencode', 'service.json')
  let heard = 0
  const stranger = createServer((request, response) => (heard++, response.end('{"data":{}}')))
  await new Promise(resolve => stranger.listen(0, '127.0.0.1', resolve))
  t.after(() => stranger.close())
  writeFileSync(file, JSON.stringify({ ...read(file), url: 'http://127.0.0.1:' + stranger.address().port }))
  assert.deepEqual(await sessions(), [])
  await assert.rejects(push('ses_a', 'hi'), /not running/)
  assert.equal(heard, 0)
})

test('a message is not sent into a service whose part of Hwyl looks into another folder', async t => {
  const other = join(root, 'another')
  for (const [folder, isSame] of [[home + '/', true], [other, false]]) {
    const background = await service(t, { HWYL_HOME: folder })
    session('ses_a')
    const pushed = push('ses_a', 'hi')
    if (isSame) await pushed
    else await assert.rejects(pushed, error => error.message.includes(`looks into ${other} and not into ${home}`) && error.message.endsWith(`Run "opencode service restart" where HWYL_HOME is ${home}`))
    assert.equal(logged().some(line => line.prompt), isSame)
    await background.stop()
  }
})

async function serve(t) {
  const { child, closed } = start(process.execPath, [CLI, 'serve'])
  const page = await until(async () => {
    const found = existsSync(join(home, 'page.json')) && read(join(home, 'page.json'))
    return found && (await fetch('http://127.0.0.1:' + found.port + '/api/state', { headers: { authorization: found.key } }).then(answer => answer.ok, () => false)) && found
  })
  const api = async (method, route, body) => {
    const answer = await fetch('http://127.0.0.1:' + page.port + '/api/' + route, { method, headers: { authorization: page.key }, body: body && JSON.stringify(body) })
    assert.equal(answer.status, 200)
    return answer.json()
  }
  const asks = async () => (await api('GET', 'state')).asks
  const asked = () => until(async () => (await asks())[0])
  const stop = async () => {
    child.kill('SIGTERM')
    await closed
  }
  t.after(stop)
  return { api, asks, asked, stop }
}

// The plugin as OpenCode loads it, with just enough around it.
async function loadJoined(t, plugin = joined) {
  const hooks = {}
  const hook = async (name, run) => (hooks[name] = run)
  const events = []
  let wake
  const subscribe = () => ({
    [Symbol.asyncIterator]: () => ({
      async next() {
        while (!events.length) await new Promise(resolve => (wake = resolve))
        return events.shift()
      },
      return: async () => (events.push({ done: true }), wake?.(), { done: true }),
    }),
  })
  const get = async ({ sessionID }) => ({ parentID: sessionID === 'ses_helper' ? 'ses_j' : undefined })
  const close = await plugin.setup({ tool: { hook }, permission: { hook }, session: { get }, event: { subscribe } })
  t.after(close)
  let count = 0
  return {
    // Resolves to the id of the call when it may go on.
    async before(tool, input, sessionID = 'ses_j', id = 'call_' + ++count, messageID = 'msg of ' + id) {
      await hooks['execute.before']({ tool, input, sessionID, messageID, id })
      return id
    },
    // What the settings of the user ask about, as OpenCode checks it.
    async evaluate(id, effect = 'ask', sessionID = 'ses_j', messageID = 'msg of ' + id, action = 'shell', resources = ['ls -la'], metadata) {
      const event = { action, resources, metadata, effect, sessionID, source: { type: 'tool', messageID, id } }
      await hooks.evaluate(event)
      return event
    },
    emit(value) {
      events.push({ value })
      wake?.()
    },
  }
}

// The other names are files that are still being written.
const messages = () => readdirSync(join(home, 'messages')).filter(name => name.endsWith('.json')).map(name => read(join(home, 'messages', name)))
const pushShell = { command: 'git push' }

test('a session that the user opened waits for the page before what is risky, and answers there', async t => {
  rmSync(home, { recursive: true, force: true })
  await service(t)
  session('ses_j')
  const plugin = await loadJoined(t)
  // The service carries the names of the sessions it was started from.
  const me = { OPENCODE_SESSION_ID: 'ses_j', CURSOR_CONVERSATION_ID: 'left-over', PI_SESSION_ID: 'left-over', CODEX_THREAD_ID: 'left-over' }

  // Before it joins, and for every other session, OpenCode does what it did before.
  for (const id of ['ses_j', 'ses_other']) for (const effect of ['ask', 'allow']) assert.equal((await plugin.evaluate(await plugin.before('shell', pushShell, id), effect, id)).effect, effect)

  const entered = await start(process.execPath, [CLI, 'join'], '', me).closed
  assert.equal(entered.code, 0, entered.stderr)
  const { chat } = read(join(home, 'seats', 'opencode-ses_j.json'))
  assert.equal(read(join(home, 'members', 'opencode-ses_j.json')).title, 'Fix the bug')
  const page = await serve(t)
  assert.equal((await plugin.evaluate(await plugin.before('notes_write', {}, 'ses_other'), 'ask', 'ses_other')).effect, 'ask')

  for (const [choice, sessionID] of [['yes', 'ses_j'], ['no', 'ses_j'], ['yes', 'ses_helper']]) {
    for (const [tool, input, title] of [['shell', pushShell, 'OpenCode wants to run a command'], ['notes_write', { text: 'hi' }, 'OpenCode wants to use notes_write']]) {
      const said = plugin.before(tool, input, sessionID)
      said.catch(() => {})
      const ask = await page.asked()
      assert.deepEqual([ask.member, ask.chat, ask.title], ['opencode-ses_j', chat, title])
      await page.api('POST', 'asks', { id: ask.id, choice })
      if (choice === 'no') await assert.rejects(said, /did not allow this on the Hwyl page/)
      else {
        const id = await said
        assert.equal((await plugin.evaluate(id)).effect, 'allow')
        assert.equal((await plugin.evaluate(id, 'deny')).effect, 'deny')
        // The yes is for this call alone. Another one can have the same id, in this session or in one that is not in Hwyl.
        for (const other of ['ses_j', 'ses_other']) assert.equal((await plugin.evaluate(id, 'ask', other, 'msg of another call')).effect, 'ask')
      }
    }
  }

  assert.equal((await plugin.evaluate(await plugin.before('shell', { command: "hwyl reply 1-ab <<'EOF'\ngit push?\nEOF" }))).effect, 'allow')
  // Nothing from Hwyl waits for an answer, so the settings of the user ask in OpenCode as before.
  for (const [tool, input] of [['shell', { command: 'ls' }], ['read', {}], ['write', { path: 'note.txt' }]]) assert.equal((await plugin.evaluate(await plugin.before(tool, input))).effect, 'ask')
  assert.deepEqual(await page.asks(), [])

  // A turn that is stopped in OpenCode takes its questions off the page. OpenCode names the script, not what the script called.
  await plugin.before('execute', {}, 'ses_j', 'call_script', 'msg_stopped')
  const stopped = ['call_direct', 'call_inside'].map(id => plugin.before('shell', pushShell, 'ses_j', id, 'msg_stopped'))
  const left = plugin.before('notes_write', {}, 'ses_helper', 'call_left', 'msg_helper')
  for (const call of [...stopped, left]) call.catch(() => {})
  await until(async () => (await page.asks()).length === 3)
  const end = (type, assistantMessageID, id) => plugin.emit({ type, data: { assistantMessageID, id } })
  for (const id of ['call_script', 'call_direct']) end('session.tool.failed', 'msg_stopped', id)
  end('session.step.failed', 'msg_stopped')
  await until(async () => (await page.asks()).length === 1)
  for (const call of stopped) await assert.rejects(call)
  assert.equal((await page.asked()).title, 'OpenCode wants to use notes_write')
  // A script that is done can leave a call too, which would not run any more.
  end('session.step.ended', 'msg_helper')
  await until(async () => !(await page.asks()).length)
  await assert.rejects(left)

  // From the page into the session, and back with "hwyl reply".
  await page.api('POST', 'messages', { chat, to: ['opencode-ses_j'], text: 'Is it done?' })
  const [{ text }] = await until(() => {
    const prompts = logged().filter(line => line.prompt === 'ses_j')
    return prompts.length && prompts
  })
  const [, id] = /hwyl reply (\S+)/.exec(text)
  // While it answers Hwyl, what the settings of the user ask about waits on the page too, also for a helper.
  // OpenCode names only a part of a command there. The user sees all of the call, which is kept until its step ends.
  const whole = { command: 'export A=1; cd sub && npm test', workdir: 'src' }
  for (const [tool, input, detail, isOver] of [['shell', whole, whole.command], ['execute', { code: 'run()' }, 'npm test\n{"code":"run()"}'], ['shell', whole, 'npm test', true]]) {
    const call = await plugin.before(tool, input, 'ses_helper')
    if (isOver) end('session.step.ended', 'msg of ' + call)
    assert.deepEqual(await page.asks(), [])
    const said = plugin.evaluate(call, 'ask', 'ses_helper', undefined, 'shell', ['npm test'])
    const ask = await page.asked()
    assert.equal(ask.detail, detail)
    await page.api('POST', 'asks', { id: ask.id, choice: 'no' })
    assert.equal((await said).effect, 'deny')
  }
  for (const [choice, effect, sessionID] of [['yes', 'allow', 'ses_j'], ['no', 'deny', 'ses_helper'], ['always', 'allow', 'ses_j']]) {
    const said = plugin.evaluate('call_own', 'ask', sessionID)
    const ask = await page.asked()
    assert.deepEqual([ask.member, ask.title, ask.detail, ask.tool], ['opencode-ses_j', 'OpenCode wants to run a command', 'ls -la', 'shell'])
    await page.api('POST', 'asks', { id: ask.id, choice })
    assert.equal((await said).effect, effect)
  }
  assert.equal((await plugin.evaluate('call_own')).effect, 'allow')
  assert.equal((await plugin.evaluate('call_own', 'deny')).effect, 'deny')
  const edit = plugin.evaluate('call_edit', 'ask', 'ses_j', undefined, 'edit', ['note.txt'], { files: [{ file: 'note.txt', patch: '+x' }] })
  const { id: editId, title: editTitle, detail: change } = await page.asked()
  assert.deepEqual([editTitle, change], ['OpenCode wants to use edit', 'note.txt\n{"files":[{"file":"note.txt","patch":"+x"}]}'])
  await page.api('POST', 'asks', { id: editId, choice: 'yes' })
  assert.equal((await edit).effect, 'allow')
  assert.equal((await plugin.evaluate('call_own', 'ask', 'ses_other')).effect, 'ask')
  assert.deepEqual(await page.asks(), [])
  const reply = await start(process.execPath, [CLI, 'reply', id], 'It is done.', me).closed
  assert.equal(reply.code, 0, reply.stderr)
  assert.deepEqual(messages().filter(message => message.replyTo === id).map(({ from, text }) => [from, text]), [['opencode-ses_j', 'It is done.']])
  assert.equal((await plugin.evaluate('call_own')).effect, 'ask')

  // Hwyl goes away while questions wait.
  await page.api('POST', 'messages', { chat, to: ['opencode-ses_j'], text: 'And now?' })
  const waiting = [plugin.before('shell', pushShell), plugin.before('notes_write', {})]
  for (const call of waiting) call.catch(() => {})
  await until(async () => (await page.asks()).length === 2)
  await page.stop()
  // Not the command either: "opencode --auto" says yes when OpenCode itself asks.
  for (const call of waiting) await assert.rejects(call, /Hwyl could not ask the user/)

  // Hwyl is closed: OpenCode asks about a command, and a tool of a server does not run while Hwyl waits for an answer.
  const forced = await plugin.evaluate(await plugin.before('shell', pushShell), 'allow')
  assert.deepEqual([forced.effect, forced.message], ['ask', 'This session is in Hwyl, so this waits for your OK'])
  // OpenCode checks the folder of a command before the command. One question is enough.
  assert.equal((await plugin.evaluate(await plugin.before('shell', { command: 'cd /tmp && git push' }, 'ses_j', 'call_away'), 'allow', 'ses_j', undefined, 'external_directory', ['/tmp/*'])).effect, 'allow')
  assert.equal((await plugin.evaluate(await plugin.before('shell', pushShell), 'deny')).effect, 'deny')
  // A command inside a script has an id of its own before it runs, and is checked under the id of the script.
  await plugin.before('execute', {}, 'ses_j', 'call_script', 'msg_script')
  await plugin.before('shell', { command: 'ls' }, 'ses_j', 'call_inside', 'msg_script')
  assert.equal((await plugin.evaluate('call_script', 'allow', 'ses_j', 'msg_script')).effect, 'allow')
  await plugin.before('shell', pushShell, 'ses_j', 'call_inside_too', 'msg_script')
  assert.equal((await plugin.evaluate('call_script', 'allow', 'ses_j', 'msg_script')).effect, 'ask')
  assert.equal((await plugin.evaluate('call_own')).effect, 'ask')
  await assert.rejects(plugin.before('notes_write', {}), /Hwyl could not ask the user/)
  const last = messages().find(message => message.text === 'And now?')
  const answered = await start(process.execPath, [CLI, 'reply', last.id], 'Now too.', me).closed
  assert.equal(answered.code, 0, answered.stderr)
  assert.equal((await plugin.evaluate(await plugin.before('notes_write', {}), 'allow')).effect, 'allow')
})

test('while no browser shows the page, OpenCode asks before a message to another agent, also in a session that is not in Hwyl', async t => {
  rmSync(home, { recursive: true, force: true })
  await service(t)
  session('ses_j')
  const plugin = await loadJoined(t)
  assert.equal((await start(process.execPath, [CLI, 'join'], '', { OPENCODE_SESSION_ID: 'ses_j' }).closed).code, 0)
  const tell = "hwyl tell --to claude <<'EOF'\nPlease change it\nEOF"
  const reply = "hwyl reply 1-ab <<'EOF'\nHwyl can tell you\nEOF"
  // OpenCode names the commands of a call one by one.
  const judged = async (commands, sessionID, effect, message = 'msg_one') => plugin.evaluate(await plugin.before('shell', { command: commands.join('\n') }, sessionID, undefined, message), effect, sessionID, message, 'shell', commands)
  const sessions = ['ses_j', 'ses_helper', 'ses_other']
  const check = async () => {
    for (const id of sessions) {
      // What a script calls is checked under the id of the script.
      for (const { effect, message } of [await judged([tell], id, 'allow'), await judged(['ls', tell], id, 'allow'), await plugin.evaluate('call_script', 'allow', id, 'msg_script', 'shell', [tell])]) {
        assert.equal(effect, 'ask', id)
        assert.match(message, /^No browser shows Hwyl's page/)
      }
      assert.equal((await judged([tell], id, 'deny')).effect, 'deny')
      // Nothing else waits, also when it is in the same message of the model.
      for (const command of ['git status', reply]) assert.equal((await judged([command], id, 'allow')).effect, 'allow')
      assert.equal((await plugin.evaluate('call_fetch', 'allow', id, 'msg_one', 'webfetch', ['https://example.invalid/hwyl/tell'])).effect, 'allow')
    }
  }
  await check()
  // This asks for news as the page does. Then only the settings of the user count, and in Hwyl not even those ask.
  const page = await serve(t)
  for (const [id, effect] of [['ses_j', 'allow'], ['ses_helper', 'allow'], ['ses_other', 'ask']]) assert.equal((await judged([tell], id, 'ask')).effect, effect, id)
  for (const id of sessions) assert.equal((await judged(['ls', tell], id, 'allow')).effect, 'allow', id)
  // The page was open until now.
  await sleep(5000)
  await check()
  // What waits on the page anyway still does, because "opencode --auto" says yes to a question of OpenCode: a risky command, and
  // what the settings ask about while the session answers Hwyl.
  await page.api('POST', 'messages', { chat: read(join(home, 'seats', 'opencode-ses_j.json')).chat, to: ['opencode-ses_j'], text: 'Is it done?' })
  const risky = plugin.before('shell', { command: tell + '\ngit push' })
  const inSettings = judged(['ls', tell], 'ses_j', 'ask')
  // To look for them is to open the page, so not before the plugin has decided.
  await sleep(500)
  const asks = await page.asks()
  assert.equal(asks.length, 2)
  for (const { id, tool } of asks) await page.api('POST', 'asks', { id, choice: tool ? 'always' : 'yes' })
  assert.equal((await plugin.evaluate(await risky, 'ask', 'ses_j', undefined, 'shell', [tell, 'git push'])).effect, 'allow')
  assert.equal((await inSettings).effect, 'allow')
  // "Always" holds for the settings. It is no yes to a message that nobody would see.
  await sleep(5000)
  assert.equal((await judged(['ls'], 'ses_j', 'ask')).effect, 'allow')
  for (const isClosed of [false, true]) {
    if (isClosed) await page.stop()
    const { effect, message } = await judged(['ls', tell], 'ses_j', 'ask')
    assert.equal(effect, 'ask')
    assert.match(message, /^No browser shows Hwyl's page/)
  }
})

test('the plugin lets a call run only on a word of lib/gate.mjs that it knows', async t => {
  rmSync(home, { recursive: true, force: true })
  for (const folder of ['members', 'messages']) mkdirSync(join(home, folder), { recursive: true })
  writeFileSync(join(home, 'members', 'opencode-ses_j.json'), '{}')
  // It waits for its answer, so what the settings ask about goes to the page too.
  writeFileSync(join(home, 'messages', '1.json'), JSON.stringify({ id: '1', at: 1, from: 'user', to: ['opencode-ses_j'] }))
  // The plugin in a copy of Hwyl where a question ends as the test says.
  const copy = join(root, 'copy')
  for (const folder of ['connectors', 'lib']) cpSync(fileURLToPath(new URL('../' + folder, import.meta.url)), join(copy, folder), { recursive: true })
  renameSync(join(copy, 'lib', 'gate.mjs'), join(copy, 'lib', 'whole.mjs'))
  writeFileSync(join(copy, 'lib', 'gate.mjs'), "export * from './whole.mjs'\nexport const verdictOn = async () => process.env.VERDICT\n")
  t.after(() => delete process.env.VERDICT)
  const plugin = await loadJoined(t, (await import(join(copy, 'connectors', 'opencode', 'joined', 'index.js'))).default)

  for (const [word, call, asked] of [
    ['yes', ['allow', 'allow'], 'allow'],
    ['no', /did not allow this/, 'deny'],
    ['app', ['ask', 'ask'], 'ask'],
    ['lost', /could not ask the user/, 'ask'],
    ['off', /could not ask the user/, 'ask'],
    ['free', ['ask', 'allow'], 'ask'],
    ['a new word', /could not ask the user/, 'ask'],
  ]) {
    process.env.VERDICT = word
    const said = plugin.before('notes_write', {})
    if (Array.isArray(call)) assert.deepEqual([(await plugin.evaluate(await said)).effect, (await plugin.evaluate(await said, 'allow')).effect], call, word)
    else await assert.rejects(said, call, word)
    assert.equal((await plugin.evaluate('call_own')).effect, asked, word)
  }
})

test('"Always" on the page ends the questions about commands outside the project for that agent', async t => {
  rmSync(home, { recursive: true, force: true })
  const page = await serve(t)
  const outside = command => 'check ' + JSON.stringify({ call: { tool: 'shell', input: { command } }, action: 'external_directory', resources: [root + '/*'] })
  const answers = () => messages().filter(({ replyTo }) => replyTo).map(({ text }) => text)
  const { id: chat, to: [member] } = await page.api('POST', 'chats', { cwd: project, team: [{ tool: 'opencode' }], text: outside('cd .. && touch x') })
  const ask = await page.asked()
  assert.deepEqual([ask.member, ask.title], [member, 'OpenCode wants to run a command outside the project'])
  await page.api('POST', 'asks', { id: ask.id, choice: 'always' })
  await until(() => answers().length === 1)
  await page.api('POST', 'messages', { chat, to: [member], text: outside('cd .. && touch y') })
  // A question would keep it from answering.
  await until(() => answers().length === 2)
  assert.deepEqual(answers(), ['{"effect":"allow"}', '{"effect":"allow"}'])
})
