import { spawn } from 'node:child_process'
import { accessSync, constants, cpSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { connect } from '../../lib/acp.mjs'
import { cleanEnv } from '../../lib/marks.mjs'

const GATE = fileURLToPath(new URL('./gate.mjs', import.meta.url))
const LIMIT_MS = 30_000
// DeepSeek Harness gives itself five seconds to shut down.
const CLOSE_MS = 7000
const ACTIVITY_CHARS = 40
// A message and a thought come in blocks. The transcript gets them whole, under these names.
const WHOLE = { agent_message_chunk: 'agent_message', agent_thought_chunk: 'agent_thought' }
const TRACED = new Set([...Object.keys(WHOLE), 'tool_call', 'tool_call_update'])
const NO_GATE = 'DeepSeek Harness did not load the part of Hwyl that asks you before a push. Update it.'
// What else a session of DeepSeek Harness around Hwyl leaves behind, and git's settings in the environment, such as those of
// the Codex app. DeepSeek Harness takes variables with KEY in the name away from commands, and what is left of these
// settings would then stop every git command.
const PARENT_MARKS = /^(DSH_(SHELL|PROFILE|PROFILE_DIR|INSTALL_DIR|NODE_EXECUTABLE)|GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+))$/
// The desktop and the web app keep the user's providers and default model in their profile. Hwyl's sessions use them too.
const SETUPS = ['desktop', 'web']

export const home = () => process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')

