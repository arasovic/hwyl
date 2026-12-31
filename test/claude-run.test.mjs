import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { after, test } from 'node:test'

import { isInstalled, models, run } from '../connectors/claude/run.mjs'

const FAKE = `#!/usr/bin/env node
const out = message => process.stdout.write(JSON.stringify(message) + '\\n')
const args = process.argv.slice(2)
const session = args[args.indexOf(args.includes('--resume') ? '--resume' : '--session-id') + 1]
let turn, buffer = ''
const result = (text, extra) => out({ type: 'result', subtype: 'success', result: text, user_message_uuids: [turn], ...extra })
const say = text => { out({ type: 'assistant', session_id: session, message: { content: [{ type: 'text', text }] } }); result(text) }
function read({ type, uuid, message, request, request_id, response }) {
  if (type === 'control_request' && request.subtype === 'initialize') out({ type: 'control_response', response: { subtype: 'success', request_id, response: { models: [{ value: 'default' }, { value: 'big', resolvedModel: 'claude-big-1', displayName: 'Big', description: 'Best', supportedEffortLevels: ['low', 'high'] }, { value: 'small', displayName: 'Small', description: 'Fast' }] } } })
  if (type === 'control_request' && request.subtype === 'get_settings') out({ type: 'control_response', response: { subtype: 'success', request_id, response: { applied: { model: 'claude-big-1', effort: 'high' } } } })
  if (type === 'control_request' && request.subtype === 'interrupt') result(undefined, { subtype: 'error_during_execution', is_error: true })
  if (type === 'control_response' && request_id === undefined) {
    if (response.request_id === 'a') say(JSON.stringify(response.response ?? response.error))
    else if (response.request_id === 'h') out({ type: 'control_request', request_id: 'p', request: { subtype: 'can_use_tool', tool_name: 'Bash', tool_use_id: 'use', input: { command: 'echo git push' } } })
    else say(response.response.behavior)
  }
  if (type !== 'user') return
  turn = uuid
  out({ type: 'command_lifecycle', command_uuid: uuid, state: 'started' })
  const prompt = message.content
  process.stdout.write('not json\\n')
  if (prompt === 'die') { process.stderr.write('boom'); process.exit(1) }
  if (prompt.startsWith('risky')) out({ type: 'control_request', request_id: 'h', request: { subtype: 'hook_callback', input: { cwd: process.cwd() + prompt.slice(5), tool_name: 'Bash', tool_use_id: 'use', tool_input: { command: 'echo git push' } } } })
  if (prompt === 'background') out({ type: 'result', subtype: 'success', result: 'not yours', origin: { kind: 'task-notification' } })
  if (prompt === 'args') return say(args.join(' '))
  if (prompt.startsWith('tool ')) {
    const [, subtype, tool_name, body] = prompt.match(/^tool (\\S+) (\\S+) (.*)$/s)
    const input = JSON.parse(body)
    return out({ type: 'control_request', request_id: 'a', request: { subtype, tool_name, input: subtype === 'hook_callback' ? { tool_name, tool_input: input } : input, ...(tool_name === 'mcp__ops__say' && { title: 'Read a note', description: 'Says it' }) } })
  }
  if (prompt.startsWith('raw ')) return out({ type: 'control_request', request_id: 'a', ...JSON.parse(prompt.slice(4)) })
  if (prompt === 'choice') return say(['--model', '--effort'].map(name => args.includes(name) ? args[args.indexOf(name) + 1] : 'own').join(' '))
  if (prompt === 'env') say([process.env.HWYL_ME, process.env.CODEX_THREAD_ID ?? 'clean', args.includes('--resume') ? 'resumed ' + session : 'new'].join(' '))
  else if (!prompt.startsWith('risky') && prompt !== 'wait') say('done \u2028 ' + prompt)
}
process.stdin.setEncoding('utf8').on('data', chunk => {
  const lines = (buffer + chunk).split('\\n')
  buffer = lines.pop()
  for (const line of lines) read(JSON.parse(line))
})
`

const folder = mkdtempSync(join(tmpdir(), 'claude-run-'))
writeFileSync(join(folder, 'claude'), FAKE)
chmodSync(join(folder, 'claude'), 0o755)
process.env.PATH = folder + delimiter + process.env.PATH
process.env.CODEX_THREAD_ID = 'parent'
after(() => rmSync(folder, { recursive: true }))

