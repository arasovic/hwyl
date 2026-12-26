// The Grok Build app runs its agents in a host process of its own and talks to it over a socket that only the user can
// open. Hwyl talks to it over the same socket, as one more window: the connector to reach a chat, and the gate to learn
// which chat a subagent works for.
import http2 from 'node:http2'
import { connect } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'

const LIMIT_MS = 30_000
const SERVICE = '/agent.v1.AgentHostService/'

const socket = () => join(process.env.GROK_HOME || join(homedir(), '.grok'), 'agent-host-daemon', 'daemon.sock')

export function call(method, body, limit = LIMIT_MS) {
  const client = http2.connect('http://localhost', { createConnection: () => connect(socket()) })
  return new Promise((resolve, reject) => {
    client.on('error', reject)
    const request = client.request({ ':method': 'POST', ':path': SERVICE + method, 'content-type': 'application/json', 'connect-protocol-version': '1' })
    let status
    let text = ''
    request.setTimeout(limit, () => reject(new Error('it did not answer')))
    request.on('response', headers => (status = headers[':status']))
    request.setEncoding('utf8').on('data', chunk => (text += chunk))
    request.on('error', reject)
    request.on('end', () => {
      let reply = {}
      try {
        reply = JSON.parse(text)
      } catch {}
      if (status === 200) resolve(reply)
      else reject(new Error(reply.message || `${method} failed: ${status}`))
    })
    request.end(JSON.stringify(body))
  }).finally(() => client.destroy())
}
