import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'

// Stands in for "codex app-server". The prompt of a turn picks what it does.
const FAKE = String.raw`#!/usr/bin/env node
if (process.argv[2] !== 'app-server') process.exit(2)
const say = message => process.stdout.write(JSON.stringify(message) + '\n')
let buffer = ''
let opened
let waiting
let isExperimental
const note = (method, params) => say({ method, params: { threadId: 't1', ...params } })
const done = (status = 'completed') => note('turn/completed', { turn: { id: 'u1', status, error: null } })
const message = (text, phase) => note('item/completed', { item: { type: 'agentMessage', text, phase } })
function handle({ id, method, params, result, error }) {
  if (!method) return waiting(result ?? error)
  if (method === 'initialize') isExperimental = params.capabilities?.experimentalApi
  if (method === 'thread/queue/add') {
    const { threadId, input, clientUserMessageId } = params
    if (!isExperimental) return say({ id, error: { message: method + ' requires experimentalApi capability' } })
    if (threadId !== 't1') return say({ id, error: { message: 'no rollout found for thread id ' + threadId } })
    require('node:fs').writeFileSync(process.argv[1] + '.queued', JSON.stringify({ args: process.argv.slice(2), text: input[0].text }))
    return say({ id, result: { queuedSubmission: { id: 'q1', input, clientUserMessageId } } })
  }
  if (method === 'hooks/list') {
    const command = JSON.parse(/command=("(?:[^"\\]|\\.)*")/.exec(process.argv[4])[1])
    return say({ id, result: { data: [{ hooks: process.env.NO_HOOKS ? [] : [{ key: 'ours', source: 'sessionFlags', command, currentHash: 'h1' }] }] } })
  }
  if (method === 'config/read') return say({ id, result: { config: { developer_instructions: 'mine', mcp_servers: { probe: { tools: { x: {} } }, 'a.b': { tools: { 'files.read': { approval_mode: 'approve' } } }, off: null }, apps: { _default: {}, mail: {} } } } })
  if (method === 'thread/resume' && params.threadId !== 't1') return say({ id, error: { message: 'no such thread' } })
  if (['thread/start', 'thread/resume', 'thread/fork'].includes(method)) {
    opened = { method, params }
    return say({ id, result: { thread: { id: 't1' } } })
  }
  if (method === 'turn/interrupt') {
    say({ id, result: {} })
    return done('interrupted')
  }
  if (method !== 'turn/start') return id && say({ id, result: {} })
  const prompt = params.input[0].text
  say({ id, result: { turn: { id: 'u1' } } })
  note('turn/started', { turn: { id: 'u1' } })
  process.stdout.write('not json\n')
  // One that Hwyl cannot work on, as from a newer Codex.
  note('item/started', { item: { type: 'fileChange' } })
  if (prompt === 'die') {
    process.stderr.write('boom\n', () => process.exit(1))
    return
  }
  if (prompt === 'hang') return
  if (prompt === 'opened') {
    message(JSON.stringify({ ...opened, env: [process.env.HWYL_ME, process.env.CLAUDECODE ?? null] }), null)
    return done()
  }
  if (prompt.startsWith('ask ')) {
    waiting = reply => {
      message(JSON.stringify(reply), null)
      done()
    }
    const [, asked, body] = prompt.match(/^ask (\S+) (.*)$/s)
    return say({ id: 'q', method: asked, params: JSON.parse(body) })
  }
  note('item/started', { item: { type: 'commandExecution', command: "/bin/zsh -lc 'pnpm test'", commandActions: [] } })
  message('looking\u2028around', 'commentary')
  message('final\u2028answer', 'final_answer')
  message('afterthought', 'commentary')
  done()
}
process.stdin.setEncoding('utf8').on('data', chunk => {
  const lines = (buffer + chunk).split('\n')
  buffer = lines.pop()
  lines.forEach(line => handle(JSON.parse(line)))
})
`

const fake = join(mkdtempSync(join(tmpdir(), 'hwyl-codex-')), 'codex')
writeFileSync(fake, FAKE)
chmodSync(fake, 0o755)
after(() => rmSync(dirname(fake), { recursive: true }))
process.env.CODEX_APP_RUNTIME_CLI_PATH = fake
process.env.CLAUDECODE = '1'
const { push } = await import('../connectors/codex/codex.mjs')
const { isInstalled, run } = await import('../connectors/codex/run.mjs')

