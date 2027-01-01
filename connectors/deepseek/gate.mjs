// Hwyl's plugin inside DeepSeek Harness. run.mjs adds it with an overlay and talks with it over Node's IPC channel. It
// asks before a tool runs, keeps a side chat to reading, adds the instructions, and lists the models.
import { resolve } from 'node:path'

import { changeQuestion } from '../../lib/changed.mjs'
import { holds, isFree, patched, temporary } from '../../lib/inside.mjs'
import { isReading, ONLY_READ } from '../../lib/reading.mjs'
import { detailOf, isRisky, outsideQuestion, whereOf } from '../../lib/risky.mjs'

const REFUSED = 'The user did not allow this.'
const NOT_ASKED = 'Hwyl could not ask the user, so this did not run.'
const SHELLS = new Set(['bash', 'pwsh'])
// The tools whose words run as a command, and where the words are.
const TYPED = new Map([['bash', 'command'], ['pwsh', 'command'], ['terminal_send', 'text'], ['run_code', 'code']])
// The tools that change nothing.
const READS = new Set('read read_image glob grep web_fetch web_search skill job_list job_output list_agents list_subagent_models get_goal schedule_list schedule_view session_search session_trace session_event_read session_event_search session_event_trace terminal_list terminal_read list_mcp_resources list_mcp_resource_templates read_mcp_resource'.split(' '))
// The tools that change files, and the files.
const EDITS = new Map([
  ['write', args => [args?.file_path]],
  ['edit', args => [args?.file_path]],
  ['str_replace_editor', args => (args?.command === 'view' ? undefined : [args?.path])],
  ['apply_patch', args => patched(args?.input)],
])
// The tools that need no question. A shell command is judged by what it says, an edit by its files, and every other tool is asked about.
const SAFE = new Set([...READS, ...EDITS.keys(), ...'todo_write create_goal update_goal job_kill wait_agent send_message interrupt_agent subagent subagent_fork ask_user_question exit_plan_mode present'.split(' ')])

export const name = 'hwyl-gate'
export const inject = ['agentDefaultModel', 'llm', 'sessions', 'systemPrompt', 'tools']

// Whether DeepSeek Harness asks about an edit by itself. Its sandbox does, unless the file is in a folder that it lets through, such as
// the .git that a worktree shares with its repository. The user may also have switched it off.
function isHeld(file, { mode, workspaceRoot, additionalWritableRoots = [] } = { mode: 'danger-full-access' }) {
  try {
    return mode !== 'danger-full-access' && ![workspaceRoot, ...additionalWritableRoots, ...temporary()].some(folder => holds(folder, file))
  } catch {
    return false
  }
}

function outsideOf(tool, args, policy) {
  const project = process.cwd()
  const isOwn = file => isFree(file, project) || isHeld(file, policy)
  const files = EDITS.get(tool)?.(args)
  if (files) return outsideQuestion('DeepSeek', files, args, isOwn, project)
  if (SHELLS.has(tool) && typeof args?.command === 'string') return changeQuestion('DeepSeek', args.command, resolve(args.workdir ?? ''), isOwn, project)
}

function questionOf({ name: tool, arguments: args }, policy) {
  const command = args?.[TYPED.get(tool)]
  if (typeof command === 'string' && isRisky(command)) return { command, title: 'DeepSeek wants to run a command' + whereOf(args.workdir, process.cwd()), detail: command }
  const outside = outsideOf(tool, args, policy)
  if (outside || SAFE.has(tool) || (SHELLS.has(tool) && typeof command === 'string')) return outside
  // A command that Hwyl cannot read gets no "always".
  return { tool: TYPED.has(tool) && typeof command !== 'string' ? undefined : tool, title: 'DeepSeek wants to use ' + tool, detail: detailOf(JSON.stringify(args ?? {})) }
}

// The model names a sandbox mode also when it wants no wider one. A wider one needs a yes, which a side chat never gets.
const isReadingCall = ({ name: tool, arguments: args }) =>
  SHELLS.has(tool) ? isReading(args?.command) && !args.run_in_background : READS.has(tool)

async function catalog(llm) {
  const groups = await Promise.all(llm.listProviders().map(async provider => {
    const found = await llm.listModels(provider.id).catch(() => [])
    return Promise.all(found.map(async model => {
      const reasoning = (await llm.resolveModelInfo(provider.id, model.id).catch(() => undefined))?.reasoning
      return { id: provider.id + '/' + model.id, name: model.name ?? model.id, group: provider.name ?? provider.id, note: model.id, efforts: reasoning?.efforts.map(effort => String(effort.id)) ?? [], defaultEffort: reasoning?.defaultEffort }
    }))
  }))
  return groups.flat()
}

