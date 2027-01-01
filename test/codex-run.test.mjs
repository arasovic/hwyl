import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, afterEach, test } from 'node:test'

import { DIES, keepsPromises, use } from './promises.mjs'

// Stands for Codex, see promises.mjs. The user lets it push, use "touch" and every tool of a server without a question, so it asks
// only because of what Hwyl sets. It runs the real hook, and talks through the other end of Hwyl's own client.
const STAND_IN = String.raw`#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import { connect } from ${JSON.stringify(new URL('../lib/acp.mjs', import.meta.url))}

const [, , ...args] = process.argv
const hook = { key: 'ours', source: 'sessionFlags', currentHash: 'h1', command: JSON.parse(/command=("(\\.|[^"])*")/.exec(args[2])?.[1] ?? '""') }
const config = { mcp_servers: { 'my.server': { tools: { 'files.read': { approval_mode: 'approve' } } }, off: null }, apps: { mail: {} } }
const ran = []
let opened, threadId, isExperimental, turn = 1
const note = (method, params) => notify(method, { threadId, ...params })
const save = (name, text) => appendFileSync(process.env.CODEX_HOME + '/' + name, text + '\n')

async function isAllowed(tool, input) {
  if (tool === 'apply_patch') {
    // Also one of a helper, which has a thread of its own. What it changes is not in the request, and another helper can have a call
    // with the same id.
    for (const [threadId, changes] of [['helper', input], ['other', []]]) note('item/started', { threadId, item: { type: 'fileChange', id: 'e' + turn, changes } })
    return (await request('item/fileChange/requestApproval', { threadId: 'helper', itemId: 'e' + turn })).decision === 'accept'
  }
  if (tool === 'request_permissions') {
    const { permissions, scope } = await request('item/permissions/requestApproval', { permissions: input, reason: 'To install' })
    return !!permissions.network && scope === 'turn'
  }
  if (tool === 'exec_command') return isCommandAllowed(input)
  const [serverName, name] = tool.split(' ')
  const { mcp_servers, apps } = opened.config
  const { tools, default_tools_approval_mode: usual } = { ...config.mcp_servers[serverName], ...(mcp_servers[serverName] ?? apps[serverName] ?? apps._default) }
  if ((tools?.[name]?.approval_mode ?? usual) !== 'prompt') return true
  const _meta = { codex_approval_kind: 'mcp_tool_call', tool_name: name, tool_params: input }
  return (await request('mcpServer/elicitation/request', { serverName, message: 'Allow?', _meta })).action === 'accept'
}

// The hook comes first, and can change the command. Then the rules of the user look at how it begins.
async function isCommandAllowed(input) {
  if (opened.config['hooks.state']?.ours.trusted_hash === 'h1') {
    const { status, stdout } = spawnSync('/bin/sh', ['-c', hook.command], { input: JSON.stringify({ tool_input: input }), encoding: 'utf8' })
    const { permissionDecision, updatedInput } = stdout ? JSON.parse(stdout).hookSpecificOutput : {}
    if (permissionDecision === 'deny' || (status && args[2].includes('onFailure="block"'))) return false
    input = updatedInput ?? input
  }
  const { command, workdir: cwd, read = command, host } = input
  if (/^(git push|zsh|touch)/.test(command) || opened.approvalPolicy !== 'untrusted' || opened.approvalsReviewer !== 'user') return true
  const wish = { command: "/bin/zsh -lc '" + command.replaceAll("'", "'\"'\"'") + "'", cwd, commandActions: [{ type: 'unknown', command: read }] }
  const isYes = async more => (await request('item/commandExecution/requestApproval', { ...wish, ...more })).decision === 'accept'
  return (await isYes()) && (!host || isYes({ networkApprovalContext: { host } }))
}

async function answer(text) {
  if (text === 'die') return ${DIES}
  if (text === 'wait') return
  const mine = turn
  note('turn/started', { turn: { id: 'u' + turn } })
  process.stdout.write('not json\n')
  let said = 'heard ' + text
  if (text === 'what ran?') said = ran.join(' ') || 'nothing'
  if (text.startsWith('ask ')) said = JSON.stringify(await request(...JSON.parse(text.slice(4))).catch(({ message }) => message))
  if (text.startsWith('use ')) {
    const [tool, input] = JSON.parse(text.slice(4))
    said = (await isAllowed(tool, input)) ? 'ran' : 'refused'
    // Nothing runs when its turn has ended.
    if (mine !== turn) return
    if (said === 'ran') ran.push(tool)
    // With full access, or without what Hwyl sets for git, a command that reads can write too.
    if (said === 'ran' && (opened.sandbox !== 'read-only' || !opened.config['shell_environment_policy.set.GIT_CONFIG_PARAMETERS'])) save('written', tool)
  }
  for (const [text, phase] of [[said, 'final_answer'], ['Bye', 'commentary']]) note('item/completed', { item: { type: 'agentMessage', text, phase } })
  end(text === 'fail' ? 'failed' : 'completed', turn++)
}

const end = (status, id) => note('turn/completed', { turn: { id: 'u' + id, status, error: { message: 'the model is gone' } } })

function open(params, method) {
  opened = params
  threadId = method === 'thread/resume' ? params.threadId : 's2'
  if (method === 'thread/resume' || !params.ephemeral) save(threadId, method)
  return { thread: { id: threadId } }
}

const methods = {
  initialize: ({ capabilities }) => ((isExperimental = capabilities.experimentalApi), {}),
  'config/read': () => ({ config }),
  'hooks/list': () => ({ data: [{ hooks: process.env.NO_HOOKS ? [] : [hook] }] }),
  'thread/start': open,
  'thread/resume': open,
  'thread/fork': open,
  'turn/start'({ input: [{ text }] }) {
    if (text === 'refuse') throw new Error('the chat is full')
    setImmediate(answer, text)
    return { turn: { id: 'u' + turn } }
  },
  'turn/interrupt': () => (end('interrupted', turn++), {}),
  'thread/queue/add'({ threadId, input: [{ text }] }) {
    if (!isExperimental || threadId !== 's1') throw new Error('no such chat')
    save('queued', JSON.stringify([args, text]))
    return {}
  },
}
const pipes = { stdin: process.stdout, stdout: process.stdin, stderr: new PassThrough(), on() {} }
const { notify, request } = connect(pipes, { onRequest: (method, params) => methods[method]?.(params, method) })
`
const root = realpathSync(mkdtempSync(join(tmpdir(), 'codex-run-')))
after(() => rmSync(root, { recursive: true }))
const home = join(root, 'home')
mkdirSync(home)
writeFileSync(join(root, 'codex'), STAND_IN, { mode: 0o755 })
// The connector reads the place of Codex once.
Object.assign(process.env, { CODEX_APP_RUNTIME_CLI_PATH: join(root, 'codex'), CODEX_HOME: home, TMPDIR: join(root, 'tmp') })
const { push } = await import('../connectors/codex/codex.mjs')
const { run } = await import('../connectors/codex/run.mjs')

