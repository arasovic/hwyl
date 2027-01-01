// Runs the engine of the Antigravity app, one process for each session, and talks to it over its local server as the app
// does. Hwyl's engines keep their settings and conversations in a folder of their own, so nothing the user allowed in the
// app runs here without a question, and the app is left as it is. The sign-in is the engine's own.
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { changeQuestion } from '../../lib/changed.mjs'
import { quoted } from '../../lib/gate.mjs'
import { isFree } from '../../lib/inside.mjs'
import { cleanEnv } from '../../lib/marks.mjs'
import { isReading } from '../../lib/reading.mjs'
import { detailOf, isRisky, outsideQuestion, whereOf } from '../../lib/risky.mjs'
import { home, readJson, writeJson } from '../../lib/room.mjs'
import { appData, call as callServer, cliPath, conversationFile, IDLE, post } from './antigravity.mjs'
import { GUARDED, TYPED } from './typed.mjs'

const GATE = fileURLToPath(new URL('./gate.mjs', import.meta.url))
const LIMIT_MS = 30_000
const SIGN_IN_MS = 8000
const SETTLED_MS = 5000
// The line that the engine logs when its start-up work is done.
const SETTLED = 'reconcile checked'
const CLOSE_MS = 7000
const DRAIN_MS = 500
const POLL_MS = 1000
const RETRY_MS = 500
// The engine can be idle for a moment between two steps.
const SETTLE_MS = 200
// Idle this long after a message without a step means that nothing comes.
const LOST_MS = 10_000
const STOP_MS = 5000
const LOG_CHARS = 2000
const ACTIVITY_CHARS = 40
const ENDPOINTS = ['--api_server_url', 'https://generativelanguage.googleapis.com', '--cloud_code_endpoint', 'https://daily-cloudcode-pa.googleapis.com']
// The flags the app starts its own engine with. The last one ends the engine when Hwyl is gone.
const ARGS = ['--standalone', '--override_ide_name', 'antigravity', '--subclient_type', 'hub', '--override_user_agent_name', 'antigravity', '--https_server_port', '0', '--http_server_port', '0', '--app_data_dir', 'antigravity', ...ENDPOINTS, '--exit_on_stdin_close']
// What needs a question whatever the preset says. The gate asks about everything else that can change something.
const ASK_RULES = ['command(*)', 'mcp(*)', 'read_url(*)', 'execute_url(*)', 'unsandboxed(*)']
// What the user's own Antigravity has that a session of Hwyl reads too. Settings, permissions and hooks stay behind.
const SHARED = ['GEMINI.md', 'config/AGENTS.md', 'config/skills', 'config/mcp_config.json']
// Commands run in Antigravity's sandbox, which keeps them inside the project and off the network. Hwyl's own command
// cannot run there.
const SANDBOX_NOTE = '- Your sandbox does not let the hwyl command run. Run each hwyl command on its own, with BypassSandbox set to true and the message in a heredoc. These run without a question.'
// A hwyl command that talks in the chat, alone, with a message that the shell takes as it is.
const HWYL = /^hwyl (?:tell|wait|who|log)(?: +[\w@.-]+)*(?: *<< *'(\w+)')?$/
// What else a session of Antigravity around Hwyl leaves behind.
const PARENT_MARKS = /^(ANTIGRAVITY_(AGENT|TRAJECTORY_ID|AGENTAPI_EXE|APP_DATA_DIR|CSRF_TOKEN|LS_ADDRESS|LS_VERSION|SOURCE_METADATA)|AGY_(?!LLM_GATEWAY_)\w+)$/
const ENDED = new Set(['CORTEX_STEP_STATUS_DONE', 'CORTEX_STEP_STATUS_ERROR', 'CORTEX_STEP_STATUS_CANCELED'])
const WAITING = 'CORTEX_STEP_STATUS_WAITING'
const PROMPT = 'CORTEX_STEP_TYPE_USER_INPUT'
const FAILURE = 'CORTEX_STEP_TYPE_ERROR_MESSAGE'
const PASS = /^\W*PASS\W*$/

export const isInstalled = () => !!cliPath()

const own = () => join(home, 'antigravity')

// The engine names its version to the service, as the app does.
function versionArgs(command) {
  try {
    const list = readFileSync(join(dirname(command), '..', '..', 'Info.plist'), 'utf8')
    const version = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)</.exec(list)?.[1]
    return version ? ['--override_ide_version', version] : []
  } catch {
    return []
  }
}

