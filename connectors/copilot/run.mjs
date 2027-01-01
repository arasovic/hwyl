import { randomUUID } from 'node:crypto'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

import { changeQuestion } from '../../lib/changed.mjs'
import { isFree, isInside, patched } from '../../lib/inside.mjs'
import { isReading, ONLY_READ } from '../../lib/reading.mjs'
import { detailOf, isRisky, outsideQuestion } from '../../lib/risky.mjs'
import { cliPath, home, setupOf, start } from './copilot.mjs'

const LIMIT_MS = 30_000
const CLOSE_MS = 3000
const ACTIVITY_CHARS = 40
const TRACED = /^(assistant\.message|tool\.execution_(start|complete)|permission\.(requested|completed)|subagent\.\w+|abort|session\.(error|idle))$/
const NO_HOOKS = 'this Copilot does not run hooks, so Hwyl could not ask you before a push. Update Copilot.'
const SHELLS = new Set(['bash', 'powershell'])
// The tools that change nothing.
const READS = new Set('view grep rg glob web_fetch skill lexical_code_search semantic_code_search tool_search_tool read_bash list_bash read_agent list_agents'.split(' '))
const EDITS = new Set(['create', 'edit', 'apply_patch'])
const filesOf = (tool, args) => (tool === 'apply_patch' ? patched(args) : [args?.path])
// The tools that need no question. A shell command is judged by what it says, an edit by its files, and every other tool is asked about.
const SAFE = new Set([...READS, ...EDITS, 'stop_bash', 'task', 'write_agent', 'sql'])
// What a side chat gets of the user's Copilot folder. Files are copied, so that what Copilot writes stays in the copy.
const COPIED = ['config.json', 'copilot-instructions.md', 'lsp-config.json', 'mcp-config.json', 'providers.json', 'settings.json']
const LINKED = ['agents', 'extensions', 'hooks', 'installed-plugins', 'instructions', 'skills']

export const isInstalled = () => !!cliPath()

export async function models({ cwd }) {
  const copilot = start({ cwd })
  const timer = setTimeout(copilot.kill, LIMIT_MS)
  try {
    await copilot.hello()
    return (await setupOf(copilot)).offer
  } finally {
    clearTimeout(timer)
    await copilot.close()
  }
}

// Copilot keeps a session in a folder of its own. A side chat gets a Copilot folder with a copy of it, so the session
// stays as it is and the side chat does not show in the user's list.
function copyOf(session) {
  const folder = mkdtempSync(join(tmpdir(), 'hwyl-aside-'))
  const own = home()
  try {
    for (const name of COPIED) if (existsSync(join(own, name))) cpSync(join(own, name), join(folder, name))
    for (const name of LINKED) if (existsSync(join(own, name))) symlinkSync(join(own, name), join(folder, name))
    if (session) {
      const place = join('session-state', session)
      if (!existsSync(join(own, place, 'events.jsonl'))) throw new Error('Copilot has not saved this conversation, so there is nothing to copy')
      cpSync(join(own, place), join(folder, place), { recursive: true, filter: path => !basename(path).startsWith('inuse.') })
      // The agent may be writing right now, and half a line would make the copy unreadable.
      const events = join(folder, place, 'events.jsonl')
      const text = readFileSync(events, 'utf8')
      writeFileSync(events, text.slice(0, text.lastIndexOf('\n') + 1))
    }
  } catch (error) {
    rmSync(folder, { recursive: true, force: true })
    throw error
  }
  return folder
}

// What the hook says before a tool runs. Nothing leaves it to Copilot, so that what the user denies stays denied.
function judge({ toolName, toolArgs }, isAside, outsideOf) {
  const isShell = SHELLS.has(toolName)
  const command = isShell && typeof toolArgs?.command === 'string' ? toolArgs.command : undefined
  if (isAside) {
    const reads = isShell ? isReading(command) && toolArgs.mode !== 'async' && !toolArgs.detach : READS.has(toolName)
    return reads ? undefined : { permissionDecision: 'deny', permissionDecisionReason: ONLY_READ }
  }
  // "ask" holds also where the user's settings or hooks would let the tool run.
  if ((isShell ? command === undefined || isRisky(command) : !SAFE.has(toolName)) || outsideOf(toolName, toolArgs)) return { permissionDecision: 'ask' }
}

const firstLine = text => String(text ?? '').trim().split('\n')[0]

function activity({ toolName, arguments: args }) {
  const file = basename(String(args?.path ?? ''))
  const known = { view: `Reading ${file}`, create: `Writing ${file}`, edit: `Editing ${file}`, apply_patch: 'Editing files', grep: 'Searching the code', rg: 'Searching the code', glob: 'Listing files', web_fetch: 'Reading a web page' }
  const text = SHELLS.has(toolName) ? 'Running ' + firstLine(args?.command) : (known[toolName] ?? 'Using ' + toolName)
  return text.slice(0, ACTIVITY_CHARS)
}

