// What Hwyl needs to know about the Antigravity app: where its engine is, the chats the user has open in it, and the hook
// (joined.mjs) that asks the user about what such a chat does.
import { randomUUID } from 'node:crypto'
import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

import { hookCommand, lastingNode, lostIn, nodeOf, WAIT_SECONDS } from '../../lib/gate.mjs'
import { home } from '../../lib/room.mjs'
import { TYPED } from './typed.mjs'

const LIMIT_MS = 30_000
const SERVICE = '/exa.language_server_pb.LanguageServerService/'
export const IDLE = 'CASCADE_RUN_STATUS_IDLE'
const GATE = fileURLToPath(new URL('./joined.mjs', import.meta.url))
// The gate of any copy of Hwyl ends like this.
const ANY_GATE = join('/connectors', 'antigravity', "joined.mjs'")
const HOOK = 'hwyl-gate'
// The tools that run a command or call a tool of a server. No other one waits for the hook.
const GATED = [...Object.keys(TYPED), 'call_mcp_tool', 'mcp_.*'].join('|')

export const appData = () => join(homedir(), '.gemini', 'antigravity')
// The user's own hooks, which the app reads for every chat.
const hooksFile = () => join(homedir(), '.gemini', 'config', 'hooks.json')
export const conversationFile = (data, session) => join(data, 'conversations', session + '.db')

