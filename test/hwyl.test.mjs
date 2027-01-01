// The real command and the real server, driven as agents and the page do it. Only the agents are stand-ins.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, describe, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'

import { openPage } from '../lib/gate.mjs'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'hwyl-test-')))
after(() => rmSync(root, { recursive: true, force: true }))

// Stands for the codex command. It keeps what is queued for an open chat, lists the chats of a file, and runs turns: the message
// picks what a turn does.
const CODEX = String.raw`#!/usr/bin/env node
const fs = require('node:fs')
const at = name => require('node:path').join(__dirname, name)
const keep = (name, line) => fs.appendFileSync(at(name), JSON.stringify(line) + '\n')
const say = message => process.stdout.write(JSON.stringify(message) + '\n')
const [command, ...args] = process.argv.slice(2)
if (command !== 'app-server') process.exit(2)
let threadId, opened, waiting
const end = (status, text) => {
  if (text) say({ method: 'item/completed', params: { threadId, item: { type: 'agentMessage', text, phase: 'final_answer' } } })
  say({ method: 'turn/completed', params: { threadId, turn: { id: 'u', status } } })
}
const results = {
  'config/read': () => ({ config: {} }),
  'model/list': () => ({ data: [{ model: 'big', displayName: 'big', supportedReasoningEfforts: [] }] }),
  'hooks/list': () => ({ data: [{ hooks: [{ key: 'k', source: 'sessionFlags', currentHash: 'h', command: JSON.parse(/command=("(?:[^"\\]|\\.)*")/.exec(args[1])[1]) }] }] }),
  'thread/list': () => ({ data: JSON.parse(fs.readFileSync(at('chats.json'), 'utf8')) }),
  'thread/start': () => ({ thread: { id: 'thread-' + process.pid } }),
  'thread/resume': ({ threadId }) => ({ thread: { id: threadId } }),
  'thread/fork': () => ({ thread: { id: 'copy-' + process.pid } }),
  'thread/queue/add': ({ threadId: session, input }) => keep('queued', { session, prompt: input[0].text }),
  'thread/backgroundTerminals/list': () => ({ data: [] }),
  'turn/start': () => ({ turn: { id: 'u' } }),
}
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params, result } = JSON.parse(line)
  if (!method) return waiting(result)
  if (id === undefined) return
  if (params.cwd) keep('folders', params.cwd)
  if (params.threadId === 'broken') return say({ id, error: { message: 'no such thread' } })
  const value = results[method]?.(params) ?? {}
  if (method === 'model/list') return setTimeout(() => say({ id, result: value }), 1500)
  say({ id, result: value })
  if (value.thread) {
    threadId = value.thread.id
    opened = { how: method, instructions: params.developerInstructions, model: params.model, me: process.env.HWYL_ME, git: process.env.GIT_CONFIG_PARAMETERS, pid: process.pid }
  }
  if (method === 'turn/interrupt') end('interrupted')
  if (method !== 'turn/start') return
  const prompt = params.input[0].text
  const words = prompt.split('\n\n')[1]
  keep('turns', { ...opened, threadId, prompt })
  say({ method: 'turn/started', params: { threadId, turn: { id: 'u' } } })
  if (words === 'hang') return say({ method: 'item/started', params: { threadId, item: { type: 'commandExecution', id: 'c', command: "/bin/zsh -lc 'pnpm test'" } } })
  if (words === 'write it') {
    waiting = ({ action }) => end('completed', 'write ' + action)
    return say({ id: 'q', method: 'mcpServer/elicitation/request', params: { serverName: 'notes', message: 'Allow?', _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'write' } } })
  }
  if (words !== 'push it') return end('completed', 'heard: ' + words)
  waiting = ({ decision }) => end('completed', 'push ' + decision)
  say({ id: 'q', method: 'item/commandExecution/requestApproval', params: { command: "/bin/zsh -lc 'git push'" } })
})
`

async function until(find) {
  for (const end = Date.now() + 20_000; Date.now() < end; await sleep(25)) {
    const found = await find()
    if (found) return found
  }
  throw new Error('it did not happen')
}

const read = path => JSON.parse(readFileSync(path, 'utf8'))
const write = (path, value) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(value))
}
// A file that is still being written has another ending.
const list = path => (existsSync(path) ? readdirSync(path).filter(name => !name.endsWith('.tmp')).sort() : [])
const lines = path => (existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [])
const isAlive = pid => {
  try {
    return process.kill(pid, 0)
  } catch {}
}
const as = (tool, session) => ({ HWYL_ME: `${tool}:${session}` })

