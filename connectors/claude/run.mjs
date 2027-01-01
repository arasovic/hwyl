import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { accessSync, constants, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, join } from 'node:path'

import { changeQuestion } from '../../lib/changed.mjs'
import { exchange } from '../../lib/exchange.mjs'
import { isFree, isInside } from '../../lib/inside.mjs'
import { cleanEnv } from '../../lib/marks.mjs'
import { isReading, ONLY_READ } from '../../lib/reading.mjs'
import { isRisky, outsideQuestion, whereOf } from '../../lib/risky.mjs'

const KILL_MS = 3000
const TRACED = ['system', 'assistant', 'user', 'result']
// How far it is with thinking, and what its own window would show.
const NOISE = /^(thinking_tokens|ui_.*|hook_started)$/
const STDERR_CHARS = 2000
const ACTIVITY_CHARS = 40
// What else a session of Claude Code around Hwyl leaves behind.
const PARENT_MARKS = /^CLAUDE_(CODE_(EXECPATH|SSE_PORT)|PID|EFFORT)$/

export function isInstalled() {
  return (process.env.PATH ?? '').split(delimiter).some(folder => {
    try {
      accessSync(join(folder, 'claude'), constants.X_OK)
      return true
    } catch {
      return false
    }
  })
}

// Without hooks and MCP servers: this only reads, and the user has not asked for an agent yet.
const LOOK = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--strict-mcp-config', '--settings', '{"disableAllHooks":true}']

export async function models({ cwd }) {
  const ask = (request_id, subtype) => ({ type: 'control_request', request_id, request: { subtype } })
  const read = ({ type, response }) => type === 'control_response' && { id: response.request_id, error: response.error, result: response.response }
  const [{ models }, { applied }] = await exchange('claude', LOOK, [ask('start', 'initialize'), ask('settings', 'get_settings')], ['start', 'settings'], read, { cwd, env: cleanEnv(PARENT_MARKS) })
  // "default" stands for one of the others.
  const list = models.filter(({ value }) => value !== 'default')
  return {
    default: { model: list.find(({ value, resolvedModel }) => [value, resolvedModel].includes(applied.model))?.value ?? applied.model, effort: applied.effort ?? undefined },
    models: list.map(({ value, displayName, description, supportedEffortLevels }) => ({ id: value, name: displayName, note: description, efforts: supportedEffortLevels ?? [] })),
  }
}

// Every command and every tool from outside, whatever the user's allow rules say. Also a command that Hwyl cannot read. "Monitor"
// can do without one, when it listens to a web socket.
const SHELLS = ['Bash', 'PowerShell', 'Monitor']
const runsUnread = (tool, input) => SHELLS.includes(tool) && !(tool === 'Monitor' && input.ws) && typeof input.command !== 'string'
const needsUser = (tool, input) => tool.startsWith('mcp__') || runsUnread(tool, input) || isRisky(String(input.command ?? ''))

const EDITS = ['Edit', 'Write', 'NotebookEdit']
const fileOf = input => input.file_path ?? input.notebook_path

// In a side chat only these run. The others stay in the list of tools, because another list makes Claude read the whole conversation again.
const READS = ['Read', 'Grep', 'Glob', 'WebSearch', 'WebFetch', 'ToolSearch']
const canAside = (tool, input) => READS.includes(tool) || (tool === 'Bash' && !input?.run_in_background && isReading(input?.command))
// The work that a chat is there for. When Claude Code asks about another of its tools, the user answers: some publish, or start
// an agent somewhere else, and the list of risky commands does not know the words of PowerShell.
const WORKS = [...READS, ...EDITS, 'Bash', 'Monitor', 'Agent', 'Task', 'Skill', 'EnterPlanMode', 'ExitPlanMode', 'EnterWorktree']

function activity(tool, input = {}) {
  const path = fileOf(input)
  const file = path ? basename(path) : ''
  const text = {
    Read: () => `Reading ${file}`,
    Edit: () => `Editing ${file}`,
    NotebookEdit: () => `Editing ${file}`,
    Write: () => `Writing ${file}`,
    Bash: () => `Running ${String(input.command).split('\n')[0]}`,
    Grep: () => `Searching ${input.pattern}`,
    Glob: () => `Searching ${input.pattern}`,
    WebSearch: () => 'Searching the web',
    WebFetch: () => 'Reading a web page',
    Agent: () => 'Running a subagent',
  }[tool]?.() ?? `Using ${tool.split('__').at(-1)}`
  return text.length > ACTIVITY_CHARS ? `${text.slice(0, ACTIVITY_CHARS - 1)}…` : text
}

