// What Hwyl needs to know about the Grok Build app: the chats the user has in it, and how a message gets into one. A turn
// runs under the sign-in and the rules that the app gave the chat. Those may let a push run without a question, so no
// message goes out before Hwyl's hook (gate.mjs) is among the user's hooks.
import { randomUUID } from 'node:crypto'
import { accessSync, constants, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { HOOK_SECONDS, WAIT_SECONDS } from '../../lib/gate.mjs'
import { home } from '../../lib/room.mjs'
import { call } from './daemon.mjs'

const GATE = fileURLToPath(new URL('./gate.mjs', import.meta.url))
// The gate of any copy of Hwyl ends like this.
const ANY_GATE = join('/connectors', 'grok', "gate.mjs'")
const STEPS = ['beforeShellExecution', 'beforeMCPExecution']

// The app is built on Cursor and keeps its data under that name. Its main process writes its id here while it runs.
const lock = () => join(homedir(), 'Library', 'Application Support', 'Cursor', 'code.lock')
// The user's own hooks, which Grok Build reads where Cursor does.
const hooksFile = () => join(homedir(), '.cursor', 'hooks.json')
const quoted = text => `'${text.replaceAll("'", "'\\''")}'`

const executable = path => {
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

// GROK_CLI_PATH is the CLI, which run.mjs starts. This names the program of the app.
export async function isAppInstalled() {
  const chosen = process.env.GROK_BUILD_PATH
  if (chosen) return executable(chosen)
  return ['/Applications', join(homedir(), 'Applications')].some(folder => executable(join(folder, 'Grok Build.app', 'Contents', 'Resources', 'app', 'bin', 'grok-build')))
}

function readHooks() {
  let text
  try {
    text = readFileSync(hooksFile(), 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`${hooksFile()} is not valid JSON. Fix it and run this again`)
  }
}

// Puts Hwyl's entries in place of those an earlier Hwyl left, and keeps all other hooks of the user.
function editHooks(entries) {
  const found = readHooks()
  if (!found && !entries.length) return
  const hooks = { ...found?.hooks }
  for (const step of STEPS) {
    const list = [...(hooks[step] ?? []).filter(({ command }) => !command?.includes(ANY_GATE)), ...entries]
    if (list.length) hooks[step] = list
    else delete hooks[step]
  }
  const config = { version: 1, ...found, hooks }
  if (!Object.keys(hooks).length && Object.keys(config).length === 2) return rmSync(hooksFile())
  mkdirSync(dirname(hooksFile()), { recursive: true })
  writeFileSync(hooksFile(), JSON.stringify(config, null, 2) + '\n')
}

// Grok runs this in a shell. With "failClosed" it refuses the call when the hook fails or runs out of time. Without the
// test in front, a Hwyl or a node that was removed would then refuse every command of every chat.
function commandOf(node) {
  const [run, script, folder] = [node, GATE, home].map(quoted)
  return `if [ -x ${run} ] && [ -f ${script} ]; then ${run} ${script} ${folder} ${WAIT_SECONDS}; else echo '{}'; fi`
}

export const gate = {
  add: () => editHooks([{ command: commandOf(process.execPath), timeout: HOOK_SECONDS, failClosed: true }]),
  remove: () => editHooks([]),
}

// Both hooks are what add() makes for this gate and this folder of Hwyl, with a node that is still there.
function isGated() {
  const hooks = readHooks()?.hooks
  const isOurs = ({ command, timeout, failClosed }) => {
    const node = /^if \[ -x '([^']+)'/.exec(command)?.[1]
    return !!node && command === commandOf(node) && timeout === HOOK_SECONDS && failClosed === true && existsSync(node)
  }
  return STEPS.every(step => hooks?.[step]?.some(isOurs))
}

// The host can outlive the app, and then nobody sees what a chat does or asks.
function isOpen() {
  try {
    const pid = Number(readFileSync(lock(), 'utf8'))
    return pid > 0 && process.kill(pid, 0)
  } catch {
    return false
  }
}

// Side chats, helpers and chats that run in the cloud are not for joining, and one without a folder cannot sit in a chat.
const isJoinable = chat => !chat.cloud && !chat.parent && !chat.sideChat && !!chat.workspace?.workspacePaths?.length
const list = async filter => ((await call('ListSessions', { ...filter, allWorkspaces: true })).sessions ?? []).filter(isJoinable)

export async function push(session, text) {
  const refuse = why => {
    throw new Error('Grok did not take the message: ' + why)
  }
  const said = error => refuse(error.message)
  if (!(await isAppInstalled())) refuse('the Grok Build app is not on this computer')
  if (!isOpen()) refuse('the app is not open')
  if (!isGated()) refuse('Grok would not ask you before a push. Run: hwyl setup')
  const [chat] = await list({ sessionId: session }).catch(said)
  if (!chat) refuse('it no longer has this chat')
  await call('SendAction', {
    sessionId: session,
    action: { userMessageAction: { userMessage: { text, messageId: randomUUID() } } },
    // Behind a turn that is running, as what the user types meanwhile.
    delivery: 'AGENT_HOST_SEND_DELIVERY_QUEUE',
    // The chat keeps the model it has.
    requestedModel: chat.requestedModel,
  }).catch(said)
}

const oneLine = text => String(text ?? '').replace(/[\s\p{Cc}]+/gu, ' ').trim().slice(0, 80)

// The user's recent chats, newest first, while the app is open to take a message.
export async function sessions() {
  if (!(await isAppInstalled()) || !isOpen()) return []
  const chats = await list({ limit: 50 }).catch(() => [])
  return chats.map(({ sessionId, title, workspace, updatedAt }) => ({ session: sessionId, title: oneLine(title) || 'untitled', cwd: workspace.workspacePaths[0], at: Date.parse(updatedAt) }))
}
