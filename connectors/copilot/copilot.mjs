import { spawn } from 'node:child_process'
import { accessSync, constants, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'

import { connect } from '../../lib/acp.mjs'
import { cleanEnv } from '../../lib/marks.mjs'

const CLOSE_MS = 3000
// What else a session of Copilot around Hwyl leaves behind, and Copilot's own switches for running tools without asking.
const PARENT_MARKS = /^COPILOT_(CLI|ALLOW_ALL|ASSISTED_APPROVAL)$/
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

// Starts "copilot --headless".
// onRequest returns the result of a request from Copilot, or undefined when Hwyl does not know it.
export function start({ cwd, env, onRequest, onEvent }) {
  const cli = cliPath()
  if (!cli) throw new Error('Copilot is not on this computer')
  const child = spawn(cli, ['--headless', '--no-auto-update', '--stdio'], { cwd, env: { ...cleanEnv(PARENT_MARKS), ...env } })
  const onNotification = (method, params) => method === 'session.event' && onEvent?.(params)
  const { request: call, gone, end, exited } = connect(child, { name: 'Copilot', hasHeaders: true, onRequest, onNotification })
  const kill = () => child.kill('SIGKILL')

  return {
    call,
    hello: () => call('connect', { supportedTaskKinds: ['agent', 'client', 'shell'] }),
    gone,
    kill,
    close() {
      end()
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
