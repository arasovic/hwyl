import { spawn } from 'node:child_process'
import { accessSync, constants, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'

const CLOSE_MS = 3000
// How long the pipes may stay open after Copilot itself is gone.
const DRAIN_MS = 500
const STDERR_CHARS = 2000
// What a session around Hwyl leaves behind, and Copilot's own switches for running tools without asking.
const PARENT_MARKS = /^(COPILOT_(AGENT_SESSION_ID|CLI|ALLOW_ALL|ASSISTED_APPROVAL)|CODEX_(THREAD_ID|SESSION_ID)|CLAUDECODE|CLAUDE_CODE_(SESSION_ID|ENTRYPOINT|CHILD_SESSION)|PI_SESSION_(ID|FILE)|AI_AGENT)$/
// The kinds of provider the app saves that the CLI takes too, and what it calls them.
const PROVIDER_TYPES = { openai: 'openai', custom: 'openai', ollama: 'openai', anthropic: 'anthropic', azure: 'azure' }

export const home = () => process.env.COPILOT_HOME || join(homedir(), '.copilot')

const executable = path => {
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

// The app downloads a CLI of its own and updates it, each version into a folder of its own.
function ofTheApp() {
  const cache = join(homedir(), 'Library', 'Caches', 'copilot-sdk', 'cli')
  let versions
  try {
    versions = readdirSync(cache)
  } catch {
    return
  }
  return versions.sort((a, b) => b.localeCompare(a, 'en', { numeric: true })).map(version => join(cache, version, 'copilot')).find(executable)
}

export function cliPath() {
  const chosen = process.env.COPILOT_CLI_PATH
  if (chosen) return executable(chosen) ? chosen : undefined
  return ofTheApp() ?? (process.env.PATH ?? '').split(delimiter).map(folder => join(folder, 'copilot')).find(executable)
}

const ownEnv = () => Object.fromEntries(Object.entries(process.env).filter(([name]) => !PARENT_MARKS.test(name)))

// Starts "copilot --headless" and talks JSON-RPC with it, each message behind a Content-Length header.
// onRequest returns the result of a request from Copilot, or undefined when Hwyl does not know it.
export function start({ cwd, env, onRequest, onEvent }) {
  const cli = cliPath()
  if (!cli) throw new Error('Copilot is not on this computer')
  const child = spawn(cli, ['--headless', '--no-auto-update', '--stdio'], { cwd, env: { ...ownEnv(), ...env } })
  const calls = new Map()
  let lastId = 0
  let buffer = Buffer.alloc(0)
  let stderr = ''
  let gone

  const write = message => {
    if (!child.stdin.writable) return
    const body = JSON.stringify({ jsonrpc: '2.0', ...message })
    child.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
  }

  const call = (method, params) => new Promise((resolve, reject) => {
    if (gone) return reject(new Error(gone))
    calls.set(++lastId, { resolve, reject })
    write({ id: lastId, method, params })
  })

  async function serve({ id, method, params }) {
    try {
      const result = await onRequest?.(method, params)
      write(result === undefined ? { id, error: { code: -32601, message: 'Hwyl does not support ' + method } } : { id, result })
    } catch (error) {
      write({ id, error: { code: -32603, message: error.message } })
    }
  }

  function receive(body) {
    let message
    try {
      message = JSON.parse(body)
    } catch {
      return
    }
    if (message?.method) {
      if (message.id !== undefined) serve(message)
      else if (message.method === 'session.event') onEvent?.(message.params)
      return
    }
    const waiting = calls.get(message?.id)
    if (!waiting) return
    calls.delete(message.id)
    if (message.error) waiting.reject(new Error(message.error.message))
    else waiting.resolve(message.result)
  }

  child.stdout.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk])
    for (;;) {
      const head = buffer.indexOf('\r\n\r\n')
      if (head < 0) return
      const end = head + 4 + Number(/Content-Length: *(\d+)/i.exec(buffer.toString('latin1', 0, head))?.[1] ?? 0)
      if (buffer.length < end) return
      const body = buffer.toString('utf8', head + 4, end)
      buffer = buffer.subarray(end)
      receive(body)
    }
  })
  child.stderr.setEncoding('utf8').on('data', chunk => (stderr = (stderr + chunk).slice(-STDERR_CHARS)))
  child.stdin.on('error', () => {})

  // Resolves with the reason once Copilot is gone.
  const exited = new Promise(resolve => {
    const end = reason => {
      if (gone) return
      gone = reason || 'Copilot stopped: ' + (stderr.trim().slice(-500) || `exit code ${child.exitCode ?? child.signalCode}`)
      for (const { reject } of calls.values()) reject(new Error(gone))
      calls.clear()
      child.stdout.destroy()
      child.stderr.destroy()
      resolve(gone)
    }
    child.on('error', error => end('could not start Copilot: ' + error.message))
    child.on('close', () => end())
    child.on('exit', () => setTimeout(end, DRAIN_MS).unref())
  })

  const kill = () => child.kill('SIGKILL')

  return {
    call,
    hello: () => call('connect', { supportedTaskKinds: ['agent', 'client', 'shell'] }),
    gone: () => gone,
    kill,
    close() {
      child.stdin.end()
      const timer = setTimeout(kill, CLOSE_MS)
      return exited.then(() => clearTimeout(timer))
    },
    exited,
  }
}

