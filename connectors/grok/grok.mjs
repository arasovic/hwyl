// What Hwyl needs to know about the Grok Build app: the chats the user has in it, and how a message gets into one. A turn
// runs under the sign-in and the rules that the app gave the chat. Those may let a push run without a question, so no
// message goes out before Hwyl's hook (joined.mjs) is among the user's hooks.
import { randomUUID } from 'node:crypto'
import { accessSync, constants, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

import { hookCommand, lastingNode, lostIn, nodeOf } from '../../lib/gate.mjs'
import { holds } from '../../lib/inside.mjs'
import { home } from '../../lib/room.mjs'
import { call } from './daemon.mjs'

const GATE = fileURLToPath(new URL('./joined.mjs', import.meta.url))
// The gate of any copy of Hwyl ends like this.
const ANY_GATE = join('/connectors', 'grok', "joined.mjs'")
const LOST = lostIn('~/.cursor/hooks.json')
// What the shell answers at each step without the gate, see hookCommand(). A hook cannot make Grok ask about an MCP call. The
// first step is there for messages to Hwyl only, and the second one comes after it.
const STEPS = {
  preToolUse: {},
  beforeShellExecution: { permission: 'ask', user_message: LOST },
  beforeMCPExecution: { permission: 'deny', user_message: LOST, agent_message: `${LOST}. Tell the user, and do not look for another way.` },
}
// The app gives up on a hook after 15 minutes, whatever its entry says, and then a yes comes too late. So the gate gives up
// before that, with a no, which also takes the question off the page.
const LIMIT_SECONDS = 15 * 60
const WAIT_SECONDS = LIMIT_SECONDS - 60
// The app starts a hook with the shell of the user and can write the call behind it as a heredoc, which others read differently.
const SHELLS = ['sh', 'bash', 'zsh', 'dash', 'ksh']
// The open app reads the hooks again by itself after a change, but for two seconds it can still go by the old ones.
const SETTLE_MS = 5000

// The app is built on Cursor and keeps its data under that name. Its main process writes its id here while it runs.
const lock = () => join(homedir(), 'Library', 'Application Support', 'Cursor', 'code.lock')
// The user's own hooks, which Grok Build reads where Cursor does.
const hooksFile = () => join(homedir(), '.cursor', 'hooks.json')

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

function hooksText() {
  try {
    return readFileSync(hooksFile(), 'utf8')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

function readHooks() {
  const text = hooksText()
  if (text === undefined) return
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`${hooksFile()} is not valid JSON. Fix it and run this again`)
  }
}

// The app cuts comments out of the file before it reads it, and finds them inside commands too: after the "//" of an address,
// or from the "/*" of one path to the "*/" of another. That can take out Hwyl's hooks, or leave a file that it cannot read.
const withoutComments = text => text.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')

// With "failClosed" Grok refuses the call when the hook fails or runs out of time.
const entryOf = (step, node) => ({
  command: hookCommand({ node, gate: GATE, home, seconds: WAIT_SECONDS, tool: 'grok', lost: STEPS[step] }),
  // This step comes before every tool, the other two only where they are needed.
  ...(step === 'preToolUse' && { matcher: 'Shell' }),
  timeout: LIMIT_SECONDS,
  failClosed: true,
})

// Puts Hwyl's entries in place of those an earlier Hwyl left, or takes them out, and keeps all other hooks of the user.
function editHooks(node) {
  // Cursor reads this file too. One without a hook of Hwyl stays as it is, also with comments in it.
  if (!node && !hooksText()?.includes(basename(GATE))) return
  const found = readHooks()
  const hooks = { ...found?.hooks }
  for (const step of Object.keys(STEPS)) {
    const list = [...(hooks[step] ?? []).filter(({ command }) => !command?.includes(ANY_GATE)), ...(node ? [entryOf(step, node)] : [])]
    if (list.length) hooks[step] = list
    else delete hooks[step]
  }
  const config = { version: 1, ...found, hooks }
  if (!Object.keys(hooks).length && Object.keys(config).length === 2) return rmSync(hooksFile())
  mkdirSync(dirname(hooksFile()), { recursive: true })
  // So that the app finds no comment in it. For JSON "\/" is the same sign as "/".
  writeFileSync(hooksFile(), JSON.stringify(config, null, 2).replace(/(?<=[/*])\//g, '\\/') + '\n')
}

export const gate = {
  add() {
    const shell = basename(process.env.SHELL || userInfo().shell)
    if (SHELLS.includes(shell)) return editHooks(lastingNode(process.execPath))
    // There the hook would fail, and then the app refuses every command of every chat.
    editHooks()
    throw new Error(`Hwyl's hook does not work with your shell, ${shell}, so chats of the app get no messages. It needs one of: ${SHELLS.join(', ')}`)
  },
  remove: () => editHooks(),
}

// All hooks are what add() makes for this gate and this folder of Hwyl, with a node that still runs. Nothing may be added:
// another "matcher" would let the app leave them out.
function isGated() {
  const hooks = readHooks()?.hooks
  const isOurs = (step, hook) => {
    const node = nodeOf(hook.command)
    return !!node && isDeepStrictEqual(hook, entryOf(step, node)) && executable(node)
  }
  if (!Object.keys(STEPS).every(step => hooks?.[step]?.some(hook => isOurs(step, hook)))) return false
  const text = readFileSync(hooksFile(), 'utf8')
  return withoutComments(text) === text
}

// The app does not read the user's hooks for a chat that holds them in a further folder, or behind a link in any folder,
// because the agent could then change them.
function isLeftOut(folders) {
  const isLink = realpathSync(hooksFile()) !== join(realpathSync(homedir()), '.cursor', 'hooks.json')
  return folders.some((folder, i) => (i > 0 || isLink) && [homedir(), hooksFile()].some(path => holds(folder, path)))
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
  if (isLeftOut(chat.workspace.workspacePaths)) refuse('Grok would not ask you before a push, because the app leaves out your hooks when the chat has a second folder that holds them, or reaches them through a link')
  const left = statSync(hooksFile()).mtimeMs + SETTLE_MS - Date.now()
  if (left > 0) await sleep(Math.min(left, SETTLE_MS))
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
