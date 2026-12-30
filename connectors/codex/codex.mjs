import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { exchange } from '../../lib/exchange.mjs'

const LIST_MS = 15_000
// The desktop app's own build comes first: it matches the version of the chats it stores.
const APP = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'
export const codex = process.env.CODEX_APP_RUNTIME_CLI_PATH || (existsSync(APP) ? APP : 'codex')
export const START = { clientInfo: { name: 'hwyl', title: 'Hwyl', version: '0' }, capabilities: { experimentalApi: true } }

// The call that "codex queue" makes. The command itself takes the text as an argument, and other users of the computer can
// read those.
// shortcut: where a Codex daemon runs, the command talks to it, and this writes into its store, which it reads every 10
// seconds. When that is too slow, speak WebSocket on the daemon's socket.
export async function push(session, text) {
  const messages = [
    { id: 1, method: 'initialize', params: START },
    { method: 'initialized' },
    { id: 2, method: 'thread/queue/add', params: { threadId: session, input: [{ type: 'text', text, text_elements: [] }], clientUserMessageId: randomUUID() } },
  ]
  try {
    await exchange(codex, ['app-server'], messages, [2], ({ id, result, error }) => ({ id, result, error: error?.message }))
  } catch (error) {
    throw new Error(`Codex did not take the message: ${error.message}`)
  }
}

const oneLine = text => String(text ?? '').replace(/[\s\p{Cc}]+/gu, ' ').trim().slice(0, 80)

// The user's recent chats, newest first, from Codex itself. None when Codex is not on this computer.
export async function sessions() {
  const child = spawn(codex, ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'] })
  const failed = new Promise((resolve, reject) => {
    child.on('error', error => (error.code === 'ENOENT' ? resolve([]) : reject(new Error(`could not start Codex: ${error.message}`))))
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
