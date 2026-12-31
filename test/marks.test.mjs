import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { SESSION_IDS } from '../lib/marks.mjs'

// Stands in for every tool: it writes its environment down and ends. OpenCode is asked for its version first.
const FAKE = `#!/usr/bin/env node
if (process.argv[2] === '--version') console.log('opencode v2.0.0')
else require('node:fs').appendFileSync(process.env.FAKE_LOG, JSON.stringify(process.env) + '\\n')
`
const root = realpathSync(mkdtempSync(join(tmpdir(), 'hwyl-marks-')))
after(() => rmSync(root, { recursive: true, force: true }))
const bin = join(root, 'bin')
const fake = join(bin, 'claude')
const log = join(root, 'log')
mkdirSync(bin)
writeFileSync(fake, FAKE, { mode: 0o755 })
symlinkSync(fake, join(bin, 'pi'))

// What the sessions of these tools were seen to leave in the environment, whichever tool Hwyl starts next.
const LEFT = `OPENCODE_SESSION_ID CURSOR_CONVERSATION_ID PI_SESSION_ID CODEX_THREAD_ID CLAUDE_CODE_SESSION_ID COPILOT_AGENT_SESSION_ID DSH_SESSION_ID ANTIGRAVITY_CONVERSATION_ID ANTIGRAVITY_ROOT_CONVERSATION_ID
  CODEX_SESSION_ID CODEX_TOOL_CALL_ID CODEX_SHELL CODEX_SANDBOX CODEX_CI CODEX_PERMISSION_PROFILE CLAUDECODE CLAUDE_CODE_ENTRYPOINT CLAUDE_CODE_CHILD_SESSION PI_SESSION_FILE CURSOR_AGENT AI_AGENT`.split(/\s+/)
// What else a tool must not find of its own.
const OWN = {
  claude: 'CLAUDE_CODE_EXECPATH CLAUDE_CODE_SSE_PORT CLAUDE_PID CLAUDE_EFFORT',
  codex: 'CODEX_SANDBOX_NETWORK_DISABLED CODEX_INTERNAL_ORIGINATOR_OVERRIDE CODEX_APP_TOOLS_PIPE_PATH CODEX_MCP_PARENT_ID',
  pi: 'PI_CODING_AGENT PI_SUBAGENT_DEPTH',
  copilot: 'COPILOT_CLI COPILOT_ALLOW_ALL COPILOT_ASSISTED_APPROVAL',
  deepseek: 'DSH_SHELL DSH_PROFILE DSH_PROFILE_DIR DSH_INSTALL_DIR DSH_NODE_EXECUTABLE GIT_CONFIG_COUNT GIT_CONFIG_KEY_0 GIT_CONFIG_VALUE_0',
  antigravity: 'ANTIGRAVITY_AGENT ANTIGRAVITY_TRAJECTORY_ID ANTIGRAVITY_AGENTAPI_EXE ANTIGRAVITY_APP_DATA_DIR ANTIGRAVITY_CSRF_TOKEN ANTIGRAVITY_LS_ADDRESS ANTIGRAVITY_LS_VERSION ANTIGRAVITY_SOURCE_METADATA AGY_X',
  grok: 'GROK_SESSION_ID GROK_WORKSPACE_ROOT GROK_HOOK_EVENT GROK_HOOK_NAME GROK_PLUGIN_ROOT GROK_PLUGIN_DATA CLAUDE_PROJECT_DIR',
  opencode: 'OPENCODE AGENT OPENCODE_TERMINAL OPENCODE_PROCESS_ROLE OPENCODE_RUN_ID',
}
// What the user can have set for a tool reaches it.
const KEPT = 'CLAUDE_CONFIG_DIR CODEX_HOME PI_CODING_AGENT_DIR COPILOT_HOME DSH_HOME GROK_HOME OPENCODE_CONFIG_DIR HTTPS_PROXY'.split(' ')

const CLIS = 'CODEX_APP_RUNTIME_CLI_PATH COPILOT_CLI_PATH DSH_CLI_PATH ANTIGRAVITY_CLI_PATH GROK_CLI_PATH OPENCODE_CLI_PATH'.split(' ')
const all = (names, value) => Object.fromEntries(names.map(name => [name, value]))
Object.assign(process.env, all([...LEFT, ...Object.values(OWN).flatMap(names => names.split(' '))], 'left'), all(KEPT, join(root, 'own')), all(CLIS, fake))
Object.assign(process.env, { HOME: root, HWYL_HOME: join(root, 'hwyl'), FAKE_LOG: log, PATH: bin + delimiter + process.env.PATH })
const { tools } = await import('../lib/tools.mjs')

test('a session that Hwyl starts does not learn from its environment which one Hwyl was started in', async () => {
  // "hwyl" finds out from there who calls it, so a new tool needs its line too.
  assert.deepEqual([...new Set(SESSION_IDS.map(([tool]) => tool))].sort(), Object.keys(tools).sort())
  for (const [tool, { run, models }] of Object.entries(tools)) {
    rmSync(log, { force: true })
    const runner = await run({ cwd: root, env: {}, ask: async () => false, onSession() {}, onActivity() {}, onEvent() {} }).catch(() => {})
    await runner?.close()
    await models({ cwd: root }).catch(() => {})
    const seen = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    assert.ok(seen.length > 1, `only one of run() and models() started ${tool}`)
    for (const env of seen) {
      assert.deepEqual([...LEFT, ...(OWN[tool]?.split(' ') ?? [])].filter(name => name in env), [], tool)
      assert.deepEqual(KEPT.filter(name => !(name in env)), [], tool)
    }
  }
})

test('a chat speaks under its own name, also when its app was started from the chat of another tool', () => {
  // OpenCode's service and Grok's app hand on the ids that they were started with.
  const { OPENCODE_SESSION_ID, ...inGrok } = process.env
  const nameIn = env => /as (@\w+)/.exec(spawnSync(process.execPath, [fileURLToPath(new URL('../bin/hwyl', import.meta.url)), 'join'], { env, encoding: 'utf8' }).stderr)?.[1]
  assert.deepEqual([nameIn(process.env), nameIn(inGrok)], ['@opencode', '@grok'])
})
