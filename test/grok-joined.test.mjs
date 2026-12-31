import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import http2 from 'node:http2'
import { dirname, join } from 'node:path'
import { text } from 'node:stream/consumers'
import { after, beforeEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { nodeOf } from '../lib/gate.mjs'

// The Grok Build app is not started: a fake of its agent host listens where the real one does. A short path, because the name of
// a socket has little room.
const root = mkdtempSync('/tmp/hwyl-grok-')
const inRoot = (...names) => join(root, ...names)
Object.assign(process.env, { HWYL_HOME: inRoot('hwyl'), GROK_HOME: inRoot('grok'), GROK_BUILD_PATH: process.execPath })
const { gate, push, sessions } = await import('../connectors/grok/grok.mjs')
const [GATE, CLI] = ['../connectors/grok/joined.mjs', '../bin/hwyl'].map(path => fileURLToPath(new URL(path, import.meta.url)))

const write = (path, text = '') => (mkdirSync(dirname(path), { recursive: true }), writeFileSync(path, text))
const chat = (sessionId, more) => ({ sessionId, workspace: { workspacePaths: ['/work/shop'] }, requestedModel: { modelId: 'its-own' }, ...more })
const helper = (sessionId, rootSessionId) => chat(sessionId, { parent: { rootSessionId } })
let chats, sent
const answers = {
  // The app leaves out helpers unless it is asked for them too.
  ListSessions: ({ sessionId, includeChildren, allWorkspaces }) => [200, { sessions: chats.filter(chat => allWorkspaces && (includeChildren || !chat.parent) && (!sessionId || chat.sessionId === sessionId)) }],
  SendAction({ action, ...more }) {
    const { text } = action.userMessageAction.userMessage
    if (text === 'too long') return [400, { message: 'the message is too long' }]
    sent.push({ at: Date.now(), text, ...more })
    return [200, {}]
  },
}
const host = http2.createServer().on('stream', (stream, { ':path': path }) => {
  let body = ''
  stream.setEncoding('utf8').on('data', chunk => (body += chunk)).on('end', () => {
    const [status, reply] = answers[path.split('/agent.v1.AgentHostService/')[1]]?.(JSON.parse(body)) ?? [404, {}]
    stream.respond({ ':status': status, 'content-type': 'application/json' })
    stream.end(JSON.stringify(reply))
  })
})
mkdirSync(inRoot('grok', 'agent-host-daemon'), { recursive: true })
await new Promise(resolve => host.listen(inRoot('grok', 'agent-host-daemon', 'daemon.sock'), resolve))
after(() => (host.close(), rmSync(root, { recursive: true })))

let home, hooks, lock
beforeEach(() => {
  home = mkdtempSync(inRoot('user-'))
  // The app starts a hook with this shell.
  Object.assign(process.env, { HOME: home, SHELL: '/bin/zsh' })
  hooks = join(home, '.cursor', 'hooks.json')
  lock = join(home, 'Library', 'Application Support', 'Cursor', 'code.lock')
  write(lock, String(process.pid))
  // An edit in this home folder would need an OK, which says nothing about whether the folder holds the hooks.
  symlinkSync('x'.repeat(300), join(home, '.git'))
  chats = [chat('one'), chat('aside', { sideChat: true }), chat('far', { cloud: true }), helper('kid', 'one'), helper('grandkid', 'one'), helper('stray', 'other')]
  sent = []
})
const read = () => JSON.parse(readFileSync(hooks, 'utf8')).hooks
const changedAt = ms => utimesSync(hooks, ms / 1000, ms / 1000)

test('Grok Build: a message goes only into a chat of the open app that would ask the user before a push', async () => {
  // The app takes what follows "//" for a comment, and what is between "/*" and "*/".
  write(hooks, JSON.stringify({ hooks: { beforeShellExecution: [{ command: 'curl http://x.invalid/ dist/**/*' }] } }))
  gate.add()
  const changed = Date.now() - 4500
  changedAt(changed)
  await push('one', 'hello')
  const [{ at, ...message }] = sent
  // For five seconds the app can go by the hooks from before.
  assert.ok(at - changed >= 4990, `after ${at - changed} ms`)
  assert.deepEqual(message, { sessionId: 'one', text: 'hello', delivery: 'AGENT_HOST_SEND_DELIVERY_QUEUE', requestedModel: { modelId: 'its-own' } })
  await assert.rejects(push('one', 'too long'), /the message is too long/)
  assert.deepEqual((await sessions()).map(({ session }) => session), ['one'])
  for (const session of ['gone', 'aside', 'far']) await assert.rejects(push(session, 'hello'), /it no longer has this chat/, session)

  rmSync(hooks)
  gate.add()
  const ours = read()
  const { preToolUse, ...rest } = ours
  const all = change => Object.fromEntries(Object.entries(ours).map(([step, [entry]]) => [step, [{ ...entry, ...change(entry) }]]))
  const saying = (text, other) => all(({ command }) => ({ command: command.replaceAll(text, other) }))
  write(inRoot('plain'))
  for (const [what, entries] of Object.entries({
    'none at one of the steps': rest,
    'each at the step of the other': { ...ours, beforeShellExecution: ours.beforeMCPExecution, beforeMCPExecution: ours.beforeShellExecution },
    'a call runs when the hook fails': all(() => ({ failClosed: false })),
    'the app gives up before the hook does': all(() => ({ timeout: 60 })),
    'only for some commands': all(() => ({ matcher: 'npm' })),
    'another copy of Hwyl': saying(GATE, '/old/hwyl/connectors/grok/joined.mjs'),
    'a node that does not run': saying(nodeOf(preToolUse[0].command), inRoot('plain')),
    'an address, which the app cuts off': { ...ours, stop: [{ command: 'curl http://x.invalid' }] },
    'a comment for the app, from one command of the user to another': { sessionStart: [{ command: 'ls dist/*' }], ...ours, stop: [{ command: 'ls */dist' }] },
  })) {
    write(hooks, JSON.stringify({ hooks: entries }))
    await assert.rejects(push('one', 'hello'), /Grok would not ask you before a push/, what)
  }
  write(hooks, JSON.stringify({ hooks: ours }))
  changedAt(0)
  await push('one', 'hello')
  assert.equal(sent.length, 2)

  // The host can outlive the app, whose process is then gone.
  write(lock, String(spawnSync('true').pid))
  await assert.rejects(push('one', 'hello'), /the app is not open/)
  assert.deepEqual(await sessions(), [])
})

test('Grok Build: no message goes into a chat that could change those hooks, because the app leaves them out there', async () => {
  gate.add()
  changedAt(0)
  const into = (...workspacePaths) => ((chats[0].workspace = { workspacePaths }), push('one', 'hello'))
  await into(home, '/work/shop')
  await assert.rejects(into('/work/shop', home), /the app leaves out your hooks/)
  // Behind a link the first folder counts too.
  renameSync(join(home, '.cursor'), inRoot('elsewhere'))
  symlinkSync(inRoot('elsewhere'), join(home, '.cursor'))
  await into('/work/shop')
  for (const folder of [home, inRoot('elsewhere')]) await assert.rejects(into(folder), /the app leaves out your hooks/, folder)
})

test('Grok Build: setup changes only the hooks of Hwyl, and with a shell that cannot run them there are none', () => {
  const own = { command: 'mine' }
  const older = { command: "'/usr/bin/node' '/old/hwyl/connectors/grok/joined.mjs' '/old/home'" }
  const isOurs = ({ command }) => command.includes(`'${GATE}' '${process.env.HWYL_HOME}' `)
  for (const [found, left] of [
    [{ version: 1, hooks: { beforeShellExecution: [own, older], stop: [own] } }, { version: 1, hooks: { beforeShellExecution: [own], stop: [own] } }],
    [{ version: 1, other: 'mine', hooks: {} }, { version: 1, other: 'mine', hooks: {} }],
  ]) {
    write(hooks, JSON.stringify(found))
    gate.add()
    const added = Object.values(read()).flat()
    assert.deepEqual(added.filter(hook => !isOurs(hook)), Object.values(left.hooks).flat())
    assert.equal(added.filter(isOurs).length, 3)
    gate.remove()
    assert.deepEqual(JSON.parse(readFileSync(hooks, 'utf8')), left)
  }
  write(hooks, '{ not json')
  assert.throws(gate.add, /hooks\.json is not valid JSON/)
  assert.equal(readFileSync(hooks, 'utf8'), '{ not json')
  rmSync(hooks)
  gate.add()
  process.env.SHELL = '/opt/homebrew/bin/fish'
  assert.throws(gate.add, /does not work with your shell, fish/)
  assert.equal(existsSync(hooks), false)
})

test('Grok Build: a chat joins as itself, also when its app carries the names of other sessions', async () => {
  const { HWYL_ME, OPENCODE_SESSION_ID, ...env } = process.env
  const child = spawn(process.execPath, [CLI, 'join'], { env: { ...env, CURSOR_CONVERSATION_ID: 'one', CLAUDE_CODE_SESSION_ID: 'x', CODEX_THREAD_ID: 'x', PI_SESSION_ID: 'x' } })
  assert.match(await text(child.stderr), /this chat is in Hwyl as @grok/)
})

test('Grok Build: what is risky in a chat that is in Hwyl waits for the user, also from a helper or when Hwyl fails, and other chats go on', async () => {
  const hwyl = (name, files) => (Object.entries(files).forEach(([file, text]) => write(inRoot(name, file), text)), inRoot(name))
  // A file that is cut still counts.
  const joined = hwyl('joined', { 'members/grok-one.json': '{ "id' })
  const others = hwyl('others', { 'members/claude-one.json': '{}', 'members/grok-one.json.7.tmp': '{}', 'members/grok-two.json': '{"isHosted":true}' })
  const broken = hwyl('broken', { members: '' })
  // Started as by the entry of an older Hwyl, the hook does not wait for the page. The fake host is in this process, so nothing may block.
  const say = async (input, home = joined) => {
    const child = spawn(process.execPath, [GATE, home])
    child.stdin.end(JSON.stringify(input))
    return JSON.parse(await text(child.stdout))
  }
  const [isIn, isLost] = [/^This chat is in Hwyl/, /^Hwyl cannot tell which chat this helper works for/]
  const calls = [{ hook_event_name: 'beforeShellExecution', command: 'git push' }, { hook_event_name: 'beforeMCPExecution', command: 'node server.mjs', mcp_server_name: 'notes', tool_name: 'write' }]
  await Promise.all([
    [{ conversation_id: 'one' }, isIn],
    [{ session_id: 'one' }, isIn],
    // A helper has an id of its own, and names the agent above it, or only its task or its kind.
    [{ conversation_id: 'x', parent_agent_id: 'one' }, isIn],
    [{ conversation_id: 'grandkid', parent_agent_id: 'kid' }, isIn],
    [{ conversation_id: 'kid', parent_tool_call_id: 'task-1' }, isIn],
    [{ conversation_id: 'kid', agent_type: 'generalPurpose' }, isIn],
    [{ conversation_id: 'nobody-knows', agent_type: 'generalPurpose' }, isLost],
    [{ conversation_id: 'nobody-knows', parent_agent_id: 'x' }, isLost],
    [{ conversation_id: 'one' }, /Hwyl could not/, broken],
    [{ conversation_id: 'other' }],
    [{ conversation_id: 'stray', parent_agent_id: 'other' }],
    [{ conversation_id: 'nobody-knows', parent_agent_id: 'x' }, undefined, others],
  ].map(async ([names, why, home]) => {
    const said = await Promise.all(calls.map(call => say({ ...call, ...names }, home)))
    // A hook cannot make Grok ask about an MCP call.
    assert.deepEqual(said.map(({ permission }) => permission), why ? ['ask', 'deny'] : [undefined, undefined], JSON.stringify(names))
    if (why) for (const { user_message } of said) assert.match(user_message, why)
  }))
  // An answer may tell of a push.
  for (const command of ['git status', "hwyl reply 1-ab <<'EOF'\nI ran no git push\nEOF"]) assert.deepEqual(await say({ ...calls[0], conversation_id: 'one', command }), {}, command)
  // Where a helper talks to Hwyl, it does so as its chat.
  const talk = { hook_event_name: 'preToolUse', conversation_id: 'grandkid', parent_agent_id: 'kid', tool_input: { command: 'hwyl wait' } }
  assert.deepEqual(await say(talk), { updated_input: { command: 'export CURSOR_CONVERSATION_ID=one; hwyl wait' } })
})
