import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const home = mkdtempSync(join(tmpdir(), 'hwyl-host-'))
after(() => rmSync(home, { recursive: true, force: true }))
process.env.HWYL_HOME = home
const { addAgent, answerAsk, askJoined, openAsks } = await import('../lib/host.mjs')
const { addMember, createChat, seat } = await import('../lib/room.mjs')

const chat = createChat({ cwd: home, title: 'Shop' }).id
const { id: joined } = addMember({ tool: 'grok', session: 'g1', chat, cwd: home })
const question = { command: 'git push', title: 'Grok wants to run a command', detail: 'git push' }

test('a hook asks only for a session of the user that is in an open chat', async () => {
  const answer = askJoined(joined, question)
  assert.deepEqual(openAsks().map(({ member, detail }) => [member, detail]), [[joined, 'git push']])
  answerAsk(openAsks()[0].id, 'yes')
  assert.equal(await answer, true)

  // One that Hwyl runs asks through its runner.
  const { id: hosted } = addAgent({ tool: 'grok', chat, cwd: home })
  for (const id of [hosted, 'grok-gone', undefined]) assert.equal(askJoined(id, question), undefined)
  for (const other of [null, '1-gone']) {
    seat(joined, other)
    assert.equal(askJoined(joined, question), undefined)
  }
  seat(joined, chat)
  assert.deepEqual(openAsks(), [])
})

test('what a tool asks waits for the user, whatever its command says, until they allow that tool for good', async () => {
  const harmless = askJoined(joined, { command: 'ls', title: 'Codex wants to use the network', detail: 'ls' })
  answerAsk(openAsks()[0].id, 'always')
  assert.equal(await harmless, true)
  const again = askJoined(joined, { command: 'ls', title: '', detail: 'ls' })
  answerAsk(openAsks()[0].id, 'no')
  assert.equal(await again, false)

  const tool = { tool: 'mail/send', title: 'Grok wants to use mail/send', detail: '{}' }
  const first = askJoined(joined, tool)
  answerAsk(openAsks()[0].id, 'always')
  assert.equal(await first, true)
  assert.equal(await askJoined(joined, tool), true)
  assert.deepEqual(openAsks(), [])
  const command = askJoined(joined, { ...question, tool: tool.tool })
  answerAsk(openAsks()[0].id, 'no')
  assert.equal(await command, false)
})

test('a hook that has hung up already leaves no question on the page, and gets no yes', async () => {
  assert.equal(await askJoined(joined, question, AbortSignal.abort()), false)
  assert.deepEqual(openAsks(), [])
})
