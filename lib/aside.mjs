import * as room from './room.mjs'
import { tools } from './tools.mjs'

const REST_MS = 15 * 60_000

// Side chats. The user asks something on the side, and the agents of the chat go on without noticing. A copy of one of them
// answers, or a new session of another tool. One for each chat, kept nowhere but here: it ends when the user closes it or Hwyl.
const asides = new Map()

export const isBusy = () => [...asides.values()].some(({ isBusy }) => isBusy)

export function asideOf(chat) {
  const aside = asides.get(chat)
  return aside && { who: aside.who, model: aside.model, effort: aside.effort, isBusy: aside.isBusy, activity: aside.activity, messages: aside.messages }
}

// What a copy is made from. An agent that has not answered yet has nothing to copy.
const sessionOf = member => (member?.isHosted ? member.thread : member?.session)

async function launch(aside, chat, member, tool) {
  const wishes = room.wishesFor(chat.cwd)
  const runner = await tools[tool].run({
    isAside: true,
    cwd: member?.cwd ?? chat.cwd,
    session: sessionOf(member),
    model: aside.model,
    effort: aside.effort,
    // The same as the agent it is copied from has, or else the tool reads the whole conversation again at full price.
    instructions: !member ? wishes : member.isHosted ? room.instructionsWith(wishes) : undefined,
    // git runs programs that the settings of a repository name. So it takes no bare one, which can hide in a folder of the project,
    // and runs no monitor and nothing from a folder of hooks.
    env: { GIT_CONFIG_PARAMETERS: "'safe.bareRepository=explicit' 'core.fsmonitor=false' 'core.hooksPath=/dev/null'" },
    ask: async () => false,
    onActivity: text => (aside.activity = text),
  })
  runner.exited.then(() => {
    if (aside.runner === runner) aside.runner = undefined
  })
  return runner
}

async function turn(aside, chat, member, tool, text) {
  // A copy cannot change its model, and it keeps nothing. So another choice starts a new copy, which is told what was said.
  const choice = JSON.stringify([aside.who, aside.model, aside.effort])
  if (aside.runner && aside.choice !== choice) await endRunner(aside)
  const isNew = !aside.runner
  aside.runner ??= await launch(aside, chat, member, tool)
  aside.choice = choice
  if (asides.get(chat.id) !== aside) return endRunner(aside)
  if (aside.isStopped) return { status: 'aborted', text: 'Stopped.' }
  return aside.runner.send(isNew ? room.composeAside({ chat, member, text, said: aside.messages.slice(0, -1) }) : room.askAside(text))
}

async function endRunner(aside) {
  const { runner } = aside
  aside.runner = undefined
  await runner?.close()
}

export function ask({ chat, tool, member: known, model, effort, text }) {
  const member = sessionOf(known) && known
  const aside = asides.get(chat.id) ?? { messages: [] }
  asides.set(chat.id, aside)
  clearTimeout(aside.timer)
  const who = known?.id ?? tool
  Object.assign(aside, { who, model: model ?? known?.model, effort: effort ?? known?.effort, isBusy: true, isStopped: false })
  const say = message => aside.messages.push({ id: String(aside.messages.length), at: Date.now(), ...message })
  say({ from: room.USER, to: [who], text })
  turn(aside, chat, member, tool, text)
    .catch(error => ({ status: 'error', text: error.message }))
    .then(outcome => {
      if (asides.get(chat.id) !== aside) return
      Object.assign(aside, { isBusy: false, activity: undefined })
      say({ from: who, name: room.label(tool), handle: known?.handle ?? tool, to: [room.USER], ...(aside.isStopped && outcome.status !== 'answer' ? { status: 'aborted', text: 'Stopped.' } : outcome) })
      aside.timer = setTimeout(() => endRunner(aside), REST_MS).unref()
    })
}

// The chats with an answer on the side, and since when.
export const answers = () => [...asides].flatMap(([chat, { isBusy, messages }]) => (isBusy ? [] : [{ chat, at: messages.at(-1).at }]))

export const isAnswering = chat => !!asides.get(chat)?.isBusy

export function stop(chat) {
  const aside = asides.get(chat)
  if (!aside?.isBusy) return
  aside.isStopped = true
  aside.runner?.interrupt()
}

export async function close(chat) {
  const aside = asides.get(chat)
  asides.delete(chat)
  if (!aside) return
  clearTimeout(aside.timer)
  await endRunner(aside)
}

export const closeAll = () => Promise.allSettled([...asides.keys()].map(close))
