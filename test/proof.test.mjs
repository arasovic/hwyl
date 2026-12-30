import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request as ask } from 'node:http'
import { Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

import { isUnseen, openPage, proofOf, verdictOn } from '../lib/gate.mjs'
import { addressOf, reach } from '../page/news.js'

// Whether what has the port of Hwyl is Hwyl, as the hooks and the page in the browser find out.
const root = realpathSync(mkdtempSync(join(tmpdir(), 'hwyl-proof-')))
const home = join(root, 'hwyl')
mkdirSync(home)
const pageFile = join(home, 'page.json')
const inRepo = name => fileURLToPath(new URL('../' + name, import.meta.url))
const bare = { HOME: root, PATH: '/usr/bin:/bin', HWYL_HOME: home }
after(() => rmSync(root, { recursive: true, force: true }))

async function serve(t, more, args = [inRepo('bin/hwyl'), 'serve']) {
  const child = spawn(process.execPath, args, { env: { ...bare, ...more }, stdio: ['ignore', 'ignore', 'pipe'] })
  const closed = once(child, 'close')
  const stop = () => (child.kill(), closed)
  t.after(stop)
  await once(child.stderr, 'data')
  const page = JSON.parse(readFileSync(pageFile, 'utf8'))
  return { page, place: new URL('http://127.0.0.1:' + page.port), child, closed, stop }
}

// A program on a port. It keeps what it was sent, and "answer" gives its answer.
async function programAt(t, answer) {
  const heard = []
  const server = createServer((request, response) => {
    const { pathname, searchParams } = new URL(request.url, 'http://127.0.0.1')
    const text = searchParams.get('of')
    heard.push({ path: pathname, text, key: request.headers.authorization })
    answer(response, text, request)
  })
  const close = () => (server.closeAllConnections(), server.close())
  t.after(close)
  await once(server.listen(0, '127.0.0.1'), 'listening')
  const { port } = server.address()
  return { heard, port, place: new URL('http://127.0.0.1:' + port), server, close }
}

const sent = heard => heard.map(({ path, key }) => (key ? `${path} with ${key}` : path))
const NO_KEY = { status: 401, message: 'This address has no valid key. Run: hwyl open' }
// A message to another agent goes without a question only when this is Hwyl.
const TELL = "hwyl tell --to pi <<'EOF'\nPlease change it\nEOF"
// The page then says that Hwyl is closed.
const isAway = error => error.status === undefined

test('before anybody gets the key, what has the port of Hwyl proves that it has the key too', async t => {
  // Whoever waits for an answer does it 20 times faster here.
  const { timeout } = AbortSignal
  const limits = t.mock.method(AbortSignal, 'timeout', ms => timeout.call(AbortSignal, ms / 20)).mock
  const asked = t.mock.method(globalThis, 'fetch').mock
  let say
  const { heard, port, place, close } = await programAt(t, (...what) => say(...what))
  const page = { port, key: 'k', version: '0.0.0', canProve: true }
  const write = more => writeFileSync(pageFile, JSON.stringify({ ...page, ...more }))
  const asHwyl = (response, text) => response.end(text ? proofOf(page, text) : '{"chats":[]}')
  write()
  // The page writes its address before it asks for anything.
  assert.equal(addressOf('k', ''), '/#k')
  say = asHwyl
  for (let times = 0; times < 2; times++) {
    assert.deepEqual(await openPage(home), page)
    assert.deepEqual(await reach(place, page.key, 'GET', 'state'), { chats: [] })
  }
  // The page asks for its own address once, see below.
  assert.deepEqual(sent(heard), ['/api/proof', '/api/proof', '/', '/api/state with k', '/api/proof', '/api/proof', '/api/state with k'])
  // Each time about another text, or an old proof would do.
  const texts = heard.map(({ text }) => text).filter(Boolean)
  assert.equal(new Set(texts).size, 4)
  assert.deepEqual([addressOf('k', 'home'), addressOf('k', ''), addressOf('', '')], ['/#k/home', '/#k', '/#'])

  // The key of Hwyl 0.1.1 and older can be with others, so it proves nothing.
  heard.length = 0
  write({ canProve: undefined })
  assert.equal(await openPage(home), undefined)
  writeFileSync(pageFile, '{"port":')
  assert.equal(await openPage(home), undefined)
  assert.deepEqual(heard, [])
  write()

  // A tab without a key, or with that of another Hwyl.
  for (const key of ['', 'other']) await assert.rejects(reach(place, key, 'GET', 'state'), NO_KEY)

  // On a busy computer Hwyl needs some seconds.
  say = (...what) => setTimeout(asHwyl, 250, ...what)
  assert.deepEqual([await openPage(home), await isUnseen(home, TELL)], [page, false])
  assert.deepEqual(await reach(place, page.key, 'GET', 'state'), { chats: [] })

  // One that proves who it is and then says no more.
  say = (response, text) => text && asHwyl(response, text)
  assert.equal(await isUnseen(home, TELL), true)

  for (const [what, answer, refusal, state] of [
    ['yes to everything', response => response.end('{"yes":true}'), NO_KEY],
    ['nothing', response => response.end(), NO_KEY],
    ['what Hwyl 0.1.1 says', response => response.writeHead(401).end('{"error":"wrong key"}'), NO_KEY],
    ['a proof from before', response => response.end(proofOf(page, texts[0])), NO_KEY],
    ['the proof of a Hwyl on another port', (response, text) => response.end(proofOf({ ...page, port: port + 1 }, text)), NO_KEY],
    ['the proof of another key', (response, text) => response.end(proofOf({ ...page, key: 'other' }, text)), NO_KEY],
    ['a broken line', response => response.destroy(), isAway],
    ['no answer', () => {}, isAway, 'lost'],
    ['an answer without an end', response => response.write('x'), isAway, 'lost'],
  ]) {
    say = asHwyl
    heard.length = 0
    await reach(place, page.key, 'GET', 'state')
    // While Hwyl was away, a stranger can have made the browser keep another page under this address.
    assert.deepEqual(sent(heard), ['/api/proof', '/', '/api/state with k'].filter(path => path !== '/' || what !== 'yes to everything'), what)
    assert.equal(addressOf('k', 'home'), '/#k/home')
    say = answer
    heard.length = 0
    const all = [openPage(home), verdictOn(home, 'grok-g1', { command: 'git push' }, 30), verdictOn(home, 'grok-g1', { tool: 'notes/write' }, 30), isUnseen(home, TELL), assert.rejects(reach(place, page.key, 'POST', 'asks', { choice: 'yes' }), refusal, what)]
    assert.deepEqual(await Promise.race([Promise.all(all), sleep(5000, 'it holds them up', { ref: false })]), [state, state ?? 'app', state ? 'off' : 'free', true, undefined], what)
    assert.deepEqual(sent(heard), Array(5).fill('/api/proof'), what)
    // A reload of the tab does not give the key away either.
    assert.equal(addressOf('k', 'home'), '/#/home', what)
  }
  assert.deepEqual([...new Set(limits.calls.map(call => call.arguments[0]))], [10_000])
  // What a browser kept under a path of this port can be from a stranger. The page takes no answer from there, and puts its
  // own address right. Only a hook asks for "seen", and it keeps nothing.
  const kept = asked.calls.map(({ arguments: [address, { cache }] }) => `${new URL(address).pathname} ${cache}`)
  assert.deepEqual([...new Set(kept)].sort(), ['/ reload', '/api/proof undefined', '/api/seen undefined', '/api/state no-store'])
  close()
  assert.equal(await openPage(home), undefined)
  await assert.rejects(reach(place, page.key, 'GET', 'state'), isAway)
})

test('hwyl close waits for a Hwyl that needs some seconds to answer', async t => {
  const { child, closed } = await serve(t)
  child.kill('SIGSTOP')
  const close = spawn(process.execPath, [inRepo('bin/hwyl'), 'close'], { env: bare, stdio: ['ignore', 'ignore', 'pipe'] })
  let said = ''
  close.stderr.setEncoding('utf8').on('data', text => (said += text))
  const ended = once(close, 'close')
  await sleep(2500)
  child.kill('SIGCONT')
  await ended
  assert.equal(said, 'hwyl: Hwyl is closed\n')
  await closed
})

test('a question that is taken back while Hwyl proves who it is never reaches the page', async t => {
  const stop = new AbortController()
  const page = { key: 'k', canProve: true }
  const { heard, port } = await programAt(t, (response, text) => (stop.abort(), response.end(proofOf(page, text))))
  page.port = port
  writeFileSync(pageFile, JSON.stringify(page))
  assert.equal(await verdictOn(home, 'opencode-s1', { tool: 'notes_write' }, 5, stop.signal), 'no')
  assert.deepEqual(sent(heard), ['/api/proof'])
})

test('the page in the browser and a real Hwyl know each other, and a stranger on an old port of Hwyl cannot pass for it', async t => {
  const { page, place } = await serve(t)
  assert.equal(typeof (await reach(place, page.key, 'POST', 'codes')).code, 'string')
  await assert.rejects(reach(place, page.key, 'POST', 'messages', { chat: 'gone', to: [], text: 'hi' }), { status: 400, message: 'that chat is gone' })
  for (const key of ['', 'other']) await assert.rejects(reach(place, key, 'GET', 'state'), NO_KEY)
  assert.deepEqual(await openPage(home), page)

  // It passes on what it is asked. The tab there and the page file still have the key.
  const { heard, port, place: old } = await programAt(t, (response, text, { url, headers }) => ask({ host: '127.0.0.1', port: page.port, path: url, headers }, answer => answer.pipe(response)).end())
  await assert.rejects(reach(old, page.key, 'GET', 'state'), NO_KEY)
  assert.equal(addressOf(page.key, ''), '/#')
  writeFileSync(pageFile, JSON.stringify({ ...page, port }))
  assert.equal(await openPage(home), undefined)
  assert.deepEqual(sent(heard), Array(2).fill('/api/proof'))
})

test('a stranger that keeps a connection from when it had the port hears no key over it, because Hwyl takes another port', async t => {
  const lib = new URL('../lib/server.mjs', import.meta.url).href
  const start = port => serve(t, {}, ['--input-type=module', '-e', `(await import('${lib}')).serve({ note: console.error, port: ${port} })`])
  let isGone = false
  const pass = (response, { url, method, headers }) => ask({ host: '127.0.0.1', port, path: url, method, headers }, answer => (response.writeHead(answer.statusCode, answer.headers), answer.pipe(response))).on('error', () => response.end()).end()
  const { heard, port, place, server, close } = await programAt(t, (response, text, request) => (isGone ? pass(response, request) : response.end('no')))
  writeFileSync(pageFile, JSON.stringify({ port, key: 'k', canProve: true }))
  await assert.rejects(reach(place, 'k', 'GET', 'state'), NO_KEY)
  // Others can listen on the port now. The close() of node:http would end the connection too.
  Server.prototype.close.call(server)
  isGone = true
  const hwyl = await start(port)
  for (let times = 0; times < 3; times++) {
    // Node takes the same connection again after a moment only.
    await sleep(50)
    await assert.rejects(reach(place, 'k', 'GET', 'state'), NO_KEY)
  }
  assert.deepEqual(sent(heard), Array(4).fill('/api/proof'))
  assert.deepEqual([hwyl.page.key, hwyl.page.port === port], ['k', false])
  await hwyl.stop()

  // The tabs of Hwyl itself do not keep it from its port.
  close()
  for (let times = 0; times < 2; times++) {
    const { page, place, stop } = await start(port)
    assert.equal(page.port, port)
    await reach(place, 'k', 'GET', 'state')
    await stop()
  }
})

test('the page also works in a Hwyl 0.1.1 that is still open after the update', async t => {
  // It hands out no other files of the page. Once nobody updates from there, this line can go.
  assert.deepEqual(readdirSync(inRepo('page')).filter(name => name.endsWith('.js')).sort(), ['dom.js', 'news.js', 'quotes.js', 'room.js', 'text.js', 'tick.js'])
  const { heard, place } = await programAt(t, (response, text, { headers }) => (headers.authorization === 'k' ? response.end('{"chats":[]}') : response.writeHead(401).end('{"error":"wrong key"}')))
  const open = await import('../page/news.js?open')
  for (let times = 0; times < 2; times++) assert.deepEqual(await open.reach(place, 'k', 'GET', 'state'), { chats: [] })
  await assert.rejects(open.reach(place, 'other', 'GET', 'state'), NO_KEY)

  // Hwyl closed right after this page loaded. A stranger that then has the port may say the same.
  const { place: nowhere, close } = await programAt(t, () => {})
  close()
  const closed = await import('../page/news.js?closed')
  await assert.rejects(closed.reach(nowhere, 'k', 'GET', 'state'), isAway)
  heard.length = 0
  await assert.rejects(closed.reach(place, 'k', 'GET', 'state'), NO_KEY)
  assert.deepEqual(sent(heard), ['/api/proof'])
})

test('nothing else in the page sends the key', () => {
  const files = readdirSync(inRepo('page')).filter(name => name.endsWith('.js'))
  assert.deepEqual(files.filter(name => /authorization/i.test(readFileSync(inRepo('page/' + name), 'utf8'))), ['news.js'])
})

test('whoever only asks for the proof does not keep Hwyl open', async t => {
  // Hwyl closes after ten minutes without use. A minute lasts 20 ms here.
  const quick = 'const real = setInterval; globalThis.setInterval = (run, ms) => real(run, ms / 3000)'
  const { place, closed } = await serve(t, { NODE_OPTIONS: '--import=data:text/javascript,' + encodeURIComponent(quick) })
  let isClosed = false
  closed.then(() => (isClosed = true))
  for (const end = Date.now() + 3000; !isClosed && Date.now() < end; await sleep(5)) await fetch(place + 'api/proof?of=x').catch(() => {})
  assert.equal(isClosed, true)
})

test('Hwyl goes on when an app hangs up on it at once', async t => {
  const { place: app, server } = await programAt(t)
  server.on('connection', socket => socket.resetAndDestroy())
  const state = join(root, 'state')
  mkdirSync(join(state, 'opencode'), { recursive: true })
  writeFileSync(join(state, 'opencode', 'service.json'), JSON.stringify({ url: app.origin, password: 'x', pid: process.pid }))
  const { page, place } = await serve(t, { XDG_STATE_HOME: state, OPENCODE_CLI_PATH: process.execPath })
  for (let times = 0; times < 30; times++) assert.deepEqual(await reach(place, page.key, 'GET', 'folders'), [])
})
