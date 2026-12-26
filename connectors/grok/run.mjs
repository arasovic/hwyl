// Runs the Grok CLI, one process for each session, and talks ACP with it. Each process gets Hwyl's hook (cli-gate.mjs) as
// a plugin of its own. The user's settings stay in force, but they do not decide alone what runs. The chats of the Grok
// Build app are another matter, see grok.mjs.
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { accessSync, constants, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { connect } from '../../lib/acp.mjs'
import { ONLY_READ } from '../../lib/reading.mjs'
import { isReadingCall, questionOf, toolQuestion } from './cli-gate.mjs'

const GATE = fileURLToPath(new URL('./cli-gate.mjs', import.meta.url))
const LIMIT_MS = 30_000
const CLOSE_MS = 7000
// How long the hook may take. Past it, Grok does not run the call.
const HOOK_SECONDS = 30
const ACTIVITY_CHARS = 40
const REASON_CHARS = 300
const AUTH_REQUIRED = -32000
// The ways to sign in that need nobody at a browser: what the CLI has saved, and a key.
const QUIET_SIGN_INS = ['cached_token', 'xai.api_key']
const NO_SIGN_IN = 'Grok has neither a sign-in nor a model of its own. Run "grok login", or add a model to its config.toml.'
const NO_GATE = 'Grok did not load the part of Hwyl that asks you before a push. Update it, and check that its settings allow hooks.'
const REFUSED = 'The user did not allow this.'
const LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const GO_ON = 'Your helpers have ended. Do what is left of the last message, then give your answer to it.'
// What a session around Hwyl leaves behind.
const PARENT_MARKS = /^(GROK_(SESSION_ID|WORKSPACE_ROOT|HOOK_EVENT|HOOK_NAME|PLUGIN_ROOT|PLUGIN_DATA)|CURSOR_(AGENT|CONVERSATION_ID)|CODEX_(THREAD_ID|SESSION_ID)|CLAUDECODE|CLAUDE_CODE_(SESSION_ID|ENTRYPOINT|CHILD_SESSION)|CLAUDE_PROJECT_DIR|PI_SESSION_(ID|FILE)|COPILOT_AGENT_SESSION_ID|DSH_SESSION_ID|ANTIGRAVITY_CONVERSATION_ID|AI_AGENT)$/
// What the home of a side chat takes from the user's: settings as copies, what is only read as links. No sessions.
const COPIED = ['AGENTS.md', 'agent_id', 'config.toml', 'disabled-hooks', 'hooks-paths', 'lsp.json', 'managed_config.sig.json', 'managed_config.toml', 'requirements.toml', 'sandbox.toml', 'settings.json', 'team_hooks.json', 'team_hooks.sig.json', 'trusted_folders.toml']
const LINKED = ['agents', 'auth-xai-subscription-token.json', 'bin', 'bundled', 'hooks', 'installed-plugins', 'mcp_credentials.json', 'personas', 'plugins', 'roles', 'rules', 'skills']

export const home = () => process.env.GROK_HOME || join(homedir(), '.grok')

const executable = path => {
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

// The official installer puts the CLI in ~/.grok/bin, which is not on every PATH.
function cliPath() {
  const chosen = process.env.GROK_CLI_PATH
  if (chosen) return executable(chosen) ? chosen : undefined
  return [...(process.env.PATH ?? '').split(delimiter), join(homedir(), '.grok', 'bin')].map(folder => join(folder, 'grok')).find(executable)
}

export const isInstalled = () => !!cliPath()

const ownEnv = () => Object.fromEntries(Object.entries(process.env).filter(([name]) => !PARENT_MARKS.test(name)))

// A side chat resumes a copy of the session in a home of its own, so the session stays as it is.
function copyHome(session, folder) {
  const own = home()
  mkdirSync(folder)
  for (const name of COPIED) if (existsSync(join(own, name))) cpSync(join(own, name), join(folder, name))
  for (const name of LINKED) if (existsSync(join(own, name))) symlinkSync(join(own, name), join(folder, name))
  if (session) {
    const sessions = join(own, 'sessions')
    const place = existsSync(sessions) && readdirSync(sessions).map(project => join(project, session)).find(place => existsSync(join(sessions, place)))
    if (!place) throw new Error('Grok has not saved this conversation, so there is nothing to copy')
    const copy = join(folder, 'sessions', place)
    cpSync(join(sessions, place), copy, { recursive: true, filter: path => !path.endsWith('.lock') })
    // The agent may be writing right now, and half a line would make the copy unreadable.
    for (const name of readdirSync(copy).filter(name => name.endsWith('.jsonl'))) {
      const text = readFileSync(join(copy, name), 'utf8')
      writeFileSync(join(copy, name), text.slice(0, text.lastIndexOf('\n') + 1))
    }
  }
  // The sign-in stays where it is, so that a renewed one is kept.
  return { GROK_HOME: folder, GROK_AUTH_PATH: process.env.GROK_AUTH_PATH || join(own, 'auth.json') }
}

// A plugin that holds the hook. Grok trusts one that is named on its command line.
function writePlugin(folder, args) {
  mkdirSync(join(folder, '.claude-plugin'), { recursive: true })
  mkdirSync(join(folder, 'hooks'))
  writeFileSync(join(folder, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'hwyl-gate', version: '1', description: 'Asks the user through Hwyl before a tool runs' }))
  const hook = { type: 'command', command: process.execPath, args: [GATE, ...args], timeout: HOOK_SECONDS, failClosed: true }
  writeFileSync(join(folder, 'hooks', 'hooks.json'), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [hook] }] } }))
}

