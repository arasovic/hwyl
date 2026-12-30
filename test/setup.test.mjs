import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const repo = fileURLToPath(new URL('..', import.meta.url))
const root = realpathSync(mkdtempSync(join(tmpdir(), 'hwyl-package-')))
after(() => rmSync(root, { recursive: true, force: true }))
const read = path => JSON.parse(readFileSync(path, 'utf8'))
const { version } = read(join(repo, 'package.json'))

// A user with their tools on the PATH. The claude of this user writes down what it is told. Setup asks OpenCode for its
// version, so that one only answers with it.
function user(name, installed, opencode = '2.6.7') {
  const home = join(root, name)
  const bin = join(home, 'bin')
  const told = join(home, 'told')
  mkdirSync(bin, { recursive: true })
  symlinkSync(process.execPath, join(bin, 'node'))
  const script = tool => (tool === 'opencode' ? `echo opencode v${opencode}` : `echo "$*" >> "${told}"\n[ "$3" = list ] && echo '[{"name":"hwyl"}]'`)
  for (const tool of installed) writeFileSync(join(bin, tool), `#!/bin/sh\n${script(tool)}\nexit 0\n`, { mode: 0o755 })
  const env = { HOME: home, PATH: bin + ':/usr/bin:/bin', CODEX_APP_RUNTIME_CLI_PATH: join(bin, 'codex'), DSH_CLI_PATH: join(bin, 'dsh'), ANTIGRAVITY_CLI_PATH: join(bin, 'antigravity'), GROK_BUILD_PATH: join(bin, 'grok') }
  return {
    at: (...parts) => join(home, ...parts),
    told: () => (existsSync(told) ? readFileSync(told, 'utf8').trim().split('\n') : []),
    hwyl(cli, ...args) {
      const { status, stdout, stderr } = spawnSync(cli, args, { env, encoding: 'utf8' })
      return { status, stdout, stderr }
    },
  }
}

const SKILL = ['.codex', 'skills', 'ask-agents']
const EXTENSION = ['.pi', 'agent', 'extensions', 'hwyl']
const COPILOT_SKILL = ['.copilot', 'skills', 'ask-agents']
const DEEPSEEK_SKILL = ['.dsh', 'skills', 'ask-agents']
const ANTIGRAVITY_SKILL = ['.gemini', 'config', 'skills', 'ask-agents']
const GROK_SKILL = ['.grok', 'skills', 'ask-agents']
const GROK_HOOKS = ['.cursor', 'hooks.json']
const ANTIGRAVITY_HOOKS = ['.gemini', 'config', 'hooks.json']
const OPENCODE_SKILL = ['.config', 'opencode', 'skills', 'ask-agents']
const OPENCODE_PLUGIN = ['.config', 'opencode', 'plugins', 'hwyl']

test('the package has all that git has of the parts it needs, and works from where npm puts it', () => {
  const npm = (...args) => execFileSync('npm', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  const [{ filename, files }] = Object.values(JSON.parse(npm('pack', '--json', '--pack-destination', root)))
  const tracked = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '.claude-plugin', 'bin', 'connectors', 'lib', 'page'], { cwd: repo, encoding: 'utf8' }).trim().split('\n')
  // Git lists a file that was moved or removed until that is committed.
  const needed = tracked.filter(path => existsSync(join(repo, path)) && !/(^|\/)(tests\/|tsconfig\.json$)/.test(path))
  assert.deepEqual(files.map(({ path }) => path).sort(), [...needed, 'LICENSE', 'README.md', 'SECURITY.md', 'package.json'].sort())

  const prefix = join(root, 'npm')
  npm('install', '--global', '--offline', '--no-audit', '--no-fund', '--prefix', prefix, join(root, filename))
  const cli = join(prefix, 'bin', 'hwyl')
  const ann = user('ann', ['claude', 'codex', 'pi', 'copilot', 'dsh', 'antigravity', 'grok', 'opencode'])
  assert.equal(ann.hwyl(cli, '--version').stdout, version + '\n')
  assert.equal(ann.hwyl(cli, 'setup').status, 0)
  const folder = join(prefix, 'lib', 'node_modules', 'hwyl')
  assert.deepEqual(ann.told(), [`plugin marketplace add ${folder}/`, 'plugin install hwyl@hwyl'])
  assert.ok(existsSync(ann.at(...SKILL, 'SKILL.md')))
  assert.ok(existsSync(ann.at(...COPILOT_SKILL, 'SKILL.md')))
  assert.ok(existsSync(ann.at(...DEEPSEEK_SKILL, 'SKILL.md')))
  assert.ok(existsSync(ann.at(...ANTIGRAVITY_SKILL, 'SKILL.md')))
  assert.ok(existsSync(ann.at(...GROK_SKILL, 'SKILL.md')))
  assert.match(readFileSync(ann.at(...GROK_HOOKS), 'utf8'), /connectors\/grok\/joined\.mjs/)
  assert.match(readFileSync(ann.at(...ANTIGRAVITY_HOOKS), 'utf8'), /connectors\/antigravity\/joined\.mjs/)
  assert.ok(existsSync(ann.at(...EXTENSION, 'index.ts')))
  assert.equal(readlinkSync(ann.at(...EXTENSION)), join(folder, 'connectors', 'pi'))
  assert.ok(existsSync(ann.at(...OPENCODE_SKILL, 'SKILL.md')))
  assert.ok(existsSync(ann.at(...OPENCODE_PLUGIN, 'index.js')))
  assert.equal(readlinkSync(ann.at(...OPENCODE_PLUGIN)), join(folder, 'connectors', 'opencode', 'joined'))
})