const open = async ({ yes = false, ...options } = {}) => {
  const seen = { sessions: [], questions: [], activity: [] }
  const runner = await run({
    cwd: tmpdir(),
    env: { HWYL_ME: 'codex' },
    instructions: 'extra',
    ask: async question => (seen.questions.push(question), yes),
    onSession: id => seen.sessions.push(id),
    onActivity: text => seen.activity.push(text),
    ...options,
  })
  return { ...runner, seen }
}

const request = (method, params) => 'ask ' + method + ' ' + JSON.stringify(params)
const command = text => request('item/commandExecution/requestApproval', { command: text })

test('a normal turn answers with the final message', async () => {
  assert.ok(isInstalled())
  const runner = await open()
  assert.deepEqual(runner.seen.sessions, [])
  assert.deepEqual(await runner.send('hello'), { status: 'answer', text: 'final\u2028answer' })
  assert.deepEqual(runner.seen.sessions, ['t1'])
  assert.ok(runner.seen.activity.includes('Running pnpm test'))
  await runner.close()
})

test('a new session and a resumed one get the same policy', async () => {
  for (const session of [undefined, 't1']) {
    const runner = await open({ session })
    assert.equal(runner.seen.sessions.length, session ? 1 : 0)
    const { method, params, env } = JSON.parse((await runner.send('opened')).text)
    assert.equal(method, session ? 'thread/resume' : 'thread/start')
    assert.equal(params.approvalPolicy, 'untrusted')
    assert.equal(params.developerInstructions, 'mine\n\nextra')
    assert.equal(params.config['shell_environment_policy.set.HWYL_ME'], 'codex')
    // As tables: Codex splits a name with dots, and then the setting misses the tool.
    const asks = (tools = {}) => ({ default_tools_approval_mode: 'prompt', tools })
    assert.deepEqual(params.config.mcp_servers, { probe: asks({ x: { approval_mode: 'prompt' } }), 'a.b': asks({ 'files.read': { approval_mode: 'prompt' } }) })
    assert.deepEqual(params.config.apps, { _default: { default_tools_approval_mode: 'prompt' }, mail: asks() })
    assert.deepEqual(params.config['hooks.state'], { ours: { trusted_hash: 'h1' } })
    assert.deepEqual(env, ['codex', null])
    await runner.close()
  }
  await assert.rejects(open({ session: 'gone' }), /no such thread/)
  await assert.rejects(open({ env: { NO_HOOKS: '1' } }), /could not ask you before a push/)
})

test('a message to a joined chat arrives as it is, and no other user of the computer can read it', async () => {
  for (const text of ['hello', '- a list\n- of two\n\n"$HOME" `x`', '--message', 'one\u2028line']) {
    await push('t1', text)
    assert.deepEqual(JSON.parse(readFileSync(fake + '.queued', 'utf8')), { args: ['app-server'], text })
  }
  await assert.rejects(push('gone', 'hello'), /^Error: Codex did not take the message: no rollout found for thread id gone$/)
})

test('the hook marks risky commands, and the mark stays out of the question', async () => {
  const start = tool_input => spawnSync(process.execPath, [fileURLToPath(new URL('../connectors/codex/hook.mjs', import.meta.url)), 'run'], { input: JSON.stringify({ tool_input }), encoding: 'utf8' })
  const hook = command => start({ command, workdir: '/x' }).stdout
  assert.equal(hook('git status'), '')
  // When the hook fails, Codex does not run the command. So it is with one that Hwyl cannot read, as from a newer Codex.
  assert.equal(start({ script: 'git push' }).status, 1)
  const { updatedInput } = JSON.parse(hook('git push origin main')).hookSpecificOutput
  assert.deepEqual(updatedInput, { command: 'HWYL_ASKS=1\ngit push origin main', workdir: '/x' })
  const runner = await open()
  await runner.send(command(`/bin/zsh -lc '${updatedInput.command}'`))
  assert.equal(runner.seen.questions[0].command, 'git push origin main')
  await runner.close()
})

test('a command in another folder than that of the chat says so', async () => {
  const runner = await open()
  for (const cwd of [tmpdir(), '/x']) await runner.send(request('item/commandExecution/requestApproval', { command: 'git push', cwd }))
  await runner.close()
  assert.deepEqual(runner.seen.questions.map(({ title }) => title), ['Codex wants to run a command', 'Codex wants to run a command in /x'])
})

