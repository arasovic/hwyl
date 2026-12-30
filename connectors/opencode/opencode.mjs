// What Hwyl needs to know about OpenCode 2: where its command is, how to talk to a server of it, and the sessions of the
// user's background service, which can join a chat. The sessions that Hwyl keeps are another matter, see run.mjs.
import { execFile } from 'node:child_process'
import { accessSync, constants, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'

import joined from './joined/index.js'

const LIMIT_MS = 30_000
const PROBE_MS = 3000
// How long a server takes to load the plugins of a folder.
const LOAD_MS = 10_000
const TITLE_CHARS = 80
// The id of the plugin that "hwyl setup" links, see joined/. The folder of its Hwyl follows.
const JOINED = 'hwyl:'

const executable = path => {
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

// The official installer puts the command in ~/.opencode/bin, which is not on every PATH.
export function cliPath() {
  const chosen = process.env.OPENCODE_CLI_PATH
  if (chosen) return executable(chosen) ? chosen : undefined
  return [...(process.env.PATH ?? '').split(delimiter), join(homedir(), '.opencode', 'bin')].map(folder => join(folder, 'opencode')).find(executable)
}

export const isInstalled = () => !!cliPath()

// OpenCode 1 has another server, another kind of plugin and other settings.
export async function checkedCli() {
  const command = cliPath()
  if (!command) throw new Error('OpenCode is not on this computer')
  const { stdout } = await promisify(execFile)(command, ['--version'], { timeout: LIMIT_MS })
  const version = /\d+\.\d+\.\d+\S*/.exec(stdout)?.[0]
  if (version && Number(version.split('.')[0]) < 2) throw new Error(`Hwyl needs OpenCode 2, and this is OpenCode ${version} (${command}). Update it.`)
  return command
}

export const configFolder = () => process.env.OPENCODE_CONFIG_DIR || join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'opencode')

export const inFolder = (path, directory) => `${path}?${new URLSearchParams({ 'location[directory]': directory })}`

// Resolves to the answer of a server, and fails with what the server says.
export function client(url, password) {
  const authorization = 'Basic ' + Buffer.from('opencode:' + password).toString('base64')
  return async (method, path, body, limit = LIMIT_MS) => {
    const response = await fetch(url + path, { method, headers: { authorization, ...(body && { 'content-type': 'application/json' }) }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(limit) })
    const text = await response.text()
    let value
    try {
      value = text ? JSON.parse(text) : undefined
    } catch {}
    if (!response.ok) throw new Error(value?.message ?? `OpenCode answered ${response.status} to ${method} ${path.split('?')[0]}`)
    return value
  }
}

// The background service writes down where it listens. It is never started from here, and the password stays in memory.
async function service() {
  if (!cliPath()) return
  try {
    const file = join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'opencode', 'service.json')
    const { url, password, pid } = JSON.parse(readFileSync(file, 'utf8'))
    // Without this the password could go to another program that took the port since.
    process.kill(pid, 0)
    const api = client(url, password)
    await api('GET', '/api/session/active', undefined, PROBE_MS)
    return api
  } catch {}
}

const oneLine = text => String(text ?? '').replace(/[\s\p{Cc}]+/gu, ' ').trim().slice(0, TITLE_CHARS)

// The user's recent sessions, newest first, while the service runs. Those of helpers and the archived ones are left out.
export async function sessions() {
  const api = await service()
  if (!api) return []
  try {
    const { data } = await api('GET', '/api/session?limit=50&order=desc&parentID=null')
    return data
      .filter(session => !session.time.archived)
      .map(({ id, title, location, time }) => ({ session: id, title: oneLine(title) || 'untitled', cwd: location.directory, at: time.updated }))
      .sort((a, b) => b.at - a.at)
  } catch {
    return []
  }
}

// The plugin with which the service asks on Hwyl's page about the sessions of this folder. It loads plugins when a folder is
// first used.
async function joinedPlugin(api, directory) {
  for (const end = Date.now() + LOAD_MS; ; await sleep(200)) {
    const { data } = await api('GET', inFolder('/api/plugin', directory))
    const plugin = data.find(({ id }) => id?.startsWith(JOINED))
    if (plugin?.state.status === 'active') return plugin
    if (plugin?.state.status === 'failed' || Date.now() > end) return
  }
}

// A message waits in the session until it is done with what it has.
export async function push(session, text) {
  const refuse = why => {
    throw new Error('OpenCode did not take the message: ' + why)
  }
  const api = (await service()) ?? refuse('its background service is not running. Start "opencode", then send it again')
  const { data } = await api('GET', `/api/session/${encodeURIComponent(session)}`).catch(error => refuse(error.message))
  if (data.time.archived) refuse('this session is archived')
  const plugin = (await joinedPlugin(api, data.location.directory)) ?? refuse('it does not have the part of Hwyl that asks you before a push. Run "hwyl setup", then "opencode service restart"')
  const [theirs, ours] = [plugin.id, joined.id].map(id => id.slice(JOINED.length))
  if (theirs !== ours) refuse(`the part of Hwyl that asks you before a push looks into ${theirs} and not into ${ours}. Run "opencode service restart" where HWYL_HOME is ${ours}`)
  await api('POST', `/api/session/${data.id}/prompt`, { text, delivery: 'queue' }).catch(error => refuse(error.message))
}
