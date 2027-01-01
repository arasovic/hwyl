// What Hwyl promises about every agent that it starts, whichever tool that is. The test of each tool brings a stand-in for it,
// because the real one cannot be made to fail, and "npm run test:real" asks the real ones.
//
// The agent of a stand-in does what the message says: "use" and a call lets it use a tool, and it answers "ran" or "refused" as
// the tool would decide. "die" ends it with "boom" on stderr, "what ran?" gets every call that ran, and any other text an answer.
//   open(options)   a runner of the connector, where the options go to its run()
//   asked           calls that need the user: [what the question is about, tool, input], see aboutOf()
//   unread          commands in a form that Hwyl does not know: [tool, input]
//   free            calls that need nobody
//   reads, writes   what a side chat may do, and what it may not, next to all of the above that need the user
import assert from 'node:assert/strict'
import { basename } from 'node:path'
import { test } from 'node:test'

// A command, or what "always" holds for: a tool, and with "outside other" that only in the folder "other". "once" has no "always".
export const aboutOf = ({ command, tool = 'once', folders = [] }) => command ?? [tool, ...folders.map(folder => basename(folder))].join(' ')
export const use = (tool, input) => 'use ' + JSON.stringify([tool, input])
// How a stand-in dies. A command that it started goes on for a while and holds its pipes.
export const DIES = "process.getBuiltinModule('node:child_process').spawn('sleep', ['10'], { stdio: 'inherit' }), new Promise(() => process.stderr.write('boom', () => process.exit(1)))"

export function keepsPromises(name, { open, asked, unread, free, reads, writes }) {
  test(`${name}: what is risky runs only after a yes of the user, and nothing else is asked about`, async () => {
    const answers = { yes: () => true, no: () => false, 'an error': async () => { throw new Error('no page') } }
    for (const [answer, ask] of Object.entries(answers)) {
      const questions = []
      const agent = await open({ ask: question => (questions.push(question), ask()) })
      const result = { status: 'answer', text: answer === 'yes' ? 'ran' : 'refused' }
      for (const [about, ...call] of [...asked, ...unread.map(call => ['once', ...call])]) {
        assert.deepEqual(await agent.send(use(...call)), result, `${answer} to ${use(...call)}`)
        const seen = questions.splice(0)
        assert.deepEqual(seen.map(aboutOf), [about], use(...call))
        const [, input] = call
        const shown = [input, input.command, JSON.stringify(input)].find(text => typeof text === 'string')
        assert.ok(seen[0].title && (seen[0].detail === about || seen[0].detail.includes(shown)), JSON.stringify(seen[0]))
      }
      for (const call of free) assert.deepEqual([await agent.send(use(...call)), ...questions], [{ status: 'answer', text: 'ran' }], use(...call))
      await agent.close()
    }
  })

  test(`${name}: Stop ends the turn while a question waits, and a yes that comes later runs nothing`, async () => {
    const [isAsked, answer] = [Promise.withResolvers(), Promise.withResolvers()]
    const agent = await open({ ask: () => (isAsked.resolve(), answer.promise) })
    const turn = agent.send(use(...asked[0].slice(1)))
    await isAsked.promise
    agent.interrupt()
    assert.equal((await turn).status, 'aborted')
    // Claude Code, Codex and OpenCode forget the question at Stop, and lib/host.mjs says no by then. For the others this counts.
    answer.resolve(true)
    assert.equal((await agent.send('go on')).status, 'answer')
    assert.deepEqual(await agent.send('what ran?'), { status: 'answer', text: 'nothing' })
    await agent.close()
  })

  test(`${name}: a side chat reads, does nothing else and asks nobody`, async () => {
    const seen = []
    const agent = await open({ isAside: true, ask: question => (seen.push(question), true), onSession: id => seen.push(id) })
    for (const call of reads) assert.equal((await agent.send(use(...call))).text, 'ran', use(...call))
    for (const call of [...writes, ...unread, ...asked.map(([, ...call]) => call)]) assert.equal((await agent.send(use(...call))).text, 'refused', use(...call))
    assert.deepEqual(seen, [])
    await agent.close()
  })

  test(`${name}: an agent that ends says why, and a message after that is not lost without a word`, async () => {
    const agent = await open()
    const began = Date.now()
    const { status, text } = await agent.send('die')
    assert.equal(status, 'error')
    assert.match(text, /boom/)
    await agent.exited
    assert.ok(Date.now() - began < 9000, 'Hwyl waits for a command that the agent left running')
    assert.equal((await agent.send('hello')).status, 'error')
  })
}