function link(source, target) {
  if (lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) rmSync(target)
  if (existsSync(source) && !lstatSync(target, { throwIfNoEntry: false })) symlinkSync(source, target)
}

// Writes the settings and the hook that an engine with this folder starts with.
function prepare(folder, mode) {
  const config = join(folder, 'config')
  const plugin = join(config, 'plugins', 'hwyl-gate')
  mkdirSync(plugin, { recursive: true, mode: 0o700 })
  // The engine writes into this file too. What says what runs without a question is set again each time.
  const settings = readJson(join(config, 'config.json'), {})
  const userSettings = { ...settings.userSettings, permissionPreset: 'AGENT_PERMISSION_PRESET_REQUEST_REVIEW', permissionGrantsV2Migrated: true, nonWorkspaceFileAccessPolicy: 'AGENT_SETTING_POLICY_ASK', globalPermissionGrants: { ask: ASK_RULES } }
  writeJson(join(config, 'config.json'), { ...settings, userSettings })
  writeJson(join(plugin, 'plugin.json'), { name: 'hwyl-gate', version: '1', description: 'Asks the user through Hwyl before a tool runs' })
  const command = [process.execPath, GATE, mode, join(folder, 'antigravity', 'brain')].map(quoted).join(' ')
  writeJson(join(plugin, 'hooks.json'), { 'hwyl-gate': { PreToolUse: [{ matcher: '*', hooks: [{ command }] }] } })
  for (const path of SHARED) link(join(homedir(), '.gemini', path), join(folder, path))
  return plugin
}

// A side chat goes on from a copy of the conversation, which may also be one of the app.
async function copy(session, folder) {
  const source = [join(own(), 'antigravity'), appData()].find(data => existsSync(conversationFile(data, session)))
  if (!source) throw new Error('Antigravity has not saved this conversation, so there is nothing to copy')
  const target = join(folder, 'antigravity')
  mkdirSync(join(target, 'conversations'), { recursive: true })
  const { DatabaseSync } = await import('node:sqlite')
  const database = new DatabaseSync(conversationFile(source, session), { readOnly: true })
  try {
    database.prepare('VACUUM INTO ?').run(conversationFile(target, session))
  } finally {
    database.close()
  }
  const notes = join(source, 'brain', session)
  if (existsSync(notes)) cpSync(notes, join(target, 'brain', session), { recursive: true })
}

