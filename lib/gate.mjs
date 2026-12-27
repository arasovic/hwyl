// What the hooks of chats that the user opened share: the question on Hwyl's page, and what counts when Hwyl cannot ask.
import { readdirSync, readFileSync } from 'node:fs'
import { request } from 'node:http'
import { join } from 'node:path'

// How long a question waits for the user.
export const WAIT_SECONDS = 7 * 24 * 60 * 60
// The app's own limit on the hook is longer, so that the gate is the one that gives up, with a no. Antigravity lets a call
// run after a hook that did not answer.
export const HOOK_SECONDS = WAIT_SECONDS + 60 * 60
const LOOK_MS = 60_000

// An answer or a message may name what was done. The shell takes a quoted heredoc as it is, so nothing in it runs.
const HWYL = /^hwyl (?:reply|tell)(?: +[\w@.-]+)* *<< *'(\w+)'$/

export function isHwylMessage(command) {
  const [first, ...rest] = command.trimEnd().split('\n')
  const end = HWYL.exec(first)?.[1]
  // The message must end the command: after its last line nothing else runs.
  return !!end && rest.indexOf(end) === rest.length - 1
}

function read(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {}
}

// Whether the last message from Hwyl to this member still waits for its answer.
export function isAnswering(home, member) {
  let names = []
  try {
    names = readdirSync(join(home, 'messages')).filter(name => name.endsWith('.json')).sort()
  } catch {}
  const messages = names.map(name => read(join(home, 'messages', name))).filter(Boolean)
  const since = read(join(home, 'seats', member + '.json'))?.since ?? 0
  const last = messages.findLast(({ to, replyTo, at }) => !replyTo && at >= since && to?.includes(member))
  return !!last && !messages.some(({ from, replyTo }) => from === member && replyTo === last.id)
}

// Resolves to true or false as the user chose, and to false when they did not choose in time. To nothing when Hwyl cannot
// ask, and to 'lost' when it went away while the question waited. `signal` takes the question back, which counts as no.
export function askPage(home, question, seconds, signal) {
  const page = read(join(home, 'page.json'))
  if (!page) return Promise.resolve(undefined)
  const end = Date.now() + seconds * 1000
  return new Promise(resolve => {
    let timer
    let isThere = false
    const done = said => {
      clearTimeout(timer)
      call.destroy()
      resolve(said)
    }
    const lost = () => done(isThere ? 'lost' : undefined)
    // Not fetch: it gives up after five minutes.
    const call = request({ host: '127.0.0.1', port: page.port, method: 'POST', path: '/api/hook', agent: false, headers: { authorization: page.key } }, response => {
      let text = ''
      response.setEncoding('utf8').on('data', chunk => (text += chunk))
      response.on('error', lost)
      response.on('end', () => {
        try {
          done(response.statusCode === 200 ? JSON.parse(text).yes === true : undefined)
        } catch {
          lost()
        }
      })
    })
    call.on('socket', socket => socket.once('connect', () => (isThere = true)))
    call.on('error', lost)
    call.end(JSON.stringify(question))
    signal?.addEventListener('abort', () => done(false), { once: true })
    // The wall clock counts the hours the computer slept, one long timer does not.
    const watch = () => {
      const left = end - Date.now()
      if (left <= 0) return done(false)
      timer = setTimeout(watch, Math.min(left, LOOK_MS))
    }
    watch()
  })
}
