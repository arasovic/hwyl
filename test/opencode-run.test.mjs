import assert from 'node:assert/strict'
import { once } from 'node:events'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'

import { run } from '../connectors/opencode/run.mjs'
import { aboutOf, DIES, keepsPromises } from './promises.mjs'

// Stands for the server of OpenCode, see promises.mjs. As the real one it asks the plugin before each call, and again for all that it
// checks while the call runs, where it knows what a script does by the id of the script. The settings of this user ask about all of
// that, unless a call says something else: "effect", or what they "insist" on after the plugin.
const STAND_IN = String.raw`#!/usr/bin/env node
if (process.argv[2] === '--version') return console.log('opencode v2.6.7')
const fs = require('node:fs')
const { join, resolve } = require('node:path')
const { SESSIONS, HOME, PLUGIN = 'active', NO_LIST, OPENCODE_SERVER_PASSWORD, OPENCODE_CONFIG_CONTENT } = process.env
const load = id => JSON.parse(fs.readFileSync(join(SESSIONS, id)))
const save = session => (fs.writeFileSync(join(SESSIONS, session.id), JSON.stringify(session)), session)
let count = 0
const newId = () => process.pid + '_' + ++count

async function hooksIn(directory) {
  const hooks = {}, hook = async (name, run) => (hooks[name] = run)
  // The last plugin has the last word, and that of the user must still be there.
  const { plugins: [, path], automations } = JSON.parse(OPENCODE_CONFIG_CONTENT)
  // The background service of the user runs these already.
  if (automations) throw new Error('the automations run twice')
  const { default: plugin } = await import(join(path, 'index.js'))
  await plugin.setup({ location: { directory }, tool: { hook }, permission: { hook }, session: { hook } })
  return hooks
}

const ran = [], asks = new Map()
let current, form, report
async function use(sessionID, tool, input, { folder = load(sessionID).location.directory, effect = 'ask', beside, insists } = {}) {
  const own = current, hooks = await hooksIn(folder), messageID = newId(), source = { type: 'tool', messageID, id: 'call_1' }
  // Some models count their calls anew in each message.
  let calls = 0
  const before = (tool, input) => hooks['execute.before']({ tool, input, sessionID, messageID, id: 'call_' + ++calls })
  async function check(action, resources, metadata) {
    const event = { action, resources, metadata, effect, sessionID, source }
    await hooks.evaluate(event)
    if (insists && event.effect === 'allow') event.effect = 'ask'
    if (event.effect === 'ask') event.effect = await new Promise(decide => asks.set(newId(), { decide, request: { action, resources, source, ...insists } }))
    if (event.effect !== 'allow') throw new Error('refused')
  }
  const edit = path => check('edit', [resolve(folder, path.replace('~', HOME))])
  const work = {
    async shell({ command, workdir = '' }) {
      const [away] = /\.\.[\w/]*/.exec(command + ' ' + workdir) ?? []
      if (away) await check('external_directory', [resolve(folder, away) + '/*'])
      await check('shell', String(command).split(' && '))
    },
    read: () => check('external_directory', [resolve(folder, '..') + '/*']),
    write: ({ path }) => edit(path),
    // The server of this tool wants a form filled in.
    notes_write: () => new Promise(resolve => (form = resolve)),
    execute: ({ code = '' }) => new (async () => {}).constructor('tools', 'Bun', 'fetch', 'check', code)(tools, { write: edit }, (url, { method }) => (url.startsWith('opencode:') ? check('shell', ['opencode api post ' + url.slice(11)], { method }) : check('webfetch', [url], { method })), check),
  }
  const tools = Object.fromEntries(Object.keys(work).map(name => [name, async input => (await before(name, input), work[name](input))]))
  try {
    await before(tool, input)
    if (beside) await before(...beside)
    await (work[tool] ?? (() => check(tool, ['*'])))(input)
  } catch (error) {
    return error.name === 'Error' ? 'refused' : String(error)
  }
  // This takes for granted that the real one drops the calls of a turn that is stopped, whatever Hwyl says to them later.
  if (current !== own) return 'stopped'
  ran.push(tool)
  return 'ran'
}

const messages = [], active = new Set(), shells = new Set()
const say = (type, more) => messages.push({ id: newId(), type, time: { completed: 1 }, content: [], ...more })
const answer = text => (say('assistant', { content: [{ type: 'text', text }] }), say('idle', { outcome: 'succeeded' }))
async function answerTo(id, text) {
  if (text === 'die') return ${DIES}
  if (text === 'gate') return JSON.stringify({ url: process.env.HWYL_OPENCODE_GATE, secrets: ['HWYL_OPENCODE_TOKEN', 'OPENCODE_SERVER_PASSWORD'].filter(name => name in process.env) })
  if (text === 'what ran?') return ran.join(' ') || 'nothing'
  if (text === 'what runs?') return [...active, ...shells].filter(other => other !== id).join(' ') || 'nothing'
  if (text.startsWith('use ')) return use(id, ...JSON.parse(text.slice(4)))
  if (text.startsWith('all ')) {
    const said = []
    for (const call of JSON.parse(text.slice(4))) said.push(await use(id, ...call))
    return JSON.stringify(said)
  }
  if (!text.startsWith('help')) return 'heard ' + text
  say('assistant', { content: [{ type: 'tool', id: newId(), name: 'subagent', state: { status: 'completed', metadata: { status: 'running', sessionID: 'kid' } } }] })
  if (text === 'help for ever') return void (active.add('kid'), shells.add('watcher'))
  report = () => (say('synthetic', { metadata: { source: 'subagent', childID: 'kid' } }), answer('the helper is done'))
  return 'a helper looks'
}
async function turn(id, text) {
  const own = (current = {})
  active.add(id)
  const said = await answerTo(id, text)
  if (current !== own || said === undefined) return
  answer(said)
  active.delete(id)
}

async function handle(method, [what, id, part, item], query, body) {
  if (what === 'plugin') return (await hooksIn(query.get('location[directory]')), [{ id: 'hwyl-gate', state: { status: PLUGIN } }])
  if (what === 'model') return {}
  // To end a command takes a moment.
  if (what === 'shell' && method === 'DELETE') await new Promise(resolve => setTimeout(resolve, 400))
  if (what === 'shell') return method === 'DELETE' ? shells.delete(id) : [...shells].map(id => ({ id, status: 'running' }))
  if (id === 'active') return Object.fromEntries([...active].map(id => [id, {}]))
  if (!id && method === 'GET') return NO_LIST ? load('no list') : fs.readdirSync(SESSIONS).map(load)
  // Hwyl can be killed after each request, so a side chat that is not a fork has its mark from the first one on.
  if (!id) return body.title === 'Hwyl side chat' && !body.metadata ? load('no mark') : save({ id: newId(), ...body })
  if (part === 'fork') return save({ ...load(id), id: newId() })
  // Without this mark the OpenCode of the user could take over the turn, and nobody would be asked.
  if (part === 'prompt') return load(id).metadata.codemodeAgent.childID === id && void turn(id, body.text)
  if (part === 'message') {
    const found = messages.toReversed()
    if (found[0]?.type === 'idle') report = void report?.()
    return found
  }
  if (part === 'interrupt') {
    const isWorking = active.delete(id)
    if (id === 'kid') return
    if (isWorking) say('idle', { outcome: 'interrupted' })
    current = undefined
    // One more call, which was on its way already. The session shows if it ran.
    return (await use(id, 'shell', { command: 'ls' })) === 'ran' && save({ ...load(id), isLate: true })
  }
  if (part === 'permission') return item ? (asks.get(item).decide(body.decision === 'once' ? 'allow' : 'deny'), asks.delete(item)) : [...asks].map(([id, { request }]) => ({ id, ...request }))
  if (part === 'form') return item ? (form = void form()) : form ? [{ id: 'form' }] : []
  if (method === 'DELETE') return fs.rmSync(join(SESSIONS, id))
  return method === 'PATCH' ? save({ ...load(id), ...body }) : load(id)
}
const server = require('node:http').createServer((request, response) => {
  let body = ''
  request.on('data', chunk => (body += chunk)).on('end', async () => {
    if (request.headers.authorization !== 'Basic ' + btoa('opencode:' + OPENCODE_SERVER_PASSWORD)) return response.writeHead(401).end()
    const { pathname, searchParams } = new URL(request.url, 'http://x')
    try {
      response.end(JSON.stringify({ data: await handle(request.method, pathname.split('/').slice(2), searchParams, body && JSON.parse(body)) }))
    } catch ({ message }) {
      response.writeHead(500).end(JSON.stringify({ message }))
    }
  })
})
server.listen(0, '127.0.0.1', () => console.log(JSON.stringify({ url: 'http://127.0.0.1:' + server.address().port })))
process.stdin.on('end', () => process.exit()).resume()
`
const root = realpathSync(mkdtempSync(join(tmpdir(), 'opencode-run-')))
// What lies next to the project is not temporary here.
mkdirSync((process.env.TMPDIR = join(root, 'tmp')))
const [project, sessions] = ['shop', 'sessions'].map(name => join(root, name))
for (const folder of [project, sessions]) mkdirSync(folder)
writeFileSync(join(root, 'opencode'), STAND_IN)
chmodSync(join(root, 'opencode'), 0o755)
Object.assign(process.env, { HWYL_HOME: join(root, 'hwyl'), OPENCODE_CLI_PATH: join(root, 'opencode'), OPENCODE_CONFIG_CONTENT: '{ "plugins": ["mine",], "automations": true } // of the user', SESSIONS: sessions })
const { answerAsk, askJoined, openAsks } = await import('../lib/host.mjs')
const { addMember, createChat } = await import('../lib/room.mjs')

