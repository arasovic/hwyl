import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { proofOf } from '../lib/gate.mjs'
import { SESSION_IDS } from '../lib/marks.mjs'

const root = mkdtempSync(join(tmpdir(), 'opencode-joined-'))
const home = join(root, 'hwyl')
const write = (path, value) => (mkdirSync(join(path, '..'), { recursive: true }), writeFileSync(path, JSON.stringify(value)))
// The session joins. The service of OpenCode hands on the names of the chats that it was started from.
const left = Object.fromEntries(SESSION_IDS.map(([, name]) => [name, 'left-over']))
const env = { ...left, OPENCODE_SESSION_ID: 'ses_j', PATH: process.env.PATH, HOME: root, HWYL_HOME: home }
execFileSync(process.execPath, [fileURLToPath(new URL('../bin/hwyl', import.meta.url)), 'join'], { cwd: root, env, stdio: 'pipe' })
// It still has to answer a message, so what its settings ask about goes to the page too.
write(join(home, 'messages', '1.json'), { id: '1', at: Date.now(), from: 'user', to: ['opencode-ses_j'] })
// This one is in Hwyl too, and no message waits for it.
write(join(home, 'members', 'opencode-ses_idle.json'), {})
// The plugin that looks into a folder. With "?words" the answer of the page is what the test says.
const pluginFor = async (folder, more = '') => {
  process.env.HWYL_HOME = folder
  return (await import(`../connectors/opencode/joined/index.js${more}`)).default
}
let ask
globalThis.askInTest = (...question) => ask(...question)
const words = `export * from '${new URL('../lib/gate.mjs', import.meta.url)}'; export const verdictOn = askInTest`
registerHooks({ resolve: (name, context, next) => (name.endsWith('gate.mjs') && context.parentURL.endsWith('?words') ? { url: 'data:text/javascript,' + words, shortCircuit: true } : next(name, context)) })

// Stands for the page of Hwyl, which gate.test.mjs has. It tells of each question, and the test answers.
const page = { key: 'k', canProve: true }
let isSeen = false
const hwyl = createServer((request, response) => {
  const { pathname, searchParams } = new URL(request.url, 'http://hwyl')
  if (pathname === '/api/hook') return hwyl.emit('asked', response)
  response.writeHead(pathname === '/api/proof' || isSeen ? 200 : 400).end(proofOf(page, searchParams.get('of') ?? ''))
})
await once(hwyl.listen(0, '127.0.0.1'), 'listening')
page.port = hwyl.address().port
write(join(home, 'page.json'), page)
after(() => {
  hwyl.close()
  hwyl.closeAllConnections()
  rmSync(root, { recursive: true })
})

// Stands for OpenCode: a hook that fails refuses the call, and then its settings have an effect for what the call does.
async function load(plugin) {
  const hooks = {}
  const hook = (name, run) => (hooks[name] = run)
  const events = new Readable({ objectMode: true, read() {} })
  const get = async ({ sessionID }) => ({ parentID: sessionID === 'ses_helper' ? 'ses_j' : undefined })
  await plugin.setup({ tool: { hook }, permission: { hook }, session: { get }, event: { subscribe: () => events } })
  let count = 0
  async function use(tool, input, { effect = 'allow', session = 'ses_j', message = 'msg_' + ++count, resources = [input.command ?? '*'], ...more } = {}) {
    // Some models count their calls anew in each message.
    const call = { sessionID: session, messageID: message, id: 'call_1' }
    try {
      await hooks['execute.before']({ tool, input, ...call })
    } catch (error) {
      if (error.name === 'Error') return 'refused'
      throw error
    }
    const event = { action: tool, resources, effect, sessionID: session, source: call, ...more }
    await hooks.evaluate(event)
    return { allow: 'runs', ask: 'asks', deny: 'refused' }[event.effect]
  }
  return { use, events }
}

const PUSH = { command: 'git push' }
// A script that uses the API of OpenCode.
const SCRIPT = { action: 'shell', resources: ['opencode api post /api/x'], metadata: { method: 'POST' } }
const REPLY = "hwyl reply 1-ab <<'EOF'\ngit push?\nEOF"
const TELL = "hwyl tell --to claude <<'EOF'\nPlease change it\nEOF"