export function apply(ctx, { aside, isListing, instructions }) {
  const send = message => process.connected && process.send(message)
  const waiting = new Map()
  // The calls that got a yes, and what each call was asked to do, for the questions DeepSeek Harness asks itself.
  const cleared = new WeakSet()
  const calls = new Map()
  let asked = 0
  let jobsBefore = new Set()

  const policyOf = ({ agent }) => ctx.get('sandboxPolicy')?.resolve({ session: agent?.session })

  const ask = (question, signal) => new Promise(resolve => {
    if (!process.connected || signal?.aborted) return resolve(false)
    const id = ++asked
    const done = yes => {
      waiting.delete(id)
      signal?.removeEventListener('abort', refuse)
      resolve(yes)
    }
    const refuse = () => done(false)
    waiting.set(id, done)
    signal?.addEventListener('abort', refuse)
    send({ type: 'ask', id, question })
  })

  if (instructions) ctx.systemPrompt.section({ name: 'hwyl', order: 10_000, interpolate: false, text: instructions })

  async function beforeTool(exec, next) {
    calls.set(exec.callId, exec.arguments)
    if (aside) return isReadingCall(exec) ? next() : { kind: 'deny', reason: ONLY_READ }
    const decision = await next()
    const question = ['allow', 'ask'].includes(decision.kind) ? questionOf(exec, policyOf(exec)) : undefined
    if (!question) return decision
    if (!(await ask(question, exec.signal))) return exec.signal?.aborted ? { kind: 'cancel' } : { kind: 'deny', reason: REFUSED }
    cleared.add(exec)
    return decision
  }

  // Runs after every listener of "tools/pre-execute", so it holds also where one of them never let ours run.
  ctx.tools.guard(exec => {
    if (aside) return isReadingCall(exec) ? undefined : ONLY_READ
    if (!cleared.has(exec) && questionOf(exec, policyOf(exec))) return NOT_ASKED
  })

  // What DeepSeek Harness wants a yes for itself, such as leaving its sandbox. Also for its helpers.
  async function onApproval({ toolName, callId, reason = '', signal }) {
    if (aside) return 'rejected'
    const isEscalation = reason.startsWith('escalate sandbox')
    const args = calls.get(callId)
    const title = isEscalation ? 'DeepSeek wants to leave its sandbox' : 'DeepSeek wants your OK for ' + toolName
    const detail = detailOf([reason, args && JSON.stringify(args)].filter(Boolean).join('\n'))
    const tool = isEscalation ? 'sandbox' : toolName
    // An "always" counts only in the folders of the files. A command that changes some gets none: out of its sandbox it can do more
    // than its words tell.
    const outside = outsideOf(toolName, args)
    const always = !outside ? { tool } : outside.folders && !SHELLS.has(toolName) ? { tool, folders: outside.folders } : {}
    return (await ask({ ...always, title, detail }, signal)) ? 'allowed-once' : 'rejected'
  }

  // Not every profile has background jobs, so the service is asked for and not injected.
  const running = session => (ctx.get('jobs')?.list(session) ?? []).filter(job => job.status === 'running')

  const messages = {
    answer: ({ id, yes }) => waiting.get(id)?.(yes === true),
    title: ({ sessionId, title }) => ctx.get('sessionTitle')?.rename(ctx.sessions.get(sessionId), title),
    turn: ({ sessionId }) => {
      jobsBefore = new Set(running(sessionId).map(job => job.id))
    },
    // A command sent to the background outlives a cancelled turn.
    stop: ({ sessionId }) => {
      for (const { id } of running(sessionId)) if (!jobsBefore.has(id)) Promise.resolve(ctx.get('jobs').kill(id, sessionId)).catch(() => {})
    },
  }
  process.on('message', message => {
    try {
      messages[message.type]?.(message)
    } catch (error) {
      ctx.logger.warn('hwyl: %s', error.message)
    }
  })
  process.on('disconnect', () => [...waiting.values()].forEach(done => done(false)))
  // The channel must not keep DeepSeek Harness alive once its client has left.
  process.channel?.unref()

  async function ready() {
    await ctx.get('loader')?.await()
    // Added once everything else is up, so that these two come before the listeners of the user's own plugins.
    ctx.on('tools/pre-execute', beforeTool, { prepend: true })
    ctx.on('approval/request', onApproval, { prepend: true })
    send({ type: 'ready', default: ctx.agentDefaultModel.currentSelection(), models: isListing ? await catalog(ctx.llm) : undefined })
  }
  ready().catch(error => send({ type: 'failed', error: error.message }))
}