export async function run({ cwd, session, isAside, title, model, effort, instructions, env, ask, onSession, onActivity, onEvent }) {
  const folder = isAside && isInstalled() ? copyOf(session) : undefined
  const sessionId = session ?? randomUUID()
  const name = title?.replace(/[\p{Cc}"]/gu, ' ').slice(0, 100).trim()
  // The plan of a session is in Copilot's own folder for it.
  const isOwn = file => isFree(file, cwd) || isInside(file, join(home(), 'session-state', sessionId), cwd)
  function outsideOf(tool, args) {
    if (SHELLS.has(tool)) return changeQuestion('Copilot', String(args?.command ?? ''), cwd, isOwn)
    const files = EDITS.has(tool) ? filesOf(tool, args) : undefined
    if (files && !(files.length && files.every(isOwn))) return outsideQuestion('Copilot', files, args)
  }
  // The tool calls that our hook sent to the user.
  const questions = new Set()
  let hooked = false
  let announced = false
  let turn
  let closing

  const copilot = start({ cwd, env: { ...env, ...(folder && { COPILOT_HOME: folder }) }, onRequest: serve, onEvent: notice })

  const exited = copilot.exited.then(reason => {
    if (turn) finish(turn.stopped ? 'aborted' : 'error', turn.stopped ? 'Stopped.' : reason)
    if (folder) rmSync(folder, { recursive: true, force: true })
  })

  function announce() {
    if (announced || isAside) return
    announced = true
    onSession?.(sessionId)
  }

  function finish(status, text) {
    turn?.resolve({ status, text })
    turn = undefined
    onActivity?.(undefined)
  }

  // What still runs, or nothing when Hwyl cannot read the list.
  const listTasks = () => copilot.call('session.tasks.list', { sessionId }).then(({ tasks }) => tasks.filter(({ status }) => status === 'running')).catch(() => {})

  // A command sent to the background outlives the turn, and even Copilot itself.
  async function cancelTasks(since) {
    const tasks = ((await listTasks()) ?? []).filter(task => !(Date.parse(task.startedAt) < since))
    await Promise.all(tasks.map(({ id }) => copilot.call('session.tasks.cancel', { sessionId, id }).catch(() => {})))
  }

  const abort = () => copilot.call('session.abort', { sessionId }).catch(() => {})

  async function serve(method, params) {
    if (method !== 'hooks.invoke') return
    hooked = true
    if (params.hookType !== 'preToolUse') return {}
    const output = judge(params.input, isAside, outsideOf)
    if (output?.permissionDecision === 'ask') questions.add(params.input.toolCallId)
    return output ? { output } : {}
  }

  // True only when Hwyl or the user says yes.
  async function allows(request) {
    if (!hooked || turn?.stopped) return false
    const { kind, toolCallId, toolName, serverName, toolArgs, args, ...rest } = request
    const { managedApprovalRequired: isRule, requestSandboxBypass: isEscape } = rest
    // Copilot wants a person to decide: for our hook, for a rule of the user's company, or to leave its sandbox.
    const isQuestion = questions.has(toolCallId) || isRule || isEscape
    const isShell = kind === 'shell' || SHELLS.has(toolName)
    const command = kind === 'shell' ? request.fullCommandText : isShell ? toolArgs?.command : undefined
    if (isAside) return !isQuestion && (kind === 'read' || kind === 'url' || (kind === 'shell' && isReading(command)))
    const isText = typeof command === 'string'
    const isRiskyCommand = isText && isRisky(command)
    if (!isQuestion && (['read', 'write', 'url'].includes(kind) || (kind === 'shell' && isText && !isRiskyCommand))) return true
    const tool = [serverName, toolName].filter(Boolean).join(' ') || kind
    const title = isEscape ? 'Copilot wants to leave its sandbox' : 'Copilot wants to ' + (isRiskyCommand ? 'run a command' : 'use ' + tool)
    // A rule wants a person each time, and so does a command or a name that Hwyl cannot read. Without a tool the page offers no
    // "always".
    const question = isRiskyCommand ? { command, title, detail: command }
      : (questions.has(toolCallId) && !isRule && !isEscape && outsideOf(toolName, toolArgs)) || { tool: isRule || (isShell && !isText) || (['mcp', 'custom-tool', 'hook'].includes(kind) && !toolName) ? undefined : isEscape ? 'sandbox' : tool, title, detail: detailOf(isText ? command : JSON.stringify(toolArgs ?? args ?? rest)) }
    return (await ask(question)) === true
  }

  async function decide({ requestId, permissionRequest, resolvedByHook }) {
    if (resolvedByHook) return
    // Copilot waits for an answer, also when Hwyl cannot read what it asks.
    const result = (await allows(permissionRequest).catch(() => false)) ? { kind: 'approve-once' } : { kind: 'reject', feedback: isAside ? ONLY_READ : 'The user did not allow this.' }
    await copilot.call('session.permissions.handlePendingPermissionRequest', { sessionId, requestId, result }).catch(() => {})
  }

  function conclude(isAborted) {
    if (isAborted || turn.stopped) {
      // What the stopped turn started in the meantime goes too.
      cancelTasks(turn.since)
      return finish('aborted', 'Stopped.')
    }
    if (turn.error) return finish('error', turn.error)
    const last = turn.messages.findLast(({ phase }) => phase === 'final_answer') ?? turn.messages.at(-1)
    if (last) finish('answer', last.content)
    else finish('error', 'The turn ended without an answer.')
  }

  // Copilot calls a session idle only once attached commands have ended too, and a server never does. The turn then
  // ends with the main agent. Agents in the background wake it up again, so those are waited for.
  async function rest(current, isAborted) {
    if (!isAborted && !current.stopped) {
      const running = await listTasks()
      if (running && (running.some(({ type }) => type === 'agent') || !running.some(({ type }) => type === 'shell'))) return
    }
    if (turn === current) conclude(isAborted)
  }

  function notice({ sessionId: id, event }) {
    if (id !== sessionId) return
    const { type, data = {}, agentId } = event
    if (TRACED.test(type)) onEvent?.(event)
    if (type === 'permission.requested') decide(data)
    if (type === 'tool.execution_start') onActivity?.(activity(data))
    if (type === 'tool.execution_complete') onActivity?.(undefined)
    // What a subagent says, and when it rests, is not the end of the turn.
    if (agentId || !turn) return
    if (type === 'user.message') {
      turn.isStarted = true
      announce()
    } else if (type === 'assistant.turn_start') {
      turn.isRunning = true
      if (!hooked) {
        finish('error', NO_HOOKS)
        abort()
      } else if (turn.stopped) abort()
    } else if (type === 'assistant.message') {
      turn.error = undefined
      if (data.content) turn.messages.push(data)
    } else if (type === 'session.error') turn.error = data.message
    // An idle from before this message was taken is about an earlier one.
    else if (!turn.isStarted) return
    else if (type === 'session.idle') conclude(data.aborted)
    else if (type === 'assistant.idle') rest(turn, data.aborted)
  }

  function interrupt() {
    if (!turn || turn.stopped) return
    turn.stopped = true
    // An abort before the run has begun leaves it without an end. It is sent when the run begins.
    if (turn.isRunning) abort()
    cancelTasks(turn.since)
  }

  async function shutDown() {
    interrupt()
    const timer = setTimeout(copilot.kill, CLOSE_MS)
    await cancelTasks()
    await copilot.call('session.detach', { sessionId }).catch(() => {})
    clearTimeout(timer)
    await copilot.close()
    await exited
  }

  const close = () => (closing ??= shutDown())

  try {
    await copilot.hello()
    const { providers, models, offer } = await setupOf(copilot)
    // A new session without a model would ask GitHub for one, also for a user who has none there.
    const chosen = model ?? (session ? undefined : offer.default.model)
    if (!session && !chosen) throw new Error('it has no model of its own here. Choose one for it')
    // Hooks of the project are code from the folder. They run only where the user trusts it.
    const { trusted } = await copilot.call('permissions.folderTrust.checkTrust', { path: cwd }).catch(() => ({}))
    await copilot.call(session ? 'session.resume' : 'session.create', {
      sessionId,
      clientName: 'hwyl',
      ...(!session && name && { name }),
      workingDirectory: cwd,
      model: chosen,
      inference: { reasoningEffort: effort ?? (session || model ? undefined : offer.default.effort), ...(providers.length && { providers, models }) },
      ...(instructions && { systemMessage: { mode: 'append', content: instructions } }),
      // Every request comes here, also where the user lets Copilot approve by itself.
      permissions: { request: true, mode: 'manual' },
      hooks: { hasHandlers: true, enableRepositoryHooks: trusted === true },
      enableConfigDiscovery: true,
    })
  } catch (error) {
    await close()
    throw new Error('Copilot did not open the session: ' + error.message)
  }
  // A session with a name is saved from the start, any other with its first message.
  if (session || name) announce()

  return {
    send: prompt => new Promise(resolve => {
      if (copilot.gone()) return resolve({ status: 'error', text: copilot.gone() })
      const current = (turn = { resolve, since: Date.now(), messages: [] })
      copilot.call('session.send', { sessionId, prompt }).catch(error => {
        if (turn === current) finish(current.stopped ? 'aborted' : 'error', current.stopped ? 'Stopped.' : error.message)
      })
    }),
    interrupt,
    close,
    exited,
  }
}
