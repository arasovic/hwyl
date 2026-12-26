import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'

const LIST_MS = 15_000
// The desktop app's own build comes first: it matches the version of the chats it stores.
const APP = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'
export const codex = process.env.CODEX_APP_RUNTIME_CLI_PATH || (existsSync(APP) ? APP : 'codex')

export async function push(session, text) {
  try {
    await promisify(execFile)(codex, ['queue', '--thread', session, '--message', text])
  } catch (error) {
    throw new Error(`Codex did not take the message: ${String(error.stderr || error.message).trim()}`)
  }
}

const oneLine = text => String(text ?? '').replace(/[\s\p{Cc}]+/gu, ' ').trim().slice(0, 80)

// The user's recent chats, newest first, from Codex itself.
export async function sessions() {
  const child = spawn(codex, ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'] })
  const failed = new Promise((_, reject) => {
    child.on('error', error => reject(new Error(`could not start Codex: ${error.message}`)))
    child.on('exit', () => reject(new Error('Codex did not list its chats')))
    setTimeout(() => child.kill(), LIST_MS).unref()
  })
  child.stdin.on('error', () => {})
  const say = message => child.stdin.write(`${JSON.stringify(message)}\n`)
  const listed = (async () => {
    say({ id: 1, method: 'initialize', params: { clientInfo: { name: 'hwyl', title: 'Hwyl', version: '0' } } })
    for await (const line of createInterface({ input: child.stdout })) {
      const message = JSON.parse(line)
      if (message.error) throw new Error(`Codex did not list its chats: ${message.error.message}`)
      if (message.id === 1) {
        say({ method: 'initialized' })
        say({ id: 2, method: 'thread/list', params: { limit: 50, sortKey: 'updated_at', archived: false } })
      }
      if (message.id === 2) return message.result.data
    }
    return failed
  })()
  try {
    const threads = await Promise.race([listed, failed])
    return threads.map(thread => ({ session: thread.id, title: oneLine(thread.name || thread.preview) || 'untitled', cwd: thread.cwd, at: thread.updatedAt * 1000 }))
  } finally {
    child.kill()
  }
}
