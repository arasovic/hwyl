import { spawn } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { basename, delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { changeQuestion } from '../../lib/changed.mjs'
import { exchange } from '../../lib/exchange.mjs'
import { isFree } from '../../lib/inside.mjs'
import { cleanEnv } from '../../lib/marks.mjs'
import { isReading } from '../../lib/reading.mjs'
import { isRisky, outsideQuestion, whereOf } from '../../lib/risky.mjs'
import { codex, START } from './codex.mjs'
import { isShell, MARK } from './hook.mjs'

// What else a session of Codex around Hwyl leaves behind.
const PARENT_MARKS = /^CODEX_(SANDBOX\w*|INTERNAL_ORIGINATOR_OVERRIDE|APP_TOOLS_PIPE_PATH|MCP_PARENT_\w+)$/
const CLOSE_MS = 3000
const TRACED = /^((item|turn)\/(started|completed)|error)$/
const STDERR_CHARS = 2000
const HOOK = `"${process.execPath}" "${fileURLToPath(new URL('./hook.mjs', import.meta.url))}"`
const settingOf = hook => `hooks.PreToolUse=[{matcher="Bash",hooks=[{type="command",command=${JSON.stringify(hook)},timeout=10,onFailure="block"}]}]`

const executable = path => {
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export const isInstalled = () => codex.includes('/')
  ? executable(codex)
  : (process.env.PATH ?? '').split(delimiter).some(folder => executable(join(folder, codex)))

export async function models({ cwd }) {
  const messages = [
    { id: 1, method: 'initialize', params: START },
    { method: 'initialized' },
    { id: 2, method: 'model/list', params: { limit: 500 } },
    { id: 3, method: 'config/read', params: { cwd } },
  ]
  const [{ data }, { config }] = await exchange(codex, ['app-server'], messages, [2, 3], ({ id, result, error }) => ({ id, result, error: error?.message }), { env: cleanEnv(PARENT_MARKS) })
  const list = data.filter(({ hidden }) => !hidden)
  const model = config.model ?? list.find(({ isDefault }) => isDefault)?.model
  return {
    default: { model, effort: config.model_reasoning_effort ?? list.find(other => other.model === model)?.defaultReasoningEffort },
    models: list.map(({ model, displayName, description, supportedReasoningEfforts }) => ({ id: model, name: displayName.split('/').at(-1), group: model.includes('/') ? model.split('/')[0] : undefined, note: description, efforts: supportedReasoningEfforts.map(({ reasoningEffort }) => reasoningEffort) })),
  }
}

const firstLine = text => String(text).trim().split('\n')[0]

// Codex reports a command as /bin/zsh -lc '...', with its quotes as a shell reads them.
const unquoted = text => text.replace(/'([^']*)'|"((?:\\[^]|[^"\\])*)"|\\([^])/g, (_, single, double, letter) => single ?? letter ?? double.replace(/\\([\\"$`])/g, '$1'))
const unwrap = command => command.replace(/^\S*sh\s+-l?c\s+([^]*)$/, (_, script) => unquoted(script)).replace(MARK, '')

function activity(item) {
  if (item.type === 'fileChange') return 'Editing ' + basename(item.changes[0]?.path ?? 'files')
  if (item.type === 'webSearch') return 'Searching the web'
  if (item.type === 'mcpToolCall') return 'Using ' + item.tool
  if (item.type !== 'commandExecution') return
  const [action] = item.commandActions ?? []
  if (action?.type === 'read') return 'Reading ' + basename(action.path)
  if (action?.type === 'search') return 'Searching files'
  if (action?.type === 'listFiles') return 'Listing files'
  return 'Running ' + firstLine(unwrap(item.command))
}

// Every MCP and app tool must reach ask, also those the user's settings approve in advance.
function promptForTools({ mcp_servers, apps }) {
  const ask = { default_tools_approval_mode: 'prompt' }
  const asking = entries => Object.fromEntries(Object.entries(entries ?? {}).filter(([, entry]) => entry)
    .map(([name, { tools }]) => [name, { ...ask, tools: Object.fromEntries(Object.keys(tools ?? {}).map(tool => [tool, { approval_mode: 'prompt' }])) }]))
  // As tables, because Codex splits a name such as "files.read" at its dots.
  return { mcp_servers: asking(mcp_servers), apps: { ...asking(apps), _default: ask } }
}

export async function run({ cwd, session, isAside, title, model, effort, instructions, env = {}, ask, onSession, onActivity, onEvent }) {
  const command = HOOK + (isAside ? ' aside' : ' run')
  const child = spawn(codex, ['app-server', '-c', settingOf(command)], { cwd, env: { ...cleanEnv(PARENT_MARKS), ...env } })
  const requests = new Map()
  // What each edit changes. Codex says it when the edit begins, and not again when it asks.
  const edits = new Map()
  let lastId = 0
  let threadId
  let turn
  let stderr = ''
  let gone
  let announced = false

  const write = message => child.stdin.write(JSON.stringify(message) + '\n')
  const call = (method, params) => new Promise((resolve, reject) => {
    if (gone) return reject(new Error(gone))
    requests.set(++lastId, { resolve, reject })
    write({ id: lastId, method, params })
  })

  const finish = (status, text) => {
    turn?.resolve({ status, text })
    turn = undefined
    onActivity?.(undefined)
  }

  const announce = () => {
    if (announced) return
    announced = true
    onSession?.(threadId)
  }

  const isOwn = file => isFree(file, cwd)

  const allowed = async question => {
    try {
      return await ask(question) === true
    } catch {
      return false
    }
  }

  const answers = {
    'item/commandExecution/requestApproval': async request => {
      const { command, cwd: folder, commandActions, reason, networkApprovalContext } = request
      const script = command ? unwrap(command) : undefined
      if (isAside) return { decision: !networkApprovalContext && script && isReading(script) ? 'accept' : 'decline' }
      const texts = [command, script, ...(commandActions ?? []).map(action => action.command)]
      if (command && !networkApprovalContext && !texts.some(text => text && (isRisky(text) || isShell(text)))) {
        const question = changeQuestion('Codex', script, folder ?? cwd, isOwn)
        return { decision: !question || (await allowed(question)) ? 'accept' : 'decline' }
      }
      const detail = [networkApprovalContext && 'Network access to ' + networkApprovalContext.host, script || reason].filter(Boolean).join('\n') || JSON.stringify(request)
      const where = whereOf(folder, cwd)
      const wants = isShell(script) ? `open a shell${where}, and Hwyl does not see what it types there` : 'run a command' + where
      const yes = await allowed({ command: script, title: 'Codex wants to ' + (networkApprovalContext ? 'use the network' : wants), detail })
      return { decision: yes ? 'accept' : 'decline' }
    },
    'item/fileChange/requestApproval': async ({ threadId: thread, itemId }) => {
      if (isAside) return { decision: 'decline' }
      const changes = edits.get(thread + itemId) ?? []
      const files = changes.flatMap(({ path, kind }) => [path, kind?.move_path].filter(Boolean))
      const isFine = files.length > 0 && files.every(isOwn)
      return { decision: isFine || (await allowed(outsideQuestion('Codex', files, changes))) ? 'accept' : 'decline' }
    },
    'item/permissions/requestApproval': async ({ permissions, reason }) => {
      const detail = ((reason ?? '') + '\n' + JSON.stringify(permissions)).trim()
      const yes = await allowed({ tool: 'request_permissions', title: 'Codex wants more permissions', detail })
      return { permissions: yes ? Object.fromEntries(Object.entries(permissions).filter(([, value]) => value)) : {}, scope: 'turn' }
    },
    'mcpServer/elicitation/request': async ({ serverName, message, _meta }) => {
      if (_meta?.codex_approval_kind !== 'mcp_tool_call') return { action: 'decline', content: null, _meta: null }
      // An older Codex does not name the tool here. Then the page offers no "always".
      const tool = _meta.tool_name && serverName + ' ' + _meta.tool_name
      const detail = message + '\n' + JSON.stringify(_meta.tool_params ?? {})
      const yes = await allowed({ tool, title: 'Codex wants to use ' + (tool ?? serverName), detail })
      return { action: yes ? 'accept' : 'decline', content: yes ? {} : null, _meta: null }
    },
    'item/tool/requestUserInput': ({ questions }) => ({
      answers: Object.fromEntries(questions.map(({ id }) => [id, { answers: ['Nobody can answer here. Put the question in your final message.'] }])),
    }),
    'item/tool/call': () => ({ contentItems: [], success: false }),
  }

  const serve = async ({ id, method, params }) => {
    if (!Object.hasOwn(answers, method)) return write({ id, error: { code: -32601, message: 'Hwyl does not support ' + method } })
    // Codex waits for an answer, also after an error here.
    try {
      const result = await answers[method](params)
      if (!gone) write({ id, result })
    } catch (error) {
      write({ id, error: { code: -32603, message: error.message } })
    }
  }

  const notice = (method, params) => {
    // A helper has a thread of its own, and its edits come here too. Some models count their calls anew in each thread.
    if (method === 'item/started' && params.item.type === 'fileChange') edits.set(params.threadId + params.item.id, params.item.changes)
    if (method === 'item/completed') edits.delete(params.threadId + params.item.id)
    if (params?.threadId !== threadId) return
    if (TRACED.test(method)) onEvent?.({ method, ...params })
    if (method === 'turn/started') {
      // Codex stores a new thread only once its first turn has begun.
      announce()
      if (title && !session) call('thread/name/set', { threadId, name: title }).catch(() => {})
    }
    if (method === 'item/started') {
      if (params.item.type === 'commandExecution') turn?.commands.add(params.item.id)
      onActivity?.(activity(params.item)?.slice(0, 40))
    }
    if (method === 'item/completed') {
      if (params.item.type === 'agentMessage') turn?.messages.push(params.item)
      onActivity?.(undefined)
    }
    if (method !== 'turn/completed' || !turn || (turn.id && params.turn.id !== turn.id)) return
    const { status, error } = params.turn
    if (turn.stopped || status === 'interrupted') return finish('aborted', 'interrupted')
    if (status === 'failed') return finish('error', error?.message || 'the turn failed')
    const final = turn.messages.findLast(item => item.phase === 'final_answer') ?? turn.messages.at(-1)
    finish('answer', final?.text ?? '')
  }

  const receive = message => {
    if (message?.method) return message.id === undefined ? notice(message.method, message.params) : serve(message)
    const request = requests.get(message?.id)
    if (!request) return
    requests.delete(message.id)
    if (message.error) request.reject(new Error(message.error.message))
    else request.resolve(message.result)
  }

  let buffer = ''
  child.stdout.setEncoding('utf8').on('data', chunk => {
    const lines = (buffer + chunk).split('\n')
    buffer = lines.pop()
    for (const line of lines) {
      try {
        receive(JSON.parse(line))
      } catch {
        // Not a message Codex meant for us.
      }
    }
  })
  child.stderr.setEncoding('utf8').on('data', chunk => {
    stderr = (stderr + chunk).slice(-STDERR_CHARS)
  })
  child.stdin.on('error', () => {})

  const exited = new Promise(resolve => {
    const end = reason => {
      if (gone) return
      const last = stderr.split('\n').findLast(line => line.trim() && !/"level":"(WARN|INFO|DEBUG)"/.test(line))
      gone = reason || 'Codex stopped: ' + (last?.trim() || 'no error output')
      for (const request of requests.values()) request.reject(new Error(gone))
      requests.clear()
      if (turn) finish(turn.stopped ? 'aborted' : 'error', gone)
      resolve()
    }
    child.on('error', error => end('could not start Codex: ' + error.message))
    child.on('close', () => end())
    // A command left running can hold the pipes open after Codex itself is gone.
    child.on('exit', () => setTimeout(end, 500).unref())
  })

  const close = () => {
    child.stdin.end()
    const timer = setTimeout(() => child.kill('SIGKILL'), CLOSE_MS)
    exited.then(() => clearTimeout(timer))
    return exited
  }

  try {
    await call('initialize', START)
    write({ method: 'initialized' })
    const { config } = await call('config/read', { cwd })
    const { data } = await call('hooks/list', { cwds: [cwd] })
    const hook = data[0]?.hooks.find(other => other.source === 'sessionFlags' && other.command === command)
    if (!hook) throw new Error('this Codex does not run hooks, so Hwyl could not ask you before a push. Update Codex.')
    const params = {
      cwd,
      model,
      developerInstructions: [config.developer_instructions, instructions].filter(Boolean).join('\n\n') || undefined,
      // "untrusted" sends every command that is not known to be read-only to us, also with full access.
      approvalPolicy: 'untrusted',
      approvalsReviewer: 'user',
      sandbox: isAside ? 'read-only' : 'danger-full-access',
      config: {
        ...promptForTools(config),
        ...(effort && { model_reasoning_effort: effort }),
        'hooks.state': { [hook.key]: { trusted_hash: hook.currentHash } },
        ...Object.fromEntries(Object.entries(env).map(([name, value]) => ['shell_environment_policy.set.' + name, String(value)])),
      },
    }
    // An ephemeral thread is not written to disk, and a fork leaves the one it comes from as it is.
    const { thread } = session
      ? await call(isAside ? 'thread/fork' : 'thread/resume', { ...params, ...(isAside && { ephemeral: true }), threadId: session, excludeTurns: true })
      : await call('thread/start', { ...params, ...(isAside && { ephemeral: true }) })
    threadId = thread.id
    if (session) announce()
  } catch (error) {
    await close()
    throw new Error('Codex did not open the session: ' + error.message)
  }

  const stop = () => call('turn/interrupt', { threadId, turnId: turn.id }).catch(() => {})

  // Codex leaves the commands of an interrupted turn running.
  const terminate = async commands => {
    const { data } = await call('thread/backgroundTerminals/list', { threadId })
    await Promise.all(data.filter(terminal => commands.has(terminal.itemId))
      .map(({ processId }) => call('thread/backgroundTerminals/terminate', { threadId, processId })))
  }

  return {
    send: prompt => new Promise(resolve => {
      if (gone) return resolve({ status: 'error', text: gone })
      const current = turn = { resolve, messages: [], commands: new Set() }
      call('turn/start', { threadId, input: [{ type: 'text', text: prompt, text_elements: [] }] }).then(
        result => {
          if (turn !== current) return
          current.id = result.turn.id
          if (current.stopped) stop()
        },
        error => {
          if (turn === current) finish(current.stopped ? 'aborted' : 'error', error.message)
        },
      )
    }),
    interrupt: () => {
      if (!turn) return
      turn.stopped = true
      if (turn.id) stop()
      terminate(turn.commands).catch(() => {})
    },
    close,
    exited,
  }
}
