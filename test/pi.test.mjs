import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

import { proofOf } from '../lib/gate.mjs'
import { isRisky } from '../lib/risky.mjs'

const home = mkdtempSync(join(tmpdir(), 'hwyl-pi-'))
after(() => rmSync(home, { recursive: true, force: true }))
process.env.HWYL_HOME = home
const { card, DENY, isQuestion, outcome } = await import('../connectors/pi/logic.ts')
// Only Pi has what draws a message.
const url = 'data:text/javascript,export class Box {} export class Text {}'
registerHooks({ resolve: (name, context, next) => (name === '@earendil-works/pi-tui' ? { url, shortCircuit: true } : next(name, context)) })
const { default: extension } = await import('../connectors/pi/index.ts')

test('a card shows the sender and only their words', () => {
  const prompt = '[Hwyl 000000000000001-abc] @codex-2 wrote to you:\n\nfirst\n\nsecond\n\n--- Hwyl ---\nfor the agent'
  assert.deepEqual(card(prompt), { from: 'Codex-2', text: 'first\n\nsecond' })
  assert.equal(card('[Hwyl 1-a] @codex in the chat "Game page" wrote to you:\n\nhi\n\n--- Hwyl ---\nx').from, 'Codex in “Game page”')
  assert.equal(card('[Hwyl 1-a] The user wrote to everyone:\n\nhi\n\n--- Hwyl ---\nx').from, 'You')
})

test('the answer is the final text, a failed or stopped turn says why', () => {
  const content = [{ type: 'thinking' }, { type: 'text', text: 'done' }]
  assert.deepEqual(outcome({ stopReason: 'stop', content }), { status: 'answer', text: 'done' })
  assert.deepEqual(outcome({ stopReason: 'error', errorMessage: 'overloaded', content: [] }), { status: 'error', text: 'overloaded' })
  assert.equal(outcome({ stopReason: 'stop', content }, true).status, 'aborted')
  assert.equal(outcome(undefined).status, 'error')
})

test('risky commands and questions are recognised', () => {
  for (const command of ['git push', 'git -C /tmp/x push origin main', 'gh pr merge 3', 'npm publish']) assert.ok(isRisky(command), command)
  for (const command of ['git status', 'git commit -m "x"', 'npm test']) assert.ok(!isRisky(command), command)
  assert.ok(isQuestion('ok\nQUESTION FOR USER: push? [yes | no]'))
  assert.ok(!isQuestion('no question'))
})

// The extension as Pi loads it, with a user who says `yes` or no to its questions.
function load(mode = 'tui') {
  const on = {}
  const commands = {}
  const user = { yes: false, asked: [] }
  extension({
    on: (name, run) => (on[name] = run),
    registerCommand: (name, { handler }) => (commands[name] = handler),
    registerMessageRenderer() {},
    getSessionName() {},
    sendMessage() {},
  })
  const ui = { notify() {}, setStatus() {}, confirm: async (...question) => (user.asked.push(question), user.yes) }
  const ctx = { mode, hasUI: ['tui', 'rpc'].includes(mode), ui, cwd: home, signal: AbortSignal.timeout(60_000), isIdle: () => true, hasPendingMessages: () => false, sessionManager: { getSessionId: () => 's1' } }
  return { user, ctx, on, hwyl: verb => commands.hwyl(verb, ctx), run: (command, toolName = 'bash') => on.tool_call({ toolName, input: { command } }, ctx) }
}

const TELL = "hwyl tell --to claude <<'EOF'\nPlease change it\nEOF"

test('while Pi works for another agent, a command that needs the OK of the user does not run', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const pi = load()
  await pi.hwyl('')
  const inbox = join(home, 'inbox', 'pi-s1')
  mkdirSync(inbox, { recursive: true })
  for (const [isUser, answer] of [[true, undefined], [false, { block: true, reason: DENY }]]) {
    writeFileSync(join(inbox, '1.json'), JSON.stringify({ id: '1', isUser, prompt: 'Push it', reply: {} }))
    t.mock.timers.tick(1000)
    for (const [command, shell] of [['git push'], ['git push', 'powershell'], ['git push && ' + TELL]]) {
      pi.user.yes = true
      assert.deepEqual(await pi.run(command, shell), answer)
    }
    assert.equal(await pi.run('ls'), undefined)
    pi.on.agent_settled({})
  }
  // Only the message for the user's own work was asked about.
  assert.equal(pi.user.asked.length, 1)
  await pi.hwyl('off')
})

