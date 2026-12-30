// The part of Hwyl inside an OpenCode server that run.mjs starts. Every call of a tool waits here until run.mjs says
// that it may go on, also those of helpers and of Code Mode. The rules are all in run.mjs. When run.mjs cannot be
// asked, nothing runs.
import { request } from 'node:http'

const KEPT = Symbol.for('hwyl.gate')

// Read once, then taken from the environment, so that the commands of the agent get neither of the two secrets.
function gate() {
  globalThis[KEPT] ??= { url: process.env.HWYL_OPENCODE_GATE, token: process.env.HWYL_OPENCODE_TOKEN }
  delete process.env.HWYL_OPENCODE_TOKEN
  delete process.env.OPENCODE_SERVER_PASSWORD
  return globalThis[KEPT]
}

export default {
  id: 'hwyl-gate',
  async setup(ctx) {
    const { url, token } = gate()
    // Not fetch: a question can wait for the user for days.
    const ask = question => new Promise((resolve, reject) => {
      const call = request(url, { method: 'POST', agent: false, headers: { authorization: token } }, response => {
        let text = ''
        response.setEncoding('utf8').on('data', chunk => (text += chunk))
        response.on('error', reject)
        response.on('end', () => {
          try {
            if (response.statusCode !== 200) throw new Error('refused')
            resolve(JSON.parse(text))
          } catch {
            reject(new Error('Hwyl could not check this call, so it does not run.'))
          }
        })
      })
      call.on('error', () => reject(new Error('Hwyl could not check this call, so it does not run.')))
      call.end(JSON.stringify({ ...question, directory: ctx.location.directory }))
    })

    await ctx.tool.hook('execute.before', async event => {
      const { refuse } = await ask({ kind: 'call', tool: event.tool, input: event.input, session: event.sessionID, message: event.messageID, call: event.id })
      if (refuse) throw new Error(refuse)
    })
    await ctx.permission.hook('evaluate', async event => {
      const { action, resources, metadata, effect, sessionID, source } = event
      const said = await ask({ kind: 'permission', action, resources, metadata, effect, session: sessionID, message: source?.messageID, call: source?.id }).catch(error => ({ effect: 'deny', message: error.message }))
      if (said.effect) event.effect = said.effect
      if (said.message) event.message = said.message
    })
    await ctx.session.hook('context', async event => {
      const { system } = await ask({ kind: 'context', session: event.sessionID }).catch(() => ({}))
      if (system) event.system.push({ type: 'text', text: system })
    })
  },
}
