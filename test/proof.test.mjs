import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request as ask } from 'node:http'
import { connect, Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { isUnseen, openPage, proofOf, verdictOn } from '../lib/gate.mjs'

// Whether what has the port of Hwyl is Hwyl, as the hooks and the page in the browser find out.
const root = realpathSync(mkdtempSync(join(tmpdir(), 'hwyl-proof-')))
const home = join(root, 'hwyl')
mkdirSync(home)
const setPage = page => writeFileSync(join(home, 'page.json'), JSON.stringify(page))
const inRepo = name => fileURLToPath(new URL('../' + name, import.meta.url))
after(() => rmSync(root, { recursive: true, force: true }))

// A real Hwyl. "preload" is code that runs before it.
async function serve(t, { port = 0, preload = '', from = inRepo(''), ...more } = {}) {
  const start = `(await import(${JSON.stringify(join(from, 'lib', 'server.mjs'))})).serve({ note: console.error, port: ${port} })`
  const child = spawn(process.execPath, ['--input-type=module', '-e', preload + start], { env: { HOME: root, PATH: '/usr/bin:/bin', HWYL_HOME: home, CODEX_APP_RUNTIME_CLI_PATH: join(root, 'nowhere'), ...more }, stdio: ['pipe', 'ignore', 'pipe'] })
  const closed = once(child, 'close')
  const stop = () => (child.kill(), closed)
  t.after(stop)
  await once(child.stderr, 'data')
  const page = JSON.parse(readFileSync(join(home, 'page.json'), 'utf8'))
  return { page, place: new URL('http://127.0.0.1:' + page.port), child, closed, stop }
}

// A program on a port. It keeps what it was sent, and "answer" gives its answer.
async function programAt(t, answer) {
  const heard = []
  const server = createServer((request, response) => {
    const { pathname, searchParams } = new URL(request.url, 'http://127.0.0.1')
    const text = searchParams.get('of')
    heard.push([pathname, request.headers.authorization].filter(Boolean).join(' with '))
    answer(response, text, request)
  })
  const close = () => (server.closeAllConnections(), server.close())
  t.after(close)
  await once(server.listen(0, '127.0.0.1'), 'listening')
  const { port } = server.address()
  return { heard, port, place: new URL('http://127.0.0.1:' + port), server, close }
}

// The page of a tab keeps what it knows of Hwyl, so each tab here is another copy of it.
const openTab = name => import('../page/news.js?' + name)
const NO_KEY = { status: 401, message: 'This address has no valid key. Run: hwyl open' }
// The page then says that Hwyl is closed.
const isAway = error => error.status === undefined
const TELL = "hwyl tell --to pi <<'EOF'\nPlease change it\nEOF"

test('the key goes only to what has just proved that it is Hwyl', async t => {
  // Here the time is up when the program says so. On a busy computer Hwyl can need some seconds.
  const limits = []
  t.mock.method(AbortSignal, 'timeout', ms => {
    const end = new AbortController()
    limits.push({ ms, runOut: () => end.abort(new DOMException('too late', 'TimeoutError')) })
    return end.signal
  })
  const runOut = () => limits.forEach(limit => limit.runOut())
  const fetches = t.mock.method(globalThis, 'fetch').mock
  let say
  const { heard, port, place, close } = await programAt(t, (...what) => say(...what))
  const page = { port, key: 'k', canProve: true }
  setPage(page)
  const given = new Map()
  const asHwyl = (response, text) => {
    if (text) given.set(text, proofOf(page, text))
    response.end(given.get(text) ?? '{"chats":[]}')
  }
  const { addressOf, reach } = await openTab('first')
  // The page writes its address before it asks for anything.
  assert.equal(addressOf('k', ''), '/#k')
  for (const [what, answer, ofHook, ofTab] of [
    ['yes to everything', response => response.end('{"yes":true}'), undefined, 401],
    ['what Hwyl 0.1.1 says', response => response.writeHead(401).end('{"error":"wrong key"}'), undefined, 401],
    ['a proof from before', (response, text) => response.end(given.get(text) ?? [...given.values()].at(-1)), undefined, 401],
    ['the proof of a Hwyl on another port', (response, text) => response.end(proofOf({ ...page, port: port + 1 }, text)), undefined, 401],
    ['the proof of another key', (response, text) => response.end(proofOf({ ...page, key: 'other' }, text)), undefined, 401],
    ['a broken line', response => response.destroy(), undefined, 'away'],
    ['no answer in time', () => heard.length > 1 && runOut(), 'lost', 'away'],
  ]) {
    say = asHwyl
    fetches.resetCalls()
    assert.deepEqual([await openPage(home), await reach(place, 'k', 'GET', 'state')], [page, { chats: [] }])
    assert.equal(addressOf('k', 'home'), '/#k/home')
    // What the browser kept under a path of this port can be from a stranger. The page takes no answer from there, and loads
    // itself again so that the next reload does not either.
    assert.deepEqual(fetches.calls.slice(1).map(({ arguments: [address, { cache }] }) => [new URL(address).pathname, cache]), [['/api/proof', undefined], ['/', 'reload'], ['/api/state', 'no-store']])

    say = answer
    heard.length = 0
    assert.deepEqual(await Promise.all([openPage(home), reach(place, 'k', 'POST', 'asks', { choice: 'yes' }).catch(({ status = 'away' }) => status)]), [ofHook, ofTab], what)
    assert.deepEqual(heard, ['/api/proof', '/api/proof'], what)
    // A reload of the tab does not give the key away either.
    assert.equal(addressOf('k', 'home'), '/#/home', what)
  }

  // What does not answer in time may still be Hwyl, so the app asks and no MCP call runs. The same when it only proves who it is.
  assert.equal(await verdictOn(home, 'grok-g1', { command: 'git push' }, 30), 'lost')
  assert.equal(await verdictOn(home, 'grok-g1', { tool: 'notes/write' }, 30), 'off')
  say = (response, text) => (text ? asHwyl(response, text) : runOut())
  assert.equal(await isUnseen(home, TELL), true)
  assert.deepEqual(new Set(limits.map(({ ms }) => ms)), new Set([10_000]))

  // A question that its app takes back meanwhile never reaches the page.
  const stop = new AbortController()
  say = (response, text) => (stop.abort(), asHwyl(response, text))
  heard.length = 0
  assert.equal(await verdictOn(home, 'opencode-s1', { tool: 'notes_write' }, 5, stop.signal), 'no')
  assert.deepEqual(heard, ['/api/proof'])

  // A tab without a key, or with that of another Hwyl.
  say = asHwyl
  for (const key of ['', 'other']) await assert.rejects(reach(place, key, 'GET', 'state'), NO_KEY)
  // The key of Hwyl 0.1.1 and older can be with others, so it proves nothing.
  heard.length = 0
  for (const text of [JSON.stringify({ port, key: 'k' }), '{"port":']) {
    writeFileSync(join(home, 'page.json'), text)
    assert.equal(await openPage(home), undefined)
  }
  assert.deepEqual(heard, [])
  setPage(page)
  close()
  assert.equal(await openPage(home), undefined)
  await assert.rejects(reach(place, 'k', 'GET', 'state'), isAway)
  // Nothing else in the page sends the key.
  assert.deepEqual(readdirSync(inRepo('page')).filter(name => /\.js$/.test(name) && /authorization/i.test(readFileSync(inRepo('page/' + name), 'utf8'))), ['news.js'])
})

test('a stranger on an old port of Hwyl cannot pass for it, also with the help of the Hwyl that runs', async t => {
  const { page, place, stop } = await serve(t)
  const { addressOf, reach } = await openTab('real')
  assert.equal(typeof (await reach(place, page.key, 'POST', 'codes')).code, 'string')
  await assert.rejects(reach(place, page.key, 'POST', 'messages', { chat: 'gone', to: [], text: 'hi' }), { status: 400, message: 'that chat is gone' })
  assert.deepEqual(await openPage(home), page)

  // It passes on what it is asked. The tab there and the page file still have the key.
  const old = await programAt(t, (response, text, { url, headers }) => ask({ host: '127.0.0.1', port: page.port, path: url, headers }, answer => answer.pipe(response)).end())
  await assert.rejects(reach(old.place, page.key, 'GET', 'state'), NO_KEY)
  assert.equal(addressOf(page.key, ''), '/#')
  setPage({ ...page, port: old.port })
  assert.equal(await openPage(home), undefined)
  assert.deepEqual(old.heard, ['/api/proof', '/api/proof'])
  await stop()

  // It no longer listens, so that Hwyl could have the port. But a browser would still send over a connection that is open there.
  const tab = connect(old.port, '127.0.0.1')
  await Promise.all([once(tab, 'connect'), once(old.server, 'connection')])
  // Not its own close(): from Node 26.4 on that also ends a connection without a request.
  Server.prototype.close.call(old.server)
  const beside = await serve(t, { port: old.port })
  assert.notEqual(beside.page.port, old.port)
  await beside.stop()
  tab.destroy()
  old.close()
  // The tabs of Hwyl itself do not keep it from its port.
  for (let times = 0; times < 2; times++) {
    const { page, place, stop } = await serve(t, { port: old.port })
    assert.equal(page.port, old.port)
    await reach(place, page.key, 'GET', 'state')
    await stop()
  }
})

test('the page works in a Hwyl 0.1.1 that is still open after an update, and no stranger passes for one', async t => {
  // It hands out no other files of the page. Once nobody updates from there, this line can go.
  assert.deepEqual(readdirSync(inRepo('page')).filter(name => name.endsWith('.js')).sort(), ['dom.js', 'news.js', 'quotes.js', 'room.js', 'text.js', 'tick.js'])
  const { heard, place } = await programAt(t, (response, text, { headers }) => (headers.authorization === 'k' ? response.end('{"chats":[]}') : response.writeHead(401).end('{"error":"wrong key"}')))
  const open = await openTab('open')
  for (let times = 0; times < 2; times++) assert.deepEqual(await open.reach(place, 'k', 'GET', 'state'), { chats: [] })
  await assert.rejects(open.reach(place, 'other', 'GET', 'state'), NO_KEY)

  // Hwyl closed right after this page loaded. A stranger that then has the port may say the same.
  const gone = await programAt(t, () => {})
  gone.close()
  const late = await openTab('late')
  await assert.rejects(late.reach(gone.place, 'k', 'GET', 'state'), isAway)
  heard.length = 0
  await assert.rejects(late.reach(place, 'k', 'GET', 'state'), NO_KEY)
  assert.deepEqual(heard, ['/api/proof'])
})

test('Hwyl closes after ten minutes without use, but not while a question waits', async t => {
  process.env.HWYL_HOME = home
  const { addMember, createChat } = await import('../lib/room.mjs')
  addMember({ tool: 'grok', session: 'g1', chat: createChat({ cwd: root, title: 'Shop' }).id, cwd: root })
  // Here a minute is over when the test says so, with one byte for each.
  const preload = "const real = setInterval; globalThis.setInterval = (run, ms) => (ms === 60_000 ? process.stdin.on('data', minutes => (minutes.forEach(run), process.stderr.write('.'))) : real(run, ms));"
  const { page, place, child } = await serve(t, { preload })
  const pass = minutes => (child.stdin.write('.'.repeat(minutes)), once(child.stderr, 'data'))
  const call = (path, body) => fetch(place + 'api/' + path, { method: body ? 'POST' : 'GET', headers: { authorization: page.key }, body: JSON.stringify(body) }).then(answer => answer.json())
  const answer = call('hook', { member: 'grok-g1', command: 'git push', title: 'Grok wants to run a command' })
  let asks = []
  while (!asks.length) ({ asks } = await call('state'))
  await pass(30)
  await call('asks', { id: asks[0].id, choice: 'yes' })
  assert.deepEqual(await answer, { yes: true })
  // An open page uses it, and whoever only asks for the proof does not.
  await pass(10)
  await call('state')
  await pass(10)
  assert.equal((await fetch(place + 'api/proof?of=x')).status, 200)
  await pass(1)
  await assert.rejects(fetch(place + 'api/proof?of=x'))
})

test('Hwyl goes on when an app hangs up on it at once', async t => {
  const { place: app, server } = await programAt(t)
  server.on('connection', socket => socket.resetAndDestroy())
  const state = join(root, 'state')
  mkdirSync(join(state, 'opencode'), { recursive: true })
  writeFileSync(join(state, 'opencode', 'service.json'), JSON.stringify({ url: app.origin, password: 'x', pid: process.pid }))
  const { page, place } = await serve(t, { XDG_STATE_HOME: state, OPENCODE_CLI_PATH: process.execPath })
  for (let times = 0; times < 30; times++) assert.equal((await fetch(place + 'api/folders', { headers: { authorization: page.key } })).status, 200)
})

test('the page names a newer version until it is installed, and the Hwyl that still runs then hands out its own page', async t => {
  const from = join(root, 'copy')
  for (const name of ['connectors', 'lib', 'page']) cpSync(inRepo(name), join(from, name), { recursive: true })
  const install = version => writeFileSync(join(from, 'package.json'), JSON.stringify({ type: 'module', version }))
  // Stands for npm, and says when it is asked.
  const preload = "const real = fetch; globalThis.fetch = (url, ...more) => (url === 'https://registry.npmjs.org/hwyl/latest' ? (console.error('asked'), Promise.resolve(Response.json({ version: '0.10.0' }))) : real(url, ...more));"
  let heard = ''
  const start = async settings => {
    const { page, place, child, stop } = await serve(t, { preload, ...settings })
    child.stderr.on('data', text => (heard += text))
    return { place, stop, update: async () => (await (await fetch(place + 'api/state', { headers: { authorization: page.key } })).json()).update }
  }
  // A copy from git does not ask, and neither does one whose user switched it off.
  for (const settings of [{}, { from, NO_UPDATE_NOTIFIER: '1' }]) {
    install('0.9.0')
    const { update, stop } = await start(settings)
    // Nor does it name itself when the user goes back to an older one.
    install('0.8.0')
    assert.equal(await update(), undefined)
    await stop()
  }
  assert.doesNotMatch(heard, /asked/)
  install('0.9.0')
  const { place, update } = await start({ from })
  // The page does not wait for npm.
  let found = await update()
  assert.equal(found, undefined)
  while (!found) found = await update()
  assert.equal(found, '0.10.0')
  const script = async () => (await fetch(new URL('tick.js', place))).text()
  const before = await script()
  writeFileSync(join(from, 'page', 'tick.js'), 'of the next version')
  install('0.10.0')
  assert.equal(await script(), before)
  assert.equal(await update(), undefined)
  // The page wants the state each second.
  assert.equal(heard.match(/asked/g).length, 1)
})