export async function run({ cwd, session, isAside, title, model, effort, instructions, env, ask, onSession, onActivity, onEvent }) {
  const id = session ?? randomUUID()
  // The folder can be renamed or removed while the chat goes on.
  const usual = realpathSync(cwd)
  const args = [
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--permission-prompt-tool', 'stdio', '--permission-mode', 'default', '--disallowedTools=AskUserQuestion',
    ...(session ? ['--resume', session] : ['--session-id', id]),
    ...(isAside ? [...(session ? ['--fork-session'] : []), '--no-session-persistence'] : []),
    ...(instructions ? ['--append-system-prompt', instructions] : []),
    ...(model ? ['--model', model] : []),
    ...(effort ? ['--effort', effort] : []),
    ...(title && !session ? ['--name', title] : []),
  ]
  const child = spawn('claude', args, { cwd, env: { ...cleanEnv(PARENT_MARKS), ...env } })

  let turn
  let isGone = false
  let isKnown = false
  let stderr = ''
  let buffer = ''
  const asking = new Set()
  // Claude stays where a "cd" went, and says only in its hook where a call will run.
  const folders = new Map()
  const config = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
  // The folders of its plans and of what its helpers remember. It asks nobody about them.
  const notes = new Set(['plans', 'agent-memory'].map(name => join(config, name)))
  function outsideOf(tool, input, folder = usual) {
    const isOwn = file => isFree(file, usual, folder) || [...notes].some(place => isInside(file, place, folder))
    if (SHELLS.includes(tool) && WORKS.includes(tool)) return changeQuestion('Claude', String(input.command ?? ''), folder, isOwn, usual)
    if (EDITS.includes(tool)) return outsideQuestion('Claude', [fileOf(input)], input, isOwn, usual, folder)
  }
  const initId = randomUUID()
  const ready = Promise.withResolvers()
  const exited = Promise.withResolvers()

  const write = message => child.stdin.writable && child.stdin.write(`${JSON.stringify(message)}\n`)
  const respond = (request_id, response) => write({ type: 'control_response', response: { subtype: 'success', request_id, response } })
  const stop = () => write({ type: 'control_request', request_id: randomUUID(), request: { subtype: 'interrupt' } })

  const known = sessionId => {
    if (isKnown) return
    isKnown = true
    onSession?.(sessionId)
  }

  const settle = (status, text) => {
    if (!turn) return
    const { resolve, isAborted } = turn
    turn = undefined
    onActivity?.(undefined)
    resolve(isAborted ? { status: 'aborted', text: 'Interrupted' } : { status, text })
  }

  async function permit(requestId, { tool_name: tool, tool_use_id: use, input, title: heading, description }) {
    if (isAside) return respond(requestId, canAside(tool, input) ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: ONLY_READ })
    const folder = folders.get(use)
    const where = whereOf(folder, usual)
    folders.delete(use)
    const outside = outsideOf(tool, input, folder)
    let isAllowed = WORKS.includes(tool) && !needsUser(tool, input) && !outside
    if (!isAllowed) {
      if (!tool || !input) throw new Error('nothing to show the user')
      asking.add(requestId)
      // What another tool does with a field of this name is not known. An "always" for PowerShell does not cover a push.
      const isCommand = SHELLS.includes(tool) && needsUser(tool, input)
      const question = isCommand && typeof input.command === 'string'
        ? { command: input.command, title: (heading ?? 'Claude wants to run a command') + where, detail: input.command }
        : outside ?? { tool: isCommand ? undefined : tool, title: `Claude wants to use ${tool}`, detail: [JSON.stringify(input), heading, description].filter(Boolean).join('\n') }
      isAllowed = await Promise.resolve().then(() => ask(question)).catch(() => false)
      // Withdrawn while the user was deciding.
      if (!asking.delete(requestId)) return
    }
    respond(requestId, isAllowed ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: 'The user said no.' })
  }

  function control({ request_id, request }) {
    // Claude waits for an answer, also when it says something in a form that Hwyl does not know.
    if (request?.subtype === 'can_use_tool') return permit(request_id, request).catch(() => respond(request_id, { behavior: 'deny', message: 'Hwyl could not ask the user.' }))
    if (request?.subtype === 'hook_callback') {
      try {
        const { tool_name, tool_input, tool_use_id, cwd: folder } = request.input
        // This also holds back what the user's own rules allow.
        if (isAside) return respond(request_id, { hookSpecificOutput: { hookEventName: 'PreToolUse', ...(canAside(tool_name, tool_input) ? { permissionDecision: 'allow' } : { permissionDecision: 'deny', permissionDecisionReason: ONLY_READ }) } })
        if (folder !== usual) folders.set(tool_use_id, folder)
        if (!needsUser(tool_name, tool_input) && !outsideOf(tool_name, tool_input, folder)) return respond(request_id, {})
      } catch {}
      // "ask" sends the call to can_use_tool even when an allow rule covers it. Deny rules still win.
      return respond(request_id, { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask' } })
    }
    write({ type: 'control_response', response: { subtype: 'error', request_id, error: 'not supported' } })
  }

  function read(message) {
    const { type } = message
    if (TRACED.includes(type) && !NOISE.test(message.subtype)) onEvent?.(message)
    // The folder of its own memory. The settings of a project can name any other one here.
    if (message.subtype === 'init') Object.values(message.memory_paths ?? {}).filter(path => basename(path) === 'memory' && isInside(path, join(config, 'projects'))).forEach(path => notes.add(path))
    if (type === 'control_request') return control(message)
    if (type === 'control_cancel_request') return asking.delete(message.request_id)
    if (type === 'control_response' && message.response.request_id === initId) {
      if (message.response.subtype === 'success') return ready.resolve()
      ready.reject(new Error(`Claude did not start: ${message.response.error}`))
      return child.kill()
    }
    if (type === 'command_lifecycle' && message.state === 'started' && message.command_uuid === turn?.uuid) {
      turn.isStarted = true
      // An interrupt that came before Claude took up the message did not reach this turn.
      if (turn.isAborted) stop()
    }
    if (type === 'user' && Array.isArray(message.message.content) && message.message.content.some(part => part.type === 'tool_result')) onActivity?.(undefined)
    if (type === 'assistant') {
      // Only now is the session on disk.
      known(message.session_id ?? id)
      for (const part of message.message.content) if (part.type === 'tool_use') onActivity?.(activity(part.name, part.input))
    }
    if (type === 'result') {
      onActivity?.(undefined)
      if (!turn) return
      // Claude also starts turns by itself, when background work ends. Their results are not ours.
      const answered = message.user_message_uuids ?? []
      if (!answered.includes(turn.uuid) && (message.origin || answered.length || !(turn.isStarted || message.is_error))) return
      const isError = message.is_error || message.subtype !== 'success'
      settle(isError ? 'error' : 'answer', message.result || message.errors?.join('. ') || (isError ? `Claude failed: ${message.subtype}` : ''))
    }
  }

  child.stdout.setEncoding('utf8').on('data', chunk => {
    const lines = (buffer + chunk).split('\n')
    buffer = lines.pop()
    for (const line of lines) {
      try {
        read(JSON.parse(line))
      } catch {
        // Not a message Claude meant for us.
      }
    }
  })
  child.stderr.setEncoding('utf8').on('data', chunk => (stderr = (stderr + chunk).slice(-STDERR_CHARS)))
  child.stdin.on('error', () => {})

  const gone = reason => {
    isGone = true
    asking.clear()
    ready.reject(new Error(reason))
    settle('error', reason)
    exited.resolve()
  }
  child.on('error', error => gone(`Could not start Claude: ${error.message}`))
  // A command left running can hold the pipes open after Claude is gone.
  child.on('exit', () => setTimeout(() => [child.stdout, child.stderr].forEach(stream => stream.destroy()), 500).unref())
  child.on('close', (code, signal) => gone(`Claude stopped: ${stderr.trim() || signal || `exit code ${code}`}`))

  write({ type: 'control_request', request_id: initId, request: { subtype: 'initialize', hooks: { PreToolUse: [{ hookCallbackIds: ['permission'] }] } } })
  await ready.promise
  if (session) known(session)

  return {
    send(prompt) {
      if (isGone) return Promise.resolve({ status: 'error', text: 'Claude is not running' })
      return new Promise(resolve => {
        turn = { uuid: randomUUID(), resolve }
        write({ type: 'user', uuid: turn.uuid, message: { role: 'user', content: prompt } })
      })
    },
    interrupt() {
      if (!turn) return
      turn.isAborted = true
      asking.clear()
      stop()
    },
    close() {
      child.stdin.end()
      const timer = setTimeout(() => child.kill('SIGKILL'), KILL_MS)
      exited.promise.then(() => clearTimeout(timer))
      return exited.promise
    },
    exited: exited.promise,
  }
}
