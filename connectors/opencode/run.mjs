// Runs OpenCode 2, a server of its own for each session, and talks its HTTP API. Through that Hwyl answers what OpenCode
// asks, stops a turn with its helpers, and forks a session. Each server gets hosted/ as a plugin, which asks this file
// before every call of a tool. The user's settings stay in force, but they do not decide alone what runs. The user's
// background service is left alone, see opencode.mjs for the sessions that run in it.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { basename } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

import { cleanEnv } from '../../lib/marks.mjs'
import { ONLY_READ } from '../../lib/reading.mjs'
import { askedQuestion, isReadingCall, isReadingPermission, permissionQuestion, questionOf } from './calls.mjs'
import { checkedCli, client, inFolder } from './opencode.mjs'

export { isInstalled } from './opencode.mjs'

const HOSTED = fileURLToPath(new URL('./hosted', import.meta.url))
const GATE_ID = 'hwyl-gate'
const ASIDE = 'Hwyl side chat'
const LIMIT_MS = 30_000
const CLOSE_MS = 5000
const EXIT_MS = 1000
const POLL_MS = 300
// How long all may be quiet before the result of a helper counts as lost.
const LOST_MS = 60_000
const BEAT_MS = 30_000
const PAGE = 50
const ACTIVITY_CHARS = 40
const REASON_CHARS = 300
const LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const REFUSED = 'The user did not allow this. Do not look for another way.'
const STOPPED = 'The user pressed Stop.'
const NO_MOVE = 'Stay in the folder of this session. Name the path of each file, and the folder of each command.'
const NO_QUESTIONS = 'Nobody can answer this here. End your answer with one line: QUESTION FOR USER: <question> [choice | choice]'
const NO_GATE = 'OpenCode did not load the part of Hwyl that asks you before a push. Update it, and check that no setting of yours turns plugins off.'
const NO_MODEL = 'OpenCode has no model to use. Sign in with "opencode auth login", or add one to its settings.'
// What else a session of OpenCode around Hwyl leaves behind.
const PARENT_MARKS = /^(OPENCODE|AGENT|OPENCODE_(TERMINAL|PROCESS_ROLE|RUN_ID))$/

// The user's OPENCODE_CONFIG_CONTENT with Hwyl's plugin added. It counts more than their settings files, and it comes
// last, so its word on a call is the last one. OpenCode takes comments and trailing commas in it. With automations on, this
// server would run those of the user when no other OpenCode does, and Hwyl would refuse or stop what they do.
function configContent(own) {
  const plain = text => text.replace(/("(?:[^"\\]|\\.)*")|\/\/.*|\/\*[^]*?\*\//g, (found, string) => string ?? '').replace(/("(?:[^"\\]|\\.)*")|,(?=\s*[}\]])/g, (found, string) => string ?? '')
  let config = {}
  try {
    if (own?.trim()) config = JSON.parse(plain(own))
  } catch {
    throw new Error('OPENCODE_CONFIG_CONTENT is not valid JSON, so Hwyl does not start OpenCode')
  }
  return JSON.stringify({ ...config, plugins: [...(config.plugins ?? []), HOSTED], automations: false })
}

// Whether open() marked this session as a side chat, and the Hwyl of it is gone. Without a mark kill() fails in another way.
// A fork that the user made of it has the mark too, but another title.
function isLeft({ title, metadata }) {
  try {
    process.kill(metadata?.hwylAside, 0)
  } catch (error) {
    return title === ASIDE && error.code === 'ESRCH'
  }
}

// A side chat is deleted when it ends. When Hwyl was killed before that, the next server does it.
// shortcut: a copy stays when Hwyl is killed between the fork and the mark, until OpenCode takes metadata for a fork.
async function deleteLeftovers(api) {
  const { data } = await api('GET', '/api/session?' + new URLSearchParams({ search: ASIDE, limit: 1000 }))
  await Promise.all(data.filter(isLeft).map(({ id }) => api('DELETE', `/api/session/${id}`)))
}