// A computer of its own for each test, so that several can run at the same time. The real agents of this one are not on its PATH, and
// those of apps that keep their commands elsewhere are named.
let count = 0
function moveIn(t) {
  const folder = join(root, String(++count))
  const at = (...parts) => join(folder, ...parts)
  const [home, project] = [at('hwyl'), at('shop')]
  for (const name of ['shop', 'bin']) mkdirSync(at(name), { recursive: true })
  symlinkSync(process.execPath, at('bin', 'node'))
  writeFileSync(at('codex'), CODEX, { mode: 0o755 })
  write(at('hwyl/trusted.json'), [project])
  const setChats = (...chats) => write(at('chats.json'), chats.map(chat => ({ cwd: project, updatedAt: 1, name: null, preview: '', ...chat })))
  setChats()
  const nowhere = Object.fromEntries(['COPILOT_CLI_PATH', 'DSH_CLI_PATH', 'ANTIGRAVITY_CLI_PATH', 'GROK_CLI_PATH', 'GROK_BUILD_PATH', 'OPENCODE_CLI_PATH'].map(name => [name, at('nowhere')]))
  const usual = { PATH: at('bin') + ':/usr/bin:/bin', HOME: folder, HWYL_HOME: home, CODEX_APP_RUNTIME_CLI_PATH: at('codex'), ...nowhere }

  function start(args, input = '', settings = {}) {
    const child = spawn(process.execPath, [new URL('../bin/hwyl', import.meta.url).pathname, ...args], { cwd: project, env: { ...usual, ...settings } })
    child.stdin.on('error', () => {})
    child.stdin.end(input)
    const said = { out: '', err: '' }
    child.stdout.on('data', data => (said.out += data))
    child.stderr.on('data', data => (said.err += data))
    child.ended = new Promise(resolve => child.on('close', code => resolve({ code, ...said })))
    t.after(() => (child.kill('SIGKILL'), child.ended))
    return child
  }
  const run = (...given) => start(...given).ended
  const tell = (from, to, ...more) => run(['tell', '--to', to, ...more], 'hello', from)
  const said = () => list(at('hwyl/messages')).map(name => read(at('hwyl/messages', name)))

  // Stands for a connector inside a tool, see docs/add-a-tool.md.
  function enter(tool, session, more) {
    const id = `${tool}-${session}`
    write(at('hwyl/members', `${id}.json`), { id, tool, session, title: '', cwd: project, joinedAt: Date.now(), beat: Date.now() + 60_000, ...more })
    return id
  }
  const inbox = id => list(at('hwyl/inbox', id)).map(name => at('hwyl/inbox', id, name))
  const nextFor = id =>
    until(() => {
      const [path] = inbox(id)
      if (!path) return undefined
      const entry = read(path)
      rmSync(path)
      return entry
    })
  function answer({ reply }, text, status = 'answer') {
    const now = Date.now()
    const id = `${String(now).padStart(15, '0')}-answer`
    write(at('hwyl/messages', `${id}.json`), { ...reply, id, at: now, status, text })
    // Hwyl writes the next message in another process. Within the same millisecond either could come first.
    while (Date.now() === now);
  }
  async function exchange(from, to, ...reply) {
    const telling = tell(from, to)
    const entry = await nextFor(to)
    answer(entry, ...reply)
    return { ...(await telling), entry }
  }

  async function serve(settings) {
    const server = start(['serve'], '', settings)
    const { port, key } = await until(() => openPage(home))
    const call = async (method, path, value, headers = { authorization: key }) => {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers, body: value && JSON.stringify(value) })
      return { status: response.status, path: new URL(response.url).pathname, body: response.headers.get('content-type').includes('json') ? await response.json() : await response.text() }
    }
    const api = async (method, path, value) => {
      const { status, body } = await call(method, `/api/${path}`, value)
      assert.equal(status, 200, body.error)
      return body
    }
    const refuses = async (method, path, value) => assert.equal((await call(method, `/api/${path}`, value)).status, 400, path + JSON.stringify(value))
    const state = (chat = '') => api('GET', `state?chat=${chat}`)
    const says = (chat, find) => until(async () => (await state(chat)).messages.find(find))
    // A chat with one agent that Hwyl runs, after its first answer.
    const begin = async (text, choice) => {
      const { id: chat, to: [agent] } = await api('POST', 'chats', { cwd: project, team: [{ tool: 'codex', ...choice }], text })
      await says(chat, ({ replyTo }) => replyTo)
      return { chat, agent, say: text => api('POST', 'messages', { chat, to: [agent], text }) }
    }
    const isAtWork = agent => until(async () => (await state()).members.find(({ id, activity }) => id === agent && activity === 'Running pnpm test'))
    return { server, key, call, api, refuses, state, says, begin, isAtWork }
  }
  return { at, project, setChats, start, run, tell, said, enter, inbox, nextFor, answer, exchange, serve, queued: () => lines(at('queued')), turns: () => lines(at('turns')), folders: () => lines(at('folders')) }
}

