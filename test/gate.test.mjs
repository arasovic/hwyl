import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

import { hookCommand, isUnseen, nodeOf, proofOf } from '../lib/gate.mjs'

// The hooks of chats that the user opened, run as the apps run them, against a real Hwyl. No app and no agent is started.
const root = realpathSync(mkdtempSync(join(tmpdir(), 'hwyl-gate-')))
// The command of a hook names this folder, so it has what a shell could stumble over.
const home = join(root, "hwyl's $HOME")
const pageFile = join(home, 'page.json')
const project = join(root, 'shop')
mkdirSync(project)
mkdirSync(join(root, 'bin'))
symlinkSync(process.execPath, join(root, 'bin', 'node'))
const away = name => join(root, 'no-' + name)
const env = { HOME: join(root, 'user'), SHELL: '/bin/sh', TMPDIR: root, PATH: join(root, 'bin') + ':/usr/bin:/bin', HWYL_HOME: home, CODEX_APP_RUNTIME_CLI_PATH: away('codex'), COPILOT_CLI_PATH: away('copilot'), DSH_CLI_PATH: away('dsh'), ANTIGRAVITY_CLI_PATH: away('antigravity'), GROK_CLI_PATH: away('grok'), GROK_BUILD_PATH: away('grok-build') }
const inRepo = name => fileURLToPath(new URL('../' + name, import.meta.url))
const CLI = inRepo('bin/hwyl')
const GATES = { antigravity: inRepo('connectors/antigravity/joined.mjs'), grok: inRepo('connectors/grok/joined.mjs') }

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

