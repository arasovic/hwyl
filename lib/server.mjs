import { execFile, execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, statSync, writeSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import * as aside from './aside.mjs'
import { isHwyl, proofOf, reach } from './gate.mjs'
import * as host from './host.mjs'
import * as room from './room.mjs'
import { tools } from './tools.mjs'

const PORT = 4747
const IDLE_MINUTES = 10
const FIRST_LOAD = 300
const MODELS_MS = 10 * 60_000
const SOON_MS = 500
const SEEN_MS = 5000
const MAX_BODY = 1_000_000
const CODE_MS = 60_000
const NEWEST = 'https://registry.npmjs.org/hwyl/latest'
const NEWEST_MS = 10_000
const DAY_MS = 86_400_000
const MAX_WISHES = 20_000
const here = join(room.home, 'page.json')
const about = fileURLToPath(new URL('../package.json', import.meta.url))
export const { version } = room.readJson(about)
const files = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/room.css': ['room.css', 'text/css; charset=utf-8'],
  '/room.js': ['room.js', 'text/javascript; charset=utf-8'],
  '/dom.js': ['dom.js', 'text/javascript; charset=utf-8'],
  '/quotes.js': ['quotes.js', 'text/javascript; charset=utf-8'],
  '/text.js': ['text.js', 'text/javascript; charset=utf-8'],
  '/news.js': ['news.js', 'text/javascript; charset=utf-8'],
  '/tick.js': ['tick.js', 'text/javascript; charset=utf-8'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
  '/icon.png': ['icon.png', 'image/png'],
  '/fonts/instrument-sans.woff2': ['fonts/instrument-sans.woff2', 'font/woff2'],
  '/fonts/jetbrains-mono.woff2': ['fonts/jetbrains-mono.woff2', 'font/woff2'],
}

const call = (...what) => reach(...what).then(answer => answer.ok, () => false)
// Hwyl 0.1.1 and older cannot prove who they are. One of them may still run, and only its answer to the key tells.
const answers = page => (page.canProve ? isHwyl(page) : call(page, 'GET', '/api/state'))

async function running() {
  const page = room.readJson(here)
  return page && (await answers(page)) ? page : undefined
}

// It answers until its sessions are closed.
async function stop(page, onlyIdle) {
  if (!(await call(page, 'DELETE', `/api/page${onlyIdle ? '?idle' : ''}`))) return
  while (await answers(page)) await sleep(100)
}

// Starts Hwyl in the background unless it runs.
export async function ensure() {
  let page = await running()
  // After an update the old version still runs. It goes on for as long as an agent works in it.
  if (page && page.version !== version) {
    await stop(page, true)
    page = await running()
  }
  if (page) return page
  spawn(process.execPath, [fileURLToPath(new URL('../bin/hwyl', import.meta.url)), 'serve'], { cwd: homedir(), detached: true, stdio: 'ignore' }).unref()
  for (let tries = 0; !page && tries < 50; tries++) {
    await sleep(100)
    page = await running()
  }
  if (!page) throw new Error('Hwyl did not start. Run "hwyl serve" to see why')
  return page
}

function projectFolder(path) {
  if (typeof path !== 'string' || !path.trim()) throw new Refused('which folder?')
  const folder = path.trim().replace(/^~(?=\/|$)/, homedir())
  if (!isAbsolute(folder)) throw new Refused('write the whole path of the folder')
  if (!statSync(folder, { throwIfNoEntry: false })?.isDirectory()) throw new Refused(`there is no folder ${folder}`)
  return room.addProject(folder)
}

export async function open({ note, folder }) {
  if (folder) projectFolder(resolve(folder))
  const page = await ensure()
  if (page.version !== version) note('an agent still works in the version before your update. When it is done, run: hwyl close, then hwyl open')
  // Other users of this computer can read the arguments of a command. So the address holds a code that works once, and the page
  // trades it for the key. On a Mac not even the code is an argument.
  const { code } = await (await reach(page, 'POST', '/api/codes')).json()
  const address = `http://127.0.0.1:${page.port}${page.canProve ? newPath() : '/'}#code=${code}`
  const [command, args, input] = { darwin: ['osascript', ['-'], `open location "${address}"`], win32: ['explorer', [address]] }[process.platform] ?? ['xdg-open', [address]]
  const isOpen = await new Promise(resolve => {
    const child = spawn(command, args, { detached: true, stdio: ['pipe', 'ignore', 'ignore'] })
    child.stdin.on('error', () => {})
    child.stdin.end(input)
    child.on('error', () => resolve(false))
    // Only osascript says whether it worked. The others may run for as long as the browser does.
    child.on(input ? 'close' : 'spawn', code => {
      child.unref()
      resolve(!code)
    })
  })
  note(isOpen ? 'Hwyl is open in your browser' : `found no way to open a browser. Open this address in the next minute: ${address}`)
}

export async function close({ note }) {
  const page = await running()
  if (page) await stop(page)
  note(page ? 'Hwyl is closed' : 'Hwyl was not open')
}

class Refused extends Error {}

function openChat(id) {
  const chat = room.chats().find(chat => chat.id === id)
  if (!chat) throw new Refused('that chat is gone')
  return chat
}

// The first agent in a folder needs the user's word. The page gets it and sends the same again, see start() in page/room.js.
function ifTrusted(folder) {
  if (!room.isTrusted(folder)) throw Object.assign(new Refused(`say first that you trust ${folder}. If this page does not ask you, reload it`), { untrusted: folder })
  return folder
}

function canRun(tool) {
  if (typeof tool !== 'string' || !tools[tool]?.run) throw new Refused(`Hwyl cannot start ${tool}`)
  return tool
}

// Both become arguments of a command, where a dash would make them an option.
function choiceOf({ model, effort }) {
  for (const value of [model, effort]) if (value !== undefined && (typeof value !== 'string' || !value || value.startsWith('-'))) throw new Refused('there is no such model or level')
  return { model, effort }
}

// Asking a tool takes seconds, so an answer is kept for a while.
const offers = new Map()
async function modelsOf({ tool, cwd }) {
  if (!tools[canRun(tool)].models) return { default: {}, models: [] }
  // The page asks for them before the user has said a word about the folder.
  const folder = room.projects().find(({ path }) => path === cwd && room.isTrusted(path))?.path ?? homedir()
  const id = [tool, folder].join(' ')
  if (!(Date.now() - offers.get(id)?.at < MODELS_MS)) offers.set(id, { at: Date.now(), offer: tools[tool].models({ cwd: folder }) })
  try {
    // A browser has six connections for the page. Some slow tools would leave none for a message, so the page asks again.
    return await Promise.race([offers.get(id).offer, sleep(SOON_MS, { default: {}, models: [], isLoading: true })])
  } catch (error) {
    offers.delete(id)
    throw error
  }
}

function knownProject(path) {
  if (path && !room.projects().some(project => project.path === path)) throw new Refused('that project is not in Hwyl')
  return path
}

function writeWishes({ project, text }) {
  if (typeof text !== 'string') throw new Refused('nothing to save')
  if (text.length > MAX_WISHES) throw new Refused('keep the instructions under 20,000 characters')
  room.writeWishes(knownProject(project), text)
}

// While Hwyl is closed, a stranger on its port can answer an open tab so that the browser keeps something else under the path of a
// file. So each load of the page gets its files under a new path.
const newPath = () => `/${randomBytes(8).toString('hex')}/`

const codes = new Set()
function newCode() {
  const code = randomBytes(24).toString('base64url')
  codes.add(code)
  setTimeout(() => codes.delete(code), CODE_MS).unref()
  return { code }
}

// Every route takes the parsed body and answers with JSON.
const routes = {
  'POST /api/codes': newCode,
  'POST /api/projects': ({ path }) => ({ path: projectFolder(path) }),
  'DELETE /api/projects': ({ path }) => room.removeProject(path),
  'POST /api/pick': pickFolder,
  'POST /api/trust': ({ path }) => void room.trust(path),
  // Without a project these are the ones for all.
  'GET /api/instructions': ({ project }) => ({ text: room.readWishes(knownProject(project)) }),
  'PUT /api/instructions': writeWishes,
  'GET /api/folders': recentFolders,
  'GET /api/models': modelsOf,

  'POST /api/chats': async ({ cwd, team, to, text }) => {
    if (typeof text !== 'string' || !text.trim()) throw new Refused('nothing to send')
    if (!Array.isArray(team) || !team.length) throw new Refused('choose at least one agent')
    const agents = team.map(({ tool, ...choice }) => ({ tool: canRun(tool), ...choiceOf(choice) }))
    const chat = room.createChat({ cwd: ifTrusted(projectFolder(cwd)), title: room.firstSentence(text) })
    const members = agents.map(agent => host.addAgent({ chat: chat.id, cwd: chat.cwd, ...agent }))
    const chosen = members.filter(({ tool }) => to?.includes(tool))
    const receivers = chosen.length ? chosen : members
    await room.post({ from: room.USER, chat: chat.id, to: receivers, text: text.trim() })
    return { id: chat.id, to: receivers.map(({ id }) => id) }
  },
  'PATCH /api/chats': ({ id, title }) => {
    if (typeof title === 'string' && title.trim()) room.renameChat(openChat(id).id, title)
  },
  'DELETE /api/chats': async ({ id }) => {
    room.archiveChat(openChat(id).id)
    await aside.close(id)
  },

  'GET /api/others': async ({ chat }) => {
    const { cwd } = openChat(chat)
    const joined = room.members().filter(member => member.chat !== chat && !member.isHosted)
    // A tool that fails must not hide the chats of the others.
    const listOf = tool => room.joinable(tool, cwd).then(list => list.map(session => ({ tool, ...session })), error => [{ tool, error: error.message }])
    const lists = await Promise.all(Object.keys(tools).filter(tool => tools[tool].sessions).map(listOf))
    return [...joined.map(({ id, tool, title, cwd }) => ({ id, tool, title, cwd })), ...lists.flat()]
  },
  'POST /api/members': async ({ chat, tool, session, id, ...choice }) => {
    const { cwd } = openChat(chat)
    if (id) return void room.seat(room.findMember(id)?.id ?? gone(), chat)
    if (!session) return void host.addAgent({ chat, tool: canRun(tool), cwd: ifTrusted(cwd), ...choiceOf(choice) })
    const known = (await tools[tool]?.sessions?.())?.find(other => other.session === session) ?? gone()
    room.addMember({ tool, ...known, chat })
  },
  'PATCH /api/members': ({ id, ...choice }) => {
    const member = room.findMember(id) ?? gone()
    if (!member.isHosted) throw new Refused('choose the model in the window of that session')
    room.changeMember(id, choiceOf(choice))
  },
  'DELETE /api/members': ({ id }) => room.isMemberId(id) && room.leave(id),

  'POST /api/messages': async ({ chat, to, text }) => {
    if (typeof text !== 'string' || !text.trim()) throw new Refused('nothing to send')
    const receivers = room.members(openChat(chat).id).filter(({ id }) => to?.includes(id))
    if (!receivers.length) throw new Refused('nobody is there to read it')
    await room.post({ from: room.USER, chat, to: receivers, text: text.trim() })
  },
  'POST /api/asks': ({ id, choice }) => host.answerAsk(id, choice),
  // A hook of a chat that the user opened waits here until they choose. "hungUp" tells that it gave up.
  'POST /api/hook': async ({ member, ...question }, hungUp) => {
    if (typeof question.title !== 'string') throw new Refused('nothing to ask')
    return { yes: (await host.askJoined(member, question, hungUp)) ?? gone() }
  },
  // The hook of such a chat asks this before a message to another agent goes without a question, see isUnseen().
  'GET /api/seen': () => {
    if (performance.now() - seenAt > SEEN_MS) throw new Refused('no browser shows the page')
  },
  'POST /api/stop': ({ id }) => host.stop(id),

  // "who" is an agent of the chat, to ask a copy of it, or a tool, to ask a new session.
  'POST /api/aside': ({ chat, who, text, ...choice }) => {
    if (typeof text !== 'string' || !text.trim()) throw new Refused('nothing to send')
    if (aside.isAnswering(chat)) throw new Refused('wait for the answer first')
    const member = room.members(openChat(chat).id).find(({ id }) => id === who)
    ifTrusted(member?.cwd ?? openChat(chat).cwd)
    aside.ask({ chat: openChat(chat), member, tool: canRun(member?.tool ?? String(who).split('-')[0]), ...choiceOf(choice), text: text.trim() })
  },
  'POST /api/aside/stop': ({ chat }) => aside.stop(chat),
  'DELETE /api/aside': ({ chat }) => aside.close(chat),
}

function gone() {
  throw new Refused('that session is gone')
}

// The system's own folder dialog, where there is one. A browser does not tell a page where a folder is.
async function pickFolder() {
  if (process.platform !== 'darwin') throw new Refused('write the path of the folder')
  const script = ['activate', 'POSIX path of (choose folder with prompt "Choose a project folder for Hwyl")']
  // Cancel is an error too.
  const { stdout } = await promisify(execFile)('osascript', script.flatMap(line => ['-e', line])).catch(() => ({}))
  return stdout ? { path: projectFolder(stdout) } : {}
}

// Folders the user worked in lately, as far as the tools tell.
async function recentFolders() {
  const lists = await Promise.all(Object.values(tools).filter(tool => tool.sessions).map(tool => tool.sessions().catch(() => [])))
  const known = new Set(room.projects().map(({ path }) => path))
  const recent = lists.flat().sort((a, b) => b.at - a.at).map(({ cwd }) => cwd)
  return [...new Set(recent)].filter(path => !known.has(path) && path !== homedir() && statSync(path, { throwIfNoEntry: false })?.isDirectory()).slice(0, 12)
}

// Messages of each chat in the order this page learned of them. Ids can arrive out of order, so the reader's place is a count.
const run = randomBytes(4).toString('hex')
const heard = new Set()
const said = new Map()
function listen() {
  for (const message of room.history()) {
    if (heard.has(message.id)) continue
    heard.add(message.id)
    for (const chat of message.chats) said.set(chat, [...(said.get(chat) ?? []), message])
  }
}

let installed
const runnable = () => (installed ??= Promise.all(Object.keys(tools).filter(tool => tools[tool].run).map(async tool => [tool, await tools[tool].isInstalled().catch(() => false)])).then(list => list.filter(([, is]) => is).map(([tool]) => tool)))

// The newest version on npm, as far as Hwyl knows. A copy from git does not ask, because the command on the page would put the
// package of npm in its place.
const isFromGit = existsSync(new URL('../.git', import.meta.url))
let newest = ''
let askedAt = -Infinity
async function askNpm() {
  if (isFromGit || process.env.NO_UPDATE_NOTIFIER || performance.now() - askedAt < DAY_MS) return
  askedAt = performance.now()
  try {
    const { version: found } = await (await fetch(NEWEST, { signal: AbortSignal.timeout(NEWEST_MS) })).json()
    if (/^\d+\.\d+\.\d+$/.test(found)) newest = `${found}`
  } catch {
    // Without a network there is nothing to tell.
  }
}
// What is installed can already be newer than this process.
const update = () => (newest.localeCompare(room.readJson(about)?.version ?? version, 'en', { numeric: true }) > 0 ? newest : undefined)

// An open page asks for this each second, also in a tab in the background. The clock of Date.now() can be set back.
let seenAt = -Infinity
async function state(query) {
  seenAt = performance.now()
  askNpm()
  room.placeNewcomers()
  listen()
  const members = room.members().map(({ id, tool, label, handle, title, cwd, chat, isHosted, since, model, effort }) => ({ id, tool, label, handle, title, cwd, chat, isHosted, isApart: !isHosted && !!tools[tool]?.isApart, model, effort, activity: host.activityOf(id), waitingFor: room.waitingFor(id), ...room.openWork({ id, since }, said.get(chat) ?? []) }))
  const messages = said.get(query.get('chat')) ?? []
  const isKnown = query.get('run') === run
  return { run, update: update(), tools: await runnable(), names: Object.fromEntries(Object.keys(tools).map(tool => [tool, room.label(tool)])), projects: room.projects(), canPick: process.platform === 'darwin', chats: room.chats(), members, asks: host.openAsks(), aside: aside.asideOf(query.get('chat')), asides: aside.answers(), count: messages.length, messages: messages.slice(isKnown ? Number(query.get('count')) : -FIRST_LOAD) }
}

async function body(request) {
  let text = ''
  for await (const chunk of request.setEncoding('utf8')) {
    text += chunk
    if (text.length > MAX_BODY) throw new Refused('that message is too long')
  }
  return text ? JSON.parse(text) : {}
}

const isBusy = () => host.isBusy() || aside.isBusy()

// Whether a program had this port before and still has a connection there. The system lets Hwyl listen on it all the same. But a
// browser or a plugin can send what is meant for Hwyl over such a connection.
function isHeld(port) {
  try {
    const list = process.platform === 'linux' ? ['/proc/net/tcp', '/proc/net/tcp6'].filter(path => existsSync(path)).map(path => readFileSync(path, 'utf8')).join('') : execFileSync('/usr/sbin/netstat', ['-an', '-p', 'tcp'], { encoding: 'utf8', maxBuffer: 1e9 })
    return new RegExp(`127\\.0\\.0\\.1\\.${port} +\\S+ +ESTABLISHED|0100007F:${port.toString(16).toUpperCase().padStart(4, '0')} \\S+ 01 `).test(list)
  } catch {
    return false
  }
}

async function quit() {
  await Promise.all([host.closeAll(), aside.closeAll()])
  process.exit(0)
}

export async function serve({ note, port: usual = PORT }) {
  if (await running()) throw new Error('Hwyl is already open. See: hwyl open')
  // The key outlives a restart, so that a tab left open works again. That of Hwyl 0.1.1 and older does not, because their
  // tabs and commands sent it to whatever had the port next.
  const old = room.readJson(here)
  const key = (old?.canProve && old.key) || randomBytes(24).toString('base64url')
  let idle = 0
  const read = name => readFileSync(new URL(`../page/${name}`, import.meta.url))
  const own = Object.fromEntries(Object.values(files).map(([name]) => [name, read(name)]))

  const server = createServer(async (request, response) => {
    const send = (status, type, content) => response.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" }).end(content)
    const json = (status, value) => send(status, 'application/json; charset=utf-8', JSON.stringify(value))
    const hungUp = new AbortController()
    response.on('close', () => hungUp.abort())
    try {
      const { pathname, searchParams } = new URL(request.url, 'http://127.0.0.1')
      const route = `${request.method} ${pathname}`
      if (route === 'GET /') return response.writeHead(302, { location: newPath(), 'cache-control': 'no-store' }).end()
      const file = files[pathname.replace(/^\/[\da-f]{16}/, '')]
      if (request.method === 'GET' && file) {
        const [name, type] = file
        // After an update the files are those of the next version, and this one goes on for as long as an agent works in it.
        return send(200, type, room.readJson(about)?.version === version ? read(name) : own[name])
      }
      if (route === 'POST /api/key') return codes.delete((await body(request)).code) ? json(200, { key }) : json(401, { error: 'wrong code' })
      // Who has the key asks this before they send it, see isHwyl(). It is no use of Hwyl yet, so it does not keep Hwyl open.
      if (route === 'GET /api/proof') return send(200, 'text/plain; charset=utf-8', proofOf({ port, key }, searchParams.get('of')))
      // Other websites can send requests here too. They do not have the key.
      if (request.headers.authorization !== key) return json(401, { error: 'wrong key' })
      idle = 0
      if (route === 'GET /api/state') return json(200, await state(searchParams))
      if (route === 'DELETE /api/page') return searchParams.has('idle') && isBusy() ? json(409, { error: 'an agent works' }) : (response.on('finish', quit), json(200, {}))
      if (!routes[route]) return json(404, { error: 'not found' })
      json(200, (await routes[route](request.method === 'GET' ? Object.fromEntries(searchParams) : await body(request), hungUp.signal)) ?? {})
    } catch (error) {
      json(error instanceof Refused ? 400 : 500, { error: error.message, untrusted: error.untrusted })
    }
  })

  const port = await new Promise((resolve, reject) => {
    server.on('listening', () => resolve(server.address().port))
    server.on('error', error => (error.code === 'EADDRINUSE' ? server.listen(0, '127.0.0.1') : reject(error)))
    server.listen(isHeld(usual) ? 0 : usual, '127.0.0.1')
  })
  room.writeJson(here, { port, key, version, canProve: true })
  // A tool can answer in a form that its connector does not know. The user can stop that turn, and the other agents go on.
  process.on('uncaughtException', error => {
    try {
      writeSync(2, `hwyl: ${error.stack}\n`)
    } catch {}
  })
  note(`Hwyl is on port ${port}`)
  // Hwyl 0.1.1 and older did not ask.
  if (old && !old.canProve) room.trustOldChats()
  host.start()
  room.dropArchived()
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, quit)
  setInterval(() => {
    if (isBusy()) idle = 0
    else if (++idle > IDLE_MINUTES) quit()
    room.dropArchived()
  }, 60_000)
}
