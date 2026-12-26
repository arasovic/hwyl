// What Hwyl needs to know about the Antigravity app: where its engine is, and the chats the user has open in it.
import { execFile } from 'node:child_process'
import { accessSync, constants, existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const LIMIT_MS = 30_000

export const appData = () => join(homedir(), '.gemini', 'antigravity')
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
