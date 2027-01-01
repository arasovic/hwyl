import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'

const home = mkdtempSync(join(tmpdir(), 'hwyl-host-'))
after(() => rmSync(home, { recursive: true, force: true }))
process.env.HWYL_HOME = home
const { addAgent, answerAsk, askJoined, closeAll, openAsks, start, stop } = await import('../lib/host.mjs')
const { addMember, archiveChat, createChat, history, post, seat } = await import('../lib/room.mjs')
const { tools } = await import('../lib/tools.mjs')

const chat = createChat({ cwd: home, title: 'Shop' }).id
const [joined, second] = ['g1', 'g2'].map(session => addMember({ tool: 'grok', session, chat, cwd: home }).id)
const question = { command: 'git push', title: 'Grok wants to run a command', detail: 'git push' }
const choose = choice => {
  assert.equal(openAsks().length, 1)
  answerAsk(openAsks()[0].id, choice)
}

test('a hook asks only for a session of the user that is in an open chat, and only while it waits', async () => {
  const answer = askJoined(joined, question)
  assert.deepEqual(openAsks().map(({ member, detail }) => [member, detail]), [[joined, 'git push']])
  choose('yes')
  assert.equal(await answer, true)

  // One that Hwyl runs asks through its runner.
  const { id: hosted } = addAgent({ tool: 'grok', chat, cwd: home })
  for (const id of [hosted, 'grok-gone', undefined]) assert.equal(askJoined(id, question), undefined)
  for (const other of [null, '1-gone']) {
    seat(joined, other)
    assert.equal(askJoined(joined, question), undefined)
  }
  seat(joined, chat)
  assert.equal(await askJoined(joined, question, AbortSignal.abort()), false)
  assert.deepEqual(openAsks(), [])
})

test('"always" counts for one tool of one agent, in the folders that the question names, and never for a command', async () => {
  const tool = { tool: 'mail/send', title: 'Grok wants to use mail/send', detail: '{}' }
  const first = askJoined(joined, tool)
  choose('always')
  assert.equal(await first, true)
  assert.equal(await askJoined(joined, tool), true)
  // What a tool asks about waits for the user also when its command looks harmless, such as one that wants to use the network.
  const command = { command: 'ls', title: 'Codex wants to use the network', detail: 'ls' }
  const always = askJoined(joined, command)
  choose('always')
  assert.equal(await always, true)
  // A folder stands for what is in it, and never for the tool everywhere.
  const edit = (...folders) => ({ tool: 'outside', folders, title: 'Grok wants to change a file outside the project', detail: 'x' })
  const both = askJoined(joined, edit('/a/b', '/c'))
  choose('always')
  assert.deepEqual([await both, await askJoined(joined, edit('/a/b/d')), await askJoined(joined, edit('/c', '/a/b'))], [true, true, true])
  const elsewhere = [edit('/a'), edit('/a/bc'), edit('/c', '/d'), { ...edit('/c'), tool: 'sandbox' }, edit(), { ...edit(), tool: undefined }].map(ask => [joined, ask])
  for (const [id, ask] of [...elsewhere, [second, edit('/c')], [joined, { ...tool, folders: ['/c'] }], [joined, command], [joined, { ...question, tool: tool.tool }], [joined, { ...tool, tool: 'mail/delete' }], [second, tool]]) {
    const answer = askJoined(id, ask)
    choose('no')
    assert.equal(await answer, false)
  }
})

test('no agent stays busy for good: a tool that does not start, Stop while it starts, an archived chat, a full disk', { timeout: 10_000 }, async () => {
  // This one starts when the test says so, and then works until it is stopped.
  let starting
  const got = []
  tools.odd = {
    run: ({ ask }) => new Promise((resolve, reject) => {
      let work
      const push = async () => ({ status: 'answer', text: (await ask(question)) ? 'pushed' : 'not pushed' })
      const send = prompt => (got.push(prompt), (work = Promise.withResolvers()), /push/.test(prompt) ? push() : work.promise)
      const runner = { send, interrupt: () => work?.resolve({ status: 'aborted', text: 'Stopped.' }), close: async () => {}, exited: new Promise(() => {}) }
      starting = { open: () => resolve(runner), fail: () => reject(new Error('no Odd on this computer')) }
    }),
  }
  const agent = addAgent({ tool: 'odd', chat, cwd: home })
  const until = async find => {
    for (let value; !(value = find()); ) await sleep(20)
    return find()
  }
  async function tell(text) {
    const { id } = await post({ from: 'user', chat, to: [agent], text })
    return { answer: () => until(() => history().find(({ replyTo }) => replyTo === id)) }
  }
  const started = () => until(() => starting)
  start()
  after(closeAll)

  let turn = await tell('one')
  await started()
  starting.fail()
  const { status, text } = await turn.answer()
  assert.deepEqual([status, text], ['error', 'no Odd on this computer'])

  starting = undefined
  turn = await tell('two')
  await started()
  stop(agent.id)
  starting.open()
  assert.deepEqual([(await turn.answer()).status, got.length], ['aborted', 0])

  // The turn waits for the answer to its question, so Stop gives one.
  turn = await tell('push it')
  await until(() => openAsks().length)
  stop(agent.id)
  assert.equal((await turn.answer()).text, 'not pushed')

  turn = await tell('three')
  await until(() => got.length > 1)
  archiveChat(chat)
  // The answer waits until it can be saved.
  chmodSync(join(home, 'messages'), 0o500)
  await sleep(700)
  chmodSync(join(home, 'messages'), 0o700)
  const { id, at } = await turn.answer()
  // What the others are told goes by its id, so that is as late as the moment of saving.
  assert.ok(at - Number(id.split('-')[0]) < 500, `${id} ${at}`)
})