const executable = path => {
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

// The app has a CLI of its own. Others have "dsh" on the PATH.
function cliPath() {
  const chosen = process.env.DSH_CLI_PATH
  if (chosen) return executable(chosen) ? chosen : undefined
  const apps = ['/Applications', join(homedir(), 'Applications')].map(folder => join(folder, 'DeepSeek Harness.app', 'Contents', 'Resources', 'runtime', 'cli', 'bin', 'dsh'))
  return [...apps, ...(process.env.PATH ?? '').split(delimiter).map(folder => join(folder, 'dsh'))].find(executable)
}

export const isInstalled = () => !!cliPath()

// A side chat resumes a copy of the session in a folder of its own, so the session stays as it is.
function copy(session, folder) {
  const sessions = join(home(), 'sessions')
  const place = readdirSync(sessions).map(project => join(project, session)).find(place => existsSync(join(sessions, place)))
  if (!place) throw new Error('DeepSeek has not saved this conversation, so there is nothing to copy')
  cpSync(join(sessions, place), join(folder, 'sessions', place), { recursive: true, filter: path => basename(path) !== 'session.lock' })
}

// Starts "dsh --profile acp" with Hwyl's plugin in it. It speaks ACP on the pipes, and the plugin speaks on the channel.
function start({ cwd, env, session, config, onAsk, onUpdate }) {
  const command = cliPath()
  if (!command) throw new Error('DeepSeek Harness is not on this computer')
  const folder = mkdtempSync(join(tmpdir(), 'hwyl-deepseek-'))
  const overlay = join(folder, 'hwyl.yml')
  try {
    const patches = [{ insert: [{ id: 'hwyl-gate', name: GATE, config }] }]
    if (config.aside) {
      if (session) copy(session, folder)
      // Whatever it saves goes into the folder too, and the folder goes with it.
      patches.push({ id: 'session-persistence-jsonl', config: { root: join(folder, 'sessions') } }, { id: 'storage-json', config: { root: join(folder, 'storages') } })
    }
    // JSON is YAML too.
    writeFileSync(overlay, JSON.stringify(patches))
  } catch (error) {
    rmSync(folder, { recursive: true, force: true })
    throw error
  }
  const setup = SETUPS.map(profile => join(home(), 'profiles', profile, 'cordis.patch.yml')).find(existsSync)
  const args = ['--profile', 'acp', ...(setup ? ['--patch', setup] : []), '--patch', overlay]
  // What is not set here, the project can set in a file of its own, and edits in the folder for temporary files need no question.
  const child = spawn(command, args, { cwd, env: { ...cleanEnv(PARENT_MARKS), TMPDIR: tmpdir(), ...env }, stdio: ['pipe', 'pipe', 'pipe', 'ipc'] })
  let ready
  const started = new Promise((resolve, reject) => (ready = { resolve, reject }))
  // Who waits for it gets the error. A process that ends before anybody does must not crash Hwyl.
  started.catch(() => {})

  const tell = message => child.connected && child.send(message, () => {})
  const acp = connect(child, {
    name: 'DeepSeek Harness',
    // Every question comes through the plugin. One that comes here all the same gets a no.
    onRequest: method => (method === 'session/request_permission' ? { outcome: { outcome: 'selected', optionId: 'reject-once' } } : undefined),
    onNotification: (method, params) => method === 'session/update' && onUpdate?.(params),
  })

  async function answer({ id, question }) {
    let yes = false
    try {
      yes = (await onAsk?.(question)) === true
    } catch {}
    tell({ type: 'answer', id, yes })
  }

  child.on('message', message => {
    if (message.type === 'ready') ready.resolve(message)
    else if (message.type === 'failed') ready.reject(new Error(message.error))
    else if (message.type === 'ask') answer(message)
  })

  const exited = acp.exited.then(reason => {
    ready.reject(new Error(reason))
    rmSync(folder, { recursive: true, force: true })
  })

  return {
    exited,
    tell,
    gone: acp.gone,
    end: acp.end,
    kill: () => child.kill('SIGKILL'),
    notify: acp.notify,
    // ACP puts its own words in front of the reason.
    request: (method, params) => acp.request(method, params).catch(error => {
      throw new Error(error.message.replace(/^(Internal error|Invalid params): (turn failed: )?/, ''))
    }),
    // What the plugin says once all of DeepSeek Harness is up.
    async ready() {
      const timer = setTimeout(() => ready.reject(new Error(NO_GATE)), LIMIT_MS)
      try {
        return await started
      } finally {
        clearTimeout(timer)
      }
    },
  }
}

// A model is "provider/id" here, and the id may have slashes of its own.
const idOf = ({ provider, model }) => provider + '/' + model
const routeOf = id => JSON.stringify([id.slice(0, id.indexOf('/')), id.slice(id.indexOf('/') + 1)])

export async function models({ cwd }) {
  const dsh = start({ cwd, config: { isListing: true } })
  const timer = setTimeout(dsh.kill, LIMIT_MS)
  try {
    const { default: chosen, models } = await dsh.ready()
    const model = idOf(chosen)
    return {
      default: { model, effort: chosen.reasoningEffort ?? models.find(other => other.id === model)?.defaultEffort },
      models: models.map(({ defaultEffort, ...model }) => model),
    }
  } finally {
    dsh.end()
    await dsh.exited
    clearTimeout(timer)
  }
}

const firstLine = text => String(text ?? '').trim().split('\n')[0]

function activity({ title: tool, rawInput: args }) {
  const file = basename(String(args?.file_path ?? args?.path ?? ''))
  const known = { read: 'Reading ' + file, read_image: 'Reading ' + file, write: 'Writing ' + file, edit: 'Editing ' + file, str_replace_editor: 'Editing ' + file, apply_patch: 'Editing files', grep: 'Searching the code', glob: 'Listing files', web_search: 'Searching the web', web_fetch: 'Reading a web page', subagent: 'Running a helper', subagent_fork: 'Running a helper' }
  const text = tool === 'bash' || tool === 'pwsh' ? 'Running ' + firstLine(args?.command) : (known[tool] ?? 'Using ' + tool)
  return text.slice(0, ACTIVITY_CHARS)
}

export async function run({ cwd, session, isAside, title, model, effort, instructions, env, ask, onSession, onActivity, onEvent }) {
  let sessionId = session
  let turn
  let closing
  // The message or the thought that is still coming in.
  let said

  function flush() {
    if (said) onEvent?.(said)
    said = undefined
  }

  function trace(update) {
    const { messageId, content } = update
    const sessionUpdate = content?.type === 'text' ? WHOLE[update.sessionUpdate] : undefined
    if (said?.sessionUpdate !== sessionUpdate || said?.messageId !== messageId) flush()
    if (sessionUpdate) said = { sessionUpdate, messageId, content: { type: 'text', text: (said?.content.text ?? '') + content.text } }
    else if (TRACED.has(update.sessionUpdate)) onEvent?.(update)
    // Between two turns nothing would come to end it.
    if (!turn) flush()
  }

  function notice({ sessionId: id, update }) {
    if (id !== sessionId) return
    trace(update)
    if (update.sessionUpdate === 'tool_call') onActivity?.(activity(update))
    if (update.sessionUpdate === 'tool_call_update') onActivity?.(undefined)
    // A message is one step of the model. The last one with words is the answer.
    if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text' && turn) {
      const { messageId } = update
      if (turn.last !== messageId) Object.assign(turn, { last: messageId, text: '' })
      turn.text += update.content.text
    }
  }

  const dsh = start({ cwd, env, session, config: { aside: !!isAside, instructions }, onAsk: question => !turn?.stopped && ask(question), onUpdate: notice })

  function finish(status, text) {
    flush()
    turn?.resolve({ status, text })
    turn = undefined
    onActivity?.(undefined)
  }

  const exited = dsh.exited

  function interrupt() {
    if (!turn || turn.stopped) return
    turn.stopped = true
    dsh.notify('session/cancel', { sessionId })
    dsh.tell({ type: 'stop', sessionId })
  }

  async function shutDown() {
    interrupt()
    const timer = setTimeout(dsh.kill, CLOSE_MS)
    if (sessionId) await dsh.request('session/close', { sessionId }).catch(() => {})
    dsh.end()
    await exited
    clearTimeout(timer)
  }

  const close = () => (closing ??= shutDown())

  try {
    const { default: usual } = await dsh.ready()
    await dsh.request('initialize', { protocolVersion: 1, clientCapabilities: {} })
    if (session) await dsh.request('session/resume', { sessionId, cwd, mcpServers: [] })
    else ({ sessionId } = await dsh.request('session/new', { cwd, mcpServers: [] }))
    const set = (configId, value) => dsh.request('session/set_config_option', { sessionId, configId, value })
    // ACP starts a new session on a model of its own, so the user's default is set here.
    const chosen = model ?? (session ? undefined : idOf(usual))
    if (chosen) await set('model', routeOf(chosen))
    const level = effort ?? (session || model ? undefined : usual.reasoningEffort)
    if (level) await set('reasoning_effort', level)
  } catch (error) {
    await close()
    throw new Error('DeepSeek did not open the session: ' + error.message)
  }
  if (!session && !isAside && title) dsh.tell({ type: 'title', sessionId, title })
  if (!isAside) onSession?.(sessionId)

  return {
    send: prompt => new Promise(resolve => {
      if (dsh.gone()) return resolve({ status: 'error', text: dsh.gone() })
      const current = (turn = { resolve, text: '' })
      dsh.tell({ type: 'turn', sessionId })
      dsh.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt }] }).then(
        ({ stopReason }) => {
          if (turn !== current) return
          const text = current.text.trim()
          if (current.stopped || stopReason === 'cancelled') finish('aborted', 'Stopped.')
          else if (stopReason !== 'end_turn') finish('error', 'DeepSeek stopped: ' + stopReason)
          else if (text) finish('answer', text)
          else finish('error', 'The turn ended without an answer.')
        },
        error => {
          if (turn === current) finish(current.stopped ? 'aborted' : 'error', current.stopped ? 'Stopped.' : error.message)
        },
      )
    }),
    interrupt,
    close,
    exited,
  }
}
