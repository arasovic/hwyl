import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const home = mkdtempSync(join(tmpdir(), 'hwyl-heard-'))
after(() => rmSync(home, { recursive: true, force: true }))
process.env.HWYL_HOME = home
let now = 1_800_000_000_000
Date.now = () => now
const room = await import('../lib/room.mjs')

// Random chats: the user writes, agents work side by side, ask each other, fail, are stopped, and one comes in late. Before each
// turn this compares what was said with what the agent has read so far.
function play(seed) {
  let state = seed * 7919 + 1
  const random = count => {
    state = (state * 1664525 + 1013904223) % 4294967296
    return Math.floor((state / 4294967296) * count)
  }
  const chat = room.createChat({ cwd: home, title: 'Chat ' + seed })
  const known = new Map()
  const busy = new Map()
  const enter = (tool, isHosted) => known.set(room.addMember({ tool, session: 's' + seed, chat: chat.id, cwd: home, isHosted, beat: now * 2 }).id, new Set())
  enter('claude', true)
  enter('codex', true)
  let count = 0
  const word = () => 'word' + ++count + 'x'
  const wordsIn = text => text.match(/word\d+x/g) ?? []
  const members = () => room.members(chat.id)
  const said = () => room.history().filter(message => message.chats.includes(chat.id))
  const lost = []

  function begin() {
    const free = [...known.keys()].filter(id => !busy.has(id))
    const id = free[random(free.length)]
    const entry = id && room.nextFor(id)
    if (!entry) return
    const member = room.findMember(id)
    // What a connector runs has its prompt from when it was written.
    const { prompt, seen } = member.isHosted ? room.promptFor(entry, member) : entry
    // Stopped before the agent read it. A session of the user reads each prompt that its connector takes.
    if (member.isHosted && random(8) === 0) return room.finishEntry(id, entry, { status: 'aborted', text: 'Stopped.' }, seen)
    const mine = known.get(id)
    const answered = new Set(said().filter(({ from, replyTo }) => from === id && replyTo).map(({ replyTo }) => replyTo))
    const isOnItsOwn = message => message.to.includes(id) && !message.replyTo && !answered.has(message.id)
    const read = new Set(wordsIn(prompt))
    const missing = said().filter(message => message.id <= (seen ?? entry.id) && message.from !== id && !isOnItsOwn(message)).flatMap(({ text }) => wordsIn(text)).filter(text => !mine.has(text) && !read.has(text))
    const left = Number(/\((\d+) earlier left out/.exec(prompt)?.[1] ?? 0)
    if (missing.length > left) lost.push([seed, count, id, missing, left])
    for (const text of [...read, ...missing]) mine.add(text)
    busy.set(id, { entry, seen })
  }

  function end() {
    const [id, turn] = [...busy][random(busy.size)] ?? []
    if (!id) return
    busy.delete(id)
    const text = random(6) === 0 ? 'PASS' : word()
    room.finishEntry(id, turn.entry, { status: random(8) === 0 ? 'error' : 'answer', text }, turn.seen)
    known.get(id).add(text)
    known.get(turn.entry.reply.to[0])?.add(text)
  }

  async function say(from, to) {
    const text = word()
    await room.post({ from, chat: chat.id, to, text })
    known.get(from)?.add(text)
  }

  return async () => {
    for (let step = 0; step < 70; step++) {
      now += random(2000)
      if (step === 30) enter('pi', false)
      const act = random(10)
      const all = members()
      if (act < 3) await say(room.USER, random(3) ? [all[random(all.length)]] : all)
      else if (act < 6) begin()
      else if (act < 9) end()
      else {
        const [asker] = busy.keys()
        const others = all.filter(({ id }) => id !== asker)
        if (asker) await say(asker, [others[random(others.length)]])
      }
    }
    return lost
  }
}

test('no agent misses what was said, or it is told that something is left out', async () => {
  for (let seed = 1; seed <= 10; seed++) assert.deepEqual(await play(seed)(), [])
})
