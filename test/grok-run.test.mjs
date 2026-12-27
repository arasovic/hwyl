import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http2 from 'node:http2'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'

// The Grok Build app is not started: a fake of its agent host listens where the real one does. A short path, because the
// name of a socket has little room.
const root = mkdtempSync('/tmp/hwyl-grok-')
process.env.HOME = join(root, 'home')
process.env.HWYL_HOME = join(root, 'hwyl')
process.env.GROK_HOME = join(root, 'grok')
process.env.GROK_BUILD_PATH = join(root, 'grok-build')
writeFileSync(process.env.GROK_BUILD_PATH, '#!/bin/sh\n', { mode: 0o755 })

const { gate, push, sessions } = await import('../connectors/grok/grok.mjs')
const GATE = fileURLToPath(new URL('../connectors/grok/gate.mjs', import.meta.url))
const CLI = fileURLToPath(new URL('../bin/hwyl', import.meta.url))
const lock = join(process.env.HOME, 'Library', 'Application Support', 'Cursor', 'code.lock')
const hooks = join(process.env.HOME, '.cursor', 'hooks.json')
const socket = join(process.env.GROK_HOME, 'agent-host-daemon', 'daemon.sock')

const write = (path, text) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}
const openApp = () => write(lock, String(process.pid))
const read = path => JSON.parse(readFileSync(path, 'utf8'))

const chat = (sessionId, more) => ({ sessionId, title: 'Fix\nthe cart', workspace: { workspacePaths: ['/work/shop'] }, updatedAt: '2026-01-02T03:04:05Z', requestedModel: { modelId: 'its-own' }, ...more })
const under = (parentSessionId, rootSessionId) => ({ parent: { parentSessionId, rootSessionId } })
const chats = [
  chat('one'),
  chat('kid', under('one', 'one')),
  chat('grandkid', under('kid', 'one')),
  chat('stray', under('elsewhere', 'other')),
  chat('aside', { sideChat: true }),
  chat('far', { cloud: true }),
  chat('homeless', { workspace: undefined }),
]
const sent = []
const server = http2.createServer()
server.on('stream', (stream, headers) => {
  let text = ''
  stream.setEncoding('utf8').on('data', chunk => (text += chunk))
  stream.on('end', () => {
    const body = JSON.parse(text)
    const reply = (status, value) => {
      stream.respond({ ':status': status, 'content-type': 'application/json' })
      stream.end(JSON.stringify(value))
    }
    if (headers[':path'].endsWith('/ListSessions'))
      return reply(200, { sessions: chats.filter(({ sessionId, parent }) => (!body.sessionId || sessionId === body.sessionId) && (!body.parentSessionId || parent?.parentSessionId === body.parentSessionId)) })
    if (body.action.userMessageAction.userMessage.text === 'too long') return reply(400, { message: 'the message is too long' })
    sent.push(body)
    reply(200, {})
  })
})
mkdirSync(dirname(socket), { recursive: true })
await new Promise(resolve => server.listen(socket, resolve))
after(() => {
  server.close()
  rmSync(root, { recursive: true, force: true })
})

// The fake host is in this process, so what asks it must not block.
function start(file, args, input, env) {
  const child = spawn(process.execPath, [file, ...args], { cwd: root, env })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', data => (stdout += data))
  child.stderr.on('data', data => (stderr += data))
  child.stdin.end(input)
  return new Promise(resolve => child.on('close', code => resolve({ code, stdout, stderr })))
}

async function permission(input, env = process.env) {
  const { stdout } = await start(GATE, [process.env.HWYL_HOME], typeof input === 'string' ? input : JSON.stringify(input), env)
  return JSON.parse(stdout).permission
}
const shell = (conversation, command, more) => ({ hook_event_name: 'beforeShellExecution', conversation_id: conversation, command, ...more })
// For an MCP call, "command" is what started its server.
const mcp = (conversation, more) => ({ hook_event_name: 'beforeMCPExecution', conversation_id: conversation, command: 'node server.mjs', ...more })

test('the chats that can join are the ones the user has, while the app is open', async () => {
  assert.deepEqual(await sessions(), [])
  openApp()
  const found = await sessions()
  assert.deepEqual(found[0], { session: 'one', title: 'Fix the cart', cwd: '/work/shop', at: Date.parse('2026-01-02T03:04:05Z') })
  assert.deepEqual(found.map(({ session }) => session), ['one'])
})

test('without the app there are no chats to join, and a message is refused', async () => {
  openApp()
  const program = process.env.GROK_BUILD_PATH
  process.env.GROK_BUILD_PATH = join(root, 'no-app')
  try {
    assert.deepEqual(await sessions(), [])
    await assert.rejects(push('one', 'hello'), /the Grok Build app is not on this computer/)
  } finally {
    process.env.GROK_BUILD_PATH = program
  }
})

