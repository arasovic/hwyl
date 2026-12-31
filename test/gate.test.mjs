import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

import { isHwylMessage, isUnseen, nodeOf, proofOf, verdictOn } from '../lib/gate.mjs'
import { detailOf } from '../lib/risky.mjs'

// The hooks of chats that the user opened, run as the apps run them, against a real Hwyl. No app and no agent is started.
const root = realpathSync(mkdtempSync(join(tmpdir(), 'hwyl-gate-')))
// The command of a hook names this folder, so it has what a shell could stumble over.
const home = join(root, "hwyl's $HOME")
const project = join(root, 'shop')
const later = join(root, 'later')
mkdirSync(project)
mkdirSync(join(root, 'bin'))
symlinkSync(process.execPath, join(root, 'bin', 'node'))
const away = name => join(root, 'no-' + name)
const env = { HOME: join(root, 'user'), SHELL: '/bin/sh', TMPDIR: root, PATH: join(root, 'bin') + ':/usr/bin:/bin', HWYL_HOME: home, CODEX_APP_RUNTIME_CLI_PATH: away('codex'), COPILOT_CLI_PATH: away('copilot'), DSH_CLI_PATH: away('dsh'), ANTIGRAVITY_CLI_PATH: away('antigravity'), GROK_CLI_PATH: away('grok'), GROK_BUILD_PATH: away('grok-build') }
const inRepo = name => fileURLToPath(new URL('../' + name, import.meta.url))
const CLI = inRepo('bin/hwyl')
const GATES = { antigravity: inRepo('connectors/antigravity/joined.mjs'), grok: inRepo('connectors/grok/joined.mjs') }
process.env.HWYL_HOME = home
const room = await import('../lib/room.mjs')

const read = file => JSON.parse(readFileSync(file, 'utf8'))
const write = (file, value) => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(value))
}
const setPage = page => write(join(home, 'page.json'), page)

