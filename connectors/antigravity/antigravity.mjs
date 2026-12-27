// What Hwyl needs to know about the Antigravity app: where its engine is, the chats the user has open in it, and the hook
// (joined.mjs) that asks the user about what such a chat does.
import { execFile } from 'node:child_process'
import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { HOOK_SECONDS, WAIT_SECONDS } from '../../lib/gate.mjs'
import { home } from '../../lib/room.mjs'

const LIMIT_MS = 30_000
const GATE = fileURLToPath(new URL('./joined.mjs', import.meta.url))
// The gate of any copy of Hwyl ends like this.
const ANY_GATE = join('/connectors', 'antigravity', "joined.mjs'")
const HOOK = 'hwyl-gate'
// The tools that run a command or call a tool of a server. No other one waits for the hook.
const GATED = 'run_command|run_workflow|manage_task|call_mcp_tool|mcp_.*'

export const appData = () => join(homedir(), '.gemini', 'antigravity')
// The user's own hooks, which the app reads for every chat.
const hooksFile = () => join(homedir(), '.gemini', 'config', 'hooks.json')
const quoted = text => `'${text.replaceAll("'", "'\\''")}'`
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

// The open app writes down where its server listens. The token stays in memory and goes where the app's own "agentapi" reads it.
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
      return { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:' + httpPort, ANTIGRAVITY_CSRF_TOKEN: csrfToken }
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
  const isOurs = !!JSON.stringify(hooks[HOOK])?.includes(ANY_GATE)
  if (!entry && !isOurs) return
  if (hooks[HOOK] && !isOurs) throw new Error(`${hooksFile()} has a hook "${HOOK}" that is not from Hwyl. Rename it and run this again`)
  delete hooks[HOOK]
  if (entry) hooks[HOOK] = entry
  if (!Object.keys(hooks).length) return rmSync(hooksFile())
  mkdirSync(dirname(hooksFile()), { recursive: true })
  writeFileSync(hooksFile(), JSON.stringify(hooks, null, 2) + '\n')
}

export const gate = {
  add() {
    const command = [process.execPath, GATE, home].map(quoted).join(' ') + ' ' + WAIT_SECONDS
    editHooks({ PreToolUse: [{ matcher: GATED, hooks: [{ type: 'command', command, timeout: HOOK_SECONDS }] }] })
  },
  remove: () => editHooks(),
}

export async function push(session, text) {
  const refuse = why => {
    throw new Error('Antigravity did not take the message: ' + why)
  }
  const app = openApp()
  const command = cliPath()
  if (!app || !command) refuse('the app is not open')
  // The app says it sent a message also to a chat that it does not have.
  if (!existsSync(conversationFile(appData(), session))) refuse('it no longer has this chat')
  let said
  try {
    said = (await promisify(execFile)(command, ['agentapi', 'send-message', session, text], { env: { ...process.env, ...app }, timeout: LIMIT_MS })).stdout
  } catch (error) {
    // The error of execFile quotes the whole message, so only what the command itself said is passed on.
    said = error.stdout || JSON.stringify({ error: String(error.stderr || error.code).trim() })
  }
  let reply
  try {
    reply = JSON.parse(said)
  } catch {
    refuse(said.trim().slice(0, 300) || 'no reply')
  }
  if (reply.error) refuse(reply.error)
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