const agents = []
afterEach(() => Promise.all(agents.splice(0).map(agent => agent.close())))
const open = async options => {
  const agent = await run({ cwd: root, env: {}, ask: () => false, ...options })
  agents.push(agent)
  return agent
}
const shell = (command, more) => ['exec_command', { command, ...more }]
const edit = (...changes) => ['apply_patch', changes.map(([path, move_path]) => ({ path, kind: { type: 'update', move_path } }))]

keepsPromises('Codex', {
  // Codex names the session of a side chat too, where Hwyl does not listen, see lib/aside.mjs.
  open: ({ onSession, ...options } = {}) => open(options),
  asked: [
    // Nobody sees what it types into a shell.
    ...['git push', 'git checkout .', 'zsh -l', 'env -i A=1 bash'].map(command => [command, ...shell(command)]),
    ...[edit(['x'], ['../other/x']), edit(['x', '../other/x']), shell(`touch x "it's"`, { workdir: join(dirname(root), 'other') })].map(call => ['outside other', ...call]),
    // The last one is as from a Codex that does not say what it changes.
    ...[edit(['x', '../x']), edit(['../other/x', '.git/hooks/x']), edit()].map(call => ['once', ...call]),
  ],
  // The hook refuses these without a question, see below.
  unread: [],
  free: [shell('pnpm test'), edit(['x', 'y'])],
  reads: [shell('git log')],
  writes: [shell('touch x'), shell('git log', { host: 'x.invalid' }), edit(['x']), ['exec_command', { script: 'ls' }]],
})