// Starts "grok agent stdio" with the plugin.
function start({ cwd, env, session, isAside, onRequest, onNotification }) {
  const command = cliPath()
  if (!command) throw new Error('Grok is not on this computer')
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'hwyl-grok-')))
  const plugin = join(folder, 'gate')
  const drop = () => rmSync(folder, { recursive: true, force: true })
  let copied
  try {
    writePlugin(plugin, [isAside ? 'aside' : 'run', cwd])
    if (isAside) copied = copyHome(session, join(folder, 'home'))
  } catch (error) {
    drop()
    throw error
  }
  // Without GROK_AUTO_WAKE=0, a helper that ends starts a turn whose answer reaches nobody.
  const own = { GROK_DISABLE_AUTOUPDATER: '1', GROK_AUTO_WAKE: '0' }
  // A shared leader process would not load the plugin of this one.
  const child = spawn(command, ['agent', '--no-leader', '--plugin-dir', plugin, 'stdio'], { cwd, env: { ...ownEnv(), ...env, ...own, ...copied } })
  const acp = connect(child, { name: 'Grok', onRequest, onNotification })
  return {
    ...acp,
    exited: acp.exited.then(drop),
    kill: () => child.kill('SIGKILL'),
    hooks: join(plugin, 'hooks'),
    hello: () => acp.request('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'hwyl', version: '1' } }),
  }
}

export async function models({ cwd }) {
  const grok = start({ cwd })
  const timer = setTimeout(grok.kill, LIMIT_MS)
  try {
    const { currentModelId, availableModels } = (await grok.hello())._meta.modelState
    const usual = availableModels.find(model => model.modelId === currentModelId)
    return {
      default: { model: currentModelId, effort: usual?._meta?.reasoningEffort },
      // Grok lists the levels of thinking as the settings have them, so they are put in order here.
      models: availableModels.map(({ modelId, name, _meta }) => ({ id: modelId, name, note: modelId, efforts: (_meta?.reasoningEfforts?.map(({ value }) => value) ?? []).sort((a, b) => LEVELS.indexOf(a) - LEVELS.indexOf(b)) })),
    }
  } finally {
    grok.end()
    await grok.exited
    clearTimeout(timer)
  }
}

const firstLine = text => String(text ?? '').trim().split('\n')[0]

