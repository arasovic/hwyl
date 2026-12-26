import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { accessSync, constants, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { exchange } from '../../lib/exchange.mjs'

const ASK_EXTENSION = fileURLToPath(new URL('./ask.ts', import.meta.url))
const KILL_MS = 3000
const TRACED = ['message_end', 'tool_execution_start', 'agent_settled', 'extension_error']
const DRAIN_MS = 500
const PARENT_MARKERS = ['CODEX_THREAD_ID', 'CODEX_SESSION_ID', 'CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_ENTRYPOINT', 'PI_SESSION_ID', 'PI_SESSION_FILE', 'PI_CODING_AGENT', 'PI_SUBAGENT_DEPTH']

export function isInstalled() {
  return (process.env.PATH ?? '').split(delimiter).some(folder => {
    try {
      accessSync(join(folder, 'pi'), constants.X_OK)
      return true
    } catch {
      return false
    }
  })
}

function ownEnv() {
  const env = { ...process.env }
  for (const name of PARENT_MARKERS) delete env[name]
  return env
}

// Pi's own rule: a model takes a level unless its map says null, and the two highest only when its map names them.
const LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const levelsOf = ({ reasoning, thinkingLevelMap }) =>
  reasoning ? LEVELS.filter(level => thinkingLevelMap?.[level] !== null && (thinkingLevelMap?.[level] !== undefined || !['xhigh', 'max'].includes(level))) : []

export async function models({ cwd }) {
  const messages = [{ id: 'models', type: 'get_available_models' }, { id: 'state', type: 'get_state' }]
  const read = ({ type, id, error, data }) => type === 'response' && { id, error, result: data }
  const [{ models }, { model, thinkingLevel }] = await exchange('pi', ['--mode', 'rpc', '--no-session'], messages, ['models', 'state'], read, { cwd, env: ownEnv() })
  const idOf = ({ provider, id }) => provider + '/' + id
  return {
    default: { model: model && idOf(model), effort: thinkingLevel },
    models: models.map(model => ({ id: idOf(model), name: model.name, group: model.provider, note: model.id, efforts: levelsOf(model) })),
  }
}

const firstLine = text => String(text ?? '').trim().split('\n')[0]
const short = text => (text.length > 40 ? `${text.slice(0, 39)}…` : text)

function activity(tool, args = {}) {
  const file = basename(String(args.path ?? ''))
  const verb = { read: 'Reading', edit: 'Editing', write: 'Writing' }[tool]
  if (verb) return short(`${verb} ${file}`)
  if (tool === 'bash' || tool === 'powershell') return short(`Running ${firstLine(args.command)}`)
  if (['grep', 'ffgrep', 'fff-multi-grep'].includes(tool)) return 'Searching the code'
  if (['find', 'fffind', 'ls'].includes(tool)) return 'Listing files'
  if (tool === 'web_search') return 'Searching the web'
  if (tool === 'fetch_content') return 'Reading a web page'
  return short(`Using ${tool}`)
}

// Our own extension sends the question as JSON. Other extensions' dialogs are asked only when they are yes/no.
function dialogQuestion({ method, title, message, options }) {
  if (method === 'confirm' && title === 'hwyl:ask') return { question: JSON.parse(message), reply: confirmed => ({ confirmed }) }
  const question = { title: String(title), detail: String(message ?? title) }
  if (method === 'confirm') return { question, reply: confirmed => ({ confirmed }) }
  if (method !== 'select' || options?.length !== 2) return
  const yes = options.find(option => /^\W*(yes|allow|approve|ok)\b/i.test(option))
  const no = options.find(option => /^\W*(no|block|deny|cancel|reject)\b/i.test(option))
  if (yes && no) return { question, reply: isYes => ({ value: isYes ? yes : no }) }
}

function outcome(message, isAborted) {
  if (isAborted || message?.stopReason === 'aborted') return { status: 'aborted', text: 'The turn was stopped before it finished.' }
  if (message?.stopReason === 'error') return { status: 'error', text: message.errorMessage || 'The model request failed.' }
  const text = message?.content.filter(part => part.type === 'text').map(part => part.text).join('\n').trim()
  return text ? { status: 'answer', text } : { status: 'error', text: 'The turn ended without an answer.' }
}

function fileOf(session) {
  const folder = process.env.PI_CODING_AGENT_SESSION_DIR ?? join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), '.pi', 'agent'), 'sessions')
  const name = readdirSync(folder, { recursive: true }).find(name => name.endsWith(`_${session}.jsonl`))
  if (!name) throw new Error('Pi has not saved this conversation, so there is nothing to copy')
  return join(folder, name)
}

