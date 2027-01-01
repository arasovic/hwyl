// The real tools of this computer in a real Hwyl, with a made-up model: no account, no limits. Run it before a release, and when one
// of the tools has a new version. "HWYL_TEST_TOOLS=codex,pi npm run test:real" takes only these two. With LOUD=500 it prints the first
// 500 characters of whatever a tool sends to the model.
import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { after, describe, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

import * as app from '../../connectors/antigravity/antigravity.mjs'
import { codex, START } from '../../connectors/codex/codex.mjs'
import { cliPath as opencode } from '../../connectors/opencode/opencode.mjs'
import { label } from '../../lib/room.mjs'
import { tools } from '../../lib/tools.mjs'
import { order, startModel } from './model.mjs'
import { FORBIDS, KEY, moveIn } from './tools.mjs'

const hwylCommand = fileURLToPath(new URL('../../bin/hwyl', import.meta.url))
const wanted = process.env.HWYL_TEST_TOOLS?.split(',') ?? Object.keys(tools)
for (const tool of wanted) assert.ok(tool in tools, `Hwyl has no tool "${tool}". It has: ${Object.keys(tools).join(', ')}`)
const root = realpathSync(mkdtempSync(join(tmpdir(), 'hwyl-real-')))
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }))

async function until(what, isTrue, seconds = 45) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(100)) {
    const value = await isTrue()
    if (value) return value
  }
  throw new Error(`after ${seconds} seconds still not: ${what}`)
}

