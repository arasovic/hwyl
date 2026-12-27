import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

// The hooks of chats that the user opened, run as the apps run them, against a real Hwyl. No app and no agent is started.
const root = realpathSync(mkdtempSync(join(tmpdir(), 'hwyl-gate-')))
const home = join(root, 'hwyl')
const project = join(root, 'shop')
mkdirSync(project)
mkdirSync(join(root, 'bin'))
symlinkSync(process.execPath, join(root, 'bin', 'node'))
const away = name => join(root, 'no-' + name)
const env = { HOME: join(root, 'user'), PATH: join(root, 'bin') + ':/usr/bin:/bin', HWYL_HOME: home, CODEX_APP_RUNTIME_CLI_PATH: away('codex'), COPILOT_CLI_PATH: away('copilot'), DSH_CLI_PATH: away('dsh'), ANTIGRAVITY_CLI_PATH: away('antigravity'), GROK_CLI_PATH: away('grok') }
const inRepo = name => fileURLToPath(new URL('../' + name, import.meta.url))
const CLI = inRepo('bin/hwyl')
const GATES = { antigravity: inRepo('connectors/antigravity/joined.mjs'), grok: inRepo('connectors/grok/gate.mjs') }

const read = file => JSON.parse(readFileSync(file, 'utf8'))
const write = (file, value) => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(value))
}

async function until(find) {
  for (let tries = 0; tries < 200; tries++) {
    const found = await find()
    if (found) return found
    await sleep(25)
  }
  throw new Error('it did not happen')
}

const running = new Set()
after(() => {
  for (const child of running) child.kill()
  rmSync(root, { recursive: true, force: true })
})

function start(args, input = '', more = {}) {
  const child = spawn(process.execPath, args, { cwd: project, env: { ...env, ...more } })
  running.add(child)
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', data => (stdout += data))
  child.stderr.on('data', data => (stderr += data))
  child.stdin.on('error', () => {})
  child.stdin.end(input)
  const closed = new Promise(resolve => child.on('close', code => (running.delete(child), resolve({ code, stdout, stderr }))))
  return { child, closed }
}

// What a hook prints for one call. "seconds" is how long it may wait.
function hook(tool, input, seconds = 30) {
  const { child, closed } = start([GATES[tool], home, ...(seconds ? [String(seconds)] : [])], typeof input === 'string' ? input : JSON.stringify(input))
  const said = closed.then(({ stdout, stderr }) => {
    assert.equal(stderr, '')
    return stdout && JSON.parse(stdout)
  })
  return { child, said }
}

const agy = (name, args, conversation = 'a1', top = conversation) => ({ hookEventName: 'PreToolUse', toolCall: { name, args }, conversationId: conversation, rootConversationId: top })
const agyShell = (command, more, ...ids) => agy('run_command', { CommandLine: command, ...more }, ...ids)
const agyMcp = (tool, args, ...ids) => agy('call_mcp_tool', { ServerName: 'notes', ToolName: tool, Arguments: args }, ...ids)
const grokShell = (command, more) => ({ hook_event_name: 'beforeShellExecution', conversation_id: 'g1', command, ...more })
const grokMcp = (tool, args, more) => ({ hook_event_name: 'beforeMCPExecution', conversation_id: 'g1', command: 'node server.mjs', mcp_server_name: 'notes', tool_name: tool, tool_input: args, ...more })

const shell = { antigravity: agyShell, grok: grokShell }
const mcp = { antigravity: tool => agyMcp(tool, { text: 'hi' }), grok: tool => grokMcp(tool, '{"text":"hi"}') }
const yes = { antigravity: said => said.decision === 'auto_approve', grok: said => said.permission === 'allow' }
const no = { antigravity: said => said.decision === 'deny', grok: said => said.permission === 'deny' }
const inApp = { antigravity: said => said.decision === 'force_ask', grok: said => said.permission === 'ask' }
const TOOLS = Object.keys(GATES)