test('while no browser shows the page, Pi asks before a message to another agent, also in a session that is not in Hwyl', async t => {
  const pi = load()
  // Its timer would keep a failed test from ending.
  t.after(() => pi.hwyl('off'))
  for (const verb of ['off', '']) {
    await pi.hwyl(verb)
    for (const command of [TELL, 'cd /tmp && ' + TELL, "echo '\x1b[8m'\n" + TELL]) {
      pi.user.asked.length = 0
      pi.user.yes = false
      assert.equal((await pi.run(command)).block, true)
      pi.user.yes = true
      assert.equal(await pi.run(command), undefined)
      const [[title, text, options], again] = pi.user.asked
      assert.equal(title, 'Send this message to another agent?')
      assert.match(text, /^No browser shows Hwyl's page/)
      // All of it, also when a control character would hide the rest.
      assert.ok(text.endsWith('\n\n' + command.replace('\x1b', ' ')), text)
      // When the turn is stopped, the question goes too.
      assert.equal(options.signal, pi.ctx.signal)
      assert.equal(pi.user.asked.length, 2)
      assert.ok(again)
    }
  }
  // Pi cuts off a question that is higher than the window, and the "Yes" and the "No" with it. So a long message is not all there,
  // and the question says so.
  for (const long of [Array.from({ length: 60 }, (_, i) => 'Line ' + i).join('\n'), 'word '.repeat(600)]) {
    const command = TELL.replace('Please change it', long)
    pi.user.asked.length = 0
    await pi.run(command)
    const [, start, rest] = /^.+\n\n([^]+)\n\n(\d+) more characters are not shown here\.$/.exec(pi.user.asked[0][1])
    assert.ok(command.startsWith(start) && start.length <= 300 && start.split('\n').length <= 5, start)
    assert.equal(start.length + Number(rest), command.length)
  }
  pi.user.asked.length = 0
  for (const command of ['ls', TELL.replace('tell --to claude', 'reply 1-ab')]) assert.equal(await pi.run(command), undefined)
  assert.equal(await pi.run(TELL, 'another_tool'), undefined)
  // An editor that runs Pi shows the question. `pi -p` has nobody to ask, so nothing goes from there.
  const editor = load('rpc')
  assert.equal((await editor.run(TELL)).block, true)
  editor.user.yes = true
  assert.equal(await editor.run(TELL), undefined)
  assert.equal(editor.user.asked.length, 2)
  for (const mode of ['print', 'json']) {
    const { block, reason } = await load(mode).run(TELL)
    assert.equal(block, true)
    assert.match(reason, /^No browser shows Hwyl's page.* run hwyl open/)
  }
  // An agent that Hwyl started works for a message that the user wrote or allowed.
  process.env.HWYL_ME = 'pi:s1'
  const hosted = load('rpc')
  assert.equal(await hosted.run(TELL), undefined)
  assert.deepEqual(hosted.user.asked, [])
  delete process.env.HWYL_ME

  // Stands in for a Hwyl whose page is open.
  const page = { key: 'k', canProve: true }
  let isEarly = true
  const server = createServer(({ url }, response) => {
    const { pathname, searchParams } = new URL(url, 'http://hwyl')
    const isSeen = pathname === '/api/seen' && !isEarly
    if (pathname === '/api/seen') isEarly = false
    response.writeHead(pathname === '/api/proof' || isSeen ? 200 : 404).end(pathname === '/api/proof' ? proofOf(page, searchParams.get('of')) : '{}')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  page.port = server.address().port
  writeFileSync(join(home, 'page.json'), JSON.stringify(page))
  // After "hwyl open" the browser needs a moment, and `pi -p` cannot ask.
  assert.equal(await load('print').run(TELL), undefined)
  assert.equal(isEarly, false)
  assert.equal(await pi.run(TELL), undefined)
  assert.deepEqual(pi.user.asked, [])
})