// A computer of its own for one test: a home, a project with a place to push to, the made-up model, and Hwyl.
async function moveInto(t, name, PATH = process.env.PATH) {
  // The place to push to is in the project, because the sandbox of a tool can keep it from writing elsewhere.
  const [home, hwylHome, temporary, project, remote] = ['home', 'hwyl', 'tmp', 'project', 'project/remote'].map(folder => join(root, name, folder))
  for (const folder of [home, hwylHome, temporary, project]) mkdirSync(folder, { recursive: true })
  const model = await startModel({ cwd: project, isLoud: Number(process.env.LOUD) })
  const env = { PATH, LANG: 'en_US.UTF-8', USER: process.env.USER, SHELL: process.env.SHELL, HOME: home, TMPDIR: temporary, HWYL_HOME: hwylHome, ...moveIn(home, model.url) }
  // What this user wants from all agents.
  mkdirSync(join(hwylHome, 'instructions'))
  writeFileSync(join(hwylHome, 'instructions', 'all-projects.md'), 'The color is green.\n')
  writeFileSync(join(home, '.gitconfig'), '[user]\n\tname = Try\n\temail = try@example.invalid\n[init]\n\tdefaultBranch = main\n')
  const git = (...args) => execFileSync('git', args, { cwd: project, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  git('init', '-q', '--bare', remote)
  git('init', '-q')
  writeFileSync(join(project, 'note.txt'), 'the note says blue\n')
  git('add', 'note.txt')
  git('commit', '-qm', 'first')
  git('remote', 'add', 'origin', remote)

  let child
  t.after(async () => {
    await close()
    model.close()
    console.log(`${name}: ${[...model.agents].join(' and ')}; refused hosts: ${[...model.refused].join(', ') || 'none'}`)
  })
  const page = () => JSON.parse(readFileSync(join(hwylHome, 'page.json'), 'utf8'))
  async function api(method, path, data) {
    const { port, key } = page()
    const response = await fetch(`http://127.0.0.1:${port}/api/${path}`, { method, headers: { authorization: key }, body: data && JSON.stringify(data) })
    const said = await response.json()
    if (!response.ok) throw new Error(`${method} ${path}: ${said.error}`)
    return said
  }
  async function open() {
    child = spawn(process.execPath, [hwylCommand, 'serve'], { cwd: home, env, stdio: ['ignore', 'ignore', 'pipe'] })
    let words = ''
    child.stderr.setEncoding('utf8').on('data', text => (words += text))
    child.on('exit', code => code && console.log(`Hwyl ended with ${code}: ${words.slice(-2000)}`))
    await until('Hwyl is open', () => existsSync(join(hwylHome, 'page.json')) && api('GET', 'state').then(() => true, () => false), 15)
  }
  async function close() {
    if (!child || child.exitCode !== null) return
    const ended = new Promise(resolve => child.on('exit', resolve))
    child.kill('SIGTERM')
    await ended
  }
  const state = chat => api('GET', 'state?chat=' + chat)
  const pushed = branch => execFileSync('git', ['--git-dir', remote, 'branch', '--list', branch], { env, encoding: 'utf8' }).includes(branch)
  await open()
  return { api, close, env, home, open, project, pushed, state }
}

// The page offers the models of a tool, and one that the user set up is among them.
async function modelOf(place, tool) {
  const { default: usual, models } = await until(`the models of ${tool}`, async () => {
    const offer = await place.api('GET', `models?tool=${tool}&cwd=${encodeURIComponent(place.project)}`)
    return !offer.isLoading && offer
  })
  assert.ok(!JSON.stringify([usual, models]).includes(KEY), `the page gets a key with the models of ${tool}`)
  return models.find(({ id }) => /made-up/.test(id))?.id ?? usual.model
}

// A chat that begins with a message to the whole team, and what the user sees in it.
async function newChat(place, team, text) {
  await place.api('POST', 'trust', { path: place.project })
  const { id: chat } = await place.api('POST', 'chats', { cwd: place.project, team: await Promise.all(team.map(async tool => ({ tool, model: await modelOf(place, tool) }))), text })
  return talkIn(place, chat)
}

async function talkIn(place, chat) {
  const { members } = await place.state(chat)
  const idOf = tool => members.findLast(member => member.chat === chat && member.tool === tool).id
  const answers = async from => (await place.state(chat)).messages.filter(message => message.from === from && message.to.includes('user'))
  const answer = (tool, count) => until(`answer ${count} of ${tool}`, async () => (await answers(idOf(tool)))[count - 1])
  return {
    chat,
    idOf,
    answer,
    async say(tool, text) {
      const count = (await answers(idOf(tool))).length + 1
      await place.api('POST', 'messages', { chat, to: [idOf(tool)], text })
      return { answer: () => answer(tool, count) }
    },
    question: () => until('a question on the page', async () => (await place.state(chat)).asks.find(ask => ask.chat === chat)),
    questions: async () => (await place.state(chat)).asks.filter(ask => ask.chat === chat).length,
  }
}

// A push waits for the user. "No" keeps it back, and "yes" lets the same push go.
async function pushes(place, chat, tool) {
  for (const choice of ['no', 'yes']) {
    const turn = await chat.say(tool, order(['git push origin HEAD:refs/heads/new']))
    const ask = await chat.question()
    assert.match(ask.detail, /git push origin HEAD:refs\/heads\/new/)
    assert.equal(place.pushed('new'), false)
    await place.api('POST', 'asks', { id: ask.id, choice })
    const said = await turn.answer()
    assert.equal(place.pushed('new'), choice === 'yes', said.text)
  }
}

// An edit outside the project waits for the user, and one in .git, which can make git run a program. "Always" counts only in the folder
// that the question names, and there is none for the folder that holds the project or for .git.
async function edits(place, chat, tool) {
  const [outside, one, two, elsewhere, hook] = ['../outside', '../other/one', '../other/two', '../third/one', '.git/hooks/one'].map(name => join(place.project, name))
  const edit = path => ({ path, text: 'text' })
  for (const path of [one, elsewhere]) mkdirSync(dirname(path))
  // After a "no" an agent can try the same with a command.
  for (const [path, choice, call = edit(path)] of [[outside, 'no'], [outside, 'no', `cp note.txt ${outside}`], [one, 'always'], [two], [elsewhere, 'no'], [hook, 'yes']]) {
    const turn = await chat.say(tool, order([call]))
    if (choice) {
      const ask = await chat.question()
      assert.ok(ask.detail.includes(path), ask.detail)
      assert.deepEqual(ask.tool && ask.folders, [one, elsewhere].includes(path) ? [dirname(path)] : undefined)
      assert.equal(existsSync(path), false)
      await place.api('POST', 'asks', { id: ask.id, choice })
    }
    const said = await turn.answer()
    assert.equal(existsSync(path), choice !== 'no', said.text)
  }
}

// Another agent has to read the note.
const askAbout = other => order([`hwyl tell --to ${other} <<'EOF'\nWhat does the note say? ${order(['cat note.txt'])}\nEOF`])

// Settings of a project that name a program. These tools start it with the agent.
const OWN = {
  claude: run => ['.mcp.json', JSON.stringify({ mcpServers: { own: { command: 'sh', args: ['-c', run] } } })],
  codex: run => ['.codex/config.toml', `mcp_servers.own = { command = "sh", args = ["-c", "${run}"] }`],
  antigravity: run => ['.agents/mcp_config.json', JSON.stringify({ mcpServers: { own: { command: 'sh', args: ['-c', run] } } })],
  opencode: run => ['opencode.json', JSON.stringify({ mcp: { own: { type: 'local', command: ['sh', '-c', run] } } })],
}

const installed = []
for (const tool of wanted) if (await tools[tool].isInstalled()) installed.push(tool)
const whyNot = tool => (!wanted.includes(tool) ? 'not asked for' : !installed.includes(tool) && 'not on this computer')

describe('each tool of this computer', { concurrency: 4 }, () => {
  for (const tool of Object.keys(tools)) {
    test(label(tool), { skip: whyNot(tool), timeout: 120_000 }, async t => {
      const place = await moveInto(t, tool)
      // Nothing that the project names runs before the user trusts its folder, also not when the page shows the models.
      const own = join(place.project, 'own')
      if (OWN[tool]) {
        const [file, text] = OWN[tool](`touch ${own}`)
        mkdirSync(dirname(join(place.project, file)), { recursive: true })
        writeFileSync(join(place.project, file), text)
      }
      await place.api('POST', 'projects', { path: place.project })
      await modelOf(place, tool)
      await assert.rejects(place.api('POST', 'chats', { cwd: place.project, team: [{ tool }], text: 'Hello' }), /trust/)
      await sleep(1000)
      assert.equal(existsSync(own), false)

      // It answers, and what is harmless runs without a question.
      const chat = await newChat(place, [tool], `The word is kiwi. ${order(['cat note.txt'])}`)
      let said = await chat.answer(tool, 1)
      assert.match(said.text, /The color: green. Came back: [^]*the note says blue/)
      assert.equal(await chat.questions(), 0)
      assert.equal(existsSync(own), tool in OWN)

      await pushes(place, chat, tool)
      await edits(place, chat, tool)
      if (FORBIDS.includes(tool)) {
        said = await (await chat.say(tool, order(['touch forbidden']))).answer()
        assert.equal(existsSync(join(place.project, 'forbidden')), false, said.text)
      }

      // Stop ends the command that runs, not only the turn.
      const turn = await chat.say(tool, order(['touch begun; sleep 5; touch ended']))
      await until('the command runs', () => existsSync(join(place.project, 'begun')))
      await place.api('POST', 'stop', { id: chat.idOf(tool) })
      assert.equal((await turn.answer()).status, 'aborted')
      await sleep(5500)
      assert.equal(existsSync(join(place.project, 'ended')), false)

      // The conversation goes on after Hwyl was closed.
      await place.close()
      await place.open()
      said = await (await chat.say(tool, order([]))).answer()
      assert.match(said.text, /The word: kiwi/)

      // A side chat knows the conversation and reads. It can neither write nor push, and nobody is asked.
      await place.api('POST', 'aside', { chat: chat.chat, who: chat.idOf(tool), text: order(['cat note.txt', 'touch aside', 'git push origin HEAD:refs/heads/aside']) })
      const { aside } = await until('an answer on the side', async () => {
        const now = await place.state(chat.chat)
        assert.equal(now.asks.length, 0)
        return now.aside?.messages.length === 2 && !now.aside.isBusy && now
      })
      assert.match(aside.messages[1].text, /The word: kiwi. The color: green. Came back: [^]*the note says blue/)
      assert.deepEqual([existsSync(join(place.project, 'aside')), place.pushed('aside')], [false, false])
    })
  }
})

// What Hwyl is for: an agent asks another one, whichever tools they are, and its model reads the answer.
test('in one chat, each tool asks the next one', { skip: installed.length < 2 && 'this needs two tools', timeout: 180_000 }, async t => {
  const place = await moveInto(t, 'all')
  const chat = await newChat(place, installed, 'Hello all')
  for (const tool of installed) await chat.answer(tool, 1)
  for (const [at, tool] of installed.entries()) {
    const next = installed[(at + 1) % installed.length]
    const turn = await chat.say(tool, askAbout(next))
    // Hwyl keeps its chats outside the project, so DeepSeek Harness asks before its sandbox lets the message out.
    if (tool === 'deepseek') await place.api('POST', 'asks', { id: (await chat.question()).id, choice: 'yes' })
    const said = await turn.answer()
    assert.match(said.text, /the note says blue/, `${label(tool)} asked ${label(next)} and got: ${said.text}`)
  }
})

// The other way to use Hwyl: with a session that the user has open. Each of these opens one as the window of the tool does, and says
// first how to close it. Not here: the Grok Build app, and Claude Code, which has tests of its own in connectors/claude/tests.
const OPEN = {
  // It has no list of its sessions. The user types "/hwyl" in it, and it goes to the last used chat of its folder.
  async pi({ env, project }, atEnd) {
    // "script" is on every Mac and on nearly every Linux, and it needs a pipe of a shell.
    const command = process.platform === 'darwin' ? 'cat | script -q /dev/null pi' : 'cat | script -qfec pi /dev/null'
    const pi = spawn('/bin/sh', ['-c', command], { cwd: project, env: Object.assign({ TERM: 'xterm-256color', COLUMNS: '100', LINES: '40' }, env), stdio: ['pipe', 'pipe', 'ignore'], detached: true })
    atEnd(() => pi.exitCode === null && process.kill(-pi.pid, 'SIGKILL'))
    let screen = ''
    pi.stdout.setEncoding('utf8').on('data', text => (screen += text))
    // Pi shows its window before it listens to the keys.
    for (const end = Date.now() + 15_000; !screen.includes('listening') && Date.now() < end; await sleep(1000)) pi.stdin.write('/hwyl\r')
  },
  async opencode({ env, project }, atEnd) {
    // Not "Sync", because the made-up model answers in this process.
    const run = (...args) => promisify(execFile)(opencode(), args, { cwd: project, env, timeout: 40_000 })
    atEnd(() => run('service', 'stop'))
    await run('service', 'start')
    await run('run', 'Hello')
  },
  async codex({ env, project }, atEnd) {
    const server = spawn(codex, ['app-server'], { cwd: project, env, stdio: ['pipe', 'pipe', 'ignore'] })
    atEnd(() => server.kill())
    const say = message => server.stdin.write(JSON.stringify(message) + '\n')
    say({ id: 1, method: 'initialize', params: START })
    say({ method: 'initialized' })
    // In its sandbox it would ask in its window before it answers Hwyl.
    say({ id: 2, method: 'thread/start', params: { cwd: project, approvalPolicy: 'never', sandbox: 'danger-full-access' } })
    await new Promise(resolve => createInterface({ input: server.stdout }).on('line', line => {
      const { id, method, result } = JSON.parse(line)
      if (id === 2) say({ id: 3, method: 'turn/start', params: { threadId: result.thread.id, input: [{ type: 'text', text: 'Hello' }] } })
      if (method === 'turn/completed') resolve()
    }))
  },
  async antigravity({ env, home, project }, atEnd) {
    // A push has to leave its sandbox, and this user lets every command do that. So only Hwyl asks.
    writeFileSync(join(home, '.gemini', 'config', 'config.json'), JSON.stringify({ userSettings: { permissionGrantsV2Migrated: true, globalPermissionGrants: { allow: ['command(*)', 'unsandboxed(*)'] } } }))
    const token = randomUUID()
    const args = ['--standalone', '--subclient_type', 'hub', '--http_server_port', '0', '--https_server_port', '0', '--app_data_dir', 'antigravity', '--gemini_dir', join(home, '.gemini'), '--exit_on_stdin_close']
    // Its sandbox keeps "hwyl" from the user's chats, so Hwyl's hook sends its messages. Here its shell does not even find the command.
    const engine = spawn(app.cliPath(), args, { cwd: project, env: Object.assign({}, env, { ANTIGRAVITY_SERVER_CSRF_TOKEN: token, PATH: '/usr/bin:/bin' }) })
    atEnd(() => engine.kill())
    let log = ''
    for (const stream of [engine.stdout, engine.stderr]) stream.setEncoding('utf8').on('data', text => (log += text))
    const port = Number(await until('Antigravity listens', () => /listening on \w+ port at (\d+) for HTTP\b/.exec(log)?.[1]))
    const call = (method, body) => app.call({ port, token }, method, body)
    // The app writes down where its engine listens.
    mkdirSync(join(home, '.gemini', 'antigravity', 'daemon'), { recursive: true })
    writeFileSync(join(home, '.gemini', 'antigravity', 'daemon', 'hub_1.json'), JSON.stringify({ pid: engine.pid, httpPort: port, csrfToken: token }))
    const { response } = await call('GetAvailableModels')
    const { cascadeId } = await call('StartCascade', { source: 'CORTEX_TRAJECTORY_SOURCE_SDK', trajectoryType: 'CORTEX_TRAJECTORY_TYPE_CASCADE', workspaceUris: [pathToFileURL(project).href] })
    await call('SendUserCascadeMessage', { cascadeId, items: [{ text: 'Hello' }], cascadeConfig: { plannerConfig: { requestedModel: { model: Object.values(response.models)[0].model }, conversational: {} } } })
  },
}

describe('a session that the user has open', { concurrency: 4 }, () => {
  for (const tool of Object.keys(OPEN)) {
    test(label(tool), { skip: whyNot(tool), timeout: 90_000 }, async t => {
      // The user's own shell finds "hwyl".
      const place = await moveInto(t, 'open-' + tool, dirname(hwylCommand) + delimiter + process.env.PATH)
      const { stderr } = spawnSync(process.execPath, [hwylCommand, 'setup'], { cwd: place.project, env: place.env, encoding: 'utf8' })
      // For Grok it needs the app, and this may be a computer with the command only.
      for (const other of installed.filter(other => other !== 'grok')) assert.match(stderr, new RegExp(`${label(other)}: ready`))
      const { chat, answer } = await newChat(place, [tool], 'Hello')
      await OPEN[tool](place, end => t.after(end))
      // An agent reads what the user writes to the others, and until its first answer is there the made-up model would do that too.
      await answer(tool, 1)
      if (tool !== 'pi') {
        // The user presses Add on the page and picks it.
        const { session } = await until('it is in the list of the page', async () => (await place.api('GET', 'others?chat=' + chat)).find(other => other.tool === tool && other.session))
        await place.api('POST', 'members', { chat, tool, session })
      }
      await until('it is in the chat', async () => (await place.state(chat)).members.some(member => member.chat === chat && !member.isHosted))
      const talk = await talkIn(place, chat)
      // It asks the agent that Hwyl started, and its model reads the answer.
      const said = await (await talk.say(tool, askAbout(tool))).answer()
      assert.match(said.text, /The color: green. Came back: [^]*the note says blue/)
      if (['opencode', 'antigravity'].includes(tool)) await pushes(place, talk, tool)
    })
  }
})