// The app keeps the providers the user added in a database of its own, which the CLI does not read.
async function appSetup() {
  const setup = { providers: [], models: [], names: {}, efforts: {}, selected: undefined }
  let database
  try {
    const { DatabaseSync } = await import('node:sqlite')
    database = new DatabaseSync(join(home(), 'data.db'), { readOnly: true })
    for (const { id, name, type, settings_json } of database.prepare('SELECT id, name, type, settings_json FROM model_providers').all()) {
      const { baseUrl, wireApi, azureApiVersion, authKind, headersJson } = JSON.parse(settings_json)
      // A provider that needs a key is left out: the key is not for Hwyl to read.
      if (authKind !== 'none' || !PROVIDER_TYPES[type] || !baseUrl) continue
      const headers = headersJson ? JSON.parse(headersJson) : {}
      setup.names[id] = name
      setup.providers.push({
        name: id,
        type: PROVIDER_TYPES[type],
        baseUrl,
        ...(type !== 'anthropic' && wireApi && { wireApi }),
        ...(azureApiVersion && { azure: { apiVersion: azureApiVersion } }),
        ...(Object.keys(headers).length && { headers }),
      })
    }
    for (const row of database.prepare('SELECT * FROM provider_models').all()) {
      const provider = setup.providers.find(({ name }) => name === row.provider_id)
      if (!provider || (row.wire_api_override && row.wire_api_override !== provider.wireApi)) continue
      setup.efforts[`${row.provider_id}/${row.model_id}`] = JSON.parse(row.supported_reasoning_efforts || '[]')
      setup.models.push({
        provider: row.provider_id,
        id: row.model_id,
        name: row.display_name || row.model_id,
        ...(row.wire_model && { wireModel: row.wire_model }),
        ...(row.max_prompt_tokens && { maxPromptTokens: row.max_prompt_tokens }),
        ...(row.max_output_tokens && { maxOutputTokens: row.max_output_tokens }),
        ...(row.supports_vision && { capabilities: { supports: { vision: true } } }),
      })
    }
    setup.selected = database.prepare("SELECT value FROM app_state WHERE key = 'copilot-selected-model'").get()?.value
  } catch {
    // No app, or a version of it that keeps them another way: the CLI's own setup still counts.
  } finally {
    database?.close()
  }
  return setup
}

// The providers and models of the user, as a session takes them, what Hwyl offers from them, and the usual choice.
export async function setupOf({ call }) {
  const [github, saved, { settings }, app] = await Promise.all([
    call('models.list').then(({ models }) => models, () => []),
    call('providers.config.read').catch(() => ({ providers: [], models: [] })),
    call('user.settings.get'),
    appSetup(),
  ])
  const open = saved.providers.filter(({ credentialStatus }) => credentialStatus === 'absent').map(({ provider }) => provider)
  const openModels = saved.models.filter(model => open.some(({ name }) => name === model.provider))
  const offered = [
    ...(github.length && !github.some(({ id }) => id === 'auto') ? [{ id: 'auto', name: 'Auto', efforts: [] }] : []),
    ...github.map(({ id, name, supportedReasoningEfforts }) => ({ id, name, efforts: supportedReasoningEfforts ?? [] })),
    ...[...openModels, ...app.models].map(({ provider, id, name }) => ({ id: `${provider}/${id}`, name: name ?? id, group: app.names[provider] ?? provider, note: id, efforts: app.efforts[`${provider}/${id}`] ?? [] })),
  ]

  const own = settings.model?.value
  const of = settings.modelProviderId?.value
  const model = [own && of && !own.startsWith(of + '/') ? `${of}/${own}` : own, app.selected, 'auto'].find(id => offered.some(other => other.id === id))
  const efforts = offered.find(other => other.id === model)?.efforts ?? []
  const effort = [settings.effortLevel?.value, github.find(other => other.id === model)?.defaultReasoningEffort].find(level => efforts.includes(level))

  return { providers: [...open, ...app.providers], models: [...openModels, ...app.models], offer: { default: { model, effort }, models: offered } }
}