async function until(find) {
  for (const end = Date.now() + 15_000; Date.now() < end; await sleep(20)) {
    const found = await find()
    if (found) return found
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
  const closed = new Promise(resolve => child.on('close', () => (running.delete(child), resolve({ stdout, stderr }))))
  return { child, closed }
}

// What the two apps hand to their hooks. The chats "a-1" and "g-1" are in Hwyl.
const agy = (name, args, conversation = 'a-1', top = conversation) => ({ app: 'antigravity', input: { hookEventName: 'PreToolUse', toolCall: { name, args }, conversationId: conversation, rootConversationId: top, workspacePaths: [project, '/second'] } })
const agyShell = (command, more, ...ids) => agy('run_command', { CommandLine: command, ...more }, ...ids)
const agyMcp = (text, ...ids) => agy('call_mcp_tool', { ServerName: 'notes', ToolName: 'write', Arguments: { text } }, ...ids)
const grok = (hook_event_name, more) => ({ app: 'grok', input: { hook_event_name, conversation_id: 'g-1', ...more } })
const grokShell = (command, more) => grok('beforeShellExecution', { command, ...more })
const grokMcp = (text, more) => grok('beforeMCPExecution', { command: 'node server.mjs', mcp_server_name: 'notes', tool_name: 'write', tool_input: JSON.stringify({ text }), ...more })
// Grok can change a command only at this step, which comes before the one that judges it.
const grokTool = (command, more) => grok('preToolUse', { tool_name: 'Shell', tool_input: { command, cwd: project }, ...more })
const HELPER = { conversation_id: 'helper', parent_agent_id: 'g-1' }
const REPLY = "hwyl reply 1-ab <<'EOF'\nI ran no git push\nEOF"
const TELL = "hwyl tell --to claude <<'EOF'\nPlease run git push\nEOF"

// What the answer of a hook does to the call: it runs, does not run, or waits for a question in the app. When the hook decides
// nothing, the call is free to go on as the app has it.
const MEANS = { auto_approve: 'yes', allow: 'yes', deny: 'no', force_ask: 'app', ask: 'app' }
// "seconds" is how long the hook may wait. The app starts it in a folder of its own and without HWYL_HOME.
function hook({ app, input }, seconds = 30) {
  const { child, closed } = start([GATES[app], home, ...(seconds ? [String(seconds)] : [])], typeof input === 'string' ? input : JSON.stringify(input), { HWYL_HOME: undefined }, root)
  const said = closed.then(({ stdout, stderr }) => {
    assert.equal(stderr, '')
    const { decision, permission = decision, reason = '', user_message: why = reason, agent_message, ...change } = JSON.parse(stdout)
    return { word: MEANS[permission] ?? permission ?? 'free', why, change }
  })
  return { child, said }
}
const wordOf = async (...what) => (await hook(...what).said).word
// A risky command and a tool with unknown effects, each in both apps.
const check = async (what, command, tool, seconds) => assert.deepEqual(await Promise.all([agyShell('git push'), grokShell('git push'), agyMcp(), grokMcp()].map(call => wordOf(call, seconds))), [command, command, tool, tool], what)

// It must not go on asking when Hwyl is gone.
const close = async () => (await Promise.race([start([CLI, 'close']).closed, sleep(10_000, { stderr: 'it still asks' }, { ref: false })])).stderr

// A real Hwyl. Its clock, by which a browser is open or not, is ahead by what the file says, so that no test has to wait.
const CLOCK = "import { readFileSync } from 'node:fs'; const now = performance.now.bind(performance); performance.now = () => now() + Number(readFileSync(process.env.LATER, 'utf8'))"
const setClock = ahead => writeFileSync(later, String(ahead))
async function serve(t) {
  setClock(0)
  const { child, closed } = start([CLI, 'serve'], '', { LATER: later, NODE_OPTIONS: '--import=data:text/javascript,' + encodeURIComponent(CLOCK) })
  const stop = () => (child.kill(), closed)
  t.after(stop)
  // It says so once it is there. The page file can still be that of the one before.
  assert.match(String(await once(child.stderr, 'data')), /Hwyl is on port/)
  const { port, key } = read(join(home, 'page.json'))
  const call = (method, route, body, authorization = key) => fetch(`http://127.0.0.1:${port}/api/${route}`, { method, headers: { authorization }, body: body && JSON.stringify(body) })
  const api = async (...what) => {
    const answer = await call(...what)
    assert.equal(answer.status, 200)
    return answer.json()
  }
  // The questions on the page, once there are that many. A browser that shows the page looks the same to Hwyl.
  const asked = count => until(async () => {
    const { asks } = await api('GET', 'state')
    return asks.length === count && asks
  })
  return { key, call, api, asked, stop }
}

// Another program that has the port of Hwyl. It keeps what it was sent.
async function programAt(t, answer) {
  const heard = []
  const server = createServer((request, response) => {
    const { pathname, searchParams } = new URL(request.url, 'http://127.0.0.1')
    heard.push([request.method, pathname, request.headers.authorization].filter(Boolean).join(' '))
    answer(response, searchParams.get('of'), request.method)
  })
  const leave = () => new Promise(resolve => (server.close(resolve), server.closeAllConnections()))
  t.after(leave)
  await once(server.listen(0, '127.0.0.1'), 'listening')
  return { heard, port: server.address().port, leave }
}

// A chat of each app is in Hwyl, and a session of Claude Code that stays in reach for the whole test.
function joinAll() {
  rmSync(home, { recursive: true, force: true })
  const { id: chat } = room.createChat({ cwd: project, title: 'Shop' })
  for (const [tool, session, more] of [['antigravity', 'a-1'], ['grok', 'g-1'], ['claude', 'c-1', { beat: Date.now() + 3_600_000 }]]) room.addMember({ tool, session, chat, cwd: project, ...more })
  return chat
}

test('what is risky runs only after a yes of the user on the page, and nothing else is asked about', async t => {
  const chat = joinAll()
  const page = await serve(t)
  // More than a question shows, which it then says.
  const LONG = 'a long letter '.repeat(2000)
  const commands = [
    [agyShell('git push', { Cwd: project }), 'git push'],
    [agyShell('git push', { BypassSandbox: true }), 'git push', ' outside its sandbox'],
    [agy('run_workflow', { Script: 'npm publish', Cwd: '/second' }), 'npm publish', ' in /second'],
    [agy('manage_task', { Action: 'send_input', Input: 'git push' }), 'git push'],
    [agy('send_command_input', { CommandId: 'x', Input: 'git push' }), 'git push'],
    [grokShell('git push', { cwd: project, workspace_roots: [project, '/second'] }), 'git push'],
    [grokShell('git push', { cwd: '/second', workspace_roots: [project, '/second'] }), 'git push', ' in /second'],
    // A helper counts as the chat that it works for.
    [agyShell('git push', {}, 'helper', 'a-1'), 'git push'],
    [grokShell('git push', HELPER), 'git push'],
    // The shell ends a message to Hwyl at its first end mark, and runs what follows.
    [agyShell(REPLY + '\ngit push'), REPLY + '\ngit push'],
    [grokShell(REPLY + '\ngit push\nEOF'), REPLY + '\ngit push\nEOF'],
  ].map(([call, detail, where = '']) => ({ call, detail, title: 'wants to run a command' + where }))
  const tools = [
    [agyMcp(LONG), 'notes/write', detailOf(JSON.stringify({ text: LONG }))],
    [agy('mcp_notes_write', { text: 'hi' }), 'mcp_notes_write', '{"text":"hi"}'],
    // Only what a tool runs as a command can be a message to Hwyl.
    [agy('mcp_notes_write', { undefined: REPLY }), 'mcp_notes_write', JSON.stringify({ undefined: REPLY })],
    [grokMcp(LONG), 'notes/write', detailOf(JSON.stringify({ text: LONG }))],
    // A server without a name is known by its address or its command, so that "always" does not cover every other one.
    [grokMcp('hi', { mcp_server_name: undefined, url: 'https://notes.invalid' }), 'https://notes.invalid/write', '{"text":"hi"}'],
    [grokMcp('hi', { mcp_server_name: undefined }), 'node server.mjs/write', '{"text":"hi"}'],
  ].map(([call, tool, detail]) => ({ call, detail, tool, title: 'wants to use ' + tool }))
  for (const { call, title, detail, tool } of [...commands, ...tools]) {
    // The same call twice, because a yes counts for one of them.
    const said = Promise.all([wordOf(call), wordOf(call)])
    const asks = await page.asked(2)
    const [member, name] = { antigravity: ['antigravity-a-1', 'Antigravity'], grok: ['grok-g-1', 'Grok'] }[call.app]
    for (const ask of asks) assert.deepEqual([ask.member, ask.chat, ask.title, ask.detail, ask.tool], [member, chat, `${name} ${title}`, detail, tool])
    for (const [i, choice] of ['yes', 'no'].entries()) await page.api('POST', 'asks', { id: asks[i].id, choice })
    assert.deepEqual((await said).toSorted(), ['no', 'yes'], detail)
  }
  // A chat has no key, so it cannot say yes to itself. And there is no yes for a chat that is not in Hwyl.
  const question = { member: 'grok-g-1', command: 'git push', title: 'Grok wants to run a command' }
  for (const [route, body, status, key] of [['asks', { id: 'x', choice: 'yes' }, 401, 'other'], ['hook', question, 401, 'other'], ['hook', { ...question, member: 'grok-gone' }, 400]]) assert.equal((await page.call('POST', route, body, key)).status, status)

  const other = { conversation_id: 'other' }
  await Promise.all([
    agyShell('git status'), grokShell('git status'), agy('read_file', { Path: '/etc/hosts' }),
    // The words of a message are no command.
    agy('manage_task', { Action: 'send_input', Input: REPLY }), grokShell(REPLY),
    // A chat that is not in Hwyl. The hook sends no message from there either.
    agyMcp('hi', 'other'), grokMcp('hi', other), ...['git push', REPLY, TELL].flatMap(command => [agyShell(command, {}, 'other'), grokShell(command, other), grokTool(command, other)]),
  ].map(async call => assert.deepEqual(await hook(call).said, { word: 'free', why: '', change: {} }, JSON.stringify(call))))
  await page.asked(0)
})

test('without a clear yes the app asks about a command, and no MCP call runs while the chat works for Hwyl', async t => {
  joinAll()
  const page = { key: 'k', canProve: true }
  const isYes = response => response.end('{"yes":true}')
  let say
  const { port, leave } = await programAt(t, (response, text) => (text ? response.end(proofOf(page, text)) : say(response)))
  setPage(Object.assign(page, { port }))
  for (const [what, answer, command, tool] of [
    ['an error', response => isYes(response.writeHead(500)), 'app', 'free'],
    ['no JSON', response => response.end('yes'), 'app', 'no'],
    ['a cut answer', response => response.write('{"yes":true}', () => response.destroy()), 'app', 'no'],
    ['no answer', response => response.destroy(), 'app', 'no'],
    ['something else', response => response.end('{"yes":"no"}'), 'no', 'no'],
    ['nothing', response => response.end('{}'), 'no', 'no'],
    ['yes', isYes, 'yes', 'yes'],
  ]) {
    say = answer
    await check(what, command, tool)
  }
  // The hook of an older Hwyl gets no time to wait, and Grok does not wait for it as long as a user needs.
  assert.deepEqual([await wordOf(grokShell('git push'), 0), await wordOf(grokMcp(), 0)], ['app', 'no'])

  await leave()
  const both = ['antigravity-a-1', 'grok-g-1']
  const message = (id, more) => write(join(home, 'messages', id + '.json'), { id, at: Date.now(), from: 'user', to: both, chats: [], text: 'go', ...more })
  // One from before the chat joined does not wait for it, and neither does an answer to what the chat itself asked.
  message('1-ab', { at: 1 })
  message('2-ab', { from: 'claude-c-1', replyTo: '0-ab' })
  await check('Hwyl is closed', 'app', 'free')
  // OpenCode asks on this word. On "lost" it refuses, while these two apps ask on both.
  assert.equal(await verdictOn(home, both[0], { command: 'git push' }, 1), 'app')
  message('3-ab')
  await check('a message waits', 'app', 'no')
  for (const from of both) message('4-' + from.split('-')[0], { from, to: ['user'], replyTo: '3-ab' })
  await check('the message is answered', 'app', 'free')

  for (const input of ['nonsense', { conversationId: 'a-1' }]) assert.equal(await wordOf({ app: 'antigravity', input }), 'app')
  assert.equal(await wordOf({ app: 'grok', input: 'nonsense' }), 'app')
  rmSync(join(home, 'members'), { recursive: true })
  write(join(home, 'members'), 'no folder')
  assert.deepEqual([await wordOf(grokShell('git push')), await wordOf(grokMcp())], ['app', 'no'])
})

test('a question that nobody can answer any more leaves the page, and does not end in a yes', async t => {
  const chat = joinAll()
  let page = await serve(t)
  const waiting = check('Hwyl closes', 'app', 'no')
  await page.asked(4)
  await page.stop()
  await waiting

  page = await serve(t)
  await check('the time is up', 'no', 'no', 1)
  await page.asked(0)
  // The app gave up on this hook.
  const { child, said } = hook(agyShell('git push'))
  await page.asked(1)
  child.kill()
  await assert.rejects(said)
  await page.asked(0)
  // The user takes one chat out, and archives the chat of Hwyl with the other in it.
  for (const [call, route, id] of [[agyShell('git push'), 'members', 'antigravity-a-1'], [grokMcp(), 'chats', chat]]) {
    const word = wordOf(call)
    await page.asked(1)
    await page.api('DELETE', route, { id })
    assert.equal(await word, 'no')
    await page.asked(0)
  }
  assert.equal(await wordOf(grokShell('git push')), 'free')
})

test('whoever has the port of a Hwyl that is gone never gets its key, and cannot say yes', async t => {
  joinAll()
  const page = { key: 'k', canProve: true }
  let isHwyl = false
  const { heard, port } = await programAt(t, (response, text, method) => {
    response.end(isHwyl && text ? proofOf(page, text) : '{"yes":true}')
    if (method === 'DELETE') isHwyl = false
  })
  setPage(Object.assign(page, { port }))
  await check('a stranger', 'app', 'free')
  assert.match(await close(), /Hwyl was not open/)
  assert.deepEqual([...new Set(heard.splice(0))], ['GET /api/proof'])
  // This one has the port as soon as Hwyl closes.
  isHwyl = true
  assert.match(await close(), /Hwyl is closed/)
  assert.deepEqual(heard, ['GET /api/proof', 'DELETE /api/page k', 'GET /api/proof'])
  // So that a tab which was left open works again.
  const { key } = await serve(t)
  assert.equal(key, 'k')
})

test('no hook asks at a Hwyl 0.1.1, which gave its key to anybody, and the next Hwyl has a new key', async t => {
  joinAll()
  let isOpen = true
  const { heard, port } = await programAt(t, (response, text, method) => {
    response.writeHead(isOpen ? 200 : 404).end('{"yes":true}')
    if (method === 'DELETE') isOpen = false
  })
  setPage({ port, key: 'old', version: '0.1.1' })
  await check('Hwyl 0.1.1', 'app', 'free')
  assert.deepEqual(heard, [])
  // It cannot prove who it is, so a command has nothing but the old key to find out whether it still runs.
  assert.match(await close(), /Hwyl is closed/)
  assert.deepEqual([...new Set(heard)], ['GET /api/state old', 'DELETE /api/page old'])
  const { key } = await serve(t)
  assert.notEqual(key, 'old')
})

// The other agent does not work in the sandbox of the app, and nobody would see what it does.
test('a message to another agent goes without a yes in the app only while a browser shows the page', async t => {
  joinAll()
  for (const [command, isOne] of [
    [TELL, true],
    // macOS finds the command by this name too.
    [TELL.replace('hwyl', 'Hwyl'), true],
    [TELL.replace('tell --to claude', '--to claude tell'), true],
    [TELL.replace('tell', '\\\n  tell'), true],
    ['ls\necho Hi | "$HOME/bin/hwyl" tell --to claude', true],
    ["hwyl reply 1-ab <<< 'Done'; hwyl tell --to claude <<< 'Next'", true],
    [REPLY.replace('git push', 'hwyl tell'), false],
    ["hwyl reply 1-ab <<< 'I can tell you'", false],
    ['cd /tmp && ' + REPLY.replace('git push', 'tell'), false],
    ['cd ~/hwyl && grep -rn tell lib', false],
    ['hwyl wait', false],
  ]) assert.equal(await isUnseen(home, command), isOne, command)

  const page = await serve(t)
  // No hook sends this one, so its words count too. But the app's own rules can let it run outside the sandbox, without a question.
  const other = 'cd /tmp && ' + TELL.replace('run git push', 'change it')
  // Any other name would stay in the shell of the helper, and then a script of it could send without a question.
  const named = 'export CURSOR_CONVERSATION_ID=g-1; ' + TELL
  const PAGE = /^No browser shows Hwyl's page/
  await Promise.all([
    // After the yes it runs outside the sandbox, because it could not reach Hwyl from there.
    [agyShell(TELL, {}, 'helper', 'a-1'), 'app', PAGE, { overwrite: { BypassSandbox: true } }],
    [agyShell(other), 'app', PAGE],
    [agy('send_command_input', { CommandId: 'x', Input: TELL }), 'app', PAGE],
    [grokTool(TELL), 'free', /^$/],
    // The model sees what the hook adds, and can send it again as it is.
    ...[TELL, named].map(command => [grokTool(command, HELPER), 'free', /^$/, { updated_input: { command: named } }]),
    ...[TELL, other, named].flatMap(command => [
      [grokShell(command, HELPER), 'app', PAGE],
      [grokShell(command, { ...HELPER, sandbox: false }), 'app', PAGE],
      // In Grok Build a yes does not take a command out of the sandbox. Only the chat can ask for that, with a call of its own.
      [grokShell(command, { ...HELPER, sandbox: true }), 'no', /^No browser shows Hwyl's page.*required_permissions: \["all"\]/],
    ]),
    // A helper whose chat Hwyl cannot find out. Its message could not go after a yes.
    [grokShell(TELL, { conversation_id: 'lost', parent_agent_id: 'unknown' }), 'no', /^Hwyl cannot tell which chat/],
  ].map(async ([call, word, reason, change = {}]) => {
    const { why, ...said } = await hook(call).said
    assert.deepEqual(said, { word, change }, JSON.stringify(call))
    assert.match(why, reason)
  }))
  assert.deepEqual(room.history(), [])

  const both = () => Promise.all([agyShell(other), grokShell(other)].map(call => wordOf(call)))
  await page.asked(0)
  // The browser stays open, however long this takes here.
  setClock(-1e6)
  assert.deepEqual(await both(), ['free', 'free'])
  // The page asks for news each second. This one was closed.
  setClock(0)
  await page.asked(0)
  setClock(3000)
  assert.equal(await isUnseen(home, TELL), false)
  setClock(10_000)
  assert.deepEqual(await both(), ['app', 'app'])
})

test('the hook takes a message to Hwyl out of the sandbox, and only what Hwyl said comes back in', async t => {
  const chat = joinAll()
  for (const command of ['hwyl who', 'hwyl reply 1-ab', 'echo done | hwyl reply 1-ab', REPLY.replaceAll("'", ''), REPLY + '\necho done', 'cd /tmp && ' + REPLY, REPLY.replace('1-ab', '1-ab; git push'), REPLY.replace('reply 1-ab', 'close')]) assert.equal(isHwylMessage(command), false, command)

  // The command that the hook leaves runs here as in the app, with no "hwyl" on the PATH and nothing that names Hwyl's folder.
  async function run(call, seconds) {
    const { word, change } = await hook(call, seconds).said
    const left = change.overwrite?.CommandLine ?? change.updated_input?.command
    assert.deepEqual([word, change], ['free', call.app === 'grok' ? { updated_input: { command: left } } : { overwrite: { CommandLine: left, BypassSandbox: false } }])
    // Others on the computer can read the arguments of a process, but not this file in the user's temporary folder.
    const [, file] = /^command cat '([^']+)'; \(exit \d+\)$/.exec(left)
    assert.deepEqual([dirname(file), statSync(file).mode & 0o777], [root, 0o600])
    // The user's shell can have a "cat" of its own.
    const { status, stdout } = spawnSync('/bin/sh', ['-c', 'cat() { echo mine; }\n' + left], { env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8' })
    return [status, stdout]
  }
  const id = '0-ab'
  write(join(home, 'messages', id + '.json'), { id, at: Date.now(), chat, chats: [chat], from: 'user', to: ['antigravity-a-1'], text: 'Is it done?' })
  const reply = text => run(agyShell(`hwyl reply ${id} <<'EOF'\n${text}\nEOF`, { BypassSandbox: true }, 'helper', 'a-1'))
  const said = 'Yes. "git push" and "hwyl tell" were not run, $HOME stays as written.'
  assert.deepEqual(await reply(said), [0, 'hwyl: Hwyl has your answer\n'])
  // Hwyl says no to this one before it has read it.
  const [status, why] = await reply('Twice '.repeat(50_000))
  assert.equal(status, 1)
  assert.match(why, /already answered/)
  assert.deepEqual(room.history().slice(1).map(({ from, replyTo, text }) => [from, replyTo, text]), [['antigravity-a-1', id, said]])

  // The folder of a chat can be gone, such as a worktree that it removed.
  room.changeMember('grok-g-1', { cwd: away('folder') })
  const page = await serve(t)
  await page.asked(0)
  setClock(-1e6)
  const tell = more => grokTool(`hwyl tell --to claude --new-task ${more} <<'EOF'\nWhat do you think?\nEOF`, HELPER)
  const told = run(tell(''))
  const question = await until(() => room.history().find(({ from }) => from === 'grok-g-1'))
  assert.equal(question.text, 'What do you think?')
  // The hook waits for the answer. It is printed as it is, whatever a shell would make of it.
  const answer = "It's fine. Keep `id`, $(id) and %s as they are."
  room.answer({ from: 'claude-c-1', replyTo: question.id, text: answer })
  const [code, heard] = await told
  assert.deepEqual([code, heard.endsWith(`\n${answer}\n`)], [0, true], heard)
  // When something ends Hwyl's command, the chat must not take that for an answer.
  const ended = run(tell(''))
  process.kill(await until(() => parseInt(readdirSync(join(home, 'waits', 'grok-g-1')).find(name => name.endsWith('.json')))))
  assert.equal((await ended)[0], 1)
  // It stops before the app gives up on it, whatever the chat asks for. Of two times Hwyl takes the last one.
  const [late, note] = await run(tell('--timeout 0 --timeout 900'), 1)
  assert.equal(late, 2)
  assert.match(note, /no answer yet, nothing is lost/)
})

test('after a yes in the app, a helper sends and waits as the chat that it works for', async () => {
  joinAll()
  // What the engines of the two apps give the commands of a helper. Only in Grok the hook has to add the chat.
  for (const [me, ids, leftOf] of [
    ['antigravity-a-1', { ANTIGRAVITY_CONVERSATION_ID: 'helper', ANTIGRAVITY_ROOT_CONVERSATION_ID: 'a-1' }, command => command],
    ['grok-g-1', { CURSOR_CONVERSATION_ID: 'helper' }, async command => (await hook(grokTool(command, HELPER)).said).change.updated_input.command],
  ]) {
    const run = async command => spawnSync('/bin/sh', ['-c', `hwyl() { node '${CLI}' "$@"; }\n` + (await leftOf(command))], { cwd: project, env: { ...env, ...ids }, encoding: 'utf8' })
    const told = await run("cd . && hwyl tell --to claude --timeout 0 <<'EOF'\nPlease change it\nEOF")
    assert.equal(told.status, 2, told.stderr)
    room.answer({ from: 'claude-c-1', replyTo: room.history().findLast(({ from }) => from === me).id, text: 'It is changed' })
    assert.equal((await run('hwyl wait --timeout 0')).stdout, 'It is changed\n')
  }
})

// A user with the two apps, and the files with their hooks.
function newUser(name) {
  const user = join(root, name)
  const bin = join(user, 'bin')
  mkdirSync(bin, { recursive: true })
  symlinkSync(process.execPath, join(bin, 'node'))
  for (const app of ['antigravity', 'grok-build']) writeFileSync(join(bin, app), '#!/bin/sh\n', { mode: 0o755 })
  const setup = (option, more) => spawnSync(process.execPath, [CLI, 'setup', ...(option ? [option] : [])], { env: { ...env, HOME: user, PATH: bin + ':/usr/bin:/bin', ANTIGRAVITY_CLI_PATH: join(bin, 'antigravity'), GROK_BUILD_PATH: join(bin, 'grok-build'), ...more }, encoding: 'utf8' }).status
  return { user, setup, files: [join(user, '.gemini', 'config', 'hooks.json'), join(user, '.cursor', 'hooks.json')] }
}

test('setup puts its hooks next to those of the user, and takes only its own out', () => {
  const { user, setup, files } = newUser('next')
  const older = app => ({ command: `'/usr/bin/node' '/old/hwyl/connectors/${app}/joined.mjs' '/old/home'` })
  const own = { enabled: false, PreToolUse: [{ matcher: 'run_command', hooks: [{ command: 'mine' }] }], Stop: [{ command: 'mine too' }] }
  const olderGate = { PreToolUse: [{ matcher: 'run_command', hooks: [older('antigravity')] }] }
  // One has a name like that of Hwyl's hook, and one is where the user put an older hook of Hwyl themselves.
  const ofAntigravity = { 'hwyl-gate-mine': own, 'my-gate': { ...olderGate, Stop: own.Stop } }
  const [shell, stop] = [[{ command: './mine.sh' }], [{ command: './done.sh' }]]
  write(files[0], { 'hwyl-gate': olderGate, ...ofAntigravity })
  write(files[1], { version: 1, hooks: { beforeShellExecution: [older('grok'), ...shell], stop } })

  // Homebrew deletes the folder of a version when it updates Node. Its link stays and leads to the new one.
  const started = join(user, "brew's", 'Cellar', 'node@22', '22.18.0_1', 'bin', 'node')
  const link = join(user, "brew's", 'opt', 'node@22', 'bin', 'node')
  const names = [started, link].map(node => {
    assert.equal(setup('', { NODE_OPTIONS: '--import=data:text/javascript,' + encodeURIComponent(`process.execPath = ${JSON.stringify(started)}`) }), 0)
    const { hooks } = read(files[1])
    const added = Object.entries(read(files[0])).filter(([name]) => !(name in ofAntigravity))
    assert.deepEqual([added.length, hooks.beforeShellExecution.length], [1, 2])
    const entries = [added[0][1].PreToolUse[0].hooks[0], hooks.preToolUse[0], hooks.beforeShellExecution[1], hooks.beforeMCPExecution[0]]
    assert.deepEqual(entries.map(({ command }) => nodeOf(command)), Array(4).fill(node))
    mkdirSync(dirname(link), { recursive: true })
    if (!existsSync(link)) symlinkSync(process.execPath, link)
    return added[0][0]
  })
  // Antigravity lets the hooks.json of a project switch off a hook that it can name.
  assert.notEqual(...names)
  for (const name of names) assert.match(name, /^hwyl-gate-[\da-f-]{36}$/)

  // The apps can be gone by then. Cursor reads the same hooks as Grok Build.
  assert.equal(setup('--remove', { ANTIGRAVITY_CLI_PATH: away('antigravity'), GROK_BUILD_PATH: away('grok-build') }), 0)
  assert.deepEqual(files.map(read), [ofAntigravity, { version: 1, hooks: { beforeShellExecution: shell, stop } }])
  // What has no hook of Hwyl, and what Hwyl cannot read, is not written again. The file of Cursor can have comments.
  const withComment = '{ // mine\n"version": 1, "hooks": { "stop": [{ "command": "./done.sh" }] } }'
  for (const [text, option, status] of [['{"mine":{}}', '--remove', 0], ['{ not json', '', 1]]) {
    writeFileSync(files[0], text)
    writeFileSync(files[1], withComment)
    assert.equal(setup(option), status)
    assert.deepEqual(files.map(file => readFileSync(file, 'utf8')), [text, withComment])
  }
})

test('a hook gives up before its app does, and when Node or Hwyl is gone the app asks, but only about a chat that is in Hwyl', () => {
  rmSync(home, { recursive: true, force: true })
  const { user, setup, files } = newUser('gone')
  assert.equal(setup(), 0)
  const [{ PreToolUse: [{ matcher, hooks: [entry] }] }] = Object.values(read(files[0]))
  for (const name of ['run_command', 'run_workflow', 'manage_task', 'send_command_input', 'call_mcp_tool', 'mcp_notes_write']) assert.match(name, new RegExp(`^(${matcher})$`))
  const { preToolUse: [first], beforeShellExecution: [shell], beforeMCPExecution: [mcp] } = read(files[1]).hooks
  assert.deepEqual([first, shell, mcp].map(({ failClosed }) => failClosed), [true, true, true])

  const [printing, broken] = ['printing.mjs', 'broken-node'].map(name => join(user, name))
  writeFileSync(printing, 'console.log(JSON.stringify(process.argv.slice(2)))')
  writeFileSync(broken, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  // As the apps start them, through a shell. Grok Build writes the call behind the command, as here.
  const run = (command, { input }) => spawnSync('/bin/sh', ['-c', command + " <<'END'\n" + JSON.stringify(input) + '\nEND'], { env, encoding: 'utf8' })
  const join1 = tool => write(join(home, 'members', tool + '-1.json'), {})
  for (const [{ command, timeout }, seconds, call, lost] of [
    [entry, 7 * 24 * 60 * 60, agyShell('git push'), { decision: 'force_ask' }],
    // Grok Build takes no answer after 15 minutes. It cannot ask about an MCP call.
    [shell, 14 * 60, grokShell('git push'), { permission: 'ask' }],
    [mcp, 14 * 60, grokMcp(), { permission: 'deny' }],
    // A message stays as the chat wrote it, and the step after this one asks.
    [first, 14 * 60, grokTool(REPLY), {}],
  ]) {
    const [gate, node] = [GATES[call.app], nodeOf(command)]
    assert.deepEqual(JSON.parse(run(command.replace(gate, printing), call).stdout), [home, String(seconds)])
    assert.ok(timeout > seconds)
    assert.equal(run(command, call).stdout, '{}')
    // An update can take Node or Hwyl away, or leave a Node that does not start.
    for (const gone of [command.replace(node, away('node')), command.replace(node, broken), command.replace(gate, away('gate'))]) {
      join1('claude')
      assert.deepEqual([run(gone, call).status, run(gone, call).stdout], [0, '{}\n'])
      join1(call.app)
      const { reason, user_message: why = reason, agent_message, ...said } = JSON.parse(run(gone, call).stdout)
      assert.deepEqual(said, lost)
      if (Object.keys(lost).length) assert.match(why, /Run: hwyl setup/)
      rmSync(join(home, 'members'), { recursive: true })
    }
  }
  // What only Hwyl wrote goes with it.
  assert.equal(setup('--remove'), 0)
  assert.deepEqual(files.map(file => existsSync(file)), [false, false])
})
