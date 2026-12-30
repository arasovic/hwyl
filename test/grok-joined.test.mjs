import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import http2 from 'node:http2'
import { dirname, join } from 'node:path'
import { after, beforeEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { proofOf } from '../lib/gate.mjs'

// The hook that runs before the calls of every chat in the Grok Build app. The app is not started: a fake of its agent host
// listens where the real one does, and says which chat a helper works for. A short path, because the name of a socket has
// little room.
const root = mkdtempSync('/tmp/hwyl-grok-')
const home = join(root, 'hwyl')
const GROK_HOME = join(root, 'grok')
const away = join(root, 'away')
const GATE = fileURLToPath(new URL('../connectors/grok/joined.mjs', import.meta.url))

const write = (path, text) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}
const member = (id, more) => write(join(home, 'members', `grok-${id}.json`), JSON.stringify({ id: `grok-${id}`, tool: 'grok', session: id, ...more }))

const helper = (sessionId, parentSessionId, rootSessionId) => ({ sessionId, parent: { parentSessionId, rootSessionId } })
const helpers = [helper('kid', 'one', 'one'), helper('grandkid', 'kid', 'one'), helper('stray', 'elsewhere', 'other')]
// The app leaves out helpers unless it is asked for them too.
const list = ({ sessionId, includeChildren, allWorkspaces }) => [200, { sessions: includeChildren && allWorkspaces ? helpers.filter(helper => helper.sessionId === sessionId) : [] }]
let answer
// The helpers that the app was asked about.
let asked
beforeEach(() => {
  rmSync(home, { recursive: true, force: true })
  answer = list
  asked = []
})
const host = http2.createServer().on('stream', (stream, { ':path': path }) => {
  let text = ''
  stream.setEncoding('utf8').on('data', chunk => (text += chunk)).on('end', () => {
    const filter = JSON.parse(text)
    asked.push(filter.sessionId)
    const [status, value] = path === '/agent.v1.AgentHostService/ListSessions' ? answer(filter) : [404, {}]
    stream.respond({ ':status': status, 'content-type': 'application/json' })
    stream.end(JSON.stringify(value))
  })
})
const socket = join(GROK_HOME, 'agent-host-daemon', 'daemon.sock')
mkdirSync(dirname(socket), { recursive: true })
await new Promise(resolve => host.listen(socket, resolve))
after(() => {
  host.close()
  rmSync(root, { recursive: true, force: true })
})

const shell = (conversation, command, more) => ({ hook_event_name: 'beforeShellExecution', conversation_id: conversation, command, ...more })
// For an MCP call, "command" is what started its server.
const mcp = (conversation, more) => ({ hook_event_name: 'beforeMCPExecution', conversation_id: conversation, command: 'node server.mjs', mcp_server_name: 'notes', tool_name: 'write', tool_input: '{}', ...more })
const both = (conversation, more) => [shell(conversation, 'git push', more), mcp(conversation, more)]
// How the call of a helper says so: with the agent above it, or, when the window of the app starts the hook, not always.
const under = above => ({ parent_agent_id: above, agent_id: 'x', agent_type: 'generalPurpose' })
const BY_WINDOW = [{ parent_tool_call_id: 'task-1' }, { agent_id: 'x', agent_type: 'generalPurpose' }]

// What the hook says about a call. The fake host is in this process, so this must not block.
async function say(input, { seconds = ['30'], ...env } = {}) {
  const child = spawn(process.execPath, [GATE, home, ...seconds], { cwd: root, env: { ...process.env, GROK_HOME, ...env } })
  let stdout = ''
  child.stdout.on('data', data => (stdout += data))
  child.stdin.end(typeof input === 'string' ? input : JSON.stringify(input))
  await new Promise(resolve => child.on('close', resolve))
  return JSON.parse(stdout)
}
// As the entry of an older Hwyl starts it, which cannot wait for the page.
const permission = async (input, env) => (await say(input, { seconds: [], ...env })).permission

test('without a chat of the app in Hwyl each call goes on at once, and the app is not asked whose helper it is', async () => {
  const calls = [...both('helper', under('above')), ...both('one')]
  const check = async what => {
    const said = await Promise.all([GROK_HOME, away].flatMap(GROK_HOME => calls.map(call => say(call, { GROK_HOME }))))
    assert.deepEqual(said, said.map(() => ({})), what)
  }
  await check('nobody is in Hwyl')
  write(join(home, 'members', 'claude-one.json'), '{}')
  write(join(home, 'members', 'grok-one.json.7.tmp'), '{}')
  await check('another agent is in Hwyl')
  member('0a1b2c3d', { isHosted: true })
  await check('a Grok that Hwyl started is in Hwyl')
  assert.deepEqual(asked, [])
})