async function serve(t) {
  const { child, closed } = start([CLI, 'serve'])
  const page = await until(async () => {
    const found = existsSync(join(home, 'page.json')) && read(join(home, 'page.json'))
    return found && (await fetch('http://127.0.0.1:' + found.port + '/api/state', { headers: { authorization: found.key } }).then(answer => answer.ok, () => false)) && found
  })
  const call = (method, route, body) => fetch('http://127.0.0.1:' + page.port + route, { method, headers: { authorization: page.key }, body: body && JSON.stringify(body) })
  const api = async (method, route, body) => {
    const answer = await call(method, '/api/' + route, body)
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
  return { call, api, asks, asked, stop }
}

// A chat of each app joins from inside, as "hwyl join" does.
async function joinBoth() {
  rmSync(home, { recursive: true, force: true })
  for (const me of ['antigravity:a1', 'grok:g1']) {
    const { code, stderr } = await start([CLI, 'join'], '', { HWYL_ME: me }).closed
    assert.equal(code, 0, stderr)
  }
  return read(join(home, 'seats', 'grok-g1.json')).chat
}

test('a chat that is not in Hwyl goes on as the app has it, and so does what is not risky', async t => {
  await joinBoth()
  const page = await serve(t)
  assert.deepEqual(await hook('antigravity', agyShell('git push', {}, 'other')).said, {})
  assert.deepEqual(await hook('antigravity', agyMcp('write', {}, 'other')).said, {})
  assert.deepEqual(await hook('grok', grokShell('git push', { conversation_id: 'other' })).said, {})
  assert.deepEqual(await hook('grok', grokMcp('write', '{}', { conversation_id: 'other' })).said, {})
  for (const command of ['git status', "hwyl reply 1-ab <<'EOF'\nI ran no git push\nEOF"]) {
    assert.deepEqual(await hook('antigravity', agyShell(command, {}, 'other')).said, {})
    assert.deepEqual(await hook('grok', grokShell(command)).said, {})
  }
  assert.deepEqual(await hook('antigravity', agyShell('git status')).said, {})
  assert.deepEqual(await hook('antigravity', agy('read_file', { Path: '/etc/hosts' })).said, {})
  assert.deepEqual(await page.asks(), [])
})

// The app's sandbox cannot run Hwyl, so the hook sends the message. The command it leaves is run here as the app then runs
// it, with no "hwyl" on the PATH and nothing that names Hwyl's folder.
test('the hook sends a message to Hwyl from a joined Antigravity chat, and the sandbox only prints what Hwyl says', async () => {
  const chat = await joinBoth()
  const id = '000000000000001-ab'
  write(join(home, 'messages', id + '.json'), { id, at: Date.now(), chat, chats: [chat], from: 'user', to: ['antigravity-a1'], text: 'Is it done?' })
  // Claude Code is in reach while it beats. This one stays in reach for the whole test.
  write(join(home, 'members', 'claude-c1.json'), { id: 'claude-c1', tool: 'claude', session: 'c1', joinedAt: Date.now(), beat: Date.now() + 3_600_000, cwd: project })
  write(join(home, 'seats', 'claude-c1.json'), { chat, since: Date.now() })
  const run = async command => {
    const { overwrite, ...approval } = await hook('antigravity', agyShell(command, { BypassSandbox: true }, 'helper', 'a1')).said
    // The hook approves nothing, and what is left runs in the sandbox.
    assert.deepEqual([approval, overwrite.BypassSandbox], [{}, false])
    return spawnSync('/bin/sh', ['-c', overwrite.CommandLine], { env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8' })
  }
  const messages = () => readdirSync(join(home, 'messages')).map(name => read(join(home, 'messages', name)))
  const replied = await run(`hwyl reply ${id} <<'EOF'\nYes. "git push" was not run, $HOME stays as written.\nEOF`)
  assert.deepEqual([replied.status, replied.stdout], [0, 'hwyl: Hwyl has your answer\n'])
  assert.deepEqual(messages().filter(({ replyTo }) => replyTo === id).map(({ from, text }) => [from, text]), [['antigravity-a1', 'Yes. "git push" was not run, $HOME stays as written.']])
  const again = await run(`hwyl reply ${id} <<'EOF'\nTwice\nEOF`)
  assert.equal(again.status, 1)
  assert.match(again.stdout, /already answered/)
  // "tell" waits for the answer, and what another agent wrote is printed as it is, whatever a shell would make of it.
  const told = run("hwyl tell --to claude --new-task <<'EOF'\nWhat do you think?\nEOF")
  const question = await until(() => messages().find(({ from, to }) => from === 'antigravity-a1' && to[0] === 'claude-c1'))
  assert.equal(question.text, 'What do you think?')
  const answer = "It's fine. Keep `id`, $(id) and %s as they are."
  const answered = await start([CLI, 'reply', question.id], answer, { HWYL_ME: 'claude:c1' }).closed
  assert.equal(answered.code, 0, answered.stderr)
  const heard = await told
  assert.equal(heard.status, 0, heard.stdout)
  assert.ok(heard.stdout.endsWith(answer + '\n'), heard.stdout)
})

test('the hook runs only the message form itself', async () => {
  await joinBoth()
  const message = "hwyl reply 1-ab <<'EOF'\nDone\nEOF"
  for (const command of ['hwyl who', 'hwyl reply 1-ab', 'echo done | hwyl reply 1-ab', 'hwyl reply 1-ab <<EOF\n$(id)\nEOF', message + '\necho done', 'cd /tmp && ' + message]) {
    assert.deepEqual(await hook('antigravity', agyShell(command)).said, {}, command)
  }
  assert.equal((await hook('antigravity', agyShell(message + '\ngit push')).said).decision, 'force_ask')
  assert.deepEqual(await hook('antigravity', agy('manage_task', { Action: 'send_input', Input: message })).said, {})
})

test('what is risky and each MCP call wait for yes or no on the page, and "always" holds for an MCP tool', async t => {
  const chat = await joinBoth()
  const page = await serve(t)
  for (const tool of TOOLS) {
    const name = tool === 'grok' ? 'Grok' : 'Antigravity'
    for (const [choice, is] of [['yes', yes], ['no', no]]) {
      const { said } = hook(tool, shell[tool]('git push'))
      const ask = await page.asked()
      assert.deepEqual([ask.member.split('-')[0], ask.chat, ask.title, ask.detail, ask.tool], [tool, chat, name + ' wants to run a command', 'git push', undefined])
      await page.api('POST', 'asks', { id: ask.id, choice })
      assert.ok(is[tool](await said), choice)
    }
    // "Always" is not for commands.
    const first = hook(tool, shell[tool]('git push'))
    await page.api('POST', 'asks', { id: (await page.asked()).id, choice: 'always' })
    assert.ok(yes[tool](await first.said))
    const again = hook(tool, shell[tool]('git push'))
    await page.api('POST', 'asks', { id: (await page.asked()).id, choice: 'no' })
    assert.ok(no[tool](await again.said))

    const use = hook(tool, mcp[tool]('write'))
    const ask = await page.asked()
    assert.deepEqual([ask.tool, ask.title, ask.detail], ['notes/write', name + ' wants to use notes/write', '{"text":"hi"}'])
    await page.api('POST', 'asks', { id: ask.id, choice: 'always' })
    assert.ok(yes[tool](await use.said))
    assert.ok(yes[tool](await hook(tool, mcp[tool]('write')).said))
    const other = hook(tool, mcp[tool]('delete'))
    await page.api('POST', 'asks', { id: (await page.asked()).id, choice: 'no' })
    assert.ok(no[tool](await other.said))
    assert.deepEqual(await page.asks(), [])
  }
  const record = readFileSync(join(home, 'transcripts', chat, 'record.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(record.slice(0, 4).map(({ event, choice }) => choice ?? event), ['ask', 'yes', 'ask', 'no'])
})

test('other tools that type a command, a tool with a name of its own and a subagent are held to the same', async t => {
  await joinBoth()
  const page = await serve(t)
  const cases = [
    ['antigravity', agy('manage_task', { Action: 'send_input', Input: 'git push' }), 'git push', 'Antigravity wants to run a command'],
    ['antigravity', agy('run_workflow', { Script: 'npm publish' }), 'npm publish', 'Antigravity wants to run a command'],
    ['antigravity', agyShell('git push', { BypassSandbox: true }), 'git push', 'Antigravity wants to run a command outside its sandbox'],
    ['antigravity', agy('mcp_notes_write', { text: 'hi' }), '{"text":"hi"}', 'Antigravity wants to use mcp_notes_write'],
    ['antigravity', agyShell('git push', {}, 'helper', 'a1'), 'git push', 'Antigravity wants to run a command'],
    ['grok', grokShell('git push', { conversation_id: 'helper', parent_agent_id: 'g1' }), 'git push', 'Grok wants to run a command'],
  ]
  for (const [tool, input, detail, title] of cases) {
    const { said } = hook(tool, input)
    const ask = await page.asked()
    assert.deepEqual([ask.member, ask.detail, ask.title], [tool === 'grok' ? 'grok-g1' : 'antigravity-a1', detail, title])
    await page.api('POST', 'asks', { id: ask.id, choice: 'yes' })
    assert.ok(yes[tool](await said))
  }
})

test('without Hwyl the app asks about a command, and an MCP call runs by its rules only when no message waits', async t => {
  await joinBoth()
  // Once before Hwyl ever ran here, and once after it was closed.
  const check = async () => {
    for (const tool of TOOLS) {
      assert.ok(inApp[tool](await hook(tool, shell[tool]('git push')).said))
      assert.deepEqual(await hook(tool, mcp[tool]('write')).said, {})
    }
  }
  await check()
  await (await serve(t)).stop()
  await check()

  const member = { antigravity: 'antigravity-a1', grok: 'grok-g1' }
  for (const [i, tool] of TOOLS.entries()) {
    const id = String(Date.now() + i).padStart(15, '0') + '-aaaaaa'
    write(join(home, 'messages', id + '.json'), { id, at: Date.now(), from: 'user', to: [member[tool]], chats: [], text: 'go' })
    const denied = await hook(tool, mcp[tool]('write')).said
    assert.ok(no[tool](denied))
    assert.match(denied.reason ?? denied.user_message, /Hwyl could not ask/)
    // A command still gets its question in the app.
    assert.ok(inApp[tool](await hook(tool, shell[tool]('git push')).said))
    write(join(home, 'messages', id + '-reply.json'), { id: id + '-reply', at: Date.now(), from: member[tool], to: ['user'], chats: [], replyTo: id, status: 'answer', text: 'done' })
    assert.deepEqual(await hook(tool, mcp[tool]('write')).said, {})
  }
})

test('when Hwyl closes while a question waits, nothing runs without a new yes', async t => {
  await joinBoth()
  for (const tool of TOOLS) {
    for (const [input, is] of [[shell[tool]('git push'), inApp[tool]], [mcp[tool]('write'), no[tool]]]) {
      const page = await serve(t)
      const { said } = hook(tool, input)
      await page.asked()
      await page.stop()
      assert.ok(is(await said))
    }
  }
})

test('a question goes when its hook gives up, its chat leaves or the chat of Hwyl is archived', async t => {
  const chat = await joinBoth()
  const page = await serve(t)
  const gone = () => until(async () => !(await page.asks()).length)

  const killed = hook('antigravity', agyShell('git push'))
  await page.asked()
  // Hwyl stays open for as long as a question waits.
  assert.equal((await page.call('DELETE', '/api/page?idle')).status, 409)
  killed.child.kill()
  await gone()

  const taken = hook('antigravity', agyShell('git push'))
  await page.asked()
  await page.api('DELETE', 'members', { id: 'antigravity-a1' })
  assert.ok(no.antigravity(await taken.said))
  await gone()

  const archived = hook('grok', grokMcp('write', '{}'))
  await page.asked()
  await page.api('DELETE', 'chats', { id: chat })
  assert.ok(no.grok(await archived.said))
  await gone()
  // Archiving took the chat out of Hwyl.
  assert.deepEqual(await hook('grok', grokShell('git push')).said, {})
})

test('a question that nobody answers in time ends in no', async t => {
  await joinBoth()
  const page = await serve(t)
  for (const tool of TOOLS) {
    assert.ok(no[tool](await hook(tool, shell[tool]('git push'), 1).said))
    assert.ok(no[tool](await hook(tool, mcp[tool]('write'), 1).said))
  }
  await until(async () => !(await page.asks()).length)
})

test('the page takes a question only with its key, a title and a chat that is in Hwyl', async t => {
  await joinBoth()
  const page = await serve(t)
  const question = { member: 'grok-g1', command: 'git push', title: 'Grok wants to run a command' }
  const { port } = read(join(home, 'page.json'))
  assert.equal((await fetch('http://127.0.0.1:' + port + '/api/hook', { method: 'POST', body: JSON.stringify(question) })).status, 401)
  assert.equal((await page.call('POST', '/api/hook', { ...question, title: undefined })).status, 400)
  assert.equal((await page.call('POST', '/api/hook', { ...question, member: 'grok-gone' })).status, 400)
  assert.deepEqual(await page.asks(), [])
})

test('input that cannot be read ends in a question in the app', async () => {
  await joinBoth()
  assert.equal((await hook('antigravity', 'nonsense').said).decision, 'force_ask')
  assert.equal((await hook('antigravity', { conversationId: 'a1' }).said).decision, 'force_ask')
  assert.equal((await hook('grok', 'nonsense').said).permission, 'ask')
})

test('the hook of an older Hwyl, which cannot wait, asks in the app as before', async t => {
  await joinBoth()
  const page = await serve(t)
  assert.equal((await hook('grok', grokShell('git push'), 0).said).permission, 'ask')
  assert.equal((await hook('grok', grokMcp('write', '{}'), 0).said).permission, 'deny')
  assert.deepEqual(await page.asks(), [])
})

test('setup gives both apps a hook that outlasts the wait, keeps other hooks and takes only its own out', () => {
  const user = join(root, 'setup')
  const bin = join(user, 'bin')
  mkdirSync(bin, { recursive: true })
  symlinkSync(process.execPath, join(bin, 'node'))
  for (const tool of ['antigravity', 'grok']) writeFileSync(join(bin, tool), '#!/bin/sh\n', { mode: 0o755 })
  const setup = (...args) => spawnSync(process.execPath, [CLI, 'setup', ...args], { env: { ...env, HOME: user, PATH: bin + ':/usr/bin:/bin', ANTIGRAVITY_CLI_PATH: join(bin, 'antigravity'), GROK_CLI_PATH: join(bin, 'grok') }, encoding: 'utf8' })
  const agyHooks = join(user, '.gemini', 'config', 'hooks.json')
  const grokHooks = join(user, '.cursor', 'hooks.json')
  const own = { enabled: false, PreToolUse: [{ matcher: 'run_command', hooks: [{ command: 'mine' }] }], Stop: [{ command: 'mine too' }] }
  write(agyHooks, { 'my-gate': own })

  assert.equal(setup().status, 0)
  assert.equal(setup().status, 0)
  const added = read(agyHooks)
  assert.deepEqual(Object.keys(added), ['my-gate', 'hwyl-gate'])
  assert.deepEqual(added['my-gate'], own)
  const [{ matcher, hooks: [entry] }] = added['hwyl-gate'].PreToolUse
  const gated = new RegExp('^(' + matcher + ')$')
  for (const name of ['run_command', 'run_workflow', 'manage_task', 'call_mcp_tool', 'mcp_notes_write']) assert.match(name, gated)
  assert.doesNotMatch('read_file', gated)
  const seconds = Number(entry.command.split(' ').at(-1))
  assert.ok(entry.timeout > seconds && seconds >= 24 * 60 * 60)
  const [grok] = read(grokHooks).hooks.beforeShellExecution
  assert.equal(grok.failClosed, true)
  assert.equal(grok.timeout, entry.timeout)
  assert.ok(grok.timeout > Number(/ (\d+); else /.exec(grok.command)[1]))

  // As the apps start them, through a shell.
  const run = (command, input) => spawnSync('/bin/sh', ['-c', command + " <<'END'\n" + JSON.stringify(input) + '\nEND'], { env, encoding: 'utf8' })
  assert.equal(run(entry.command, agyShell('git push', {}, 'other')).stdout, '{}')
  assert.equal(run(grok.command, grokShell('git push', { conversation_id: 'other' })).stdout, '{}')
  // A Hwyl that was removed must not stop every command of Grok.
  const removed = run(grok.command.replaceAll(GATES.grok, away('gate')), grokShell('git push'))
  assert.deepEqual([removed.status, removed.stdout], [0, '{}\n'])

  assert.equal(setup('--remove').status, 0)
  assert.deepEqual(read(agyHooks), { 'my-gate': own })
  assert.ok(!existsSync(grokHooks))

  rmSync(agyHooks)
  assert.equal(setup().status, 0)
  assert.equal(setup('--remove').status, 0)
  assert.ok(!existsSync(agyHooks))

  // What is not Hwyl's stays as it is.
  for (const content of ['{ not json', JSON.stringify({ 'hwyl-gate': own })]) {
    writeFileSync(agyHooks, content)
    const { status, stderr } = setup()
    assert.equal(status, 1)
    assert.match(stderr, /Antigravity: .*hooks\.json (is not valid JSON|has a hook "hwyl-gate" that is not from Hwyl)/)
    assert.equal(readFileSync(agyHooks, 'utf8'), content)
  }
  writeFileSync(agyHooks, JSON.stringify({ 'hwyl-gate': own }))
  assert.equal(setup('--remove').status, 0)
  assert.equal(readFileSync(agyHooks, 'utf8'), JSON.stringify({ 'hwyl-gate': own }))
})