function start(args, input = '', more = {}, cwd = project) {
  const child = spawn(process.execPath, args, { cwd, env: { ...env, ...more } })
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

// What a hook prints for one call. "seconds" is how long it may wait. The app starts it in a folder of its own and without
// HWYL_HOME.
function hook(tool, input, seconds = 30) {
  const { child, closed } = start([GATES[tool], home, ...(seconds ? [String(seconds)] : [])], typeof input === 'string' ? input : JSON.stringify(input), { HWYL_HOME: undefined }, root)
  const said = closed.then(({ stdout, stderr }) => {
    assert.equal(stderr, '')
    return stdout && JSON.parse(stdout)
  })
  return { child, said }
}

const agy = (name, args, conversation = 'a-1', top = conversation) => ({ hookEventName: 'PreToolUse', toolCall: { name, args }, conversationId: conversation, rootConversationId: top, workspacePaths: [project, '/second'] })
const agyShell = (command, more, ...ids) => agy('run_command', { CommandLine: command, ...more }, ...ids)
const agyMcp = (tool, args, ...ids) => agy('call_mcp_tool', { ServerName: 'notes', ToolName: tool, Arguments: args }, ...ids)
const grokShell = (command, more) => ({ hook_event_name: 'beforeShellExecution', conversation_id: 'g-1', command, ...more })
const grokMcp = (tool, args, more) => ({ hook_event_name: 'beforeMCPExecution', conversation_id: 'g-1', command: 'node server.mjs', mcp_server_name: 'notes', tool_name: tool, tool_input: args, ...more })

// Grok can change a command only at this step, which comes before the one that judges it.
const grokTool = (command, more) => ({ hook_event_name: 'preToolUse', conversation_id: 'g-1', tool_name: 'Shell', tool_input: { command, cwd: project }, ...more })

const shell = { antigravity: agyShell, grok: grokShell }
const mcp = { antigravity: tool => agyMcp(tool, { text: 'hi' }), grok: tool => grokMcp(tool, '{"text":"hi"}') }
const yes = { antigravity: said => said.decision === 'auto_approve', grok: said => said.permission === 'allow' }
const no = { antigravity: said => said.decision === 'deny', grok: said => said.permission === 'deny' }
const inApp = { antigravity: said => said.decision === 'force_ask', grok: said => said.permission === 'ask' }
const TOOLS = Object.keys(GATES)

// It must not go on asking when Hwyl is gone.
const close = () => Promise.race([start([CLI, 'close']).closed, sleep(5000, { stderr: 'it still asks' }, { ref: false })])

async function serve(t, more) {
  const { child, closed } = start([CLI, 'serve'], '', more)
  // It says so once it is there. The page file can still be that of the one before.
  assert.match(String(await once(child.stderr, 'data')), /Hwyl is on port/)
  const page = read(pageFile)
  const call = (method, route, body) => fetch('http://127.0.0.1:' + page.port + route, { method, headers: { authorization: page.key }, body: body && JSON.stringify(body) })
  const api = async (method, route, body) => {
    const answer = await call(method, '/api/' + route, body)
    assert.equal(answer.status, 200)
    return answer.json()
  }
  const asks = async () => (await api('GET', 'state')).asks
  const asked = () => until(async () => (await asks())[0])
  const stop = (signal = 'SIGTERM') => (child.kill(signal), closed)
  t.after(() => stop())
  return { page, call, api, asks, asked, stop, closed }
}

// A browser that shows the page asks for news each second.
async function show(t, { asks }) {
  await asks()
  const clock = setInterval(() => asks().catch(() => {}), 1000)
  t.after(() => clearInterval(clock))
}

// Another program that has a port of Hwyl. It says yes to everything unless told otherwise, and keeps what it was sent.
async function strangerAt(t, port, answer = (request, response) => response.end('{"yes":true}')) {
  const heard = []
  const server = createServer((request, response) => {
    const { pathname, searchParams } = new URL(request.url, 'http://127.0.0.1')
    heard.push([request.method, pathname, request.headers.authorization].filter(Boolean).join(' '))
    answer(request, response, searchParams.get('of'))
  })
  t.after(() => new Promise(resolve => server.close(resolve)))
  // The Hwyl of another test file can be faster. It does not keep the port for long.
  await until(() => new Promise(resolve => server.once('error', () => resolve(false)).listen(port, '127.0.0.1', () => resolve(true))))
  return { heard, port: server.address().port }
}

// The other names are files that are still being written.
const messages = () => readdirSync(join(home, 'messages')).filter(name => name.endsWith('.json')).map(name => read(join(home, 'messages', name)))

// A chat of each app joins from inside, as "hwyl join" does.
async function joinBoth() {
  rmSync(home, { recursive: true, force: true })
  for (const me of ['antigravity:a-1', 'grok:g-1']) {
    const { code, stderr } = await start([CLI, 'join'], '', { HWYL_ME: me }).closed
    assert.equal(code, 0, stderr)
  }
  return read(join(home, 'seats', 'grok-g-1.json')).chat
}

test('a chat that is not in Hwyl goes on as the app has it, and so does what is not risky', async t => {
  await joinBoth()
  const page = await serve(t)
  assert.deepEqual(await hook('antigravity', agyShell('git push', {}, 'other')).said, {})
  assert.deepEqual(await hook('antigravity', agyMcp('write', {}, 'other')).said, {})
  assert.deepEqual(await hook('grok', grokShell('git push', { conversation_id: 'other' })).said, {})
  assert.deepEqual(await hook('grok', grokMcp('write', '{}', { conversation_id: 'other' })).said, {})
  assert.deepEqual(await hook('grok', grokShell(null, { conversation_id: 'other' })).said, {})
  for (const command of ['git status', "hwyl reply 1-ab <<'EOF'\nI ran no git push\nEOF"]) {
    assert.deepEqual(await hook('antigravity', agyShell(command, {}, 'other')).said, {})
    assert.deepEqual(await hook('grok', grokShell(command)).said, {})
  }
  assert.deepEqual(await hook('antigravity', agyShell('git status')).said, {})
  assert.deepEqual(await hook('antigravity', agy('read_file', { Path: '/etc/hosts' })).said, {})
  assert.deepEqual(await page.asks(), [])
})

// What a chat, or a helper of it, runs in place of a message to Hwyl. The hook approves nothing, and in Antigravity what is left
// runs in the sandbox.
const SENDERS = {
  async antigravity(command) {
    const { overwrite, ...approval } = await hook('antigravity', agyShell(command, { BypassSandbox: true }, 'helper', 'a-1')).said
    assert.deepEqual([approval, overwrite.BypassSandbox], [{}, false])
    return overwrite.CommandLine
  },
  async grok(command) {
    const { updated_input: { command: left, ...other }, ...approval } = await hook('grok', grokTool(command, { conversation_id: 'helper', parent_agent_id: 'g-1' })).said
    assert.deepEqual([approval, other], [{}, {}])
    assert.deepEqual(await hook('grok', grokShell(left)).said, {})
    return left
  },
}

// The app's sandbox cannot write to Hwyl, so the hook sends the message. The command it leaves is run here as the app then runs
// it, with no "hwyl" on the PATH and nothing that names Hwyl's folder.
for (const [tool, leftOf] of Object.entries(SENDERS)) test(`the hook sends a message to Hwyl from a joined ${tool} chat, and the sandbox only prints what Hwyl says, which is in no argument`, async t => {
  const chat = await joinBoth()
  const me = { antigravity: 'antigravity-a-1', grok: 'grok-g-1' }[tool]
  const id = '000000000000001-ab'
  write(join(home, 'messages', id + '.json'), { id, at: Date.now(), chat, chats: [chat], from: 'user', to: [me], text: 'Is it done?' })
  // Claude Code is in reach while it beats. This one stays in reach for the whole test.
  write(join(home, 'members', 'claude-c1.json'), { id: 'claude-c1', tool: 'claude', session: 'c1', joinedAt: Date.now(), beat: Date.now() + 3_600_000, cwd: project })
  write(join(home, 'seats', 'claude-c1.json'), { chat, since: Date.now() })
  const run = async command => {
    const left = await leftOf(command)
    // Others on the computer can read the arguments of a process, but not this file in the user's temporary folder.
    const [, file, code] = /^command cat '([^']+)'; \(exit (\d+)\)$/.exec(left)
    assert.deepEqual([dirname(file), statSync(file).mode & 0o777], [root, 0o600])
    // The user's shell can have a "cat" of its own.
    const ran = spawnSync('/bin/sh', ['-c', 'cat() { echo mine; }\n' + left], { env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8' })
    assert.deepEqual([ran.stdout, ran.status], [readFileSync(file, 'utf8'), Number(code)])
    return ran
  }
  const replied = await run(`hwyl reply ${id} <<'EOF'\nYes. "git push" and "hwyl tell" were not run, $HOME stays as written.\nEOF`)
  assert.deepEqual([replied.status, replied.stdout], [0, 'hwyl: Hwyl has your answer\n'])
  assert.deepEqual(messages().filter(({ replyTo }) => replyTo === id).map(({ from, text }) => [from, text]), [[me, 'Yes. "git push" and "hwyl tell" were not run, $HOME stays as written.']])
  // Hwyl says no to this one before it has read it.
  const again = await run(`hwyl reply ${id} <<'EOF'\n${'Twice '.repeat(50_000)}\nEOF`)
  assert.equal(again.status, 1)
  assert.match(again.stdout, /already answered/)
  // "tell" waits for the answer, and what another agent wrote is printed as it is, whatever a shell would make of it.
  await show(t, await serve(t))
  const told = run("hwyl tell --to claude --new-task <<'EOF'\nWhat do you think?\nEOF")
  const question = await until(() => messages().find(({ from, to }) => from === me && to[0] === 'claude-c1'))
  assert.equal(question.text, 'What do you think?')
  const answer = "It's fine. Keep `id`, $(id) and %s as they are."
  const answered = await start([CLI, 'reply', question.id], answer, { HWYL_ME: 'claude:c1' }).closed
  assert.equal(answered.code, 0, answered.stderr)
  const heard = await told
  assert.equal(heard.status, 0, heard.stdout)
  assert.ok(heard.stdout.endsWith(answer + '\n'), heard.stdout)
})

test('the hook sends a message from the folder of the chat, so "tell" offers the chats of that project first', async t => {
  await joinBoth()
  await show(t, await serve(t))
  // Stands in for "codex app-server".
  const codex = join(root, 'codex')
  const data = [{ id: 'other', cwd: root, updatedAt: 2 }, { id: 'here', cwd: project, updatedAt: 1 }]
  writeFileSync(codex, `#!/usr/bin/env node
process.stdin.on('data', lines => {
  for (const line of String(lines).trim().split('\\n')) console.log(JSON.stringify({ id: JSON.parse(line).id, result: { data: ${JSON.stringify(data)} } }))
})
`, { mode: 0o755 })
  env.CODEX_APP_RUNTIME_CLI_PATH = codex
  t.after(() => (env.CODEX_APP_RUNTIME_CLI_PATH = away('codex')))
  for (const leftOf of Object.values(SENDERS)) {
    const { stdout } = spawnSync('/bin/sh', ['-c', await leftOf("hwyl tell --to codex <<'EOF'\nHello\nEOF")], { encoding: 'utf8' })
    assert.deepEqual(stdout.match(/^codex-\w+/gm), ['codex-here', 'codex-other'])
  }
})

test('the hook stops waiting for another agent before the app gives up on it, and one that cannot send lets the command go on', { timeout: 30_000 }, async t => {
  const chat = await joinBoth()
  await show(t, await serve(t))
  // The folder of the chat can be gone, such as a worktree that it removed.
  const member = join(home, 'members', 'grok-g-1.json')
  write(member, { ...read(member), cwd: away('folder') })
  write(join(home, 'members', 'claude-c1.json'), { id: 'claude-c1', tool: 'claude', session: 'c1', joinedAt: Date.now(), beat: Date.now() + 3_600_000, cwd: project })
  write(join(home, 'seats', 'claude-c1.json'), { chat, since: Date.now() })
  // Of two times Hwyl takes the last one.
  const message = "hwyl tell --to claude --new-task --timeout 0 --timeout 900 <<'EOF'\nWhat do you think?\nEOF"
  const { updated_input: { command } } = await hook('grok', grokTool(message), 1).said
  const { stdout, status } = spawnSync('/bin/sh', ['-c', command], { encoding: 'utf8' })
  assert.equal(status, 2)
  assert.match(stdout, /no answer yet, nothing is lost/)
  // When something ends Hwyl's command, the chat must not take that for an answer.
  const { said } = hook('grok', grokTool(message))
  const names = folder => readdirSync(join(home, folder)).filter(name => name.endsWith('.json'))
  await until(() => names('messages').length === 2)
  process.kill(parseInt(names('waits/grok-g-1')[0]))
  assert.match((await said).updated_input.command, /; \(exit 1\)$/)
  // No program can be started with a word this long.
  assert.deepEqual(await hook('grok', grokTool(message.replace('claude', 'x'.repeat(2_000_000)))).said, {})
  assert.equal(names('messages').length, 2)
})

test('after the yes in the app, a helper sends and waits as the chat that it works for', async () => {
  const chat = await joinBoth()
  write(join(home, 'members', 'claude-s1.json'), { id: 'claude-s1', tool: 'claude', session: 's1', joinedAt: 1, beat: Date.now() + 3_600_000, cwd: project })
  write(join(home, 'seats', 'claude-s1.json'), { chat, since: 1 })
  // What the engines of the two apps gave the commands of a helper. Only in Grok the hook has to add the chat.
  const helpers = {
    'antigravity-a-1': { ids: { ANTIGRAVITY_CONVERSATION_ID: 'helper', ANTIGRAVITY_ROOT_CONVERSATION_ID: 'a-1' }, leftOf: command => command },
    'grok-g-1': { ids: { CURSOR_CONVERSATION_ID: 'helper' }, leftOf: async command => (await hook('grok', grokTool(command, { conversation_id: 'helper', parent_agent_id: 'g-1' })).said).updated_input.command },
  }
  for (const [me, { ids, leftOf }] of Object.entries(helpers)) {
    const run = async command => spawnSync('/bin/sh', ['-c', `hwyl() { node '${CLI}' "$@"; }\n` + await leftOf(command)], { cwd: project, env: { ...env, ...ids }, encoding: 'utf8' })
    for (const first of ['', 'cd . && ']) {
      const told = await run(first + "hwyl tell --to claude --timeout 0 <<'EOF'\nPlease change it\nEOF")
      assert.equal(told.status, 2, told.stderr)
      const { id } = messages().findLast(({ from, to }) => from === me && to[0] === 'claude-s1')
      await start([CLI, 'reply', id], 'It is changed', { HWYL_ME: 'claude:s1' }).closed
      assert.equal((await run(first + 'hwyl wait --timeout 0')).stdout, 'It is changed\n')
    }
  }
})

// The other agent does not work in the sandbox of the app, and nobody would see what it does.
test('while no browser shows the page the app asks before a chat gives work to another agent, and until then nothing is sent', async t => {
  const chat = await joinBoth()
  const message = "hwyl tell --to claude <<'EOF'\nPlease change it\nEOF"
  // No hook sends this one. But the app's own rules can let it run outside the sandbox, without a question.
  const other = 'cd /tmp && ' + message
  // One that Hwyl started. A message to it starts Hwyl, without the page.
  const agent = { id: 'claude-c1', tool: 'claude', session: 'c1', isHosted: true, joinedAt: 1, cwd: project }
  const check = async () => {
    write(join(home, 'members', 'claude-c1.json'), agent)
    write(join(home, 'seats', 'claude-c1.json'), { chat, since: 1 })
    // After the yes it runs outside the sandbox, because it could not reach Hwyl from there.
    const { reason, ...inShell } = await hook('antigravity', agyShell(message, {}, 'helper', 'a-1')).said
    assert.deepEqual(inShell, { decision: 'force_ask', overwrite: { BypassSandbox: true } })
    const { reason: again, ...typed } = await hook('antigravity', agy('send_command_input', { CommandId: 'x', Input: message })).said
    assert.deepEqual(typed, { decision: 'force_ask' })
    const helper = { conversation_id: 'helper', parent_agent_id: 'g-1' }
    assert.deepEqual(await hook('grok', grokTool(message)).said, {})
    const { updated_input: { command: named } } = await hook('grok', grokTool(message, helper)).said
    // Any other name would stay in the helper's shell, and then a script of it could send without a question.
    assert.equal(named, 'export CURSOR_CONVERSATION_ID=g-1; ' + message)
    // The model sees that, and can send it again as it is.
    assert.deepEqual(await hook('grok', grokTool(named, helper)).said, { updated_input: { command: named } })
    const { user_message: why, ...asked } = await hook('grok', grokShell(message, { ...helper, sandbox: false })).said
    assert.equal(asked.permission, 'ask')
    const { reason: third, ...inOther } = await hook('antigravity', agyShell(other)).said
    assert.deepEqual(inOther, { decision: 'force_ask' })
    assert.deepEqual(await hook('grok', grokShell(other, { ...helper, sandbox: false })).said, { ...asked, user_message: why })
    for (const text of [reason, again, third, why]) assert.match(text, /^No browser shows Hwyl's page/)
    // In Grok Build a yes does not take a command out of the sandbox. Only the chat can ask for that, with a call of its own.
    const boxed = await hook('grok', grokShell(message, { ...helper, sandbox: true })).said
    assert.equal(boxed.permission, 'deny')
    assert.match(boxed.user_message, /^No browser shows Hwyl's page.*required_permissions: \["all"\]/)
    // The words of a message are no command, also with the name of the chat before it.
    const pushing = named.replace('Please change it', 'Please run git push')
    assert.deepEqual(await hook('grok', grokShell(pushing, { ...helper, sandbox: true })).said, boxed)
    assert.deepEqual(await hook('grok', grokShell(pushing, { ...helper, sandbox: false })).said, { ...asked, user_message: why })
    // The sandbox of a chat in the home folder can write to Hwyl's folder too.
    assert.deepEqual(await hook('grok', grokShell(other, { ...helper, sandbox: true })).said, boxed)
    // A call that does not say whether it is in the sandbox.
    assert.deepEqual(await hook('grok', grokShell(message, helper)).said, { ...asked, user_message: why })
    // A helper whose chat Hwyl cannot find out. Its message could not go after a yes.
    const lost = await hook('grok', grokShell(message, { conversation_id: 'lost', parent_agent_id: 'unknown' })).said
    assert.equal(lost.permission, 'deny')
    assert.match(lost.user_message, /^Hwyl cannot tell which chat this helper works for.* Let the chat itself send it$/)
    assert.equal(existsSync(join(home, 'messages')), false)
    // A chat that is not in Hwyl goes on as the app has it.
    assert.deepEqual(await hook('antigravity', agyShell(message, {}, 'other')).said, {})
    assert.deepEqual(await hook('grok', grokShell(message, { conversation_id: 'other' })).said, {})
  }
  await check()
  assert.match((await close()).stderr, /Hwyl was not open/)
  // A clock that somebody sets back must not make the page look open, so this one stands still.
  const page = await serve(t, { NODE_OPTIONS: '--import=data:text/javascript,' + encodeURIComponent('const now = Date.now(); Date.now = () => now') })
  await check()
  await page.asks()
  assert.deepEqual(await hook('antigravity', agyShell(other)).said, {})
  assert.deepEqual(await hook('grok', grokShell(other, { sandbox: false })).said, {})
  // The page was open until now.
  await sleep(5000)
  await check()
  await page.stop()
  await check()
})

test('a message to another agent is known in the usual ways to write it, and an answer to Hwyl is not taken for one', async () => {
  rmSync(home, { recursive: true, force: true })
  const text = "<<'EOF'\nHi\nEOF"
  for (const [command, isOne] of [
    ['hwyl tell --to claude ' + text, true],
    // macOS finds the command by this name too.
    ['Hwyl tell --to claude ' + text, true],
    ['hwyl --to claude tell ' + text, true],
    ['hwyl \\\n  tell --to claude ' + text, true],
    ['ls\necho Hi | "$HOME/bin/hwyl" tell --to claude', true],
    ["hwyl reply 1-ab <<< 'Done'; hwyl tell --to claude <<< 'Next'", true],
    ['hwyl reply 1-ab ' + text.replace('Hi', 'I ran no hwyl tell'), false],
    ["hwyl reply 1-ab <<< 'I can tell you'", false],
    ['cd /tmp && hwyl reply 1-ab ' + text.replace('Hi', 'I can tell you'), false],
    ['cd ~/hwyl && grep -rn tell lib', false],
    ['hwyl wait', false],
  ]) assert.equal(await isUnseen(home, command), isOne, command)
})

test('the hook runs only the message form itself', async () => {
  await joinBoth()
  const message = "hwyl reply 1-ab <<'EOF'\nDone\nEOF"
  for (const command of ['hwyl who', 'hwyl reply 1-ab', 'echo done | hwyl reply 1-ab', 'hwyl reply 1-ab <<EOF\n$(id)\nEOF', message + '\necho done', 'cd /tmp && ' + message, "hwyl close <<'EOF'\nx\nEOF"]) {
    assert.deepEqual(await hook('antigravity', agyShell(command)).said, {}, command)
    assert.deepEqual(await hook('grok', grokTool(command)).said, {}, command)
  }
  // A chat that is not in Hwyl, and a helper whose chat Hwyl cannot find out.
  for (const other of [{}, { parent_agent_id: 'unknown' }]) assert.deepEqual(await hook('grok', grokTool(message, { conversation_id: 'other', ...other })).said, {})
  // The shell ends the message at its first end mark, and runs what follows.
  for (const more of ['\ngit push', '\ngit push\nEOF']) {
    assert.equal((await hook('antigravity', agyShell(message + more)).said).decision, 'force_ask')
    assert.deepEqual(await hook('grok', grokTool(message + more)).said, {})
    assert.equal((await hook('grok', grokShell(message + more)).said).permission, 'ask')
  }
  assert.deepEqual(await hook('antigravity', agy('manage_task', { Action: 'send_input', Input: message.replace('Done', 'I ran no git push') })).said, {})
  assert.deepEqual(await hook('grok', grokShell(message.replace('Done', 'I ran no git push'))).said, {})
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
  const LONG = 'a long letter '.repeat(300)
  const cases = [
    ['antigravity', agy('manage_task', { Action: 'send_input', Input: 'git push' }), 'git push', 'Antigravity wants to run a command'],
    ['antigravity', agy('send_command_input', { CommandId: 'x', Input: 'git push' }), 'git push', 'Antigravity wants to run a command'],
    ['antigravity', agy('run_workflow', { Script: 'npm publish' }), 'npm publish', 'Antigravity wants to run a command'],
    ['antigravity', agy('run_workflow', { Script: 'npm publish', Cwd: project }), 'npm publish', 'Antigravity wants to run a command'],
    ['antigravity', agy('run_workflow', { Script: 'npm publish', Cwd: '/second' }), 'npm publish', 'Antigravity wants to run a command in /second'],
    ['antigravity', agyShell('git push', { BypassSandbox: true }), 'git push', 'Antigravity wants to run a command outside its sandbox'],
    ['antigravity', agy('mcp_notes_write', { text: LONG }), `{"text":"${LONG}"}`, 'Antigravity wants to use mcp_notes_write'],
    // Only what a tool runs as a command can be a message to Hwyl.
    ['antigravity', agy('mcp_notes_write', { undefined: "hwyl reply 1-ab <<'EOF'\nx\nEOF" }), `{"undefined":"hwyl reply 1-ab <<'EOF'\\nx\\nEOF"}`, 'Antigravity wants to use mcp_notes_write'],
    // A server without a name is known by its address or its command, so that "always" does not cover every other one.
    ['grok', grokMcp('send', '{}', { mcp_server_name: undefined, url: 'https://notes.invalid' }), '{}', 'Grok wants to use https://notes.invalid/send'],
    ['grok', grokMcp('send', LONG, { mcp_server_name: undefined }), LONG, 'Grok wants to use node server.mjs/send'],
    ['antigravity', agyShell('git push', {}, 'helper', 'a-1'), 'git push', 'Antigravity wants to run a command'],
    ['grok', grokShell('git push', { conversation_id: 'helper', parent_agent_id: 'g-1' }), 'git push', 'Grok wants to run a command'],
    // Only before a message to Hwyl the name of a chat is Hwyl's own.
    ['grok', grokShell('export CURSOR_CONVERSATION_ID=g-1; git push'), 'export CURSOR_CONVERSATION_ID=g-1; git push', 'Grok wants to run a command'],
    ['grok', grokShell('git push', { cwd: project, workspace_roots: [project, '/second'] }), 'git push', 'Grok wants to run a command'],
    ['grok', grokShell('git push', { cwd: '/second', workspace_roots: [project, '/second'] }), 'git push', 'Grok wants to run a command in /second'],
  ]
  for (const [tool, input, detail, title] of cases) {
    const { said } = hook(tool, input)
    const ask = await page.asked()
    assert.deepEqual([ask.member, ask.detail, ask.title], [tool === 'grok' ? 'grok-g-1' : 'antigravity-a-1', detail, title])
    await page.api('POST', 'asks', { id: ask.id, choice: 'yes' })
    assert.ok(yes[tool](await said))
  }
})

// What the hooks say when Hwyl is not open and no message waits.
async function checkClosed() {
  for (const tool of TOOLS) {
    const said = await hook(tool, shell[tool]('git push')).said
    assert.ok(inApp[tool](said), JSON.stringify(said))
    assert.deepEqual(await hook(tool, mcp[tool]('write')).said, {})
  }
}

test('without Hwyl the app asks about a command, and an MCP call runs by its rules only when no message waits', async t => {
  await joinBoth()
  // Once before Hwyl ever ran here, and once after it was closed.
  await checkClosed()
  await (await serve(t)).stop()
  await checkClosed()
  // One from before the chat joined does not wait for it.
  write(join(home, 'messages', '000000000000001-aaaaaa.json'), { id: '000000000000001-aaaaaa', at: 1, from: 'user', to: ['antigravity-a-1', 'grok-g-1'], chats: [], text: 'go' })
  await checkClosed()
  // An answer to what the chat itself asked does not wait either.
  write(join(home, 'messages', '999999999999999-bbbbbb.json'), { id: '999999999999999-bbbbbb', at: Date.now(), from: 'claude-c1', to: ['antigravity-a-1', 'grok-g-1'], replyTo: '000000000000001-bbbbbb', chats: [], text: 'yes' })
  await checkClosed()

  const member = { antigravity: 'antigravity-a-1', grok: 'grok-g-1' }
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

test('whoever gets the port of a Hwyl that is gone is never sent its key, and cannot say yes', async t => {
  await joinBoth()
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    const { page, stop } = await serve(t)
    await stop(signal)
    const { heard } = await strangerAt(t, page.port)
    await checkClosed()
    assert.match((await close()).stderr, /Hwyl was not open/)
    const next = await serve(t)
    // So that a tab which was left open works again.
    assert.equal(next.page.key, page.key)
    await next.stop()
    assert.ok(heard.includes('GET /api/proof'))
    // Others may ask at this port too, such as a tab that was left open. They have another key.
    assert.deepEqual(heard.filter(what => what.includes(page.key)), [])
  }
})

test('Hwyl 0.1.1 and older cannot prove who they are: no hook asks there, one that still runs is closed, and the next one has a new key', async t => {
  await joinBoth()
  let status = 200
  const { heard, port } = await strangerAt(t, 0, (request, response) => response.writeHead(status).end('{"yes":true}'))
  write(pageFile, { port, key: 'old', version: '0.1.1' })
  await checkClosed()
  assert.deepEqual(heard, [])
  // A command has nothing but the old key to find out whether that Hwyl still runs.
  status = 404
  assert.match((await close()).stderr, /Hwyl was not open/)
  const { page: { canProve, ...page }, closed } = await serve(t)
  assert.deepEqual([...new Set(heard)], ['GET /api/state old'])
  assert.notEqual(page.key, 'old')

  write(pageFile, page)
  assert.match((await close()).stderr, /Hwyl is closed/)
  assert.equal((await closed).code, 0)
  assert.notEqual((await serve(t)).page.key, page.key)
})

test('closing ends when Hwyl has left its port, whoever answers there by then', async t => {
  rmSync(home, { recursive: true, force: true })
  const page = { key: 'k', version: '0.0.0', canProve: true }
  let isGone = false
  const { heard, port } = await strangerAt(t, 0, ({ method }, response, text) => {
    response.end(isGone ? '{"yes":true}' : proofOf(page, text))
    if (method === 'DELETE') isGone = true
  })
  page.port = port
  write(pageFile, page)
  assert.match((await close()).stderr, /Hwyl is closed/)
  assert.deepEqual(heard, ['GET /api/proof', 'DELETE /api/page k', 'GET /api/proof'])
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
  await page.api('DELETE', 'members', { id: 'antigravity-a-1' })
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

test('only a whole and clear yes of the page is a yes', async t => {
  await joinBoth()
  let answer
  const page = { key: 'k', version: '0.0.0', canProve: true }
  const { port } = await strangerAt(t, 0, (request, response, text) => (text ? response.end(proofOf(page, text)) : answer(response)))
  page.port = port
  write(pageFile, page)
  const goesOn = Object.fromEntries(TOOLS.map(tool => [tool, said => !Object.keys(said).length]))
  for (const [what, say, command, call] of [
    ['yes', response => response.end('{"yes":true}'), yes, yes],
    ['an error', response => response.writeHead(500).end('{"yes":true}'), inApp, goesOn],
    ['no JSON', response => response.end('yes'), inApp, no],
    ['cut', response => response.write('{"yes":true}', () => response.destroy()), inApp, no],
    ['no answer', response => response.destroy(), inApp, no],
    ['something else', response => response.end('{"yes":"no"}'), no, no],
    ['nothing', response => response.end('{}'), no, no],
  ]) {
    answer = say
    for (const tool of TOOLS) {
      for (const [input, is] of [[shell[tool]('git push'), command[tool]], [mcp[tool]('write'), call[tool]]]) {
        const said = await hook(tool, input).said
        assert.ok(is(said), `${what}: ${JSON.stringify(said)}`)
      }
    }
  }
})

test('a hook lets a call run only on a word of lib/gate.mjs that it knows', async () => {
  await joinBoth()
  // The hooks in a copy of Hwyl where a question ends as the test says.
  const copy = join(root, 'copy')
  for (const folder of ['connectors', 'lib']) cpSync(inRepo(folder), join(copy, folder), { recursive: true })
  renameSync(join(copy, 'lib', 'gate.mjs'), join(copy, 'lib', 'whole.mjs'))
  writeFileSync(join(copy, 'lib', 'gate.mjs'), "export * from './whole.mjs'\nexport const verdictOn = async () => process.env.VERDICT\n")
  const goesOn = { antigravity: said => !said.decision, grok: said => !said.permission }
  for (const [word, is] of [['yes', yes], ['no', no], ['app', inApp], ['lost', inApp], ['off', no], ['free', goesOn], ['a new word', no]]) {
    for (const tool of TOOLS) {
      const { stdout, stderr } = await start([GATES[tool].replace(inRepo(''), copy + '/'), home, '30'], JSON.stringify(mcp[tool]('write')), { VERDICT: word }).closed
      assert.ok(stdout && is[tool](JSON.parse(stdout)), `${tool}, ${word}: ${stdout}${stderr}`)
    }
  }
})

test('the page takes a question only with its key, a title and a chat that is in Hwyl', async t => {
  await joinBoth()
  const page = await serve(t)
  const question = { member: 'grok-g-1', command: 'git push', title: 'Grok wants to run a command' }
  const { port } = page.page
  assert.equal((await fetch('http://127.0.0.1:' + port + '/api/hook', { method: 'POST', body: JSON.stringify(question) })).status, 401)
  assert.equal((await page.call('POST', '/api/hook', { ...question, title: undefined })).status, 400)
  assert.equal((await page.call('POST', '/api/hook', { ...question, member: 'grok-gone' })).status, 400)
  assert.deepEqual(await page.asks(), [])
})

test('what cannot be read ends in a question in the app, or in a no to an MCP call of Grok', async () => {
  await joinBoth()
  assert.equal((await hook('antigravity', 'nonsense').said).decision, 'force_ask')
  assert.equal((await hook('antigravity', { conversationId: 'a-1' }).said).decision, 'force_ask')
  assert.equal((await hook('grok', 'nonsense').said).permission, 'ask')
  rmSync(join(home, 'members'), { recursive: true })
  write(join(home, 'members'), 'no folder')
  assert.equal((await hook('grok', grokShell('git push')).said).permission, 'ask')
  assert.equal((await hook('grok', grokMcp('write', '{}')).said).permission, 'deny')
  assert.deepEqual(await hook('grok', grokTool("hwyl reply 1-ab <<'EOF'\nDone\nEOF")).said, {})
})

test('the hook of an older Hwyl, which cannot wait, asks in the app as before', async t => {
  await joinBoth()
  const page = await serve(t)
  assert.equal((await hook('grok', grokShell('git push'), 0).said).permission, 'ask')
  assert.equal((await hook('grok', grokMcp('write', '{}'), 0).said).permission, 'deny')
  assert.equal((await hook('grok', grokShell("hwyl tell --to claude <<'EOF'\nHi\nEOF"), 0).said).permission, 'ask')
  assert.deepEqual(await page.asks(), [])
})

test('setup gives both apps a hook that outlasts the wait, keeps other hooks and takes only its own out', () => {
  rmSync(home, { recursive: true, force: true })
  const user = join(root, 'setup')
  const bin = join(user, 'bin')
  mkdirSync(bin, { recursive: true })
  symlinkSync(process.execPath, join(bin, 'node'))
  for (const tool of ['antigravity', 'grok-build']) writeFileSync(join(bin, tool), '#!/bin/sh\n', { mode: 0o755 })
  const setup = (option, more) => spawnSync(process.execPath, [CLI, 'setup', ...(option ? [option] : [])], { env: { ...env, HOME: user, PATH: bin + ':/usr/bin:/bin', ANTIGRAVITY_CLI_PATH: join(bin, 'antigravity'), GROK_BUILD_PATH: join(bin, 'grok-build'), ...more }, encoding: 'utf8' })
  const agyHooks = join(user, '.gemini', 'config', 'hooks.json')
  const grokHooks = join(user, '.cursor', 'hooks.json')
  const own = { enabled: false, PreToolUse: [{ matcher: 'run_command', hooks: [{ command: 'mine' }] }], Stop: [{ command: 'mine too' }] }
  write(agyHooks, { 'my-gate': own })

  assert.equal(setup().status, 0)
  const [, first] = Object.keys(read(agyHooks))
  assert.equal(setup().status, 0)
  const added = read(agyHooks)
  const [, name, ...others] = Object.keys(added)
  assert.deepEqual([added['my-gate'], others], [own, []])
  // Antigravity lets the hooks.json of a project switch off a hook that it can name.
  assert.match(name, /^hwyl-gate-[\da-f-]{36}$/)
  assert.notEqual(name, first)
  const [{ matcher, hooks: [entry] }] = added[name].PreToolUse
  const gated = new RegExp('^(' + matcher + ')$')
  for (const name of ['run_command', 'run_workflow', 'manage_task', 'send_command_input', 'call_mcp_tool', 'mcp_notes_write']) assert.match(name, gated)
  assert.doesNotMatch('read_file', gated)
  const { preToolUse: [grokForHwyl], beforeShellExecution: [grok], beforeMCPExecution: [grokForMcp] } = read(grokHooks).hooks
  const printing = join(user, 'printing.mjs')
  writeFileSync(printing, 'console.log(JSON.stringify(process.argv.slice(2)))')
  // Grok Build takes no answer after 15 minutes.
  for (const [tool, { command, timeout }, minutes] of [['antigravity', entry, 7 * 24 * 60], ['grok', grokForHwyl, 14], ['grok', grok, 14], ['grok', grokForMcp, 14]]) {
    const handed = JSON.parse(spawnSync('/bin/sh', ['-c', command.replace(GATES[tool], printing)], { env, encoding: 'utf8' }).stdout)
    assert.deepEqual(handed, [home, String(minutes * 60)])
    assert.ok(timeout > minutes * 60)
  }
  assert.deepEqual([grokForHwyl, grok, grokForMcp].map(({ failClosed }) => failClosed), [true, true, true])
  const odd = "/disks/Bob's tools/bin/node"
  assert.equal(nodeOf(hookCommand({ node: odd, gate: '/gate.mjs', home, seconds: 1, tool: 'grok', lost: {} })), odd)

  // As the apps start them, through a shell. Grok Build writes the call behind the command, as here.
  const run = (command, input) => spawnSync('/bin/sh', ['-c', command + " <<'END'\n" + JSON.stringify(input) + '\nEND'], { env, encoding: 'utf8' })
  assert.equal(run(entry.command, agyShell('git push', {}, 'other')).stdout, '{}')
  assert.equal(run(grok.command, grokShell('git push', { conversation_id: 'other' })).stdout, '{}')
  // An update can take Node or Hwyl away, or leave a Node that does not start. Then the shell asks while a chat of the
  // tool is in Hwyl, and lets the app go on when none is.
  const broken = join(user, 'broken-node')
  writeFileSync(broken, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  for (const [tool, { command }, input, answer] of [
    ['antigravity', entry, agyShell('git push'), { decision: 'force_ask' }],
    ['grok', grok, grokShell('git push'), { permission: 'ask' }],
    ['grok', grokForMcp, grokMcp('write', '{}'), { permission: 'deny' }],
  ]) {
    const node = nodeOf(command)
    for (const gone of [command.replace(node, away('node')), command.replace(node, broken), command.replace(GATES[tool], away('gate'))]) {
      write(join(home, 'members', `${tool}-in-hwyl.json`), {})
      const { status, stdout } = run(gone, input)
      const { reason, user_message: why = reason, agent_message, ...said } = JSON.parse(stdout)
      assert.deepEqual([status, said], [0, answer])
      assert.match(why, /^Hwyl could not check this\. Run: hwyl setup\. .*hooks\.json$/)
      rmSync(join(home, 'members', `${tool}-in-hwyl.json`))
      write(join(home, 'members', 'claude-in-hwyl.json'), {})
      assert.deepEqual([run(gone, input).status, run(gone, input).stdout], [0, '{}\n'])
    }
  }
  // Without the gate a message stays as the chat wrote it, and the step after this one asks.
  write(join(home, 'members', 'grok-in-hwyl.json'), {})
  assert.equal(run(grokForHwyl.command.replace(nodeOf(grokForHwyl.command), away('node')), grokTool("hwyl reply 1-ab <<'EOF'\nDone\nEOF")).stdout, '{}')

  // Homebrew deletes the folder of a version when it updates Node. Its link stays and leads to the new one.
  const started = join(user, 'brew', 'Cellar', 'node@22', '22.18.0_1', 'bin', 'node')
  const link = join(user, 'brew', 'opt', 'node@22', 'bin', 'node')
  const withBrew = { NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(`process.execPath = ${JSON.stringify(started)}`)}` }
  const nodes = () => [Object.values(read(agyHooks)).at(-1).PreToolUse[0].hooks[0], ...Object.values(read(grokHooks).hooks).flat()].map(({ command }) => nodeOf(command))
  assert.equal(setup('', withBrew).status, 0)
  assert.deepEqual(nodes(), Array(4).fill(started))
  mkdirSync(dirname(link), { recursive: true })
  symlinkSync(process.execPath, link)
  assert.equal(setup('', withBrew).status, 0)
  assert.deepEqual(nodes(), Array(4).fill(link))

  assert.equal(setup('--remove').status, 0)
  assert.deepEqual(read(agyHooks), { 'my-gate': own })
  assert.ok(!existsSync(grokHooks))

  rmSync(agyHooks)
  assert.equal(setup().status, 0)
  // The apps can be gone by then. Cursor reads the same hooks as Grok Build.
  const late = setup('--remove', { ANTIGRAVITY_CLI_PATH: away('antigravity'), GROK_BUILD_PATH: away('grok-build') })
  assert.equal(late.status, 0)
  assert.match(late.stderr, /Antigravity: not on this computer\n.*Grok: the Grok Build app is not on this computer/s)
  assert.ok(!existsSync(agyHooks) && !existsSync(grokHooks))
  // A file without a hook of Hwyl is not written again. That of Cursor can have comments.
  writeFileSync(agyHooks, '{"mine":{}}')
  for (const cursors of ['{"version":1,"hooks":{}}', '{ // mine\n"version": 1, "hooks": { "stop": [{ "command": "./done.sh" }] } }']) {
    writeFileSync(grokHooks, cursors)
    assert.equal(setup('--remove').status, 0)
    assert.deepEqual([agyHooks, grokHooks].map(path => readFileSync(path, 'utf8')), ['{"mine":{}}', cursors])
  }
  rmSync(grokHooks)

  // What an older Hwyl added goes, and what is not Hwyl's stays as it is.
  const older = { PreToolUse: [{ matcher: 'run_command', hooks: [{ command: "'/usr/bin/node' '/old/hwyl/connectors/antigravity/joined.mjs' '/old/home'" }] }] }
  const kept = { 'hwyl-gate-mine': own, 'my-gate': { ...older, Stop: own.Stop } }
  write(agyHooks, { 'hwyl-gate': older, ...kept })
  assert.equal(setup().status, 0)
  assert.deepEqual(Object.keys(read(agyHooks)).slice(0, -1), Object.keys(kept))
  assert.equal(setup('--remove').status, 0)
  assert.deepEqual(read(agyHooks), kept)
  writeFileSync(agyHooks, '{ not json')
  const { status, stderr } = setup()
  assert.equal(status, 1)
  assert.match(stderr, /Antigravity: .*hooks\.json is not valid JSON/)
  assert.equal(readFileSync(agyHooks, 'utf8'), '{ not json')
})