test('in a chat that is in Hwyl, what is risky waits for the user and MCP tools are off', async () => {
  // A file that is cut still counts.
  for (const text of ['{}', '{ "id']) {
    write(join(home, 'members', 'grok-one.json'), text)
    assert.equal(await permission(shell('one', 'git push')), 'ask')
    assert.equal(await permission(shell('one', 'git status')), undefined)
    assert.equal(await permission(shell('other', 'git push')), undefined)
    assert.equal(await permission(shell('one', "hwyl reply 1-ab <<'EOF'\nI ran no git push\nEOF")), undefined)
    assert.equal(await permission(shell('one', "hwyl reply 1-ab <<'EOF'\nok\nEOF\ngit push")), 'ask')
    assert.equal(await permission(mcp('one')), 'deny')
    assert.equal(await permission(mcp('other')), undefined)
  }
})

test('when the hook itself fails, Grok asks about a command and an MCP call does not run', async () => {
  member('one')
  assert.deepEqual(Object.values(await say('not json')).slice(0, 2), ['ask', 'Hwyl could not check this, so it waits for your OK'])
  // A message that is broken, among those that the hook looks through.
  write(join(home, 'messages', '1.json'), '{"at":1,"to":1}')
  assert.equal((await say(mcp('one'))).permission, 'deny')
})

test('the chat of a call is known by its id, its session or the one above it, without a question to the app', async () => {
  member('one')
  for (const names of [{ conversation_id: 'one' }, { session_id: 'one' }, { parent_agent_id: 'one' }]) {
    const { permission, user_message } = await say({ ...shell('x', 'git push'), ...names })
    assert.deepEqual([permission, user_message], ['ask', 'This chat is in Hwyl, so this waits for your OK'], JSON.stringify(names))
  }
  assert.deepEqual(asked, [])
})

test('a helper is held to what holds for the chat it works for, however deep it is', async t => {
  member('one')
  const questions = []
  const page = { key: 'k', version: '0.0.0', canProve: true }
  const server = createServer((request, response) => {
    const text = new URL(request.url, 'http://127.0.0.1').searchParams.get('of')
    if (text) return response.end(proofOf(page, text))
    let body = ''
    request.on('data', chunk => (body += chunk)).on('end', () => response.end(JSON.stringify({ yes: questions.push(JSON.parse(body)) % 2 === 1 })))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  page.port = server.address().port
  write(join(home, 'page.json'), JSON.stringify(page))
  for (const [id, above] of [['kid', 'one'], ['grandkid', 'kid']]) {
    for (const names of [under(above), ...BY_WINDOW]) {
      // The page says yes to every other question.
      for (const call of both(id, names)) {
        assert.equal((await say(call)).permission, 'allow')
        assert.equal((await say(call)).permission, 'deny')
      }
    }
  }
  assert.deepEqual(questions.map(({ member }) => member), Array(24).fill('grok-one'))
  // This one works for a chat that is not in Hwyl.
  for (const names of [under('elsewhere'), ...BY_WINDOW]) {
    for (const call of both('stray', names)) assert.deepEqual(await say(call), {})
  }
  assert.equal(questions.length, 24)
})

test('when nobody can say which chat a helper works for, Grok asks about a command and an MCP call does not run', async () => {
  member('one')
  const check = async (what, env) => {
    for (const names of [under('above'), { parent_agent_id: 'above' }, ...BY_WINDOW]) {
      const [command, call] = await Promise.all(both('helper', names).map(call => say(call, env)))
      assert.deepEqual([command.permission, call.permission], ['ask', 'deny'], what)
      for (const { user_message } of [command, call]) assert.match(user_message, /^Hwyl cannot tell which chat this helper works for, /, what)
    }
  }
  await check('the app is away', { GROK_HOME: away })
  for (const [what, reply] of [
    ['it is not in the list', [200, { sessions: helpers }]],
    ['its chat is not in the list', [200, { sessions: [{ sessionId: 'helper' }] }]],
    ['an error', [500, { message: 'no' }]],
    ['no list', [200, { sessions: 'none' }]],
  ]) {
    answer = () => reply
    await check(what)
  }
  asked = []
  assert.deepEqual(await say(shell('helper', 'git status', under('above'))), {})
  assert.deepEqual(asked, [])
})
