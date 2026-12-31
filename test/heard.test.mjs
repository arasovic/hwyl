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
// turn this compares what was said with what the agent has read so far. A command that asks can go on when its turn is over.
function play(seed) {
  let state = seed * 7919 + 1
  const random = count => {
    state = (state * 1664525 + 1013904223) % 4294967296
    return Math.floor((state / 4294967296) * count)
  }
  const chat = room.createChat({ cwd: home, title: 'Chat ' + seed })
  const known = new Map()
  const taken = new Map()
  const busy = new Map()
  const asked = new Map()
  function enter(tool, isHosted) {
    const { id } = room.addMember({ tool, session: 's' + seed, chat: chat.id, cwd: home, isHosted, beat: now * 2 })
    known.set(id, new Set())
    taken.set(id, new Set())
  }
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
    const twice = [...read].filter(text => taken.get(id).has(text))
    if (missing.length > left || twice.length) lost.push({ seed, count, id, missing, left, twice })
    for (const text of [...read, ...missing]) mine.add(text)
    busy.set(id, { entry, seen, read })
  }

  function end() {
    const [id, turn] = [...busy][random(busy.size)] ?? []
    if (!id) return
    busy.delete(id)
    const text = random(6) === 0 ? 'PASS' : word()
    const status = random(8) === 0 ? 'error' : 'answer'
    room.finishEntry(id, turn.entry, { status, text }, turn.seen)
    known.get(id).add(text)
    // A turn that failed may not have read its prompt, and what a session of the user gets was written before it read the last one.
    if (status === 'answer' && room.findMember(id).isHosted) for (const words of turn.read) taken.get(id).add(words)
    // The command that asked, "hwyl tell", takes the answer, or it has stopped waiting. After its turn nobody reads what it prints.
    const command = asked.get(turn.entry.id)
    if (!command || random(3) === 0) return
    const [asker] = turn.entry.reply.to
    if (busy.get(asker)?.entry === command.entry) for (const words of room.findMember(asker).isHosted ? [known, taken] : [known]) words.get(asker).add(text)
    room.markRead(asker, turn.entry.answer, command.turn)
  }

  async function say(from, to) {
    const text = word()
    const { id } = await room.post({ from, chat: chat.id, to, text })
    known.get(from)?.add(text)
    if (busy.has(from)) asked.set(id, { entry: busy.get(from).entry, turn: room.turnOf(from) })
  }

  return async () => {
    for (let step = 0; step < 70; step++) {
      now += random(2000)
      if (step === 30) enter('pi', false)
      const act = random(12)
      const all = members()
      if (act < 3) await say(room.USER, random(3) ? [all[random(all.length)]] : all)
      else if (act < 7) begin()
      else if (act < 10) end()
      else {
        const [asker] = busy.keys()
        const others = all.filter(({ id }) => id !== asker)
        if (asker) await say(asker, [others[random(others.length)]])
      }
    }
    return lost
  }
}

test('no agent misses what was said, or it is told that something is left out, and one that Hwyl runs hears no answer twice', async () => {
  for (const seed of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 68]) assert.deepEqual(await play(seed)(), [])
})

test('a session of the user is told the answer to what it asked from its own window, because nobody may have read it there', async () => {
  const chat = room.createChat({ cwd: home, title: 'Window' }).id
  const [pi, claude] = ['pi', 'claude'].map(tool => room.addMember({ tool, session: 'w', chat, cwd: home, beat: now * 2 }))
  const turn = room.turnOf(pi.id)
  await room.post({ from: pi.id, chat, to: [claude], text: 'Which port?' })
  const asked = room.nextFor(claude.id)
  room.finishEntry(claude.id, asked, { status: 'answer', text: 'It is 4748.' })
  room.markRead(pi.id, asked.answer, turn)
  for (const isNew of [true, false]) {
    await room.post({ from: room.USER, chat, to: [pi], text: 'Go on' })
    const entry = room.nextFor(pi.id)
    assert.equal(entry.prompt.includes('It is 4748.'), isNew)
    room.finishEntry(pi.id, entry, { status: 'answer', text: 'Done' })
  }
})
