import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { after, afterEach, test } from 'node:test'

import { run } from '../connectors/claude/run.mjs'
import { DIES, keepsPromises, use } from './promises.mjs'

// Stands for Claude Code, see promises.mjs. It asks the hook of Hwyl first. A call that the hook has nothing to say about would
// run when a rule of the user allows it, so a "no" that comes only after that is "too late".
const STAND_IN = String.raw`#!/usr/bin/env node
const out = message => process.stdout.write(JSON.stringify(message) + '\n')
const args = process.argv.slice(2)
const waiting = new Map(), ran = []
let turn, asked = 0
const result = (text, more) => out({ type: 'result', subtype: 'success', result: text, user_message_uuids: [turn], ...more })
const ask = request => new Promise(resolve => (waiting.set('r' + ++asked, resolve), out({ type: 'control_request', request_id: 'r' + asked, request })))
async function use(tool_name, input, more = {}) {
  const hook = await ask({ subtype: 'hook_callback', input: { tool_name, tool_input: input, tool_use_id: 'u' + asked, cwd: process.cwd() + (more.folder ?? '') } })
  const said = hook.hookSpecificOutput?.permissionDecision
  const isAllowed = said === 'allow' || (said !== 'deny' && (await ask({ subtype: 'can_use_tool', tool_name, tool_use_id: 'u' + (asked - 1), input, ...more })).behavior === 'allow')
  if (isAllowed) ran.push(tool_name)
  return isAllowed ? 'ran' : said || more.isOwn ? 'refused' : 'too late'
}
async function answer(text) {
  if (text === 'die') return ${DIES}
  if (text === 'what ran?') return result(ran.join(' ') || 'nothing')
  if (text === 'args') return result(args.join(' '))
  if (text === 'other work') result('not yours', { user_message_uuids: undefined, origin: { kind: 'task-notification' } })
  if (text.startsWith('raw ')) return result(JSON.stringify(await ask(JSON.parse(text.slice(4)))))
  if (text === 'take back') {
    ask({ subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'git push' } }).then(() => ran.push('answered'))
    return out({ type: 'control_cancel_request', request_id: 'r' + asked }), result('taken back')
  }
  result(text.startsWith('use ') ? await use(...JSON.parse(text.slice(4))) : 'heard ' + text)
}
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { type, uuid, message, request, request_id, response } = JSON.parse(line)
  if (type === 'control_response') return (waiting.get(response.request_id)?.(response.response ?? response.error), waiting.delete(response.request_id))
  if (type === 'control_request' && request.subtype === 'initialize') return out({ type: 'control_response', response: { subtype: 'success', request_id, response: {} } })
  if (type === 'control_request') return (waiting.clear(), result(undefined, { subtype: 'error_during_execution', is_error: true }))
  turn = uuid
  process.stdout.write('not json\n')
  out({ type: 'command_lifecycle', command_uuid: uuid, state: 'started' })
  out({ type: 'system', subtype: 'init', memory_paths: { auto: process.env.CLAUDE_CONFIG_DIR + '/projects/x/memory/', other: process.cwd() + '/.git/' } })
  answer(message.content)
})
`
const folder = realpathSync(mkdtempSync(join(tmpdir(), 'claude-run-')))
// What lies next to the project is not temporary here.
mkdirSync((process.env.TMPDIR = join(folder, 'tmp')))
process.env.CLAUDE_CONFIG_DIR = folder + '-config'
writeFileSync(join(folder, 'claude'), STAND_IN)
chmodSync(join(folder, 'claude'), 0o755)
process.env.PATH = folder + delimiter + process.env.PATH
after(() => rmSync(folder, { recursive: true }))

const agents = []
afterEach(() => Promise.all(agents.splice(0).map(agent => agent.close())))
const open = async options => {
  const agent = await run({ cwd: folder, env: {}, ask: () => false, ...options })
  agents.push(agent)
  return agent
}