// Starts an engine and waits until it listens and is signed in.
async function start({ folder, cwd, env }) {
  const command = cliPath()
  if (!command) throw new Error('Antigravity is not on this computer')
  const token = randomUUID()
  const child = spawn(command, [...ARGS, ...versionArgs(command), '--gemini_dir', folder], {
    cwd,
    env: { ...cleanEnv(PARENT_MARKS), ...env, ANTIGRAVITY_SERVER_CSRF_TOKEN: token, ANTIGRAVITY_VSCODE_HOST: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let log = ''
  let port
  let gone
  let listening
  let settle
  const listens = new Promise((resolve, reject) => (listening = { resolve, reject }))
  listens.catch(() => {})
  const settled = new Promise(resolve => (settle = resolve))
  const read = chunk => {
    const seen = log + chunk
    if (seen.includes(SETTLED)) settle()
    log = seen.slice(-LOG_CHARS)
    if (port) return
    port = /listening on \w+ port at (\d+) for HTTP\b/.exec(seen)?.[1]
    if (port) listening.resolve()
  }
  child.stdout.setEncoding('utf8').on('data', read)
  child.stderr.setEncoding('utf8').on('data', read)
  child.stdin.on('error', () => {})
  const exited = new Promise(resolve => {
    const end = reason => {
      if (gone) return
      gone = reason || 'Antigravity stopped: ' + (log.trim().slice(-500) || 'no error output')
      listening.reject(new Error(gone))
      child.stdout.destroy()
      child.stderr.destroy()
      resolve()
    }
    child.on('error', error => end('could not start Antigravity: ' + error.message))
    child.on('close', () => end())
    // A command left running can hold the pipes open after the engine is gone.
    child.on('exit', () => setTimeout(end, DRAIN_MS).unref())
  })

  const call = (method, body) =>
    callServer({ port, token }, method, body).catch(error => {
      throw gone ? new Error(gone) : error
    })

  // Each message of a stream, in either direction, is a byte of flags, four bytes of length, and JSON.
  async function* stream(method, body, signal) {
    const json = Buffer.from(JSON.stringify(body))
    const head = Buffer.alloc(5)
    head.writeUInt32BE(json.length, 1)
    const response = await post({ port, token }, method, 'application/connect+json', Buffer.concat([head, json]), signal)
    let buffer = Buffer.alloc(0)
    for await (const chunk of response.body) {
      buffer = Buffer.concat([buffer, chunk])
      while (buffer.length >= 5 && buffer.length >= 5 + buffer.readUInt32BE(1)) {
        const length = buffer.readUInt32BE(1)
        yield JSON.parse(buffer.subarray(5, 5 + length))
        buffer = buffer.subarray(5 + length)
      }
    }
  }

  async function stop() {
    child.kill('SIGTERM')
    const timer = setTimeout(() => child.kill('SIGKILL'), CLOSE_MS)
    await exited
    clearTimeout(timer)
  }

  try {
    const timer = setTimeout(() => listening.reject(new Error('Antigravity did not start in time')), LIMIT_MS)
    await listens.finally(() => clearTimeout(timer))
    const end = Date.now() + SIGN_IN_MS
    // With a model gateway of the user's own, the engine needs no sign-in.
    while (!process.env.AGY_LLM_GATEWAY_URL && !(await call('GetAuthStatus')).authResult?.hasValidAuth) {
      if (Date.now() > end) throw new Error('Antigravity is not signed in. Open the Antigravity app and sign in.')
      await sleep(RETRY_MS)
    }
    // A turn that starts while the engine still moves old data about is cancelled by it.
    await Promise.race([settled, exited, sleep(SETTLED_MS, undefined, { ref: false })])
  } catch (error) {
    await stop()
    throw error
  }
  return { call, stream, stop, exited, gone: () => gone }
}

// The models that Antigravity recommends, and its cheapest one. A model with levels of thinking is one entry here, though
// the engine has a name for each level.
export function catalog({ models = {}, groupedModels = {}, agentModelSorts = [], defaultAgentModelId, tieredModelIds = {} }) {
  const isUsable = id => !!models[id] && !models[id].disabled
  const familyOf = id => Object.keys(groupedModels).find(family => groupedModels[family].supportedThinkingLevels?.some(level => id === `${family}-${level.thinkingSuffix}`))
  const list = new Map()
  for (const id of [...(agentModelSorts[0]?.groups?.flatMap(group => group.modelIds) ?? Object.keys(models)), ...(tieredModelIds.flashLite ?? [])].filter(isUsable)) {
    const family = familyOf(id)
    if (!family) list.set(id, { id, name: models[id].displayName ?? id, efforts: [] })
    else {
      const { displayName, supportedThinkingLevels } = groupedModels[family]
      const efforts = supportedThinkingLevels.map(level => level.thinkingSuffix).filter(level => isUsable(`${family}-${level}`))
      list.set(family, { id: family, name: displayName ?? family, efforts })
    }
  }
  const family = familyOf(defaultAgentModelId)
  return { default: family ? { model: family, effort: defaultAgentModelId.slice(family.length + 1) } : { model: defaultAgentModelId ?? [...list.keys()][0] }, models: [...list.values()] }
}

// The engine's name for a model at a level of thinking. `kept` is the one the conversation used last.
function engineModel(available, { model, effort }, kept) {
  if (!model && !effort && kept) return kept
  const { default: usual, models } = catalog(available)
  if (!models.length) throw new Error('Antigravity offers no model.')
  const named = kept && Object.keys(available.models).find(id => available.models[id].model === kept)
  const wanted = model ?? models.find(other => named === other.id || other.efforts.some(level => named === `${other.id}-${level}`))?.id ?? usual.model
  const efforts = models.find(other => other.id === wanted)?.efforts ?? []
  const level = [effort, (usual.model === wanted && usual.effort) || 'medium', efforts[0]].find(level => efforts.includes(level))
  const found = available.models[level ? `${wanted}-${level}` : wanted]
  if (!found || found.disabled) throw new Error(`Antigravity does not offer ${wanted}. Choose another model.`)
  return found.model
}

export async function models({ cwd }) {
  prepare(own(), 'run')
  const engine = await start({ folder: own(), cwd })
  try {
    return catalog((await engine.call('GetAvailableModels')).response)
  } finally {
    await engine.stop()
  }
}

const argsOf = tool => {
  try {
    return JSON.parse(tool.argumentsJson)
  } catch {
    return {}
  }
}

const firstLine = text => String(text ?? '').trim().split('\n')[0]

function activity(tool) {
  const args = argsOf(tool)
  const file = basename(String(args.Path ?? ''))
  const known = { read_file: 'Reading ' + file, write_file: 'Writing ' + file, edit_file: 'Editing ' + file, search_web: 'Searching the web', invoke_subagent: 'Running a helper', swarm: 'Running helpers', update_focus: 'Planning', update_steps: 'Planning' }
  const text = tool.name === 'run_command' ? 'Running ' + firstLine(args.CommandLine) : (known[tool.name] ?? 'Using ' + tool.name)
  return text.slice(0, ACTIVITY_CHARS)
}

export function isHwylCommand(command) {
  const [first, ...rest] = String(command).trimEnd().split('\n')
  const found = HWYL.exec(first)
  if (!found) return false
  // A message must end with the command: after its last line nothing else runs.
  return found[1] ? rest.indexOf(found[1]) === rest.length - 1 && rest.length > 0 : rest.length === 0
}

// What a permission request means for the user. Nothing to ask means yes.
function questionOf(tool, { resource = {}, actionDescription }, cwd) {
  const { action, target } = resource
  const args = argsOf(tool)
  if ((tool.name === 'read_file' || tool.name === 'search_web') && (action === 'read_file' || action === 'read_url')) return
  const words = args[TYPED[tool.name]]
  const isOutside = tool.name === 'run_command' && (String(args.BypassSandbox) === 'true' || action === 'unsandboxed')
  const title = 'Antigravity wants to run a command' + (isOutside ? ' outside its sandbox' : '') + whereOf(args.Cwd, cwd)
  const isShell = tool.name === 'run_command' && typeof words === 'string' && (action === 'command' || action === 'unsandboxed')
  // What an agent says to others is no command, whatever its words name.
  if (isShell && isOutside && isHwylCommand(words)) return
  // A risky command gets a question of its own, which "always" does not cover.
  if (typeof words === 'string' && isRisky(words)) return { command: words, title, detail: words }
  // Out of its sandbox a command can do more than its words tell, so one that changes files outside the project gets no "always".
  const isChange = () => changeQuestion('Antigravity', words, resolve(cwd, String(args.Cwd ?? '')), file => isFree(file, cwd, cwd, GUARDED), cwd)
  if (isShell) return isOutside ? { tool: isChange() ? undefined : 'unsandboxed', title, detail: words } : undefined
  // The gate lets the agent's own files pass.
  if (tool.name === 'write_file' || tool.name === 'edit_file') return outsideQuestion('Antigravity', [args.Path], args, () => false, cwd, cwd, GUARDED)
  const name = action === 'mcp' ? target : (tool.name ?? action)
  // A command that Hwyl cannot read gets no "always".
  const isUnread = typeof words !== 'string' && (tool.name in TYPED || action === 'command' || action === 'unsandboxed')
  return { tool: isUnread ? undefined : name, title: `Antigravity wants to use ${name}`, detail: detailOf([actionDescription, target, tool.argumentsJson].filter(Boolean).join('\n')) }
}

// In a side chat only what reads gets a yes. The gate refuses the rest before it gets here.
function isReadingRequest(tool, { resource }) {
  const args = argsOf(tool)
  if (tool.name === 'run_command') return String(args.BypassSandbox) !== 'true' && resource?.action === 'command' && isReading(args.CommandLine)
  return (tool.name === 'read_file' || tool.name === 'search_web') && (resource?.action === 'read_file' || resource?.action === 'read_url')
}

export async function run({ cwd, session, isAside, model, effort, instructions, env, ask, onSession, onActivity, onEvent }) {
  const folder = isAside ? realpathSync(mkdtempSync(join(tmpdir(), 'hwyl-antigravity-'))) : own()
  const drop = () => isAside && rmSync(folder, { recursive: true, force: true })
  let engine
  let cascadeId = session
  let gate
  let chosen
  try {
    gate = prepare(folder, isAside ? 'aside' : 'run')
    if (isAside && session) await copy(session, folder)
    if (session && !existsSync(conversationFile(join(folder, 'antigravity'), session))) throw new Error('it no longer has this conversation')
    engine = await start({ folder, cwd, env })
    const { response: available } = await engine.call('GetAvailableModels')
    let kept
    if (session) {
      const { trajectory } = await engine.call('GetCascadeTrajectory', { cascadeId })
      const last = trajectory?.executorMetadatas?.at(-1)?.cascadeConfig?.plannerConfig
      kept = last?.requestedModel?.model ?? last?.planModel
    } else {
      ;({ cascadeId } = await engine.call('StartCascade', { source: 'CORTEX_TRAJECTORY_SOURCE_SDK', trajectoryType: 'CORTEX_TRAJECTORY_TYPE_CASCADE', workspaceUris: [pathToFileURL(cwd).href] }))
    }
    chosen = engineModel(available, { model, effort }, kept)
  } catch (error) {
    await engine?.stop()
    drop()
    throw new Error('Antigravity did not open the session: ' + error.message)
  }
  if (!isAside) onSession?.(cascadeId)

  let turn
  let closing
  const exited = engine.exited.then(() => {
    finish(turn, { status: 'error', text: engine.gone() })
    drop()
  })

  function finish(current, outcome) {
    if (!current || current.over) return
    current.over = true
    clearTimeout(current.settle)
    clearTimeout(current.deadline)
    current.watching.abort()
    turn = undefined
    onActivity?.(undefined)
    current.resolve(current.isStopped ? { status: 'aborted', text: 'Stopped.' } : (outcome ?? current.failure ?? outcomeOf(current)))
  }

  // The last words of the model are the answer, unless an error came after them. A command or a timer can wake the model
  // again after it has answered, and then it says that it has nothing to add.
  function outcomeOf(current) {
    const steps = [...current.steps].sort(([a], [b]) => a - b).map(([, step]) => step)
    const said = steps.map(step => step.plannerResponse?.response?.trim() ?? '')
    const full = said.findLastIndex(text => text && !PASS.test(text))
    const last = full < 0 ? said.findLastIndex(text => text) : full
    const failed = steps.slice(last + 1).findLast(step => step.type === FAILURE)
    if (failed) {
      const error = failed.errorMessage?.error ?? failed.error
      return { status: 'error', text: error?.userErrorMessage || error?.shortError || 'Antigravity could not go on.' }
    }
    return last < 0 ? { status: 'error', text: 'The turn ended without an answer.' } : { status: 'answer', text: steps[last].plannerResponse.response.trim() }
  }

  // The turn ends when the conversation and its helpers have been idle for a moment.
  function check(current) {
    if (current.over || !current.isSent || !current.isIdle || [...current.helpers.values()].some(isIdle => !isIdle)) {
      clearTimeout(current.settle)
      current.settle = undefined
      return
    }
    current.settle ??= setTimeout(() => finish(current), current.isStopped || current.steps.size ? SETTLE_MS : LOST_MS)
  }

  async function answer(current, id, trajectoryId, stepIndex, step) {
    const [kind, spec] = Object.entries(step.requestedInteraction)[0]
    const tool = step.metadata?.toolCall ?? {}
    let reply = { confirm: false }
    if (kind === 'permission') {
      let yes = false
      try {
        if (!current.isStopped) {
          const question = isAside ? undefined : questionOf(tool, spec, cwd)
          yes = isAside ? isReadingRequest(tool, spec) : !question || (await ask(question)) === true
        }
      } catch {}
      // A yes that comes after the turn was stopped lets nothing run.
      reply = { allow: yes && !current.isStopped, scope: 'PERMISSION_SCOPE_ONCE' }
    } else if (kind === 'filePermission') reply = { allow: false, scope: 'PERMISSION_SCOPE_ONCE', absolutePathUri: spec.absolutePathUri }
    else if (kind === 'askQuestion') reply = { cancelled: true }
    else if (kind === 'elicitation') reply = { action: 'decline' }
    await engine.call('HandleCascadeUserInteraction', { cascadeId: id, interaction: { trajectoryId, stepIndex, [kind]: reply } })
  }

  function take(current, id, update) {
    const isMain = id === cascadeId
    const { indices = [], steps = [] } = update.mainTrajectoryUpdate?.stepsUpdate ?? {}
    steps.forEach((step, i) => {
      const index = indices[i] ?? 0
      if (isMain && index < current.baseline) return
      if (step.status === WAITING && step.requestedInteraction) {
        const key = [id, index, JSON.stringify(step.requestedInteraction)].join(' ')
        if (!current.asked.has(key)) {
          current.asked.add(key)
          answer(current, id, update.trajectoryId, index, step).catch(() => {
            // A question that cannot be answered, or read, would hold the turn for good.
            if (!current.over && !current.isStopped) halt(current, { status: 'error', text: 'Antigravity asked something that Hwyl cannot answer.' })
          })
        }
      }
      if (!isMain || step.type === PROMPT) return
      current.steps.set(index, step)
      const tool = step.metadata?.toolCall
      if (!ENDED.has(step.status)) {
        if (tool) onActivity?.(activity(tool))
      } else if (!current.reported.has(index)) {
        current.reported.add(index)
        onEvent?.(step)
        onActivity?.(undefined)
      }
    })
    if (!isMain) return
    // A message without a status or without "fullyIdle" means: not idle.
    current.isIdle = update.status === IDLE && update.fullyIdle === true
    check(current)
  }

  // The engine ends a stream now and then, so it is opened again for as long as the turn lasts.
  async function watch(current, id) {
    while (!current.over && !engine.gone()) {
      try {
        for await (const message of engine.stream('StreamAgentStateUpdates', { conversationId: id, subscriberId: randomUUID() }, current.watching.signal)) {
          if (message.update && !current.over) take(current, id, message.update)
        }
      } catch {}
      if (!current.over) await sleep(RETRY_MS)
    }
  }

  // Helpers ask for permission in conversations of their own.
  async function findHelpers(current) {
    while (!current.over && !engine.gone()) {
      const { trajectorySummaries = {} } = await engine.call('GetAllCascadeTrajectories').catch(() => ({}))
      if (current.over) return
      for (const [id, summary] of Object.entries(trajectorySummaries)) {
        if (id === cascadeId || summary.trajectoryMetadata?.rootConversationId !== cascadeId) continue
        const isIdle = summary.status === IDLE
        if (!current.helpers.has(id)) {
          if (isIdle) continue
          watch(current, id)
        }
        current.helpers.set(id, isIdle)
      }
      check(current)
      await sleep(POLL_MS)
    }
  }

  // Stops the model, and the commands that this turn left in the background.
  async function halt(current, failure) {
    current.failure = failure
    const ids = [cascadeId, ...current.helpers.keys()]
    await Promise.all(ids.map(id => engine.call('CancelCascadeInvocation', { cascadeId: id }).catch(() => {})))
    try {
      const { tasks = [] } = await engine.call('ListBackgroundTasks')
      for (const { conversationId, task } of tasks) {
        const index = task?.stepIndex ?? 0
        if (ids.includes(conversationId) && (conversationId !== cascadeId || index >= current.baseline)) {
          await engine.call('CancelCascadeSteps', { cascadeId: conversationId, stepIndices: [index] }).catch(() => {})
        }
      }
    } catch {
      // Also without a list that Hwyl can read, the turn ends.
    }
    if (!current.over) current.deadline = setTimeout(() => finish(current), STOP_MS)
  }

  function interrupt() {
    if (!turn || turn.isStopped) return
    turn.isStopped = true
    if (turn.isSent) turn.halted = halt(turn)
  }

  async function begin(current, prompt) {
    const { trajectory } = await engine.call('GetCascadeTrajectory', { cascadeId })
    current.baseline = trajectory?.steps?.length ?? 0
    if (current.over) return
    if (current.isStopped) return finish(current)
    watch(current, cascadeId)
    findHelpers(current)
    const plannerConfig = {
      requestedModel: { model: chosen },
      conversational: {},
      ...(instructions && { promptSectionCustomizationConfig: { appendPromptSections: [{ title: 'Hwyl', content: instructions + '\n' + SANDBOX_NOTE }] } }),
      // Without the hook nothing may run.
      customizationDiscoveryConfig: { hooks: { failClosedPluginPaths: [{ absolute: gate }] } },
    }
    await engine.call('SendUserCascadeMessage', { cascadeId, items: [{ text: prompt }], cascadeConfig: { plannerConfig } })
    current.isSent = true
    if (current.isStopped) current.halted = halt(current)
    check(current)
  }

  function send(prompt) {
    return new Promise(resolve => {
      if (engine.gone()) return resolve({ status: 'error', text: engine.gone() })
      const current = (turn = { resolve, baseline: 0, steps: new Map(), reported: new Set(), asked: new Set(), helpers: new Map(), watching: new AbortController() })
      begin(current, prompt).catch(error => finish(current, { status: 'error', text: error.message }))
    })
  }

  async function shutDown() {
    const current = turn
    interrupt()
    await current?.halted
    finish(current)
    await engine.stop()
    await exited
  }

  return { send, interrupt, close: () => (closing ??= shutDown()), exited }
}