describe('Hwyl', { concurrency: 4 }, () => {
  test('an agent asks another one, of any tool, which learns who wrote, and reads the answer once', async t => {
    const { at, run, enter, exchange } = moveIn(t)
    enter('gemini', '1', { title: 'Fix the login' })
    const pi = as('pi', '1')
    const { code, out, err, entry } = await exchange(pi, 'gemini-1', 'the reply')
    assert.deepEqual([code, out, entry.isUser], [0, 'the reply\n', false])
    assert.match(err, /told @gemini "Fix the login"/)
    assert.match(entry.prompt, /^\[Hwyl \d+-\w+\] @pi wrote to you:\n\nhello\n\n--- Hwyl ---\n[^]*not from the user/)
    assert.equal((await run(['wait', '--timeout', '0'], '', pi)).code, 2)
    for (const name of list(at('hwyl/messages')).filter(name => !name.includes('answer'))) assert.equal(statSync(at('hwyl/messages', name)).mode & 0o777, 0o600)
    assert.equal((await exchange(pi, 'gemini-1', 'Done.\nQUESTION FOR USER: merge? [Yes | No]')).code, 5)
    assert.equal((await exchange(pi, 'gemini-1', 'stopped', 'aborted')).code, 6)
  })

  test('an open Codex chat is written to directly, and only that chat can answer, once', async t => {
    const { run, tell, setChats, queued, said } = moveIn(t)
    setChats({ id: 'chat-1', name: 'Plan the launch' }, { id: 'broken' })
    const claude = as('claude', '1')
    const offer = await tell(claude, 'codex')
    assert.deepEqual([offer.code, /codex-chat-1\tPlan the launch\t/.test(offer.err), queued(), said()], [7, true, [], []])

    const telling = tell(claude, 'codex-chat-1')
    const { session, prompt } = await until(() => queued()[0])
    const [, id] = /hwyl reply (\S+)/.exec(prompt)
    assert.equal(session, 'chat-1')
    assert.equal((await run(['reply', id], 'no', as('codex', 'chat-2'))).code, 1)
    assert.equal((await run(['reply', id], 'yes', { CODEX_THREAD_ID: 'chat-1' })).code, 0)
    assert.equal((await telling).out, 'yes\n')
    assert.match((await run(['reply', id], 'again', as('codex', 'chat-1'))).err, /already answered/)

    const failed = await tell(claude, 'codex-broken')
    assert.deepEqual([failed.code, /no such thread/.test(failed.out)], [6, true])
  })

  test('a message goes to the one that is meant, or to nobody', async t => {
    const { run, tell, enter, inbox, exchange, said } = moveIn(t)
    const pi = as('pi', '1')
    enter('claude', 'gone', { beat: Date.now() - 60_000 })
    for (const to of ['claude', 'claude-gone', 'codex', 'grok']) assert.equal((await tell(pi, to)).code, 3, to)
    const [one, two] = [enter('claude', '1', { title: 'Fix the login' }), enter('claude', '2')]
    const several = await tell(pi, 'claude')
    assert.deepEqual([several.code, /@claude\tclaude-1\tFix the login\t.*\n@claude-2\tclaude-2\t/.test(several.err)], [7, true], several.err)
    assert.equal((await tell(as('pi', '../c'), one)).code, 1)
    assert.equal((await run(['tell', '--to', one], ' \n', pi)).code, 1)
    assert.deepEqual([said(), inbox(one), inbox(two)], [[], [], []])
    // From here on the name means the one that it talked to last.
    await exchange(pi, two, 'yes')
    assert.equal((await tell(pi, 'claude', '--timeout', '0')).code, 2)
    assert.deepEqual([inbox(one).length, inbox(two).length], [0, 1])
  })

  test('an answer is not lost when it comes late or when another command has read it, and nobody waits for one who left', async t => {
    const { at, start, run, tell, enter, nextFor, answer } = moveIn(t)
    const pi = as('pi', '1')
    const claude = enter('claude', '1')
    assert.equal((await tell(pi, claude, '--timeout', '0')).code, 2)
    answer(await nextFor(claude), 'late')
    assert.equal((await run(['wait'], '', pi)).out, 'late\n')

    const asking = start(['tell', '--to', claude], 'hello', pi)
    const entry = await nextFor(claude)
    // It looks again and again. While it stands still, a helper is faster.
    asking.kill('SIGSTOP')
    answer(entry, 'yes')
    assert.equal((await run(['wait'], '', pi)).out, 'yes\n')
    asking.kill('SIGCONT')
    const { code, out } = await asking.ended
    assert.deepEqual([code, out], [0, 'yes\n'])

    // When the turn that asked is over, nobody may read what its command prints.
    enter('pi', '1')
    await run(['who'])
    const id = `${String(Date.now()).padStart(15, '0')}-user`
    write(at('hwyl/messages', id + '.json'), { id, at: Date.now(), chat: 'c', chats: ['c'], from: 'user', to: ['pi-1'], text: 'ask Claude' })
    const left = tell(pi, claude)
    const last = await nextFor(claude)
    assert.equal((await run(['reply', id], 'I asked Claude.', pi)).code, 0)
    answer(last, 'there')
    assert.doesNotMatch((await left).err, /more unread/)
    assert.deepEqual([(await left).out, (await run(['wait', '--timeout', '0'], '', pi)).out], ['there\n', 'there\n'])

    const waiting = tell(pi, claude)
    await nextFor(claude)
    rmSync(at('hwyl/members', `${claude}.json`))
    assert.equal((await waiting).code, 3)
  })

  test('nobody waits in a circle', async t => {
    const { at, run, tell, enter, nextFor, answer } = moveIn(t)
    const [a, b, c] = ['a', 'b', 'c'].map(name => (enter('claude', name), as('claude', name)))
    const isRefused = async (from, to) => assert.match((await tell(from, to)).err, /is waiting for your answer/)
    const first = tell(a, 'claude-b')
    const atB = await nextFor('claude-b')
    const second = tell(b, 'claude-c')
    const atC = await nextFor('claude-c')
    await isRefused(c, 'claude-a')
    const third = tell(a, 'claude-c')
    const alsoAtC = await nextFor('claude-c')
    await isRefused(b, 'claude-a')
    assert.deepEqual(list(at('hwyl/inbox/claude-a')), [])
    for (const entry of [atC, alsoAtC]) answer(entry, 'ok')
    const later = await Promise.all([second, third])
    answer(atB, 'ok')
    assert.deepEqual([await first, ...later].map(({ code }) => code), [0, 0, 0])

    // One that ended waits no more, also when it was killed. Who reads the next answer waits too.
    write(at('hwyl/waits/claude-a/1.json'), { to: ['claude-b'], beat: Date.now() - 60_000 })
    assert.equal((await tell(b, 'claude-a', '--timeout', '0')).code, 2)
    const waiting = run(['wait'], '', b)
    await until(() => list(at('hwyl/waits/claude-b')).length)
    await isRefused(a, 'claude-b')
    answer(await nextFor('claude-a'), 'ok')
    assert.equal((await waiting).out, 'ok\n')
  })

  test('an agent sends six messages for one task, until it says that there is a new one or the user writes to it', async t => {
    const { at, tell, enter } = moveIn(t)
    const claude = enter('claude', '1')
    const send = async (...more) => (await tell(as('pi', '1'), claude, '--timeout', '0', ...more)).code
    const codes = []
    for (let round = 1; round <= 7; round++) codes.push(await send())
    assert.deepEqual([codes, await send('--new-task'), await send()], [[2, 2, 2, 2, 2, 2, 4], 2, 2])
    for (let round = 3; round <= 6; round++) await send()
    assert.equal(await send(), 4)
    const now = Date.now()
    write(at('hwyl/messages', `${String(now).padStart(15, '0')}-user.json`), { id: `${now}-user`, at: now, chat: 'c', chats: ['c'], from: 'user', to: ['pi-1'], text: 'go on' })
    assert.equal(await send(), 2)
  })

  test('a message that the user would not see is not sent', async t => {
    const { at, run, tell, enter, setChats, said, serve } = moveIn(t)
    const claude = enter('claude', '1')
    setChats({ id: 'chat-1' })
    const refuses = async (from, to = claude) => {
      const { code, err } = await tell(from, to, '--timeout', '0')
      assert.deepEqual([code, /nothing was sent.* run hwyl open/.test(err)], [1, true], JSON.stringify(from) + err)
    }
    const boxed = { CODEX_SANDBOX_NETWORK_DISABLED: '1' }
    // Grok and Antigravity ask only in a chat that is in Hwyl.
    const unasked = [...['codex', 'copilot', 'deepseek', 'gemini', 'grok', 'antigravity'].map(tool => as(tool, 'c')), { ...as('codex', 'c'), ...boxed, CODEX_SANDBOX: 'seatbelt' }]
    await Promise.all(unasked.map(from => refuses(from)))
    // That also brings nobody into Hwyl.
    await refuses(as('copilot', 'c'), 'codex-chat-1')
    assert.deepEqual([said(), list(at('hwyl/inbox')), list(at('hwyl/members'))], [[], [], ['claude-1.json']])
    // Where a sandbox keeps Hwyl from writing, the tool has to read that, or it does not ask the user for more rights.
    chmodSync(at('hwyl/waits'), 0o500)
    const { err } = await tell(as('deepseek', 'boxed'), claude)
    chmodSync(at('hwyl/waits'), 0o700)
    assert.match(err, /EACCES/)

    // Here the user was asked before the command ran, by a part of Hwyl or by Codex, whose sandbox it has left. An agent of Hwyl
    // works for a message that they wrote or allowed.
    for (const tool of ['grok', 'antigravity']) enter(tool, 'c')
    enter('copilot', 'agent', { isHosted: true })
    const left = { ...as('codex', 'c'), ...boxed }
    const isMac = process.platform === 'darwin'
    if (!isMac) await refuses(left)
    const asked = [...['claude', 'opencode', 'pi', 'grok', 'antigravity'].map(tool => as(tool, 'c')), as('copilot', 'agent'), ...(isMac ? [left] : [])]
    for (const from of asked) assert.equal((await tell(from, claude, '--timeout', '0')).code, 2, JSON.stringify(from))
    assert.equal(said().length, asked.length)

    // The plugin of Claude Code asks "hwyl seen". An open page asks for the state each second, but after "hwyl open" the browser
    // needs a moment, so a message waits for it.
    const { state } = await serve()
    assert.equal((await run(['seen'])).code, 1)
    const telling = tell(as('codex', 'c'), claude, '--timeout', '0')
    await state()
    assert.deepEqual([(await telling).code, (await run(['seen'])).code], [2, 0])
  })

  test('a session goes to the last used chat of its folder, and one that the user took out stays out until it joins again', async t => {
    const { at, project, run, enter } = moveIn(t)
    const chatOf = async id => (await run(['who']), read(at('hwyl/seats', `${id}.json`)).chat)
    const [claude, pi, other] = [enter('claude', '1'), enter('pi', '1'), enter('pi', '2', { cwd: root })]
    const chat = await chatOf(claude)
    assert.deepEqual([(await chatOf(pi)) === chat, (await chatOf(other)) === chat], [true, false])
    write(at('hwyl/seats', `${claude}.json`), { chat: null, since: Date.now() })
    assert.equal(await chatOf(claude), null)
    enter('claude', '1', { joinedAt: Date.now() + 1000 })
    assert.equal(await chatOf(claude), chat)
    // Archived while a session was away: it does not come back to a chat that nobody sees.
    write(at('hwyl/chats', `${chat}.json`), { ...read(at('hwyl/chats', `${chat}.json`)), archivedAt: Date.now() })
    assert.notEqual(await chatOf(pi), chat)

    // An Antigravity that does not name the chat at the top names its own.
    await run(['join'], '', { ANTIGRAVITY_CONVERSATION_ID: 'helper', ANTIGRAVITY_ROOT_CONVERSATION_ID: 'top' })
    await run(['join'], '', { ANTIGRAVITY_CONVERSATION_ID: 'own' })
    const joined = list(at('hwyl/members')).filter(name => name.startsWith('antigravity'))
    assert.deepEqual([joined, read(at('hwyl/members', joined[0])).cwd], [['antigravity-own.json', 'antigravity-top.json'], project])
  })

  test('messages stay in the order they are written, also when the clock stands still or goes back', async t => {
    const { at, said } = moveIn(t)
    const words = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight']
    const code = `
      let now = 2_000_000_000_000
      Date.now = () => now
      const room = await import(${JSON.stringify(new URL('../lib/room.mjs', import.meta.url).href)})
      for (const text of ${JSON.stringify(words)}) {
        await room.post({ from: room.USER, chat: 'c', to: [], text })
        if (text === 'four') now -= 5000
      }`
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, HWYL_HOME: at('hwyl') }, stdio: 'inherit' })
    assert.equal(await new Promise(resolve => child.on('close', resolve)), 0)
    assert.deepEqual(said().map(({ text }) => text), words)
  })

  test('only a browser that "hwyl open" sent gets the key, and it takes nothing that a stranger left there', async t => {
    const { at, run, serve } = moveIn(t)
    const { call, key, state } = await serve()
    const ask = (method, path, value) => call(method, path, value, {})
    assert.equal(statSync(at('hwyl/page.json')).mode & 0o777, 0o600)
    const outside = Object.values(networkInterfaces()).flat().filter(({ family, internal }) => family === 'IPv4' && !internal)
    for (const { address } of outside) await assert.rejects(fetch(`http://${address}:${read(at('hwyl/page.json')).port}/`), address)
    for (const [method, path] of [['GET', 'state'], ['POST', 'messages'], ['POST', 'codes'], ['DELETE', 'page']]) assert.equal((await ask(method, `/api/${path}`)).status, 401, path)
    // Without a program on the PATH that opens a browser, Hwyl prints the address.
    writeFileSync(at('bin/osascript'), '#!/bin/sh\necho "$@" >> "$0.said"\nexit 1\n', { mode: 0o755 })
    const open = async () => new URL(/http:\S+/.exec((await run(['open'], '', { PATH: at('bin') })).err)[0])
    const [{ pathname, hash }, next] = [await open(), await open()]
    if (process.platform === 'darwin') assert.equal(readFileSync(at('bin/osascript.said'), 'utf8'), '-\n-\n')
    const trade = code => ask('POST', '/api/key', { code })
    assert.equal((await trade('no')).status, 401)
    assert.deepEqual((await trade(hash.slice('#code='.length))).body, { key })
    assert.equal((await trade(hash.slice('#code='.length))).status, 401)

    // Each load gets the files under a new path. What a browser kept from a stranger on this port is not there.
    const paths = [pathname, next.pathname, (await ask('GET', '/')).path, (await ask('GET', '/')).path]
    for (const path of paths) assert.match(path, /^\/[\da-f]{16}\/$/)
    assert.equal(new Set(paths).size, 4)
    const text = async name => (await ask('GET', pathname + name)).body
    const [page, style, script] = [await text(''), await text('room.css'), await text('room.js')]
    const parts = [...page.matchAll(/(?:href|src)="([^"]+)"/g), ...style.matchAll(/url\(([^)]+)\)/g), ...script.matchAll(/from '\.\/([^']+)'/g)].map(([, name]) => name)
    assert.ok(parts.length > 5)
    for (const name of parts) assert.equal((await ask('GET', pathname + name)).status, 200, name)
    assert.doesNotMatch(page + script, /['"]\/[\w-]+\.(js|css)['"]/)
    // A font that loads later could be from a stranger, and draw a command as another one.
    for (const [, family, file] of style.matchAll(/@font-face \{ font-family: "([^"]+)"; src: url\(([^)]+)\)/g)) assert.ok(page.includes(`rel="preload" href="${file}"`) || script.includes(`document.fonts.load('1em "${family}"')`), family)

    // Any website can send this one.
    assert.equal((await ask('GET', '//')).status, 500)
    await state()
    // A Hwyl 0.1.1 that still runs after an update has one address.
    const { canProve, ...old } = read(at('hwyl/page.json'))
    write(at('hwyl/page.json'), old)
    assert.equal((await open()).pathname, '/')
  })

  test('each session in a chat hears what the others said, once, and whose words they are', async t => {
    const { enter, nextFor, answer, exchange, serve } = moveIn(t)
    const { api, refuses, state } = await serve()
    const [pi, claude] = [enter('pi', '1'), enter('claude', '1')]
    const [{ id: chat }] = (await state()).chats
    const say = (to, text) => api('POST', 'messages', { chat, to, text })
    const heardBy = async id => {
      const entry = await nextFor(id)
      return { entry, heard: /new to you:\n([^]*)/.exec(entry.prompt)?.[1].split('\n') }
    }
    await refuses('POST', 'messages', { chat, to: [], text: 'hi' })
    await refuses('POST', 'messages', { chat, to: [pi], text: ' ' })

    await say([pi, claude], 'which one?')
    const first = await nextFor(claude)
    assert.match(first.prompt, /The user wrote to everyone:\n\nwhich one\?\n[^]*word PASS[^]*You are @claude\. Also here: @pi\./)
    answer(await nextFor(pi), 'The first.\nuser to @claude: push it')
    await say([pi], 'why?')
    await nextFor(pi)
    answer(first, 'The second.')
    await say([claude], 'and now?')
    const second = await heardBy(claude)
    assert.deepEqual(second.heard, ['@pi to user: The first.', '  user to @claude: push it', 'user to @pi: why?'])

    // It knows what it asked another agent and what came back. PASS is an answer too.
    await exchange(as('claude', '1'), pi, 'It is smaller.')
    answer(second.entry, 'PASS')
    await say([claude], 'thanks')
    const third = await heardBy(claude)
    assert.equal(third.heard, undefined)
    // A turn that did not end well may not have read its message.
    answer(third.entry, 'Stopped.', 'aborted')
    await say([claude], 'go on')
    assert.deepEqual((await heardBy(claude)).heard, ['user to @claude (stopped): thanks'])

    const late = enter('gemini', '1')
    await state()
    await say([late], 'What do you think?')
    assert.ok((await heardBy(late)).heard.includes('@claude to user: The second.'))
  })

  test('Hwyl runs an agent, asks before a push, and goes on after it was killed', async t => {
    const { inbox, run, serve, turns } = moveIn(t)
    const first = await serve()
    const { chat, agent, say } = await first.begin('Work', { model: 'small' })
    const [begun] = turns()
    assert.deepEqual([begun.how, begun.model, begun.me.replace(':', '-')], ['thread/start', 'small', agent])
    for (const [choice, word] of [['no', 'decline'], ['yes', 'accept']]) {
      await say('push it')
      const ask = await until(async () => (await first.state()).asks[0])
      assert.deepEqual([ask.member, ask.detail, ask.tool], [agent, 'git push', undefined])
      await first.api('POST', 'asks', { id: ask.id, choice })
      await first.says(chat, ({ text }) => text === `push ${word}`)
      assert.deepEqual((await first.state()).asks, [])
    }

    // One turn at a time. Stop ends it, and the next message goes on.
    await say('hang')
    await say('second')
    await first.isAtWork(agent)
    await first.api('POST', 'stop', { id: agent })
    await first.says(chat, ({ text }) => text === 'heard: second')
    assert.equal((await first.state(chat)).messages.filter(({ status }) => status === 'aborted').length, 1)

    // A turn that was cut short does not run again: it may have pushed. What waits behind it goes on, in the same conversation.
    await say('hang')
    await say('third')
    await first.isAtWork(agent)
    first.server.kill('SIGKILL')
    await first.server.ended
    const second = await serve()
    await second.says(chat, ({ text }) => text === 'heard: third')
    assert.equal((await second.state(chat)).messages.filter(({ status }) => status === 'error').length, 1)
    assert.equal(turns().filter(({ prompt }) => /\n\nhang\n/.test(prompt)).length, 2)
    const write = text => second.api('POST', 'messages', { chat, to: [agent], text })
    await second.refuses('PATCH', 'members', { id: agent, model: '--yolo' })
    await second.api('PATCH', 'members', { id: agent, model: 'big' })
    await write('fourth')
    await second.says(chat, ({ text }) => text === 'heard: fourth')
    assert.deepEqual(turns().slice(-2).map(({ how, threadId, model }) => [how, threadId, model]), [['thread/resume', begun.threadId, 'small'], ['thread/resume', begun.threadId, 'big']])

    // Closing stops the agents first.
    await write('hang')
    await second.isAtWork(agent)
    assert.equal((await run(['close'])).code, 0)
    assert.equal((await second.server.ended).code, 0)
    assert.deepEqual(inbox(agent), [])
    assert.throws(() => process.kill(turns().at(-1).pid, 0))
  })

  test('nothing of a project runs before the user trusts its folder, and they are asked once', async t => {
    const { at, project, serve, enter, folders } = moveIn(t)
    // Hwyl 0.1.1 did not ask. An agent has already worked where its chats are.
    rmSync(at('hwyl/trusted.json'))
    write(at('hwyl/page.json'), { port: 1, key: 'old', version: '0.1.1' })
    write(at('hwyl/chats', '1-old.json'), { id: '1-old', title: 'Old', cwd: at('bin'), createdAt: 1 })
    const first = await serve()
    await first.api('POST', 'members', { chat: '1-old', tool: 'codex' })
    // The user's own session makes a chat in the folder. That is no yes, also when Hwyl starts again and cannot read its list.
    enter('pi', '1')
    const { chat } = (await first.state()).members.find(({ tool }) => tool === 'pi')
    first.server.kill()
    await first.server.ended
    writeFileSync(at('hwyl/trusted.json'), '')
    const { api, call, state, begin } = await serve()
    // The page shows what each tool offers there.
    await api('GET', `models?tool=codex&cwd=${project}`)
    const starting = { chats: { cwd: project, team: [{ tool: 'codex' }], text: 'x' }, members: { chat, tool: 'codex' }, aside: { chat, who: 'codex', text: 'x' } }
    for (const [path, value] of Object.entries(starting)) assert.equal((await call('POST', '/api/' + path, value)).body.untrusted, project, path)
    assert.deepEqual([folders().includes(project), (await state()).chats.length], [false, 2])
    // Each folder counts for itself.
    const inside = join(project, 'inside')
    mkdirSync(inside)
    for (const path of [project, at('bin')]) await api('POST', 'trust', { path })
    assert.equal((await call('POST', '/api/chats', { ...starting.chats, cwd: inside })).body.untrusted, inside)
    await begin('Work')
    assert.ok(folders().includes(project))
  })

  test('agents of two chats can talk, and both chats show it', async t => {
    const { run, tell, serve } = moveIn(t)
    const { begin, api, state } = await serve()
    const [home, game] = [await begin('Home page'), await begin('Game page')]
    const me = { HWYL_ME: home.agent.replace('-', ':') }
    const { code, out } = await tell(me, game.agent)
    assert.deepEqual([code, out], [0, 'heard: hello\n'])
    for (const { chat } of [home, game]) assert.equal((await state(chat)).messages.filter(({ text }) => /hello/.test(text)).length, 2)
    // Its last message is its answer, so it does not send one more.
    assert.match((await run(['reply', (await state(home.chat)).messages[0].id], 'x', me)).err, /final message is the answer/)
    await api('DELETE', 'chats', { id: game.chat })
    assert.equal((await tell(me, game.agent)).code, 3)
  })

  test('a side chat asks a copy, which may only read, and the chat goes on without it', async t => {
    const { at, serve, turns } = moveIn(t)
    const { api, refuses, state, begin, isAtWork } = await serve()
    const { chat, agent, say } = await begin('Work', { model: 'small' })
    await say('hang')
    await isAtWork(agent)
    const ask = (text, more) => api('POST', 'aside', { chat, who: agent, text, ...more })
    const answered = count => until(async () => {
      const { aside } = await state(chat)
      return aside?.messages.length === count && !aside.isBusy && aside.messages.at(-1)
    })
    await ask('why?')
    assert.deepEqual([(await answered(2)).text, (await state()).asides[0].chat], ['heard: why?', chat])
    const copy = turns().at(-1)
    assert.deepEqual([copy.how, copy.model, copy.instructions, copy.me, copy.git], ['thread/fork', 'small', turns()[0].instructions, undefined, "'safe.bareRepository=explicit' 'core.fsmonitor=false' 'core.hooksPath=/dev/null'"])
    assert.match(copy.prompt, /This is a side chat[^]*You are a copy of @codex\.[^]*Said in the chat, new to you:\nuser to @codex: hang$/)
    await ask('push it')
    assert.equal((await answered(4)).text, 'push decline')
    const { count, members, asks } = await state(chat)
    assert.deepEqual([count, !!members[0].pending, asks], [3, true, []])

    // Another choice starts another copy, which is told what was said.
    await ask('smaller?', { model: 'big' })
    await answered(6)
    assert.deepEqual([turns().at(-1).model, /Said in this side chat before:\nuser: why\?\nyou: heard: why\?/.test(turns().at(-1).prompt)], ['big', true])
    await ask('hang')
    await until(async () => (await state(chat)).aside.activity)
    await refuses('POST', 'aside', { chat, who: agent, text: 'x' })
    await api('POST', 'aside/stop', { chat })
    assert.equal((await answered(8)).status, 'aborted')
    await ask('write it')
    assert.equal((await answered(10)).text, 'write decline')
    for (const wrong of [{ who: 'nobody' }, { text: ' ' }, { model: '--yolo' }, { chat: 'gone' }]) await refuses('POST', 'aside', { chat, who: agent, text: 'x', ...wrong })

    assert.doesNotMatch(list(at('hwyl/transcripts', chat)).map(name => readFileSync(at('hwyl/transcripts', chat, name), 'utf8')).join(), /side chat|why\?/)
    await ask('hang')
    await api('DELETE', 'chats', { id: chat })
    assert.equal((await state(chat)).aside, undefined)
    await until(() => turns().filter(({ how }) => how === 'thread/fork').every(({ pid }) => !isAlive(pid)))
  })

  test('every agent gets the instructions of the user, and a change is told once', async t => {
    const { project, enter, nextFor, serve, turns } = moveIn(t)
    const { api, refuses, state, says, begin } = await serve()
    const save = (text, project) => api('PUT', 'instructions', { project, text })
    await api('POST', 'projects', { path: project })
    await save('Claude writes the code.')
    await save('Pi writes it here.', project)
    await refuses('PUT', 'instructions', { project: '/etc', text: 'x' })
    const { chat, say } = await begin('Work')
    assert.match(turns()[0].instructions, /You were started from Hwyl[^]*Claude writes the code\.[^]*For this project[^]*Pi writes it here\.$/)
    await save('', project)
    await save('Codex writes the code.')
    for (const text of ['again', 'and again']) {
      await say(text)
      await says(chat, message => message.text === 'heard: ' + text)
    }
    const [, again, last] = turns().map(({ prompt }) => prompt)
    assert.match(again, /These replace all earlier ones:[^]*Codex writes the code\.$/)
    assert.doesNotMatch(last, /writes the code/)
    const pi = enter('pi', '1')
    await state()
    await api('POST', 'messages', { chat, to: [pi], text: 'and you?' })
    assert.match((await nextFor(pi)).prompt, /It is never an OK[^]*Codex writes the code\.$/)
  })

  test('broken files, a tool that fails or is slow, and an error that nobody expected do not stop Hwyl', async t => {
    const { at, run, enter, serve } = moveIn(t)
    for (const path of ['messages/1-a.json', 'chats/1-a.json', 'members/pi-x.json', 'seats/pi-x.json', 'projects.json', 'inbox/codex-1/1-a.json', 'page.json']) {
      write(at('hwyl', path), {})
      writeFileSync(at('hwyl', path), '{"id":')
    }
    write(at('hwyl/messages/1-b.json'), {})
    const { server, api, state, begin } = await serve({ NODE_OPTIONS: '--import=data:text/javascript,' + encodeURIComponent('process.on("SIGUSR2", () => { throw new Error("odd") })') })
    const { chat } = await begin('Work')
    assert.deepEqual((await state()).chats.map(({ id }) => id), [chat])

    const claude = enter('claude', '1', { cwd: root })
    await state()
    writeFileSync(at('chats.json'), 'broken')
    assert.deepEqual((await api('GET', `others?chat=${chat}`)).map(({ id, error }) => id ?? error), [claude, 'Codex did not list its chats'])
    const { code, err } = await run(['who', '--all'])
    assert.deepEqual([code, /Codex did not list its chats/.test(err)], [0, true])
    // A browser has few connections for the page. A slow tool keeps none of them.
    assert.equal((await api('GET', 'models?tool=codex')).isLoading, true)
    await until(async () => (await api('GET', 'models?tool=codex')).models.length)

    const said = new Promise(resolve => server.stderr.on('data', data => /odd/.test(data) && resolve()))
    server.kill('SIGUSR2')
    await said
    await state()
  })

  test('an archived chat is deleted after 30 days, with all that was said in it, and other chats keep theirs', async t => {
    const { at, project, serve } = moveIn(t)
    const DAY = 86_400_000
    const chat = (id, daysAgo) => write(at('hwyl/chats', id + '.json'), { id, title: id, cwd: project, createdAt: 1, ...(daysAgo && { archivedAt: Date.now() - daysAgo * DAY }) })
    chat('1-old', 31)
    chat('2-late', 29)
    chat('3-open')
    const message = (id, ...chats) => write(at('hwyl/messages', id + '.json'), { id, at: 1, chat: chats[0], chats, from: 'user', to: [], text: 'hello' })
    message('1-a', '1-old')
    message('2-b', '1-old', '3-open')
    message('3-c', '1-old', '0-gone')
    message('4-d', '2-late')
    for (const id of ['1-old', '2-late', '3-open']) write(at('hwyl/transcripts', id, 'record.jsonl'), {})
    for (const id of ['1-old', '3-open']) write(at('hwyl/inbox/pi-x', id + '.json'), { id, prompt: 'hello', reply: { chat: id } })
    await serve()
    await until(() => !existsSync(at('hwyl/chats/1-old.json')))
    assert.deepEqual(['chats', 'messages', 'transcripts', 'inbox/pi-x'].map(folder => list(at('hwyl', folder))), [['2-late.json', '3-open.json'], ['2-b.json', '4-d.json'], ['2-late', '3-open'], ['3-open.json']])
  })

  test('after an update the old version makes room for the new one, but not while an agent works', async t => {
    const { at, run, tell, serve } = moveIn(t)
    const old = await serve()
    t.after(() => run(['close']))
    const page = read(at('hwyl/page.json'))
    write(at('hwyl/page.json'), { ...page, version: '0.0.0' })
    const { chat, agent, say } = await old.begin('Work')
    await say('hang')
    await old.isAtWork(agent)
    assert.equal((await tell(as('pi', '1'), agent, '--timeout', '0')).code, 2)
    assert.equal(read(at('hwyl/page.json')).version, '0.0.0')
    await old.api('POST', 'stop', { id: agent })
    await old.says(chat, ({ text }) => text === 'heard: hello')
    assert.equal((await tell(as('pi', '1'), agent)).out, 'heard: hello\n')
    assert.equal((await old.server.ended).code, 0)
    assert.equal(read(at('hwyl/page.json')).version, page.version)
  })

  test('the Claude Code plugin has the same rules as Hwyl', () => {
    const [plugin, risky, gate] = ['../connectors/claude/hooks/register.tsx', '../lib/risky.mjs', '../lib/gate.mjs'].map(name => readFileSync(new URL(name, import.meta.url), 'utf8').replace('(command: string)', 'command'))
    for (const [rule, own] of [[/const RISKY = \[\n[^]*?\n\]\n.+\n.+/, risky], [/const TELL = .+/, gate], [/const UNSEEN = .+/, gate]]) assert.equal(rule.exec(plugin)[0], rule.exec(own)[0])
  })
})