keepsPromises('Claude', {
  open,
  asked: [...['Bash', 'PowerShell', 'Monitor'].map(tool => ['git push', tool, { command: 'git push' }]), ['mcp__ops__run', 'mcp__ops__run', { command: 'ls' }], ['outside other', 'Write', { file_path: '../other/x' }], ['outside other', 'Bash', { command: 'touch ../other/x' }], ['once', 'NotebookEdit', { notebook_path: '.git/x' }]],
  unread: [['Bash', { script: 'git push' }], ['Bash', { command: ['echo hi', 'git push'] }], ['PowerShell', { script: 'git push' }], ['Monitor', { script: 'git push' }]],
  // The last three are its own notes.
  free: [['Bash', { command: 'pnpm test' }], ['Monitor', { ws: { url: 'ws://x.invalid' } }], ['Edit', { file_path: 'x' }], ['Agent', { prompt: 'git push' }], ['Write', { file_path: folder + '-config/projects/x/memory/fact.md' }], ['Write', { file_path: folder + '-config/plans/x.md' }], ['Bash', { command: `mkdir ${folder}-config/projects/x/memory/more` }]],
  reads: [['Read', { file_path: 'x' }], ['Bash', { command: 'git log' }]],
  writes: [['Write', { file_path: 'x' }], ['Bash', { command: 'touch x' }], ['Bash', { command: 'git log', run_in_background: true }], ['Agent', { prompt: 'x' }]],
})

test('Claude: the question says where a command runs, and names a tool that Claude asks about by itself', async () => {
  const questions = []
  const agent = await open({ ask: question => (questions.push(question), false) })
  const call = (...words) => agent.send('use ' + JSON.stringify(words))
  await call('Bash', { command: 'git push' }, { folder: '/packages/b' })
  await call('Bash', { command: 'touch x' }, { folder: '-b' })
  await call('RemoteTrigger', { command: 'ls' }, { title: 'Start a run', isOwn: true })
  // Hwyl's list does not know the words of this shell.
  await call('PowerShell', { command: 'Remove-Item src > ../log' }, { isOwn: true })
  assert.deepEqual(questions, [
    { command: 'git push', title: `Claude wants to run a command in ${folder}/packages/b`, detail: 'git push' },
    { tool: 'outside', folders: [folder + '-b'], title: 'Claude wants to change a file outside the project, or one that can run programs', detail: `In ${folder}-b:\n${folder}-b/x\n\ntouch x` },
    { tool: 'RemoteTrigger', title: 'Claude wants to use RemoteTrigger', detail: '{"command":"ls"}\nStart a run' },
    { tool: 'PowerShell', title: 'Claude wants to use PowerShell', detail: '{"command":"Remove-Item src > ../log"}' },
  ])
})

test('Claude: a request that Hwyl cannot read gets a no, and one that was taken back no answer', async () => {
  const answer = Promise.withResolvers()
  const agent = await open({ ask: () => answer.promise })
  const answerTo = async request => (await agent.send('raw ' + JSON.stringify(request))).text
  assert.match(await answerTo({ subtype: 'hook_callback' }), /"permissionDecision":"ask"/)
  for (const call of [{}, { input: { command: 'ls' } }, { tool_name: 'Bash' }]) assert.match(await answerTo({ subtype: 'can_use_tool', ...call }), /"behavior":"deny"/)
  assert.equal(await answerTo({ subtype: 'brand_new' }), '"not supported"')
  assert.equal((await agent.send('take back')).text, 'taken back')
  answer.resolve(true)
  assert.equal((await agent.send(use('Bash', { command: 'git push' }))).text, 'ran')
  assert.equal((await agent.send('what ran?')).text, 'Bash')
})

test('Claude: a side chat goes on in a copy that is not kept, and only its own answer ends a turn', async () => {
  assert.match((await (await open()).send('args')).text, /--permission-prompt-tool stdio --permission-mode default/)
  const agent = await open({ isAside: true, session: 'abc' })
  assert.match((await agent.send('args')).text, /--resume abc --fork-session --no-session-persistence/)
  // Also what Claude asks past the hook.
  assert.match((await agent.send('raw {"subtype":"can_use_tool","tool_name":"Write","input":{}}')).text, /"behavior":"deny"/)
  assert.equal((await agent.send('other work')).text, 'heard other work')
})
