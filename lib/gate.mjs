// What the hooks of chats that the user opened share: the question on Hwyl's page, what counts when Hwyl cannot ask, and the
// messages that a chat cannot send from its sandbox.
import { spawnSync } from 'node:child_process'
import { createHmac, randomUUID } from 'node:crypto'
import { existsSync, openSync, readdirSync, readFileSync } from 'node:fs'
import { request } from 'node:http'
import { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

// Up to Node 24.22 and 26.5, fetch() uses this where it exists. On macOS that ends the whole process, also the one of Hwyl, when
// the other side has already hung up. This file runs inside OpenCode too, which is no Node and keeps it.
if (!process.versions.bun) delete Socket.prototype.setTypeOfService

const CLI = fileURLToPath(new URL('../bin/hwyl', import.meta.url))
// How long a question waits for the user, when the app does not give up before that.
export const WAIT_SECONDS = 7 * 24 * 60 * 60
const LOOK_MS = 60_000
// On a busy computer Hwyl can need seconds to answer. Taken for closed, it would not be asked, and "hwyl close" would leave it open.
export const PROOF_MS = 10_000
// How long a browser may need to show the page after "hwyl open".
const BROWSER_MS = 10_000
const POLL_MS = 300

export const quoted = text => `'${text.replaceAll("'", "'\\''")}'`

// Homebrew deletes the folder of a version when it updates Node. This link leads to the version that it has now.
export function lastingNode(node) {
  const link = node.replace(/\/Cellar\/([^/]+)\/[^/]+\//, '/opt/$1/')
  return existsSync(link) ? link : node
}

// The command of a hook in the settings of an app. Without Node or Hwyl, as after an update, the gate cannot answer. Then
// Antigravity can let every call run, and Grok Build refuses every call of every chat. So here the shell answers: `lost` when
// a chat of this tool is in Hwyl, and else nothing. All of it is one command, because Grok Build puts the call behind it as a heredoc.
const GATE_OR_LOST = '"$0" "$1" "$2" "$3" && exit; ls "$2"/members/"$4"-* >/dev/null 2>&1 && printf %s "$5" || echo {}'
export const hookCommand = ({ node, gate, home, seconds, tool, lost }) =>
  `/bin/sh -c ${[GATE_OR_LOST, node, gate, home, String(seconds), tool, JSON.stringify(lost)].map(quoted).join(' ')}`
// The Node in such a command.
export const nodeOf = command => /^\/bin\/sh -c '[^']+' '((?:[^']|'\\'')+)'/.exec(command)?.[1].replaceAll("'\\''", "'")
export const lostIn = file => `Hwyl could not check this. Run: hwyl setup. If you no longer use Hwyl, take its hook out of ${file}`

// An answer or a message may name what was done. The shell takes a quoted heredoc as it is, so nothing in it runs.
const HWYL = /^hwyl (?:reply|tell)(?: +[\w@.-]+)* *<< *'(\w+)'$/

export function isHwylMessage(command) {
  const [first, ...rest] = command.trimEnd().split('\n')
  const end = HWYL.exec(first)?.[1]
  // The message must end the command: after its last line nothing else runs.
  return !!end && rest.indexOf(end) === rest.length - 1
}

// The sandbox of an app does not let a chat write to Hwyl's folder, and some do not even run Hwyl. So the hook, which runs
// outside it, does "hwyl reply" and "hwyl tell" itself, and the app gets this command instead, which only prints what Hwyl
// said. Nothing leaves the sandbox. For "tell" this waits for the answer, as the command does, but not until the app gives up
// on the hook. What Hwyl said is in a file that only the user can read, because others on the computer can read a command.
// The sandbox can read the system's folder for such files, which the system empties.
export function send(home, member, command, seconds) {
  const [first, ...lines] = command.trimEnd().split('\n')
  const words = first.slice(0, first.indexOf('<<')).trim().split(/ +/).slice(1)
  const at = words.lastIndexOf('--timeout') + 1
  if (at && words[at] > seconds) words[at] = String(seconds)
  const env = { ...process.env, HWYL_HOME: home, HWYL_ME: member.replace('-', ':') }
  // The app starts a hook in a folder of its own. In the one of the chat, "tell" offers the chats of that project first.
  const folder = read(join(home, 'members', member + '.json'))?.cwd ?? ''
  const cwd = existsSync(folder) ? folder : undefined
  const file = join(tmpdir(), `hwyl-${randomUUID()}.txt`)
  const said = openSync(file, 'wx', 0o600)
  const { status, error } = spawnSync(process.execPath, [CLI, ...words], { cwd, env, input: lines.slice(0, -1).join('\n'), stdio: ['pipe', said, said] })
  // It is an error for Node too when Hwyl says no before it has read all of a long message.
  if (error && status === null) throw error
  return `command cat ${quoted(file)}; (exit ${status ?? 1})`
}

// Another agent works outside the sandbox of the chat, and often without a question. The user sees that on the page. While no
// browser shows it, the app has to ask before a message to one goes. As with isRisky(), a script gets past this.
const TELL = /\bhwyl\b(?!\s+reply\b)(?:\\\n|[^|;&\n]){0,300}?\btell\b/i
export async function isSeen(home) {
  const page = await openPage(home)
  return !!page?.port && (await reach(page, 'GET', '/api/seen').then(({ ok }) => ok, () => false))
}
export async function isSeenSoon(home) {
  const end = Date.now() + BROWSER_MS
  while (!(await isSeen(home))) {
    if (Date.now() >= end || !(await openPage(home))) return false
    await sleep(POLL_MS)
  }
  return true
}
export const isUnseen = async (home, command) => TELL.test(isHwylMessage(command) ? command.split('\n', 1)[0] : command) && !(await isSeen(home))
export const UNSEEN = "No browser shows Hwyl's page, so you would not see what the other agent does. It may change files without asking you"
// For the agent, where nobody can be asked.
export const ASK_FIRST = "No browser shows Hwyl's page, or your sandbox keeps this command from seeing it. If you are in a sandbox, run it again outside first. If not, ask the user, because they would not see what the other agent does. After their yes, run hwyl open and then this command again, both outside any sandbox."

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

// What only a Hwyl with this key can say about a text. The port is in it, so that a program on an old port of Hwyl cannot
// pass the text on to the Hwyl that runs. page/news.js does the same in the browser.
export const proofOf = ({ port, key }, text) => createHmac('sha256', key).update(`${port} ${text}`).digest('base64')

// What answers on the port of Hwyl gets the key and says yes for the user, and once Hwyl is gone any program can have that
// port. So it first proves that it has the key. Resolves to nothing when no answer came in time: that may still be Hwyl.
export async function isHwyl(page) {
  const text = randomUUID()
  try {
    const answer = await fetch(`http://127.0.0.1:${page.port}/api/proof?of=${text}`, { signal: AbortSignal.timeout(PROOF_MS) })
    return (await answer.text()) === proofOf(page, text)
  } catch (error) {
    return error.name === 'TimeoutError' ? undefined : false
  }
}

// Where the Hwyl that runs is, nothing when Hwyl is closed, and 'lost' when it did not answer in time. The key of Hwyl 0.1.1
// and older proves nothing, because they sent it to whatever had their port.
export async function openPage(home) {
  const page = read(join(home, 'page.json'))
  const isOpen = !!page?.canProve && (await isHwyl(page))
  return isOpen ? page : isOpen === undefined ? 'lost' : undefined
}

// This sends the key, so first find out who answers there.
export const reach = ({ port, key }, method, path) => fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { authorization: key }, signal: AbortSignal.timeout(PROOF_MS) })

// Resolves to true or false as the user chose, and to false when they did not choose in time. To nothing when Hwyl is
// closed, and to 'lost' when it does not answer or went away while the question waited. `signal` takes the question back,
// which counts as no.
async function askPage(home, question, seconds, signal) {
  const end = Date.now() + seconds * 1000
  const page = await openPage(home)
  if (signal?.aborted) return false
  if (!page?.port) return page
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

// Puts the question of a hook on the page and says in one word what becomes of the call. 'yes' and 'no' are the user's.
// When Hwyl is closed, a command is 'app', so that the app asks, and another call is 'free' to go on by the rules of the app,
// but 'off' while the chat answers a message of Hwyl. When Hwyl is not closed for sure, or went away while the question waited,
// they are 'lost' and 'off'. A hook lets nothing run on any other word.
export async function verdictOn(home, member, question, seconds, signal) {
  const said = await askPage(home, { member, ...question }, seconds, signal)
  if (said === true) return 'yes'
  if (said === false) return 'no'
  if (question.command) return said ?? 'app'
  return said === 'lost' || isAnswering(home, member) ? 'off' : 'free'
}