// Starts "opencode serve". It ends when its input does, so also when Hwyl ends without a word.
async function serve({ cwd, env, gate }) {
  const command = await checkedCli()
  const password = randomBytes(24).toString('hex')
  const own = { OPENCODE_SERVER_PASSWORD: password, OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_CONFIG_CONTENT: configContent(process.env.OPENCODE_CONFIG_CONTENT), ...gate }
  const child = spawn(command, ['serve', '--stdio', '--port', '0'], { cwd, env: { ...cleanEnv(PARENT_MARKS), ...env, ...own } })
  let errors = ''
  child.stderr.setEncoding('utf8').on('data', chunk => (errors = (errors + chunk).slice(-REASON_CHARS)))
  child.stdin.on('error', () => {})
  let isGone = false
  const exited = new Promise(resolve => {
    child.on('exit', resolve)
    child.on('error', error => resolve((errors = error.message)))
  }).then(() => {
    isGone = true
  })
  // A tool of the agent that outlives the server can keep these open.
  exited.then(() => setTimeout(() => (child.stdout.destroy(), child.stderr.destroy()), 1000).unref())
  const gone = () => (isGone ? 'OpenCode ended: ' + (errors.trim() || 'without a word') : undefined)
  async function stop() {
    child.stdin.end()
    const timer = setTimeout(() => child.kill('SIGKILL'), CLOSE_MS)
    await exited
    clearTimeout(timer)
  }
  let timer
  const url = await new Promise((resolve, reject) => {
    createInterface({ input: child.stdout }).on('line', line => {
      try {
        const { url } = JSON.parse(line)
        if (url) resolve(url)
      } catch {}
    })
    exited.then(() => reject(new Error(gone())))
    timer = setTimeout(() => reject(new Error('OpenCode did not start')), LIMIT_MS)
  }).catch(async error => {
    await stop()
    throw error
  }).finally(() => clearTimeout(timer))
  const api = client(url, password)
  await deleteLeftovers(api).catch(() => {})
  return { api, exited, stop, gone }
}

// Resolves when the server has loaded Hwyl's plugin for a folder. It comes last, after the plugins of the user.
async function ready(server, directory) {
  for (const end = Date.now() + LIMIT_MS; ; await sleep(100)) {
    const { data } = await server.api('GET', inFolder('/api/plugin', directory))
    const gate = data.find(({ id }) => id === GATE_ID)
    if (gate?.state.status === 'active') return
    if (gate?.state.status === 'failed' || Date.now() > end) throw new Error(NO_GATE)
  }
}

const nameOf = ({ providerID, id }) => `${providerID}/${id}`

// The id of a model may hold slashes of its own.
function modelOf(name, effort) {
  const cut = name.indexOf('/')
  return { providerID: name.slice(0, cut), id: name.slice(cut + 1), ...(effort && { variant: effort }) }
}

export async function models({ cwd }) {
  const server = await serve({ cwd })
  try {
    await ready(server, cwd)
    const [list, usual, providers] = await Promise.all(['/api/model', '/api/model/default', '/api/provider'].map(path => server.api('GET', inFolder(path, cwd))))
    const groups = new Map(providers.data.map(({ id, name }) => [id, name]))
    // The answer also holds the settings of each provider, which may hold its key. Only these fields leave this file.
    return {
      default: { model: usual.data ? nameOf(usual.data) : undefined, effort: undefined },
      models: list.data
        .filter(model => model.enabled !== false && model.status !== 'deprecated')
        .map(model => ({ id: nameOf(model), name: model.name, group: groups.get(model.providerID) ?? model.providerID, note: nameOf(model), efforts: (model.variants ?? []).map(({ id }) => id).sort((a, b) => LEVELS.indexOf(a) - LEVELS.indexOf(b)) })),
    }
  } finally {
    await server.stop()
  }
}

const firstLine = text => String(text ?? '').trim().split('\n')[0]

function activity({ name, state }) {
  const input = state.input ?? {}
  const file = basename(String(input.path ?? ''))
  const known = { read: 'Reading ' + file, write: 'Writing ' + file, edit: 'Editing ' + file, patch: 'Editing files', glob: 'Listing files', grep: 'Searching the code', websearch: 'Searching the web', webfetch: 'Reading a web page', subagent: 'Running a helper', execute: 'Running a script' }
  const text = name === 'shell' && input.command ? 'Running ' + firstLine(input.command) : (known[name] ?? 'Using ' + name)
  return text.slice(0, ACTIVITY_CHARS)
}

function reasonOf(error) {
  const message = firstLine(error?.message).slice(0, REASON_CHARS) || 'OpenCode gave no reason'
  if (error?.type === 'provider.auth') return message + '. Run "opencode auth login", or check the key of that provider.'
  if (error?.type === 'provider.no-route') return message + '. Choose another model, or sign in with "opencode auth login".'
  return error?.type === 'provider.rate-limit' ? 'The limit of the model is reached: ' + message : message
}