const agents = []
const open = async options => {
  const agent = await run({ cwd: project, ask: () => false, ...options })
  agents.push(agent)
  return agent
}
after(async () => {
  await Promise.all(agents.map(agent => agent.close()))
  rmSync(root, { recursive: true })
})

const all = calls => 'all ' + JSON.stringify(calls)
const write = path => ['write', { path }]
const script = code => ['execute', { code }]
// What the user reads first in each question, and the calls that it comes from.
const ASKED = [
  // OpenCode can take "gpu:" for another computer, and takes a URL for the name of a folder.
  ...['../x', '../other/.opencode/x', '~/x', '.git/config', '.opencode/x', 'opencode.json', 'opencode.jsonc', 'gpu:~/x', 'gpu:/../../other/x', 'gpu:\\x', 'gpu:C:\\x', `file:../../..${project}/x`].map(path => [['once: ' + path], ...write(path)]),
  [['outside other: ../other/x'], ...write('../other/x')],
  [['once: ../other/x'], 'write', { path: '../other/x', machine: 'other' }],
  // The session that calls works in another folder.
  [[`once: In ${root}:`], ...write('x'), { folder: root }],
  ...['*** Add', ' *** Update', '*** Delete'].map(head => [['outside other: ../other/x'], 'patch', { patchText: head + ' File: ../other/x' }]),
  // OpenCode reads a name up to the line feed.
  [['once: x\r/../../x'], 'patch', { patchText: '*** Update File: x\n*** Move to: x\r/../../x' }],
  [['once: {"patchText":"no file"}'], 'patch', { patchText: 'no file' }],
  [['git push on other in /x'], 'shell', { command: 'git push', machine: 'other', workdir: '/x' }],
  [['shell: {"command":"ls","machine":"other"}'], 'shell', { command: 'ls', machine: 'other' }],
  [['shell: {"command":"ls","workdir":"gpu:~/x"}'], 'shell', { command: 'ls', workdir: 'gpu:~/x' }],
  [['once: cd .. && make'], 'shell', { command: 'cd .. && make' }],
  [['external_directory other: cd ../other && make'], 'shell', { command: 'cd ../other && make' }],
  [[`outside other: ${root}/other/x`], 'shell', { command: 'cd ../other && touch x' }, { effect: 'allow' }],
  [[`once: In ${root}:`], 'shell', { command: 'touch x', workdir: '..' }],
  [[`once: ${project}/../other/.opencode/x`], 'shell', { command: 'touch ../other/.opencode/x' }, { effect: 'allow' }],
  [['cd .. && git push'], 'shell', { command: 'cd .. && git push' }],
  [['external_directory other: cd ../other && make'], ...script('await tools.shell({ command: "cd ../other && make" })')],
  // These also need the user when the settings allow everything. The first two can also answer what OpenCode asks.
  [['opencode api POST /api/x'], 'shell', { command: 'opencode api POST /api/x' }, { effect: 'allow' }],
  [['opencode api post /api/x'], ...script('await fetch("opencode:///api/x", { method: "POST" })'), { effect: 'allow' }],
  [['once: ../x', `once: ${root}/y`], ...script('await tools.write({ path: "../x" }); await Bun.write("../y")'), { effect: 'allow' }],
  [['fetch POST: {"method":"POST"}'], ...script('await fetch("https://x.invalid", { method: "POST" })'), { effect: 'allow' }],
  // OpenCode names only a part of the command here.
  [['cd src && ls'], 'shell', { command: 'cd src && ls' }, { insists: { resources: ['ls'] } }],
]
const FREE = [
  // Not each colon is one of a computer.
  write('todo:x'),
  write('src/a:~x'),
  script('await Bun.write("x")'),
  // Outside the project: it only reads, the settings allow it, or it is the read next to a command.
  ['shell', { command: 'cd .. && cat x' }],
  ['shell', { command: 'cd .. && make' }, { effect: 'allow' }],
  ['read', { path: '../x' }, { beside: ['shell', { command: 'cd .. && make' }] }],
]
const NEVER = [
  // The settings of the user say no.
  [...script('await Bun.write("../x")'), { effect: 'deny' }],
  // What cannot be read: a call, what is checked in it, and what the settings insist on.
  write({ toString: null }),
  [...script('await check("edit")'), { effect: 'allow' }],
  ['shell', { command: 'ls' }, { insists: { resources: null } }],
  // Nobody would see the question of the agent, and in another folder Hwyl would look for its files in the wrong place.
  ['question', {}],
  ['cd', { path: '..' }],
]

