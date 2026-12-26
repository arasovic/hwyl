import { randomBytes } from 'node:crypto'
import { delimiter } from 'node:path'
import { fileURLToPath } from 'node:url'

import { isRisky } from './risky.mjs'
import * as room from './room.mjs'
import { tools } from './tools.mjs'

const POLL_MS = 300
const REST_MS = 15 * 60_000
const bin = fileURLToPath(new URL('../bin', import.meta.url))

// The sessions Hwyl runs itself. A process starts with the first message and rests when nothing comes. The tool keeps
// the conversation, so the next message resumes it.
const live = new Map()
const asks = new Map()
const allowed = new Set()

export const addAgent = ({ chat, tool, model, effort, cwd }) => room.addMember({ tool, session: randomBytes(4).toString('hex'), chat, cwd, model, effort, isHosted: true })

export const activityOf = id => live.get(id)?.activity
export const openAsks = () => [...asks.values()].map(({ resolve, ...ask }) => ask)
export const isBusy = () => [...live.values()].some(state => state.isBusy)

export function answerAsk(id, choice) {
  const ask = asks.get(id)
  if (!ask) return
  asks.delete(id)
  room.record(ask.chat, ask.member, 'choice', { choice })
  if (choice === 'always' && ask.tool) allowed.add(`${ask.member} ${ask.tool}`)
  ask.resolve(choice === 'yes' || choice === 'always')
}

const refuseAsks = member => [...asks.values()].filter(ask => ask.member === member).forEach(ask => answerAsk(ask.id, 'no'))

function askUser(member, { command, tool, title, detail }) {
  if (command ? !isRisky(command) : allowed.has(`${member.id} ${tool}`)) return true
  return new Promise(resolve => {
    const id = randomBytes(6).toString('hex')
    room.record(member.chat, member.id, 'ask', { title, detail })
    asks.set(id, { id, member: member.id, chat: member.chat, at: Date.now(), tool: command ? undefined : tool, title, detail, resolve })
  })
}

async function launch(member, state) {
  const chat = room.chats().find(({ id }) => id === member.chat)
  const wishes = room.wishesFor(member.cwd)
  room.record(chat.id, member.id, 'start', { model: member.model, effort: member.effort, session: member.thread, ...(wishes && { instructions: wishes }) })
  const runner = await tools[member.tool].run({
    cwd: member.cwd,
    session: member.thread,
    title: `Hwyl: ${chat.title}`,
    model: member.model,
    effort: member.effort,
    instructions: room.instructionsWith(wishes),
    env: { HWYL_ME: `${member.tool}:${member.session}`, HWYL_HOME: room.home, PATH: bin + delimiter + process.env.PATH },
    ask: async question => askUser(member, question),
    onSession: thread => {
      room.changeMember(member.id, { thread })
      room.record(chat.id, member.id, 'session', { session: thread })
    },
    onActivity: text => (state.activity = text),
    onEvent: event => room.transcribe(member, { event }),
  })
  runner.exited.then(() => {
    room.record(chat.id, member.id, 'exit')
    if (state.runner === runner) state.runner = undefined
  })
  return runner
}

async function turn(member, entry, state) {
  if (entry.isStarted) return { status: 'error', text: 'Hwyl was closed while this ran. Send it again.' }
  const { prompt, seen } = room.promptFor(entry, member)
  state.seen = seen
  room.transcribe(member, { prompt })
  room.keepEntry(member.id, { ...entry, isStarted: true })
  // A tool takes its model when it starts, so another choice needs a new process. The conversation goes on in it.
  const choice = [member.model, member.effort].join(' ')
  if (state.runner && state.choice !== choice) {
    const { runner } = state
    state.runner = undefined
    await runner.close()
  }
  state.runner ??= await launch(member, state)
  state.choice = choice
  return state.isStopped ? { status: 'aborted', text: 'Stopped.' } : state.runner.send(prompt)
}

async function work(member, entry) {
  const state = live.get(member.id) ?? {}
  live.set(member.id, state)
  Object.assign(state, { isBusy: true, isStopped: false })
  room.record(member.chat, member.id, 'turn', { message: entry.id })
  const outcome = await turn(member, entry, state).catch(error => ({ status: 'error', text: error.message }))
  const result = state.isStopped && outcome.status !== 'answer' ? { status: 'aborted', text: 'Stopped.' } : outcome
  refuseAsks(member.id)
  room.finishEntry(member.id, entry, result, state.seen)
  room.record(member.chat, member.id, 'end', { message: entry.id, status: result.status, ...(result.status !== 'answer' && { text: outcome.text }) })
  Object.assign(state, { isBusy: false, activity: undefined, restAt: Date.now() + REST_MS })
}

export function stop(id) {
  const state = live.get(id)
  if (!state?.isBusy || state.isStopped) return
  state.isStopped = true
  state.runner?.interrupt()
  refuseAsks(id)
}

async function rest(id) {
  const { runner } = live.get(id)
  live.delete(id)
  await runner?.close()
}

// What is still in an inbox waits there for the next start.
export function closeAll() {
  clearInterval(timer)
  return Promise.all([...live.keys()].map(id => (stop(id), rest(id))))
}

function tick() {
  const open = new Set(room.chats().map(({ id }) => id))
  const hosted = new Map(room.members().filter(member => member.isHosted && open.has(member.chat)).map(member => [member.id, member]))
  for (const member of hosted.values()) {
    const entry = !live.get(member.id)?.isBusy && room.nextFor(member.id)
    if (entry) work(member, entry)
  }
  for (const [id, state] of live) {
    if (state.isBusy) hosted.has(id) || stop(id)
    else if (!hosted.has(id) || Date.now() > state.restAt) rest(id)
  }
}

let timer
export const start = () => (timer = setInterval(tick, POLL_MS))