test('a message goes in only when Grok would ask the user, and the chat keeps its model', async () => {
  openApp()
  await assert.rejects(push('one', 'hello'), /Grok did not take the message: Grok would not ask you before a push\. Run: hwyl setup/)
  gate.add()
  await push('one', 'hello')
  assert.equal(sent.length, 1)
  const [{ sessionId, delivery, requestedModel, action }] = sent
  assert.deepEqual({ sessionId, delivery, requestedModel, text: action.userMessageAction.userMessage.text }, { sessionId: 'one', delivery: 'AGENT_HOST_SEND_DELIVERY_QUEUE', requestedModel: { modelId: 'its-own' }, text: 'hello' })
  await assert.rejects(push('gone', 'hello'), /it no longer has this chat/)
  await assert.rejects(push('aside', 'hello'), /it no longer has this chat/)
  await assert.rejects(push('one', 'too long'), /Grok did not take the message: the message is too long/)
  rmSync(lock)
  await assert.rejects(push('one', 'hello'), /the app is not open/)
  gate.remove()
})

test('the gate is added to and removed from the hooks of the user, which stay', () => {
  const own = { command: 'mine' }
  const older = { command: "'/usr/bin/node' '/old/hwyl/connectors/grok/gate.mjs' '/old/home'" }
  write(hooks, JSON.stringify({ version: 1, hooks: { beforeShellExecution: [own, older], stop: [own] } }))
  gate.add()
  const added = read(hooks).hooks
  assert.equal(added.beforeShellExecution.length, 2)
  assert.deepEqual(added.beforeShellExecution[0], own)
  assert.deepEqual(added.beforeMCPExecution, [added.beforeShellExecution[1]])
  assert.ok(added.beforeMCPExecution[0].command.includes(`'${GATE}' '${process.env.HWYL_HOME}' `))
  assert.deepEqual(added.stop, [own])
  gate.remove()
  assert.deepEqual(read(hooks), { version: 1, hooks: { beforeShellExecution: [own], stop: [own] } })

  rmSync(hooks)
  gate.add()
  gate.remove()
  assert.ok(!existsSync(hooks))

  write(hooks, '{ not json')
  assert.throws(() => gate.add(), /hooks\.json is not valid JSON/)
  assert.equal(readFileSync(hooks, 'utf8'), '{ not json')
  rmSync(hooks)
})

test('in a chat that is in Hwyl, what is risky waits for the user and MCP tools are off', async () => {
  write(join(process.env.HWYL_HOME, 'members', 'grok-one.json'), '{}')
  assert.equal(await permission(shell('one', 'git push')), 'ask')
  assert.equal(await permission(shell('one', 'git status')), undefined)
  assert.equal(await permission(shell('other', 'git push')), undefined)
  assert.equal(await permission(shell('one', "hwyl reply 1-ab <<'EOF'\nI ran no git push\nEOF")), undefined)
  assert.equal(await permission(shell('one', "hwyl reply 1-ab <<'EOF'\nok\nEOF\ngit push")), 'ask')
  assert.equal(await permission(mcp('one')), 'deny')
  assert.equal(await permission(mcp('other')), undefined)
  assert.equal(await permission('not json'), 'ask')
})

test('the subagents of such a chat are held to the same, however deep', async () => {
  write(join(process.env.HWYL_HOME, 'members', 'grok-one.json'), '{}')
  assert.equal(await permission(shell('kid', 'git push', { parent_agent_id: 'one' })), 'ask')
  assert.equal(await permission(shell('grandkid', 'git push', { parent_agent_id: 'kid' })), 'ask')
  assert.equal(await permission(mcp('grandkid', { parent_agent_id: 'kid' })), 'deny')
  assert.equal(await permission(shell('stray', 'git push', { parent_agent_id: 'elsewhere' })), undefined)
  // When nobody can say which chat it works for, the user decides.
  assert.equal(await permission(shell('unknown', 'git push', { parent_agent_id: 'kid' })), 'ask')
  assert.equal(await permission(shell('grandkid', 'git push', { parent_agent_id: 'kid' }), { ...process.env, GROK_HOME: join(root, 'away') }), 'ask')
})

test('a chat joins from inside, also when its app carries the name of a Claude Code session', async () => {
  openApp()
  rmSync(process.env.HWYL_HOME, { recursive: true, force: true })
  const { HWYL_ME, PI_SESSION_ID, CODEX_THREAD_ID, ...clean } = process.env
  const { code, stderr } = await start(CLI, ['join'], '', { ...clean, CURSOR_CONVERSATION_ID: 'one', CLAUDE_CODE_SESSION_ID: 'left-over' })
  assert.equal(code, 0, stderr)
  assert.match(stderr, /this chat is in Hwyl as @grok/)
  assert.ok(existsSync(join(process.env.HWYL_HOME, 'members', 'grok-one.json')))
})