function activity({ title, rawInput, _meta }) {
  const { name, input = rawInput } = _meta?.['x.ai/tool'] ?? {}
  const file = basename(String(input?.file_path ?? input?.target_file ?? ''))
  const known = { read_file: 'Reading ' + file, write: 'Writing ' + file, search_replace: 'Editing ' + file, grep: 'Searching the code', list_dir: 'Listing files', web_search: 'Searching the web', web_fetch: 'Reading a web page', spawn_subagent: 'Running a helper' }
  const text = input?.command ? 'Running ' + firstLine(input.command) : (known[name] ?? 'Using ' + (name ?? title))
  return text.slice(0, ACTIVITY_CHARS)
}

// Grok puts "Internal error" or "Invalid params" in front, and keeps what happened in the data.
function reasonOf(error) {
  if (error.code === AUTH_REQUIRED) return NO_SIGN_IN
  const reason = firstLine(error.data?.message ?? error.data).slice(0, REASON_CHARS) || error.message
  return error.data?.http_status === 401 ? reason + '. Run "grok login", or choose a model that has its own key.' : reason
}

export async function run({ cwd, session, isAside, title, model, effort, instructions, env, ask, onSession, onActivity, onEvent }) {
  let sessionId = session
  let turn
  let closing
  // Set by Stop, until the next message.
  let isHalted = false
  // The helpers that still run, and the background commands of this message with the session that runs each.
  const helpers = new Set()
  const commands = new Map()

  const grok = start({ cwd, env, session, isAside, onRequest: serve, onNotification: notice })

  // What Grok wants a yes for: what Hwyl's hook or a hook of the user's sends here, and what it asks about by itself.
  async function permit({ toolCall, options, _meta }) {
    const tool = toolCall._meta?.['x.ai/tool']?.name
    // These are the model's own field names, as the hook gets them. Grok's other copy of the input renames some.
    const { variant, ...input } = toolCall.rawInput ?? {}
    const select = kind => ({ outcome: { outcome: 'selected', optionId: options.find(option => option.kind === kind)?.optionId } })
    // Without words to go on, Grok ends the turn on a no.
    const refuse = why => ({ ...select('reject_once'), _meta: { followup_message: why } })
    const cancelled = { outcome: { outcome: 'cancelled' } }
    const isHookAsking = !!_meta?.hookAsk
    if (isHalted || closing) return cancelled
    if (isAside) return !isHookAsking && isReadingCall(tool, input) ? select('allow_once') : refuse(ONLY_READ)
    const question = questionOf(tool, input, cwd) ?? (isHookAsking ? toolQuestion(tool, input) : undefined)
    if (!question) return select('allow_once')
    let yes = false
    try {
      yes = (await ask(question)) === true
    } catch {}
    if (isHalted || closing) return cancelled
    return yes ? select('allow_once') : refuse(REFUSED)
  }

  function serve(method, params) {
    if (method === 'session/request_permission') return permit(params)
    // Grok stays in plan mode, where it can change nothing, until somebody accepts the plan. Edits in the project need no
    // yes here, and what is risky is asked about call by call.
    if (method === '_x.ai/exit_plan_mode') return { outcome: 'approved' }
  }

  // A message is what Grok says between two tool calls. The last one is the answer.
  function flush() {
    if (!turn?.said.trim()) return
    turn.last = turn.said.trim()
    turn.said = ''
    onEvent?.({ sessionUpdate: 'agent_message', content: { type: 'text', text: turn.last } })
  }

  function notice(method, { sessionId: from, update, runningPromptId, _meta } = {}) {
    // A command that ends starts a turn of Grok's own. After a Stop there is to be none.
    if (isHalted && from === sessionId && runningPromptId?.startsWith('notifications-')) grok.notify('session/cancel', { sessionId })
    if (update?.sessionUpdate === 'task_backgrounded') commands.set(update.task_id, from)
    if (update?.sessionUpdate === 'subagent_spawned') helpers.add(update.subagent_id)
    if (update?.sessionUpdate === 'subagent_finished') {
      helpers.delete(update.subagent_id)
      if (!helpers.size) turn?.rested?.()
    }
    if (method !== 'session/update' || from !== sessionId) return
    if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text' && turn && _meta?.promptId === turn.prompt) turn.said += update.content.text
    if (update.sessionUpdate === 'tool_call') {
      flush()
      onEvent?.(update)
      onActivity?.(activity(update))
    }
    if (update.sessionUpdate === 'tool_call_update' && ['completed', 'failed'].includes(update.status)) {
      onEvent?.(update)
      onActivity?.(undefined)
    }
  }

  function finish(status, text) {
    turn?.resolve({ status, text })
    turn = undefined
    onActivity?.(undefined)
  }

  function interrupt() {
    if (!turn || turn.stopped) return
    turn.stopped = true
    isHalted = true
    // This ends the turn and the helpers. Background commands have to be stopped one by one.
    grok.notify('session/cancel', { sessionId })
    for (const [taskId, from] of commands) grok.request('_x.ai/task/kill', { sessionId: from, taskId }).catch(() => {})
    turn.rested?.()
  }

  // Sends a message, and once more when the helpers that it left behind have ended.
  async function converse(current, text) {
    for (;;) {
      current.prompt = randomUUID()
      const { stopReason } = await grok.request('session/prompt', { sessionId, _meta: { promptId: current.prompt }, prompt: [{ type: 'text', text }] })
      if (stopReason !== 'end_turn' || !helpers.size || current.stopped) return stopReason
      flush()
      onActivity?.('Waiting for its helpers')
      await new Promise(resolve => (current.rested = resolve))
      if (current.stopped) return stopReason
      text = GO_ON
    }
  }

  async function shutDown() {
    interrupt()
    const timer = setTimeout(grok.kill, CLOSE_MS)
    if (sessionId) await grok.request('session/close', { sessionId }).catch(() => {})
    grok.end()
    await grok.exited
    clearTimeout(timer)
  }

  const close = () => (closing ??= shutDown())

  try {
    const { authMethods = [] } = await grok.hello()
    const enter = () =>
      session
        ? grok.request('session/resume', { sessionId, cwd, mcpServers: [] })
        : grok.request('session/new', { cwd, mcpServers: [], ...(instructions && { _meta: { rules: instructions } }) })
    const entered = await enter().catch(async error => {
      const method = error.code === AUTH_REQUIRED && QUIET_SIGN_INS.find(id => authMethods.some(method => method.id === id))
      if (!method) throw error
      await grok.request('authenticate', { methodId: method })
      return enter()
    })
    sessionId ??= entered.sessionId
    // Without the hook a risky command may run unasked, so then nothing runs.
    const listed = await grok.request('_x.ai/hooks/list', { sessionId }).catch(() => undefined)
    if (!listed?.result?.hooks?.some(hook => hook.event === 'pre_tool_use' && !hook.disabled && hook.sourceDir === grok.hooks)) throw new Error(NO_GATE)
    const set = (configId, value) => grok.request('session/set_config_option', { sessionId, configId, value })
    if (model) await set('model', model)
    if (effort) await set('reasoning_effort', effort)
  } catch (error) {
    await close()
    throw new Error('Grok did not open the session: ' + reasonOf(error))
  }
  if (!session && !isAside && title) await grok.request('_x.ai/session/rename', { sessionId, title }).catch(() => {})
  if (!isAside) onSession?.(sessionId)
  grok.exited.then(() => turn?.rested?.())

  return {
    send: prompt => new Promise(resolve => {
      if (grok.gone()) return resolve({ status: 'error', text: grok.gone() })
      isHalted = false
      commands.clear()
      const current = (turn = { resolve, said: '', last: '' })
      converse(current, prompt).then(
        stopReason => {
          if (turn !== current) return
          flush()
          if (current.stopped) finish('aborted', 'Stopped.')
          else if (stopReason !== 'end_turn') finish('error', 'Grok stopped: ' + stopReason)
          else if (current.last) finish('answer', current.last)
          else finish('error', 'The turn ended without an answer.')
        },
        error => {
          if (turn === current) finish(current.stopped ? 'aborted' : 'error', current.stopped ? 'Stopped.' : reasonOf(error))
        },
      )
    }),
    interrupt,
    close,
    exited: grok.exited,
  }
}