const sessions = []
const start = (options = {}) => run({ cwd: folder, env: { HWYL_ME: 'claude-1' }, ask: async () => false, onSession: id => sessions.push(id), ...options })

test('a normal turn, past lines that are not JSON', async () => {
  assert.equal(isInstalled(), true)
  const events = []
  const agent = await start({ onEvent: ({ type }) => events.push(type) })
  assert.equal(sessions.length, 0)
  assert.deepEqual(await agent.send('hi'), { status: 'answer', text: 'done \u2028 hi' })
  assert.equal(sessions.length, 1)
  assert.deepEqual(events, ['assistant', 'result'])
  assert.equal((await agent.send('env')).text, 'claude-1 clean new')
  await agent.close()
})

test('the models to choose from, and the choice', async () => {
  assert.deepEqual(await models({ cwd: folder }), {
    default: { model: 'big', effort: 'high' },
    models: [{ id: 'big', name: 'Big', note: 'Best', efforts: ['low', 'high'] }, { id: 'small', name: 'Small', note: 'Fast', efforts: [] }],
  })
  for (const [choice, text] of [[{}, 'own own'], [{ model: 'small', effort: 'low', session: 'abc' }, 'small low']]) {
    const agent = await start(choice)
    assert.equal((await agent.send('choice')).text, text)
    await agent.close()
  }
})

for (const [answer, behavior] of [[true, 'allow'], [false, 'deny']]) {
  test(`a risky command answered ${answer}`, async () => {
    const asked = []
    const agent = await start({ ask: async question => (asked.push(question), answer) })
    assert.equal((await agent.send('risky')).text, behavior)
    // Claude stays where an earlier "cd" went.
    assert.equal((await agent.send('risky/packages/b')).text, behavior)
    const title = 'Claude wants to run a command'
    assert.deepEqual(asked, ['', ` in ${realpathSync(folder)}/packages/b`].map(where => ({ command: 'echo git push', title: title + where, detail: 'echo git push' })))
    await agent.close()
  })
}

// An error that nobody catches would end Hwyl, with every other agent in it.
test('a call goes on when the folder of the chat is gone, and one that Hwyl cannot read is refused', async t => {
  const project = mkdtempSync(join(tmpdir(), 'claude-gone-'))
  const agent = await start({ cwd: project })
  t.after(() => agent.close())
  rmSync(project, { recursive: true })
  assert.equal(JSON.parse((await agent.send('tool can_use_tool Bash {"command":"ls"}')).text).behavior, 'allow')
  // JavaScript cannot make a string of this command.
  assert.equal(JSON.parse((await agent.send('tool can_use_tool Bash {"command":{"toString":1}}')).text).behavior, 'deny')
  await assert.rejects(start({ cwd: project }), /ENOENT/)
})

test('a tool that is not for the work in the project is asked about with all it gets, also when that has a command', async t => {
  const asked = []
  const agent = await start({ ask: async question => (asked.push(question), false) })
  t.after(() => agent.close())
  const input = '{"command":"ls","target":"production"}'
  for (const tool of ['mcp__ops__run', 'PublishPlugin', 'RemoteTrigger', 'ToolOfTomorrow']) {
    assert.match((await agent.send(`tool can_use_tool ${tool} ${input}`)).text, /deny/)
    assert.deepEqual(asked.splice(0), [{ tool, title: 'Claude wants to use ' + tool, detail: input }])
  }
  // Words can come along, also from a server. They do not take the place of the tool and of what it gets.
  await agent.send(`tool can_use_tool mcp__ops__say ${input}`)
  assert.deepEqual(asked.splice(0), [{ tool: 'mcp__ops__say', title: 'Claude wants to use mcp__ops__say', detail: input + '\nRead a note\nSays it' }])
  for (const tool of ['Bash', 'Monitor', 'Edit', 'Write', 'WebFetch', 'Agent', 'Skill']) assert.match((await agent.send(`tool can_use_tool ${tool} ${input}`)).text, /allow/)
  assert.deepEqual(asked, [])
})

