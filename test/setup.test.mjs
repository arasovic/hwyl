import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const repo = fileURLToPath(new URL('..', import.meta.url))
const root = realpathSync(mkdtempSync(join(tmpdir(), 'hwyl-package-')))
after(() => rmSync(root, { recursive: true, force: true }))
const read = path => JSON.parse(readFileSync(path, 'utf8'))
const { version } = read(join(repo, 'package.json'))

// What "hwyl setup" links, and where. The hooks of Antigravity and Grok are in test/gate.test.mjs.
const SKILL = 'connectors/claude/skills/ask-agents'
const LINKS = {
  '.codex/skills/ask-agents': SKILL,
  '.pi/agent/extensions/hwyl': 'connectors/pi',
  '.copilot/skills/ask-agents': SKILL,
  '.dsh/skills/ask-agents': SKILL,
  '.gemini/config/skills/ask-agents': SKILL,
  '.grok/skills/ask-agents': SKILL,
  '.config/opencode/skills/ask-agents': SKILL,
  '.config/opencode/plugins/hwyl': 'connectors/opencode/joined',
}
const HOOKS = ['.cursor/hooks.json', '.gemini/config/hooks.json']

// A user with their tools on the PATH. The claude of this user writes down what it is told, and OpenCode says its version.
function user(name, tools, opencode = '2.6.7') {
  const home = join(root, name)
  const bin = join(home, 'bin')
  const told = join(home, 'told')
  mkdirSync(bin, { recursive: true })
  symlinkSync(process.execPath, join(bin, 'node'))
  const script = tool => (tool === 'opencode' ? `echo opencode v${opencode}` : `echo "$*" >> "${told}"\n[ "$3" = list ] && echo '[{"name":"hwyl"}]'`)
  for (const tool of tools) writeFileSync(join(bin, tool), `#!/bin/sh\n${script(tool)}\nexit 0\n`, { mode: 0o755 })
  const env = { HOME: home, PATH: bin + ':/usr/bin:/bin', CODEX_APP_RUNTIME_CLI_PATH: join(bin, 'codex'), DSH_CLI_PATH: join(bin, 'dsh'), ANTIGRAVITY_CLI_PATH: join(bin, 'antigravity'), GROK_BUILD_PATH: join(bin, 'grok') }
  const at = place => join(home, place)
  const found = place => lstatSync(at(place), { throwIfNoEntry: false })
  return { at, found, told: () => readFileSync(told, 'utf8').trim().split('\n'), hwyl: (cli, ...args) => spawnSync(cli, args, { env, encoding: 'utf8' }) }
}
const OTHERS = ['codex', 'pi', 'copilot', 'dsh', 'antigravity', 'grok', 'opencode']

test('the package has all that git has of the parts it needs, and setup connects every tool to where npm puts it', () => {
  const npm = (...args) => execFileSync('npm', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  const [{ filename, files }] = Object.values(JSON.parse(npm('pack', '--json', '--pack-destination', root)))
  const tracked = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '.claude-plugin', 'bin', 'connectors', 'lib', 'page'], { cwd: repo, encoding: 'utf8' }).trim().split('\n')
  // Git lists a file that was moved or removed until that is committed.
  const needed = tracked.filter(path => existsSync(join(repo, path)) && !/(^|\/)(tests\/|tsconfig\.json$)/.test(path))
  assert.deepEqual(files.map(({ path }) => path).sort(), [...needed, 'LICENSE', 'README.md', 'SECURITY.md', 'package.json'].sort())
  for (const plugin of ['claude', 'claude-card']) assert.equal(read(join(repo, 'connectors', plugin, '.claude-plugin', 'plugin.json')).version, version)

  const prefix = join(root, 'npm')
  npm('install', '--global', '--offline', '--no-audit', '--no-fund', '--prefix', prefix, join(root, filename))
  const cli = join(prefix, 'bin', 'hwyl')
  const folder = join(prefix, 'lib', 'node_modules', 'hwyl')
  const ann = user('ann', ['claude', ...OTHERS])
  assert.equal(ann.hwyl(cli, '--version').stdout, version + '\n')
  assert.equal(ann.hwyl(cli, 'setup').status, 0)
  for (const [place, part] of Object.entries(LINKS)) {
    assert.equal(readlinkSync(ann.at(place)), join(folder, part))
    assert.ok(readdirSync(ann.at(place)).some(name => /^(SKILL\.md|index\.[jt]s)$/.test(name)), place)
  }
  for (const place of HOOKS) assert.ok(readFileSync(ann.at(place), 'utf8').includes(folder), place)
  assert.equal(ann.hwyl(cli, 'setup', '--remove').status, 0)
  assert.deepEqual(ann.told(), [`plugin marketplace add ${folder}/`, 'plugin install hwyl@hwyl', 'plugin marketplace list --json', 'plugin marketplace remove hwyl'])
})

test('setup replaces and removes only what is from Hwyl, and only for tools that are there', () => {
  const cli = join(repo, 'bin', 'hwyl')
  const bob = user('bob', OTHERS.filter(tool => tool !== 'dsh'))
  const put = (place, to) => (mkdirSync(dirname(bob.at(place)), { recursive: true }), symlinkSync(to, bob.at(place)))
  const [codex, pi, copilot] = Object.keys(LINKS)
  // A link of a Hwyl that was somewhere else, a folder of the user, and a link of the user.
  put(codex, '/gone/hwyl/' + SKILL)
  mkdirSync(bob.at(pi), { recursive: true })
  writeFileSync(join(bob.at(pi), 'own.ts'), '')
  put(copilot, '/mine')
  for (const args of [['setup'], ['setup', '--remove'], ['setup']]) {
    const { status, stderr } = bob.hwyl(cli, ...args)
    assert.equal(status, 1)
    assert.match(stderr, /Codex: (ready|removed)\n[^]*Pi: .*extensions\/hwyl is not from Hwyl[^]*Copilot: .*skills\/ask-agents is not from Hwyl/)
    assert.deepEqual([readdirSync(bob.at(pi)), readlinkSync(bob.at(copilot))], [['own.ts'], '/mine'])
    assert.equal(!!bob.found(codex), args.length === 1)
  }
  assert.equal(readlinkSync(bob.at(codex)), join(repo, SKILL))
  assert.equal(bob.found('.dsh'), undefined)

  // What setup added outlasts a tool that is gone.
  for (const place of [pi, copilot]) rmSync(bob.at(place), { recursive: true })
  assert.equal(bob.hwyl(cli, 'setup').status, 0)
  for (const tool of OTHERS) rmSync(bob.at('bin/' + tool), { force: true })
  assert.equal(bob.hwyl(cli, 'setup', '--remove').status, 0)
  assert.deepEqual([...Object.keys(LINKS), ...HOOKS].filter(place => bob.found(place)), [])
  assert.ok(existsSync(join(repo, 'connectors', 'pi', 'index.ts')))

  // Only OpenCode 2 can load the plugin.
  const dan = user('dan', ['opencode'], '1.18.18')
  const { status, stderr } = dan.hwyl(cli, 'setup')
  assert.equal(status, 1)
  assert.match(stderr, /OpenCode: Hwyl needs OpenCode 2, and this is OpenCode 1\.18\.18/)
  assert.equal(dan.found('.config'), undefined)
})