test('OpenCode: in a session that the user opened, a risky call runs only after a clear yes on the page', async () => {
  const { use } = await load(await pluginFor(home, '?words'))
  const asked = []
  let word
  ask = async (...question) => (asked.push(question), word)
  const calls = [['shell', PUSH], ['shell', PUSH, 'ask'], ['shell', PUSH, 'deny'], ['shell', { command: 'ls' }, 'ask'], ['shell', { command: REPLY }, 'ask'], ['shell', { command: 'ls\n' + TELL }, 'ask'], ['execute', {}, 'allow', { ...SCRIPT, session: 'ses_idle' }]]
  for (const [said, ...expected] of [
    // The settings of the user allow a push, ask about it and deny it. They ask about "ls", an answer to Hwyl and a message to
    // another agent. They allow the script.
    ['yes', 'runs', 'runs', 'refused', 'runs', 'runs', 'asks', 'runs'],
    ['no', 'refused', 'refused', 'refused', 'refused', 'runs', 'refused', 'refused'],
    ['app', 'asks', 'asks', 'refused', 'asks', 'runs', 'asks', 'asks'],
    // This comes only for a tool of a server, when Hwyl is closed.
    ['free', 'runs', 'asks', 'refused', 'asks', 'runs', 'asks', 'refused'],
    ...['lost', 'off', 'a new word'].map(word => [word, 'refused', 'refused', 'refused', 'asks', 'runs', 'asks', 'refused']),
  ]) {
    word = said
    const results = []
    for (const [tool, input, effect, more] of calls) results.push(await use(tool, input, { effect, ...more }))
    assert.deepEqual(results, expected, word)
  }

  // The user sees who asks, all that would run, and where.
  for (const [about, place, detail, ...call] of [
    ['git push', ' in ../x', 'git push', 'shell', { ...PUSH, workdir: '../x' }, { session: 'ses_helper' }],
    ['notes_write', '', '{"text":"hi"}', 'notes_write', { text: 'hi' }],
    // OpenCode names only a part of a command.
    ['shell', ' in src', 'cd sub && ls', 'shell', { command: 'cd sub && ls', workdir: 'src' }, { effect: 'ask', resources: ['ls'] }],
    ['opencode api post /api/x', '', 'opencode api post /api/x', 'execute', {}, SCRIPT],
  ]) {
    asked.length = 0
    await use(...call)
    const seen = asked.map(([folder, member, { command, tool, title, detail }]) => [folder, member, command ?? tool, / in \S+$|$/.exec(title)[0], detail])
    assert.deepEqual(seen, [[home, 'opencode-ses_j', about, place, detail]])
  }

  // All else goes on as OpenCode has it, in Hwyl and in every other session.
  asked.length = 0
  assert.equal(await use('shell', { command: 'ls' }), 'runs')
  for (const [effect, result] of [['allow', 'runs'], ['ask', 'asks']]) assert.equal(await use('shell', PUSH, { effect, session: 'ses_other' }), result)
  assert.deepEqual(asked, [])
})

test('OpenCode: a turn that ends takes its questions off the page and nothing of it runs, while a helper goes on', { timeout: 10_000 }, async () => {
  const { use, events } = await load(await pluginFor(home))
  async function start(session, message) {
    const isAsked = once(hwyl, 'asked')
    const call = use('shell', PUSH, { session, message })
    return { call, answer: (await isAsked)[0] }
  }
  const helper = await start('ses_helper', 'msg_helper')
  for (const type of ['session.step.ended', 'session.step.failed']) {
    const { call, answer } = await start('ses_j', type)
    const isGone = once(answer, 'close')
    events.push({ type, data: { assistantMessageID: type } })
    assert.equal(await call, 'refused')
    await isGone
  }
  helper.answer.end('{"yes":true}')
  assert.equal(await helper.call, 'runs')
})

test('OpenCode: while no browser shows the page, a message to another agent needs a yes in OpenCode, in every session', async () => {
  const { use } = await load(await pluginFor(home))
  for (const [isShown, result] of [[false, 'asks'], [true, 'runs']]) {
    isSeen = isShown
    for (const session of ['ses_j', 'ses_helper', 'ses_other']) assert.equal(await use('shell', { command: 'ls\n' + TELL }, { session, resources: ['ls', TELL] }), result, session)
    assert.equal(await use('shell', { command: TELL }, { effect: 'deny' }), 'refused')
  }
})

test('OpenCode: a message goes only into a service whose part of Hwyl asks here, and a stranger on its port hears nothing', async t => {
  const theirs = { same: (await pluginFor(home + '/', '?same')).id, other: (await pluginFor(root, '?other')).id }
  await pluginFor(home)
  const { push } = await import('../connectors/opencode/opencode.mjs')
  const heard = []
  let service
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', chunk => (body += chunk)).on('end', () => {
      heard.push(body)
      const data = request.url.startsWith('/api/plugin') ? [{ id: service.id, state: { status: service.status } }] : { id: 'ses_j', location: { directory: root }, time: { archived: service.archived } }
      response.end(JSON.stringify({ data }))
    })
  })
  await once(server.listen(0, '127.0.0.1'), 'listening')
  t.after(() => server.close())
  Object.assign(process.env, { OPENCODE_CLI_PATH: process.execPath, XDG_STATE_HOME: root })
  // No system gives a process this number.
  const GONE = 2 ** 22 + 1
  for (const [error, change] of [
    [undefined, {}],
    [/looks into/, { id: theirs.other }],
    [/does not have the part of Hwyl/, { status: 'failed' }],
    [/archived/, { archived: 1 }],
    [/not running/, { pid: GONE }],
  ]) {
    service = { id: theirs.same, status: 'active', pid: process.pid, ...change }
    write(join(root, 'opencode', 'service.json'), { url: `http://127.0.0.1:${server.address().port}`, password: 'made up', pid: service.pid })
    heard.length = 0
    if (error) await assert.rejects(push('ses_j', 'hi'), error)
    else await push('ses_j', 'hi')
    assert.deepEqual(heard.filter(Boolean), error ? [] : ['{"text":"hi","delivery":"queue"}'])
    if (service.pid === GONE) assert.deepEqual(heard, [])
  }
})