// A helper reports in a message of its own after the call that started it has returned.
function hasHelpersOut(messages) {
  const out = new Set()
  for (const { type, content = [], metadata } of messages) {
    for (const { name, state } of content) if (name === 'subagent' && state.metadata?.status === 'running') out.add(state.metadata.sessionID)
    if (type === 'synthetic' && metadata?.source === 'subagent') out.delete(metadata.childID)
  }
  return out.size > 0
}

// What the agent says after its last call of a tool.
function answerOf(messages) {
  for (const { type, content } of messages.toReversed()) {
    if (type !== 'assistant') continue
    const text = content.slice(content.findLastIndex(part => part.type === 'tool') + 1).filter(part => part.type === 'text').map(part => part.text).join('').trim()
    if (text) return text
  }
}

export async function run({ cwd, session, isAside, title, model, effort, instructions, env, ask, onSession, onActivity, onEvent }) {
  let sessionId = session
  let directory = cwd
  let server
  let turn
  let closing
  // Set by Stop, until the next message.
  let isHalted = false
  // The calls that may run. Some models count their calls anew in each message, so an id alone could be the one of another call.
  const passed = new Map()
  const settled = new Set()

  async function yesTo(question) {
    let yes = false
    try {
      yes = (await ask(question)) === true
    } catch {}
    return yes && !isHalted && !closing
  }

  // What hosted/ asks before a call, when OpenCode checks a permission, and for each request to the model.
  async function judge({ kind, session: of, tool, input, message, call, directory: at, ...permission }) {
    if (kind === 'context') return of === sessionId && instructions ? { system: instructions } : {}
    const name = message + ' ' + call
    if (kind === 'call') {
      if (isHalted || closing) return { refuse: STOPPED }
      if (isAside) return isReadingCall(tool, input) ? {} : { refuse: ONLY_READ }
      if (tool === 'question') return { refuse: NO_QUESTIONS }
      // OpenCode would not say where the session works then, and Hwyl would look for its files in the wrong folder.
      if (tool === 'cd') return { refuse: NO_MOVE }
      const question = questionOf(tool, input, { project: cwd, cwd: at })
      if (question && !(await yesTo(question))) return { refuse: isHalted ? STOPPED : REFUSED }
      passed.set(name, { tool, input, message, isAsked: !!question })
      return {}
    }
    // The settings of the user or a plugin of theirs said no, and a yes on the page does not change that.
    if (permission.effect === 'deny') return {}
    const again = permission.effect === 'ask' ? { effect: 'allow' } : {}
    if (isAside) return isReadingPermission(permission) ? again : { effect: 'deny', message: ONLY_READ }
    const own = passed.get(name)
    // What a script calls is checked under the id of the script, so each call of the same message can be the one.
    const inner = own?.tool === 'execute' ? [...passed.values()].filter(other => other.message === own.message) : []
    const question = permissionQuestion(permission, { project: cwd, cwd: at, calls: [own, ...inner] })
    if (question) return (await yesTo(question)) ? { effect: 'allow' } : { effect: 'deny', message: REFUSED }
    // Every call was judged before it started. What OpenCode would ask about it again is answered here.
    return again
  }

  const token = randomBytes(24).toString('hex')
  const gate = createServer((request, response) => {
    let text = ''
    request.setEncoding('utf8').on('data', chunk => (text += chunk))
    request.on('end', async () => {
      if (request.headers.authorization !== token) return response.writeHead(403).end()
      response.writeHead(200)
      // An answer can take days. The spaces keep the connection from looking dead.
      const beat = setInterval(() => response.write(' '), BEAT_MS)
      const said = await Promise.resolve()
        .then(() => judge(JSON.parse(text)))
        .catch(() => ({ refuse: 'Hwyl could not check this call, so it does not run.', effect: 'deny' }))
      clearInterval(beat)
      response.end(JSON.stringify(said))
    })
  })
  await new Promise(resolve => gate.listen(0, '127.0.0.1', resolve))
  const dropGate = () => {
    gate.close()
    gate.closeAllConnections()
  }

  const api = (...request) => server.api(...request)
  const busy = async () => Object.keys((await api('GET', '/api/session/active')).data)
  const shells = async () => (await api('GET', inFolder('/api/shell', directory))).data.filter(shell => shell.status === 'running')

  // Sessions that run on this server: this one, its helpers, and any that the agent sent a message.
  async function interruptAll() {
    await Promise.all([...new Set([sessionId, ...(await busy())])].map(id => api('POST', `/api/session/${id}/interrupt`).catch(() => {})))
  }

  async function halt() {
    await interruptAll()
    // Commands in the background run on. Ending one wakes the session, so it is interrupted once more.
    const running = await shells()
    await Promise.all(running.map(({ id }) => api('DELETE', inFolder(`/api/shell/${id}`, directory)).catch(() => {})))
    if (running.length) await interruptAll()
  }

  // The background service of OpenCode takes over a turn that it finds unfinished when it starts, and would run it
  // without Hwyl's gate. It leaves a session alone that carries the mark of OpenCode's own helpers.
  async function mark(isOn) {
    const { data } = await api('GET', `/api/session/${sessionId}`)
    const { codemodeAgent, hwyl, ...metadata } = data.metadata ?? {}
    const isMarked = codemodeAgent?.childID === sessionId && !codemodeAgent.closed
    if (isOn ? isMarked : !hwyl) return
    await api('PATCH', `/api/session/${sessionId}`, { metadata: isOn ? { ...metadata, hwyl: true, codemodeAgent: { childID: sessionId, structured: false } } : metadata })
  }

  async function open() {
    server = await serve({ cwd, env, gate: { HWYL_OPENCODE_GATE: `http://127.0.0.1:${gate.address().port}`, HWYL_OPENCODE_TOKEN: token } })
    const location = { directory: cwd }
    let found
    // A side chat runs a copy, or a new session, that is kept out of the user's list and deleted at the end.
    if (isAside) {
      await ready(server, cwd)
      const metadata = { hwylAside: process.pid }
      found = (session ? await api('POST', `/api/session/${session}/fork`, {}) : await api('POST', '/api/session', { location, title: ASIDE, metadata })).data
      sessionId = found.id
      await api('PATCH', `/api/session/${sessionId}`, { title: ASIDE, metadata: { ...found.metadata, ...metadata }, archived: true })
    } else if (session) {
      found = (await api('GET', `/api/session/${session}`)).data
    } else {
      await ready(server, cwd)
      if (!model && !(await api('GET', inFolder('/api/model/default', cwd))).data) throw new Error(NO_MODEL)
      found = (await api('POST', '/api/session', { location, title })).data
      sessionId = found.id
    }
    directory = found.location.directory
    await ready(server, directory)
    if (model || effort) {
      const name = model ?? nameOf(found.model ?? (await api('GET', inFolder('/api/model/default', directory))).data)
      await api('POST', `/api/session/${sessionId}/model`, { model: modelOf(name, effort) })
    }
  }

  async function shutDown() {
    interrupt()
    if (server && !server.gone() && sessionId) {
      await (async () => {
        await halt()
        for (const end = Date.now() + CLOSE_MS; (await busy()).includes(sessionId) && Date.now() < end; ) await sleep(100)
        await (isAside ? api('DELETE', `/api/session/${sessionId}`) : mark(false))
      })().catch(() => {})
    }
    await server?.stop()
    dropGate()
  }

  const close = () => (closing ??= shutDown())

  try {
    await open()
  } catch (error) {
    await close()
    throw new Error('OpenCode did not open the session: ' + error.message)
  }
  if (!isAside) onSession?.(sessionId)
  server.exited.then(dropGate)

  // The messages that came after `marker`, oldest first.
  async function since(marker) {
    const found = []
    let query = `?order=desc&limit=${PAGE}`
    for (;;) {
      const { data, cursor } = await api('GET', `/api/session/${sessionId}/message${query}`)
      for (const message of data) {
        if (message.id === marker) return found.reverse()
        found.push(message)
      }
      if (!data.length || !cursor?.next) return found.reverse()
      query = `?limit=${PAGE}&cursor=${encodeURIComponent(cursor.next)}`
    }
  }

  // Reports each text and each call once, when it is whole, and what the agent does now.
  function report(messages, reported) {
    for (const { id, type, content, time, retry } of messages) {
      if (type !== 'assistant') continue
      if (retry && !time.completed) onActivity?.(('Retrying: ' + firstLine(retry.error?.message)).slice(0, ACTIVITY_CHARS))
      content.forEach((part, index) => {
        const key = part.id ?? `${id} ${index}`
        if (part.type === 'text' && time.completed && part.text.trim() && !reported.has(key)) {
          reported.add(key)
          onEvent?.({ type: 'text', text: part.text })
        }
        if (part.type !== 'tool') return
        const { status, input, error } = part.state
        if (status === 'running' && !reported.has(key + ' run')) {
          reported.add(key + ' run')
          onActivity?.(activity(part))
        }
        if (['completed', 'error'].includes(status) && !reported.has(key)) {
          reported.add(key)
          onEvent?.({ type: 'tool', name: part.name, input, status, ...(error && { error: error.message }) })
          onActivity?.(undefined)
        }
      })
    }
  }

  // OpenCode asks here when the user's settings or their organization insist on a question.
  async function decide({ source, ...request }) {
    const question = askedQuestion(request, passed.get(source?.messageID + ' ' + source?.id)?.input)
    // There is no "always" for a command.
    if (request.action === 'shell') question.command = question.detail
    return !isAside && (await yesTo(question)) ? 'once' : 'reject'
  }

  // It waits for an answer, also when Hwyl cannot read what it asks.
  async function settle(of, request) {
    const decision = await decide(request).catch(() => 'reject')
    await api('POST', `/api/session/${of}/permission/${request.id}/reply`, { decision })
  }

  async function answerPending(ids) {
    for (const id of ids) {
      for (const request of (await api('GET', `/api/session/${id}/permission`)).data) {
        if (settled.has(request.id)) continue
        settled.add(request.id)
        settle(id, request).catch(() => {})
      }
      // A server of a tool that wants a form filled in gets none.
      for (const form of (await api('GET', `/api/session/${id}/form`)).data) await api('DELETE', `/api/session/${id}/form/${form.id}`).catch(() => {})
    }
  }

  async function converse(current, text) {
    const marker = (await api('GET', `/api/session/${sessionId}/message?order=desc&limit=1`)).data[0]?.id
    await mark(true)
    if (current.stopped) return
    await api('POST', `/api/session/${sessionId}/prompt`, { text })
    const reported = new Set()
    let quietSince
    for (let looks = 1; ; looks++) {
      await sleep(POLL_MS)
      // A background service that starts now closes the mark, and a closed session gets no report of a helper.
      if (looks % 10 === 0) await mark(true)
      const active = await busy()
      const messages = await since(marker)
      report(messages, reported)
      if (current.stopped) {
        if (!active.length) return messages
        await halt()
        continue
      }
      if (active.length) {
        quietSince = undefined
        await answerPending(active)
        continue
      }
      const hasEnded = messages.some(message => message.type === 'idle')
      if (messages.at(-1)?.type === 'idle' && !hasHelpersOut(messages)) return messages
      quietSince ??= Date.now()
      if (hasEnded && Date.now() - quietSince > LOST_MS) return messages
    }
  }

  function outcomeOf(current, messages) {
    if (current.stopped) return { status: 'aborted', text: 'Stopped.' }
    const end = messages.findLast(message => message.type === 'idle')
    if (end.outcome === 'failed') return { status: 'error', text: reasonOf(end.error) }
    if (end.outcome === 'interrupted') return { status: 'aborted', text: 'OpenCode stopped.' }
    const text = answerOf(messages)
    return text ? { status: 'answer', text } : { status: 'error', text: 'The turn ended without an answer.' }
  }

  function interrupt() {
    if (!turn || turn.stopped) return
    turn.stopped = true
    isHalted = true
    if (!server.gone()) turn.halt = halt().catch(() => {})
  }

  return {
    async send(prompt) {
      if (server.gone()) return { status: 'error', text: server.gone() }
      isHalted = false
      passed.clear()
      const current = (turn = {})
      try {
        const messages = await converse(current, prompt)
        return outcomeOf(current, messages)
      } catch (error) {
        if (current.stopped) return { status: 'aborted', text: 'Stopped.' }
        // A request can fail before the end of the server is known here, and that end says why.
        await Promise.race([server.exited, sleep(EXIT_MS, undefined, { ref: false })])
        return { status: 'error', text: server.gone() ?? error.message }
      } finally {
        // What is left of a Stop would hit the next message.
        await current.halt
        turn = undefined
        onActivity?.(undefined)
        // Between turns the session is one like any other, unless a command still runs that will wake it.
        if (!server.gone() && !closing) await shells().then(running => running.length || (!isAside && mark(false))).catch(() => {})
      }
    },
    interrupt,
    close,
    exited: server.exited,
  }
}