// Without an answer Claude waits for one.
test('a request in a form that Hwyl does not know gets an answer too', async t => {
  for (const isAside of [false, true]) {
    const asked = []
    const agent = await start({ isAside, ask: async question => (asked.push(question), true) })
    t.after(() => agent.close())
    const answerTo = async request => JSON.parse((await agent.send('raw ' + JSON.stringify({ request }))).text)
    // After "ask" the same call comes as can_use_tool, and is judged there.
    assert.equal((await answerTo({ subtype: 'hook_callback' })).hookSpecificOutput.permissionDecision, 'ask')
    for (const call of [{}, { input: { command: 'ls' } }, { tool_name: 'Bash' }]) assert.equal((await answerTo({ subtype: 'can_use_tool', ...call })).behavior, 'deny')
    assert.equal(await answerTo(undefined), 'not supported')
    assert.deepEqual(asked, [])
    // Hwyl looks for a push where the command of today is. When Claude puts it elsewhere, the user has to look, each time: without
    // a tool the page offers no "always".
    for (const [tool_name, input] of [['Bash', { script: 'git push' }], ['Bash', { command: ['echo hi', 'git push'] }], ['Monitor', { script: 'git push' }]]) {
      assert.equal((await answerTo({ subtype: 'hook_callback', input: { tool_name, tool_input: input } })).hookSpecificOutput.permissionDecision, isAside ? 'deny' : 'ask')
      assert.equal((await answerTo({ subtype: 'can_use_tool', tool_name, input })).behavior, isAside ? 'deny' : 'allow')
      assert.deepEqual(asked.splice(0), isAside ? [] : [{ tool: undefined, title: 'Claude wants to use ' + tool_name, detail: JSON.stringify(input) }])
    }
  }
})

test('interrupt during a turn and during a question', async () => {
  const asked = Promise.withResolvers()
  const agent = await start({ ask: () => (asked.resolve(), new Promise(() => {})) })
  for (const prompt of ['wait', 'risky']) {
    const turn = agent.send(prompt)
    if (prompt === 'risky') await asked.promise
    agent.interrupt()
    assert.equal((await turn).status, 'aborted')
  }
  assert.equal((await agent.send('again')).status, 'answer')
  await agent.close()
})

test('a result of background work is not the answer', async () => {
  const agent = await start()
  assert.equal((await agent.send('background')).text, 'done \u2028 background')
  await agent.close()
})

test('a process that dies during a turn', async () => {
  const agent = await start()
  assert.deepEqual(await agent.send('die'), { status: 'error', text: 'Claude stopped: boom' })
  await agent.exited
  assert.equal((await agent.send('hi')).status, 'error')
})

test('resume', async () => {
  sessions.length = 0
  const agent = await start({ session: 'abc' })
  assert.deepEqual(sessions, ['abc'])
  assert.equal((await agent.send('env')).text, 'claude-1 clean resumed abc')
  await agent.close()
  assert.deepEqual(sessions, ['abc'])
})

test('a side chat is a copy that is kept nowhere, and it only reads', async () => {
  for (const [session, args] of [['abc', /--resume abc --fork-session --no-session-persistence/], [undefined, /--session-id \S+ --no-session-persistence/]]) {
    const agent = await start({ session, isAside: true, ask: () => assert.fail('it must not ask') })
    assert.match((await agent.send('args')).text, args)
    const hook = async (tool, input) => JSON.parse((await agent.send(`tool hook_callback ${tool} ${JSON.stringify(input)}`)).text).hookSpecificOutput
    assert.equal((await hook('Read', { file_path: '/x' })).permissionDecision, 'allow')
    assert.equal((await hook('Bash', { command: 'git log | head' })).permissionDecision, 'allow')
    for (const [tool, input] of [['Bash', { command: 'npm test' }], ['Bash', { command: 'ls', run_in_background: true }], ['Bash', {}], ['Edit', {}], ['Write', {}], ['Agent', {}], ['mcp__mail__send', {}], ['New', {}]]) {
      const { permissionDecision, permissionDecisionReason } = await hook(tool, input)
      assert.deepEqual([permissionDecision, /you can only read/.test(permissionDecisionReason)], ['deny', true], tool)
      assert.equal(JSON.parse((await agent.send(`tool can_use_tool ${tool} ${JSON.stringify(input)}`)).text).behavior, 'deny')
    }
    await agent.close()
  }
})