test('Codex: the network, more permissions and the tools of servers and apps need a yes, also those that the user approved', async () => {
  let ask
  const questions = []
  const agent = await open({ ask: question => (questions.push(question), ask()) })
  const send = async (...call) => (await agent.send(use(...call))).text
  const tool = (name, title = name) => [name, `Codex wants to use ${title}`, 'Allow?\n{"path":"x"}']
  const calls = [
    [shell('git push', { workdir: '/x' }), ['git push', 'Codex wants to run a command in /x', 'git push']],
    // Codex itself found out what this one does.
    [shell('p', { read: 'git push' }), ['p', 'Codex wants to run a command', 'p']],
    [shell('curl x.invalid', { host: 'x.invalid' }), ['curl x.invalid', 'Codex wants to use the network', 'Network access to x.invalid\ncurl x.invalid']],
    [['request_permissions', { network: { enabled: true } }], ['request_permissions', 'Codex wants more permissions', 'To install\n{"network":{"enabled":true}}']],
    ...['my.server files.read', 'my.server files.write', 'mail send', 'new_app send'].map(name => [[name, { path: 'x' }], tool(name)]),
    // An older Codex does not name the tool. Then the page offers no "always".
    [['my.server', { path: 'x' }], tool(undefined, 'my.server')],
  ]
  for (const [call, question] of calls) {
    for (const [answer, result] of [[() => true, 'ran'], [() => false, 'refused'], [async () => { throw new Error('no page') }, 'refused']]) {
      ask = answer
      assert.equal(await send(...call), result, use(...call))
      assert.deepEqual(questions.splice(0).map(({ command, tool, title, detail }) => [command ?? tool, title, detail]), [question])
    }
  }
  ask = () => true
  assert.equal(await send('exec_command', { script: 'git push' }), 'refused')
  await assert.rejects(open({ env: { NO_HOOKS: '1' } }), /could not ask you before a push/)
})

test('Codex: nothing makes a turn wait for ever, and what goes wrong reaches the user', async () => {
  const agent = await open({ ask: ({ detail }) => detail.includes('git push') })
  // Without an answer Codex would wait. Those without what they are about are as from a newer Codex.
  for (const [method, params, answer] of [
    ['brand/new', {}, /does not support/],
    ['item/tool/requestUserInput', {}, /./],
    ['item/tool/requestUserInput', { questions: [{ id: 'a' }] }, /Nobody can answer here/],
    ['item/commandExecution/requestApproval', { script: 'git push' }, /"accept"/],
    // A server wants a form filled in, which the page cannot show.
    ['mcpServer/elicitation/request', { serverName: 'my.server', message: 'Your name?' }, /"decline"/],
  ]) assert.match((await agent.send('ask ' + JSON.stringify([method, params]))).text, answer)
  const turn = agent.send('wait')
  // Before Codex has said how the turn is called.
  agent.interrupt()
  assert.equal((await turn).status, 'aborted')
  for (const [text, reason] of [['refuse', 'the chat is full'], ['fail', 'the model is gone']]) assert.deepEqual(await agent.send(text), { status: 'error', text: reason })
  assert.deepEqual(await agent.send('hello'), { status: 'answer', text: 'heard hello' })
})

test('Codex: a side chat leaves nothing, and a chat is saved', async () => {
  writeFileSync(join(home, 's1'), 'one\n')
  const files = () => Object.fromEntries(readdirSync(home).map(name => [name, readFileSync(join(home, name), 'utf8')]))
  const before = files()
  for (const session of [undefined, 's1']) {
    const aside = await open({ isAside: true, session, env: { GIT_CONFIG_PARAMETERS: 'x' } })
    assert.equal((await aside.send(use(...shell('git log')))).text, 'ran')
  }
  assert.deepEqual(files(), before)
  for (const session of [undefined, 's1']) await open({ session })
  assert.deepEqual(files(), { ...before, s1: 'one\nthread/resume\n', s2: (before.s2 ?? '') + 'thread/start\n' })
})

test('Codex: a message to a chat of the user arrives as it is, and other users of the computer cannot read it', async () => {
  const texts = ['--message', '- a list\n\n"$HOME" `x`\u2028']
  for (const text of texts) await push('s1', text)
  assert.deepEqual(readFileSync(join(home, 'queued'), 'utf8').trim().split('\n').map(line => JSON.parse(line)), texts.map(text => [['app-server'], text]))
  await assert.rejects(push('gone', 'hello'), /no such chat/)
})