test('the plugins carry the version of the package', () => {
  for (const plugin of ['claude', 'claude-card']) assert.equal(read(join(repo, 'connectors', plugin, '.claude-plugin', 'plugin.json')).version, version)
})

test('setup connects the tools that are there, moves links of an older Hwyl, and leaves the rest alone', () => {
  const cli = join(repo, 'bin', 'hwyl')
  const bob = user('bob', ['codex', 'pi', 'copilot', 'dsh', 'antigravity', 'grok', 'opencode'])
  mkdirSync(bob.at('.codex', 'skills'), { recursive: true })
  symlinkSync('/gone/hwyl/connectors/claude/skills/ask-agents', bob.at(...SKILL))
  mkdirSync(bob.at(...EXTENSION), { recursive: true })
  writeFileSync(bob.at(...EXTENSION, 'own.ts'), '')

  const first = bob.hwyl(cli, 'setup')
  assert.equal(first.status, 1)
  assert.match(first.stderr, /Claude: not on this computer\n[^]*Codex: ready\n[^]*Pi: .*extensions\/hwyl is not from Hwyl/)
  assert.equal(readlinkSync(bob.at(...SKILL)), join(repo, 'connectors/claude/skills/ask-agents'))
  assert.deepEqual(readdirSync(bob.at(...EXTENSION)), ['own.ts'])

  rmSync(bob.at(...EXTENSION), { recursive: true })
  assert.equal(bob.hwyl(cli, 'setup').status, 0)
  assert.equal(bob.hwyl(cli, 'setup').status, 0)
  assert.equal(bob.hwyl(cli, 'setup', '--remove').status, 0)
  for (const place of [SKILL, EXTENSION, COPILOT_SKILL, DEEPSEEK_SKILL, ANTIGRAVITY_SKILL, ANTIGRAVITY_HOOKS, GROK_SKILL, GROK_HOOKS, OPENCODE_SKILL, OPENCODE_PLUGIN]) assert.equal(lstatSync(bob.at(...place), { throwIfNoEntry: false }), undefined)
  assert.ok(existsSync(join(repo, 'connectors', 'pi', 'index.ts')))
})

test('setup does not give an older OpenCode the plugin, which only OpenCode 2 can load', () => {
  const dan = user('dan', ['opencode'], '1.18.18')
  const { status, stderr } = dan.hwyl(join(repo, 'bin', 'hwyl'), 'setup')
  assert.equal(status, 1)
  assert.match(stderr, /OpenCode: Hwyl needs OpenCode 2, and this is OpenCode 1\.18\.18/)
  for (const place of [OPENCODE_SKILL, OPENCODE_PLUGIN]) assert.equal(lstatSync(dan.at(...place), { throwIfNoEntry: false }), undefined)
})

test('setup --remove takes the plugin out of Claude Code', () => {
  const eve = user('eve', ['claude'])
  assert.equal(eve.hwyl(join(repo, 'bin', 'hwyl'), 'setup', '--remove').status, 0)
  assert.deepEqual(eve.told(), ['plugin marketplace list --json', 'plugin marketplace remove hwyl'])
})