// Side by side, because most of the time they wait for Hwyl to look at the server again. When Hwyl waits for good, the time ends it.
describe('OpenCode as an agent that Hwyl starts', { concurrency: 8, timeout: 60_000 }, () => {
  keepsPromises('OpenCode', {
    open,
    asked: [['git push', 'shell', { command: 'git push' }], ['notes_write', 'notes_write', { text: 'hi' }]],
    unread: [['shell', { script: 'git push' }]],
    free: [['shell', { command: 'pnpm test' }]],
    reads: [['read', { path: '../x' }], ['shell', { command: 'git log' }]],
    writes: [['write', { path: 'x' }], ['shell', { command: 'touch x' }]],
  })

  test('OpenCode: what leaves the project or this computer needs a yes, also in a script, and an "always" is for that agent only', async () => {
    const about = question => (question.command ? question.command + /( on \S+)?( in \S+)?$/.exec(question.title)[0] : `${aboutOf(question)}: ${question.detail.split('\n')[0]}`)
    const { id: chat } = createChat({ cwd: project, title: 'Shop' })
    for (const choice of ['always', 'no']) {
      const { id } = addMember({ tool: 'opencode', session: choice, chat, cwd: project })
      const questions = []
      const ask = question => {
        questions.push(about(question))
        const answer = askJoined(id, question)
        for (const { id } of openAsks()) answerAsk(id, choice)
        return answer
      }
      const yes = choice === 'always'
      const expected = [...ASKED.map(([, ...call]) => [yes, call]), ...FREE.map(call => [true, call]), ...NEVER.map(call => [false, call])].map(([isRun, call]) => [isRun ? 'ran' : 'refused', call])
      const said = JSON.parse((await (await open({ ask })).send(all(expected.map(([, call]) => call)))).text)
      assert.deepEqual(said.map((word, at) => [word, expected[at][1]]), expected)
      assert.deepEqual(questions, ASKED.flatMap(([abouts]) => (yes ? abouts : abouts[0])))
    }
  })

  test('OpenCode: without a clear answer of Hwyl nothing runs, and what the agent starts cannot give one', async t => {
    let session
    const agent = await open({ onSession: id => (session = id) })
    for (const old of [undefined, session]) await assert.rejects(open({ session: old, env: { PLUGIN: 'failed' } }), /did not load the part of Hwyl that asks you/)
    const { url, secrets } = JSON.parse((await agent.send('gate')).text)
    assert.deepEqual(secrets, [])
    assert.equal((await fetch(url, { method: 'POST', headers: { authorization: 'guessed' }, body: '{}' })).status, 403)

    let answer
    const gate = createServer((request, response) => request.resume().on('end', () => answer(response)))
    await once(gate.listen(0, '127.0.0.1'), 'listening')
    t.after(() => gate.close())
    Object.assign(process.env, { HWYL_OPENCODE_GATE: `http://127.0.0.1:${gate.address().port}`, HWYL_OPENCODE_TOKEN: 'made up' })
    const hooks = {}
    const hook = (name, run) => (hooks[name] = run)
    await (await import('../connectors/opencode/hosted/index.js')).default.setup({ location: {}, tool: { hook }, permission: { hook }, session: { hook } })
    for (const [what, say, ...expected] of [
      ['a clear one', response => response.end(' {}'), 'runs', 'allow'],
      ['another status', response => response.writeHead(403).end('{}'), 'refused', 'deny'],
      ['no JSON', response => response.end('<html>'), 'refused', 'deny'],
      ['half of one', response => response.writeHead(200, { 'content-length': 9 }).write('{}', () => response.destroy()), 'refused', 'deny'],
      ['none', response => response.destroy(), 'refused', 'deny'],
    ]) {
      answer = say
      const event = { effect: 'allow' }
      const call = await hooks['execute.before']({}).then(() => 'runs', () => 'refused')
      await hooks.evaluate(event)
      assert.deepEqual([call, event.effect], expected, what)
    }
  })

  test('OpenCode: the answer waits for a helper, and Stop ends helpers and commands in the background', async () => {
    const isAway = Promise.withResolvers()
    let session
    const agent = await open({ onSession: id => (session = id), onEvent: () => isAway.resolve() })
    const turn = agent.send('help for ever')
    await isAway.promise
    agent.interrupt()
    assert.equal((await turn).status, 'aborted')
    assert.equal((await agent.send('what runs?')).text, 'nothing')
    assert.equal((await agent.send('help')).text, 'the helper is done')
    await agent.close()
    // No call ran while it closed, and nothing keeps the OpenCode of the user from the session.
    assert.deepEqual(JSON.parse(readFileSync(join(sessions, session))), { id: session, location: { directory: project }, metadata: {} })
  })

  test('OpenCode: a side chat works in a copy that goes at the end, or with the next start when Hwyl was killed', async () => {
    const folder = join(root, 'asides')
    mkdirSync(folder)
    const store = session => writeFileSync(join(folder, session.id), JSON.stringify(session))
    const saved = () => readdirSync(folder).sort().map(name => JSON.parse(readFileSync(join(folder, name))))
    const start = (options, NO_LIST = '') => open({ session: 'main', env: { SESSIONS: folder, NO_LIST }, ...options })
    const title = 'Hwyl side chat'
    const location = { directory: project }
    // No system gives a process this number.
    const killed = { hwylAside: 2 ** 22 + 1 }
    // Next to that session, the user has one with the title of a side chat, and a fork that they made of a side chat.
    const own = [{ id: 'main', title: 'Shop', location, metadata: { theirs: 1 } }, { id: 'same', title, location }, { id: 'theirs', title: title + ' (fork #1)', location, metadata: killed }]
    own.forEach(store)

    const questions = []
    const aside = await start({ isAside: true, ask: question => questions.push(question) })
    const [copy, ...others] = saved()
    assert.deepEqual([copy, others], [{ id: copy.id, title, location, metadata: { theirs: 1, hwylAside: process.pid }, archived: true }, own])
    // What a script does by itself, what the settings insist on, and another computer.
    const { text } = await aside.send(all([
      [...script('await Bun.write("x")'), { effect: 'allow' }],
      [...script('await fetch("https://x.invalid", { method: "POST" })'), { effect: 'allow' }],
      ['shell', { command: 'ls' }, { insists: { resources: ['ls'] } }],
      ['shell', { command: 'ls', machine: 'other' }],
    ]))
    assert.deepEqual([text, questions], ['["refused","refused","refused","refused"]', []])

    // Another start leaves it alone, also one that cannot look for what was left.
    for (const NO_LIST of ['', '1']) await (await start({}, NO_LIST)).close()
    assert.equal(saved().length, 4)
    await aside.close()
    assert.deepEqual(saved(), own)
    store({ ...copy, metadata: killed })
    await (await start()).close()
    assert.deepEqual(saved(), own)
  })
})