test('only risky commands are asked, answered yes and no', async () => {
  for (const yes of [true, false]) {
    const runner = await open({ yes })
    const decision = yes ? /"accept"/ : /"decline"/
    assert.match((await runner.send(command("/bin/zsh -lc 'ls && git push'"))).text, decision)
    assert.match((await runner.send(command("/bin/zsh -lc 'git checkout .'"))).text, decision)
    assert.deepEqual(runner.seen.questions.map(question => question.command), ['ls && git push', 'git checkout .'])
    assert.match((await runner.send(command("/bin/zsh -lc 'pnpm test'"))).text, /"accept"/)
    assert.equal(runner.seen.questions.length, 2)
    // The network is asked about whatever the command says.
    assert.match((await runner.send(request('item/commandExecution/requestApproval', { command: "/bin/zsh -lc 'curl x.dev'", networkApprovalContext: { host: 'x.dev' } }))).text, decision)
    const { title, detail } = runner.seen.questions[2]
    assert.deepEqual([title, detail], ['Codex wants to use the network', 'Network access to x.dev\ncurl x.dev'])
    await runner.close()
  }
})

test('tool calls are asked and other requests are answered', async () => {
  const runner = await open({ yes: true })
  // Two calls of a server can wait at once, so only the question itself says which tool it is about. An older Codex does not name
  // it there, and then the page offers no "always".
  for (const [tool_name, tool, title] of [['x', 'probe x', 'Codex wants to use probe x'], [undefined, undefined, 'Codex wants to use probe']]) {
    const approval = { serverName: 'probe', message: 'Allow?', _meta: { codex_approval_kind: 'mcp_tool_call', tool_name } }
    assert.match((await runner.send(request('mcpServer/elicitation/request', approval))).text, /"accept"/)
    const question = runner.seen.questions.pop()
    assert.deepEqual([question.tool, question.title], [tool, title])
  }
  assert.match((await runner.send(request('item/tool/requestUserInput', { questions: [{ id: 'a' }] }))).text, /final message/)
  // One that a newer Codex sends in another form gets an error. Not caught, it would end Hwyl.
  assert.equal(JSON.parse((await runner.send(request('item/tool/requestUserInput', {}))).text).code, -32603)
  assert.match((await runner.send(request('unknown/request', {}))).text, /does not support/)
  await runner.close()
})

test('interrupt aborts the turn, also while a question waits, and the session stays', async () => {
  let asked
  const waiting = new Promise(resolve => { asked = resolve })
  const runner = await open({ ask: () => (asked(), new Promise(() => {})) })
  const early = runner.send('hang')
  runner.interrupt()
  assert.equal((await early).status, 'aborted')
  const pending = runner.send(command('git push'))
  await waiting
  runner.interrupt()
  assert.equal((await pending).status, 'aborted')
  assert.equal((await runner.send('hello')).status, 'answer')
  await runner.close()
})

test('a process that dies ends the turn with an error', async () => {
  const runner = await open()
  assert.deepEqual(await runner.send('die'), { status: 'error', text: 'Codex stopped: boom' })
  await runner.exited
  assert.equal((await runner.send('hello')).status, 'error')
  await runner.close()
})

test('a side chat is a copy that is kept nowhere, and it only reads', async () => {
  for (const session of [undefined, 't1']) {
    const runner = await open({ session, isAside: true, ask: () => assert.fail('it must not ask'), instructions: 'extra' })
    const { method, params } = JSON.parse((await runner.send('opened')).text)
    assert.deepEqual([method, params.threadId, params.ephemeral, params.sandbox, params.developerInstructions], [session ? 'thread/fork' : 'thread/start', session, true, 'read-only', 'mine\n\nextra'])
    for (const [text, decision] of [["/bin/zsh -lc 'git log | head'", 'accept'], ["/bin/zsh -lc 'pnpm test'", 'decline'], ["/bin/zsh -lc 'ls; rm x'", 'decline']]) assert.match((await runner.send(command(text))).text, new RegExp(decision))
    assert.match((await runner.send(request('item/fileChange/requestApproval', {}))).text, /"decline"/)
    assert.match((await runner.send(request('item/commandExecution/requestApproval', { networkApprovalContext: { host: 'x.dev' } }))).text, /"decline"/)
    await runner.close()
  }
  const hook = command => spawnSync(process.execPath, [fileURLToPath(new URL('../connectors/codex/hook.mjs', import.meta.url)), 'aside'], { input: JSON.stringify({ tool_input: { command } }), encoding: 'utf8' }).stdout
  assert.equal(hook('git status'), '')
  assert.equal(JSON.parse(hook('git commit -m x')).hookSpecificOutput.permissionDecision, 'deny')
})