const executable = path => {
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

// The engine comes with the app, and there is no command for it on the PATH.
export function cliPath() {
  const chosen = process.env.ANTIGRAVITY_CLI_PATH
  if (chosen) return executable(chosen) ? chosen : undefined
  return ['/Applications', join(homedir(), 'Applications')].map(folder => join(folder, 'Antigravity.app', 'Contents', 'Resources', 'bin', 'language_server')).find(executable)
}

export const post = ({ port, token }, method, type, body, signal) =>
  fetch(`http://127.0.0.1:${port}${SERVICE}${method}`, { method: 'POST', headers: { 'content-type': type, 'x-codeium-csrf-token': token }, body, signal })

// One call to an engine, over its local server.
export async function call(engine, method, body = {}) {
  let response
  try {
    response = await post(engine, method, 'application/json', JSON.stringify(body), AbortSignal.timeout(LIMIT_MS))
  } catch (error) {
    throw new Error(`Antigravity did not answer: ${error.cause?.message ?? error.message}`)
  }
  const reply = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(reply.message || `Antigravity did not do ${method}: ${response.status}`)
  return reply
}

// The open app writes down where its server listens. The token goes into no argument, log or error. A token that cannot be
// a header is not tried, because the error of fetch would quote it.
function openApp() {
  const folder = join(appData(), 'daemon')
  let names
  try {
    names = readdirSync(folder)
  } catch {
    return
  }
  for (const name of names.filter(name => /^hub_\d+\.json$/.test(name))) {
    try {
      const { pid, httpPort, csrfToken } = JSON.parse(readFileSync(join(folder, name), 'utf8'))
      process.kill(pid, 0)
      if (/^[!-~]+$/.test(csrfToken)) return { port: httpPort, token: csrfToken }
    } catch {}
  }
}

// Puts Hwyl's hook in place of the one an earlier Hwyl left, or takes it out, and keeps all other hooks of the user.
function editHooks(entry) {
  let text
  try {
    text = readFileSync(hooksFile(), 'utf8')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  let hooks
  try {
    hooks = JSON.parse(text ?? '{}')
  } catch {
    throw new Error(`${hooksFile()} is not valid JSON. Fix it and run this again`)
  }
  const ours = Object.keys(hooks).filter(name => name.startsWith(HOOK) && JSON.stringify(hooks[name]).includes(ANY_GATE))
  if (!entry && !ours.length) return
  for (const name of ours) delete hooks[name]
  // A project can have hooks too, and switches off each hook of the user that it can name. So nobody knows this name.
  if (entry) hooks[`${HOOK}-${randomUUID()}`] = entry
  if (!Object.keys(hooks).length) return rmSync(hooksFile())
  mkdirSync(dirname(hooksFile()), { recursive: true })
  writeFileSync(hooksFile(), JSON.stringify(hooks, null, 2) + '\n')
}

const LOST = { decision: 'force_ask', reason: lostIn('~/.gemini/config/hooks.json') }
// The gate gives up an hour before the app does, with a no. The app can let a call run after a hook that did not answer.
const entryOf = node => {
  const command = hookCommand({ node, gate: GATE, home, seconds: WAIT_SECONDS, tool: 'antigravity', lost: LOST })
  return { PreToolUse: [{ matcher: GATED, hooks: [{ type: 'command', command, timeout: WAIT_SECONDS + 60 * 60 }] }] }
}

export const gate = { add: () => editHooks(entryOf(lastingNode(process.execPath))), remove: () => editHooks() }

// The name of the hook that add() makes for this gate and this folder of Hwyl, with a node that is still there.
function ownHook() {
  try {
    return Object.entries(JSON.parse(readFileSync(hooksFile(), 'utf8'))).find(([, entry]) => {
      const node = nodeOf(entry?.PreToolUse?.[0]?.hooks?.[0]?.command)
      return !!node && isDeepStrictEqual(entry, entryOf(node)) && existsSync(node)
    })?.[0]
  } catch {}
}

// The app reads its hooks when a turn starts, and a message joins the turn that is running. When that began before the hooks
// changed, it can be without Hwyl's.
async function isUngated(app, session) {
  const { status, trajectory } = await call(app, 'GetCascadeTrajectory', { cascadeId: session })
  if (status === IDLE) return false
  const steps = trajectory?.steps ?? []
  const turn = steps.at(-1)?.metadata?.executionId
  const first = steps.find(({ metadata }) => metadata?.executionId === turn)
  return !(Date.parse(first?.metadata?.createdAt) > statSync(hooksFile()).mtimeMs)
}

export async function push(session, text) {
  const refuse = why => {
    throw new Error('Antigravity did not take the message: ' + why)
  }
  const said = error => refuse(error.message)
  const app = openApp()
  if (!app) refuse('the app is not open')
  const hook = ownHook()
  if (!hook) refuse('Antigravity would not ask you before a push. Run: hwyl setup')
  // The app says it sent a message also to a chat that it does not have.
  if (!existsSync(conversationFile(appData(), session))) refuse('it no longer has this chat')
  // With one mistake in the file, also in a hook that is not Hwyl's, the app uses none of them.
  const { states = [] } = await call(app, 'GetCustomizationStates').catch(said)
  if (!states.some(({ name, status }) => name === hook && status === 'STATUS_ENABLED')) refuse(`Antigravity would not ask you before a push, because it does not use the hook in ${hooksFile()}. Look for a mistake in that file`)
  if (await isUngated(app, session).catch(said)) refuse('it is busy with a turn from before its hooks changed, and may not ask you before a push. Send this again when that turn is done')
  await call(app, 'SendAgentMessage', { content: text, recipient: session }).catch(said)
}

const oneLine = text => String(text ?? '').replace(/[\s\p{Cc}]+/gu, ' ').trim().slice(0, 80)

// The first folder of a chat. One without a folder cannot sit in a chat of Hwyl.
function folderOf(uris) {
  try {
    return fileURLToPath(JSON.parse(uris)[0])
  } catch {}
}

// The user's recent chats, newest first, while the app is open to take a message.
export async function sessions() {
  if (!cliPath() || !openApp()) return []
  let rows
  try {
    const { DatabaseSync } = await import('node:sqlite')
    const database = new DatabaseSync(join(appData(), 'conversation_summaries.db'), { readOnly: true })
    try {
      rows = database.prepare("select conversation_id as session, title, preview, workspace_uris as uris, last_modified_time as time from conversation_summaries where parent_conversation_id = '' and not killed order by last_modified_time desc limit 50").all()
    } finally {
      database.close()
    }
  } catch {
    return []
  }
  return rows.flatMap(({ session, title, preview, uris, time }) => {
    const cwd = folderOf(uris)
    return cwd ? [{ session, title: oneLine(title || preview) || 'untitled', cwd, at: Date.parse(time) }] : []
  })
}
