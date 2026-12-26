import { spawn } from 'node:child_process'

const LIMIT_MS = 30_000

// Starts a tool, writes messages to it as lines of JSON, and resolves with the answers to the wanted ids, in their order.
// "read" takes a message of the tool and returns { id, result } or { id, error }, or nothing when it is no answer.
export function exchange(command, args, messages, wanted, read, options) {
  return new Promise((resolve, reject) => {
    const answers = new Map()
    let buffer = ''
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'ignore'], ...options })
    const end = (settle, value) => {
      clearTimeout(timer)
      child.kill()
      settle(value)
    }
    const timer = setTimeout(() => end(reject, new Error(command + ' did not answer')), LIMIT_MS)
    child.on('error', error => end(reject, error))
    child.on('close', () => end(reject, new Error(command + ' stopped before it answered')))
    child.stdin.on('error', () => {})
    child.stdout.setEncoding('utf8').on('data', chunk => {
      const lines = (buffer + chunk).split('\n')
      buffer = lines.pop()
      for (const line of lines) {
        let answer
        try {
          answer = read(JSON.parse(line))
        } catch {
          continue
        }
        if (!answer || !wanted.includes(answer.id)) continue
        if (answer.error) return end(reject, new Error(answer.error))
        answers.set(answer.id, answer.result)
      }
      if (wanted.every(id => answers.has(id))) end(resolve, wanted.map(id => answers.get(id)))
    })
    for (const message of messages) child.stdin.write(JSON.stringify(message) + '\n')
  })
}
