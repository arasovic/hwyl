import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import http2 from 'node:http2'
import { basename, dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { nodeOf } from '../lib/gate.mjs'

// The Grok Build app is not started: a fake of its agent host listens where the real one does. A short path, because the
// name of a socket has little room.
const root = mkdtempSync('/tmp/hwyl-grok-')
process.env.HOME = join(root, 'home')
process.env.HWYL_HOME = join(root, 'hwyl')
process.env.GROK_HOME = join(root, 'grok')
process.env.GROK_BUILD_PATH = join(root, 'grok-build')
// The app starts hooks with it.
process.env.SHELL = '/bin/sh'
writeFileSync(process.env.GROK_BUILD_PATH, '#!/bin/sh\n', { mode: 0o755 })

const { gate, push, sessions } = await import('../connectors/grok/grok.mjs')
const GATE = fileURLToPath(new URL('../connectors/grok/joined.mjs', import.meta.url))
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
const changedBefore = seconds => utimesSync(hooks, new Date(), new Date(Date.now() - seconds * 1000))

const chat = (sessionId, more) => ({ sessionId, title: 'Fix\nthe cart', workspace: { workspacePaths: ['/work/shop'] }, updatedAt: '2026-01-02T03:04:05Z', requestedModel: { modelId: 'its-own' }, ...more })
const chats = [
  chat('one'),
  chat('kid', { parent: { parentSessionId: 'one', rootSessionId: 'one' } }),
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
      return reply(200, { sessions: chats.filter(({ sessionId }) => !body.sessionId || sessionId === body.sessionId) })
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
  changedBefore(60)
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

test('no message goes in unless all hooks are what Hwyl writes, with a node that runs', async () => {
  openApp()
  gate.add()
  const { hooks: ours } = read(hooks)
  const { beforeShellExecution, beforeMCPExecution } = ours
  const node = nodeOf(beforeShellExecution[0].command)
  const plain = join(root, 'plain')
  write(plain, '')
  const without = step => Object.fromEntries(Object.entries(ours).filter(([name]) => name !== step))
  const all = change => Object.fromEntries(Object.entries(ours).map(([step, [entry]]) => [step, [{ ...entry, ...change(entry) }]]))
  const saying = (text, other) => all(({ command }) => ({ command: command.replaceAll(text, other) }))
  const before = sent.length
  for (const [what, entries] of Object.entries({
    'none for a command': without('beforeShellExecution'),
    'none for an MCP call': without('beforeMCPExecution'),
    'none for a message to Hwyl': without('preToolUse'),
    'each at the step of the other': { ...ours, beforeShellExecution: beforeMCPExecution, beforeMCPExecution: beforeShellExecution },
    'a call runs when the hook fails': all(() => ({ failClosed: false })),
    'the app gives up before the hook does': all(() => ({ timeout: 60 })),
    'only for some commands': all(() => ({ matcher: 'npm' })),
    'another copy of Hwyl': saying(GATE, '/old/hwyl/connectors/grok/joined.mjs'),
    'another folder of Hwyl': saying(process.env.HWYL_HOME, '/old/home'),
    'a node that is gone': saying(node, join(root, 'gone')),
    'a node that does not run': saying(node, plain),
    'an address, which the app cuts off': { ...ours, stop: [{ command: 'curl http://localhost' }] },
    'a comment for the app, from one command of the user to another': { sessionStart: [{ command: 'ls dist/*' }], ...ours, stop: [{ command: 'ls */dist' }] },
  })) {
    write(hooks, JSON.stringify({ version: 1, hooks: entries }))
    await assert.rejects(push('one', 'hello'), /Grok would not ask you before a push\. Run: hwyl setup/, what)
  }
  assert.equal(sent.length, before)
  const own = { command: 'mine' }
  write(hooks, JSON.stringify({ version: 1, hooks: { ...ours, beforeShellExecution: [own, ...beforeShellExecution], beforeMCPExecution: [own, ...beforeMCPExecution] } }))
  changedBefore(60)
  await push('one', 'hello')
  assert.equal(sent.length, before + 1)
  gate.remove()
})

test('no message goes into a chat for which the app leaves out the hooks, because the agent could change them', async () => {
  openApp()
  gate.add()
  changedBefore(60)
  const { HOME } = process.env
  const leftOut = /would not ask you before a push, because the app leaves out your hooks/
  const inFolders = async (...workspacePaths) => {
    chats[0].workspace = { workspacePaths }
    await push('one', 'hello')
  }
  for (const folder of [HOME, dirname(HOME), join(HOME, '.cursor')]) await assert.rejects(inFolders('/work/shop', folder), leftOut, folder)
  // Also when an edit there would need an OK: in a repository, or next to settings that nobody can find.
  const parts = ['HEAD', 'objects', 'refs'].map(name => join(HOME, name))
  parts.forEach(part => mkdirSync(part))
  await assert.rejects(inFolders('/work/shop', HOME), leftOut)
  parts.forEach(part => rmSync(part, { recursive: true }))
  symlinkSync('x'.repeat(300), join(HOME, '.git'))
  await assert.rejects(inFolders('/work/shop', HOME), leftOut)
  unlinkSync(join(HOME, '.git'))
  await inFolders('/work/shop', join(HOME, 'shop'))
  await inFolders(HOME, '/work/shop')
  // Behind a link the first folder counts too.
  const elsewhere = join(root, 'elsewhere')
  renameSync(join(HOME, '.cursor'), elsewhere)
  symlinkSync(elsewhere, join(HOME, '.cursor'))
  for (const folder of [HOME, elsewhere]) await assert.rejects(inFolders(folder), leftOut, folder)
  await inFolders('/work/shop')
  unlinkSync(join(HOME, '.cursor'))
  renameSync(elsewhere, join(HOME, '.cursor'))
  gate.remove()
})

test('a message waits until the open app has read a change of its hooks', async () => {
  openApp()
  gate.add()
  const before = sent.length
  changedBefore(4)
  const pushed = push('one', 'hello')
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.equal(sent.length, before)
  await pushed
  assert.equal(sent.length, before + 1)
  gate.remove()
})

test('the gate is added to and removed from the hooks of the user, which stay', () => {
  const own = { command: 'curl http://localhost///mine dist/**/*' }
  const older = { command: "'/usr/bin/node' '/old/hwyl/connectors/grok/joined.mjs' '/old/home'" }
  write(hooks, JSON.stringify({ version: 1, hooks: { beforeShellExecution: [own, older], stop: [own] } }))
  gate.add()
  const added = read(hooks).hooks
  assert.equal(added.beforeShellExecution.length, 2)
  assert.deepEqual(added.beforeShellExecution[0], own)
  assert.equal(added.beforeMCPExecution.length, 1)
  // Not before every other tool too.
  assert.deepEqual(added.preToolUse.map(({ matcher }) => matcher), ['Shell'])
  for (const { command } of [added.beforeShellExecution[1], added.beforeMCPExecution[0], added.preToolUse[0]]) assert.ok(command.includes(`'${GATE}' '${process.env.HWYL_HOME}' `))
  assert.deepEqual(added.stop, [own])
  // The app would take what follows for a comment, or what is in between.
  assert.doesNotMatch(readFileSync(hooks, 'utf8'), /\/\/|\*\//)
  gate.remove()
  assert.deepEqual(read(hooks), { version: 1, hooks: { beforeShellExecution: [own], stop: [own] } })

  // Only a file with nothing of the user in it goes.
  const other = { version: 1, other: 'mine', hooks: {} }
  write(hooks, JSON.stringify(other))
  gate.add()
  gate.remove()
  assert.deepEqual(read(hooks), other)
  rmSync(hooks)
  gate.add()
  gate.remove()
  assert.ok(!existsSync(hooks))

  write(hooks, '{ not json')
  assert.throws(() => gate.add(), /hooks\.json is not valid JSON/)
  assert.equal(readFileSync(hooks, 'utf8'), '{ not json')
  rmSync(hooks)
})

test('with a shell that would fail at the hook, the gate is not added and an earlier one goes', t => {
  t.after(() => (process.env.SHELL = '/bin/sh'))
  for (const [shell, isFine] of [['/bin/bash', true], ['/opt/homebrew/bin/fish', false], ['/bin/zsh', true], ['/bin/tcsh', false], ['/bin/csh', false]]) {
    process.env.SHELL = shell
    if (isFine) gate.add()
    else assert.throws(() => gate.add(), new RegExp(`does not work with your shell, ${basename(shell)}, so chats of the app get no messages\\. It needs one of: sh, bash, zsh, dash, ksh$`))
    assert.equal(existsSync(hooks), isFine, shell)
  }
})

test('a chat joins from inside, also when its app carries the names of other sessions', async () => {
  openApp()
  rmSync(process.env.HWYL_HOME, { recursive: true, force: true })
  const { HWYL_ME, OPENCODE_SESSION_ID, ...clean } = process.env
  const { code, stderr } = await start(CLI, ['join'], '', { ...clean, CURSOR_CONVERSATION_ID: 'one', CLAUDE_CODE_SESSION_ID: 'left-over', CODEX_THREAD_ID: 'left-over', PI_SESSION_ID: 'left-over' })
  assert.equal(code, 0, stderr)
  assert.match(stderr, /this chat is in Hwyl as @grok/)
  assert.ok(existsSync(join(process.env.HWYL_HOME, 'members', 'grok-one.json')))
})