export async function run({ cwd, session, isAside, title, model, effort, instructions, env, ask, onSession, onActivity, onEvent }) {
  // Pi writes a copy to disk. In a folder of its own it stays out of the user's list of sessions.
  const source = isAside && session && fileOf(session)
  const copies = source && mkdtempSync(join(tmpdir(), 'hwyl-aside-'))
  const place = !isAside ? ['--session-id', session ?? randomUUID()] : source ? ['--fork', source, '--session-dir', copies] : ['--no-session']
  const args = ['--mode', 'rpc', ...place, '-e', ASK_EXTENSION]
  if (title) args.push('--name', title)
  if (model) args.push('--model', model)
  if (effort) args.push('--thinking', effort)
  // Pi's --append-system-prompt would drop the user's APPEND_SYSTEM.md, so ask.ts adds the instructions.
  const child = spawn('pi', args, { cwd, env: { ...ownEnv(), ...env, HWYL_INSTRUCTIONS: instructions ?? '', HWYL_ASIDE: isAside ? '1' : '' } })

  let turn
  let sessionId
  let isSessionReported = false
  let isGone = false
  let stderr = ''
  let buffer = ''
  let ready
  const started = new Promise((resolve, reject) => (ready = { resolve, reject }))
  const dialogs = new Set()

  const write = message => child.stdin.writable && child.stdin.write(`${JSON.stringify(message)}\n`)
  const gone = () => `Pi stopped: ${stderr.trim().slice(-500) || `exit code ${child.exitCode ?? child.signalCode}`}`

  function reportSession() {
    if (isSessionReported) return
    isSessionReported = true
    onSession?.(sessionId)
  }

  function finish(result) {
    if (!turn) return
    const { resolve } = turn
    turn = undefined
    onActivity?.(undefined)
    resolve(result)
  }

  function answer(id, reply) {
    if (dialogs.delete(id)) write({ type: 'extension_ui_response', id, ...reply })
  }

  function cancelDialogs() {
    for (const id of dialogs) answer(id, { cancelled: true })
  }

  async function dialog(request) {
    if (!['confirm', 'select', 'input', 'editor'].includes(request.method)) return
    dialogs.add(request.id)
    try {
      const known = !turn?.isAborted && dialogQuestion(request)
      if (known) answer(request.id, known.reply(Boolean(await ask(known.question))))
      else answer(request.id, { cancelled: true })
    } catch {
      answer(request.id, { cancelled: true })
    }
  }

  function receive(event) {
    if (TRACED.includes(event.type)) onEvent?.(event)
    if (event.type === 'extension_ui_request') dialog(event)
    else if (event.type === 'response') {
      if (event.id === 'state') {
        if (!event.success) return ready.reject(new Error(`Pi did not start: ${event.error}`))
        sessionId = event.data.sessionId
        if (event.data.messageCount > 0) reportSession()
        ready.resolve()
      } else if (event.id === 'prompt') {
        if (!event.success) finish({ status: 'error', text: event.error })
        else if (event.data?.disposition === 'handled') finish({ status: 'error', text: 'Pi took the message as a command and gave no answer.' })
      }
    } else if (event.type === 'agent_start') {
      // An abort that arrived before the run began did not stop it.
      if (turn?.isAborted) write({ type: 'abort' })
    } else if (event.type === 'message_end' && event.message.role === 'assistant') {
      // Pi writes the session file from the first message on.
      reportSession()
      if (turn) turn.last = event.message
    } else if (event.type === 'tool_execution_start') onActivity?.(activity(event.toolName, event.args))
    else if (event.type === 'tool_execution_end') onActivity?.(undefined)
    else if (event.type === 'agent_settled') finish(outcome(turn?.last, turn?.isAborted || event.aborted))
  }

  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => {
    const lines = (buffer + chunk).split('\n')
    buffer = lines.pop()
    for (const line of lines) {
      let event
      try {
        event = JSON.parse(line)
      } catch {
        continue
      }
      if (event?.type) receive(event)
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => (stderr = (stderr + chunk).slice(-2000)))
  child.stdin.on('error', () => {})
  child.on('error', error => (stderr += `could not start Pi: ${error.message}`))

  // A background command of the agent can hold the pipes open after Pi is gone.
  const exited = new Promise(resolve => {
    child.on('close', resolve)
    child.on('exit', () => setTimeout(resolve, DRAIN_MS))
  }).then(() => {
    isGone = true
    if (copies) rmSync(copies, { recursive: true, force: true })
    child.stdout.destroy()
    child.stderr.destroy()
    dialogs.clear()
    ready.reject(new Error(gone()))
    finish(turn?.isAborted ? outcome(undefined, true) : { status: 'error', text: gone() })
  })

  function interrupt() {
    if (!turn) return
    turn.isAborted = true
    write({ type: 'abort' })
    cancelDialogs()
  }

  write({ id: 'state', type: 'get_state' })
  await started

  return {
    send(prompt) {
      if (isGone || child.exitCode !== null || child.signalCode !== null) return Promise.resolve({ status: 'error', text: gone() })
      return new Promise(resolve => {
        turn = { resolve }
        write({ id: 'prompt', type: 'prompt', message: prompt })
      })
    },
    interrupt,
    close() {
      if (isGone) return exited
      interrupt()
      cancelDialogs()
      child.stdin.end()
      const timer = setTimeout(() => child.kill('SIGKILL'), KILL_MS)
      return exited.then(() => clearTimeout(timer))
    },
    exited,
  }
}
