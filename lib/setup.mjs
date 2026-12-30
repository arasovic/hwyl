import { execFile } from 'node:child_process'
import { lstatSync, mkdirSync, readlinkSync, symlinkSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import * as antigravity from '../connectors/antigravity/antigravity.mjs'
import * as grok from '../connectors/grok/grok.mjs'
import * as opencode from '../connectors/opencode/opencode.mjs'
import { home, label } from './room.mjs'
import { tools } from './tools.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))

async function claude(...args) {
  try {
    return (await promisify(execFile)('claude', ['plugin', ...args])).stdout
  } catch (error) {
    throw new Error(String(error.stderr || error.message).trim())
  }
}

// A link into this folder, so that an update of Hwyl counts there too. Only a link to a Hwyl is ever replaced or removed.
function link(place, part) {
  const clear = () => {
    const found = lstatSync(place, { throwIfNoEntry: false })
    if (!found) return
    if (!found.isSymbolicLink() || !readlinkSync(place).endsWith(part)) throw new Error(`${place} is not from Hwyl. Move it away and run this again`)
    unlinkSync(place)
  }
  return {
    add() {
      clear()
      mkdirSync(dirname(place), { recursive: true })
      symlinkSync(join(root, part), place)
    },
    remove: clear,
  }
}

const grokSkill = link(join(process.env.GROK_HOME || join(homedir(), '.grok'), 'skills', 'ask-agents'), 'connectors/claude/skills/ask-agents')
const antigravitySkill = link(join(homedir(), '.gemini', 'config', 'skills', 'ask-agents'), 'connectors/claude/skills/ask-agents')
const opencodeSkill = link(join(opencode.configFolder(), 'skills', 'ask-agents'), 'connectors/claude/skills/ask-agents')
const opencodePlugin = link(join(opencode.configFolder(), 'plugins', 'hwyl'), 'connectors/opencode/joined')

// Some tools also get a hook, which asks the user on Hwyl's page before something risky runs.
const withGate = (gate, skill) => ({
  add() {
    gate.add()
    skill.add()
  },
  remove() {
    gate.remove()
    skill.remove()
  },
})
const opencodeParts = withGate(opencodePlugin, opencodeSkill)

// What lets a session that the user opened take part. Hwyl starts sessions of its own without any of it.
const parts = {
  claude: {
    // Claude Code reads the plugin where it is. Adding it again only changes the folder.
    async add() {
      await claude('marketplace', 'add', root)
      await claude('install', 'hwyl@hwyl')
    },
    async remove() {
      const known = JSON.parse(await claude('marketplace', 'list', '--json'))
      if (known.some(({ name }) => name === 'hwyl')) await claude('marketplace', 'remove', 'hwyl')
    },
  },
  codex: link(join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'skills', 'ask-agents'), 'connectors/claude/skills/ask-agents'),
  pi: link(join(process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent'), 'extensions', 'hwyl'), 'connectors/pi'),
  copilot: link(join(process.env.COPILOT_HOME || join(homedir(), '.copilot'), 'skills', 'ask-agents'), 'connectors/claude/skills/ask-agents'),
  deepseek: link(join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'skills', 'ask-agents'), 'connectors/claude/skills/ask-agents'),
  antigravity: withGate(antigravity.gate, antigravitySkill),
  // Only the chats of the Grok Build app need this. The CLI that Hwyl starts needs nothing.
  grok: { ...withGate(grok.gate, grokSkill), isInstalled: grok.isAppInstalled, missing: 'the Grok Build app is not on this computer' },
  // The plugin asks on Hwyl's page about the sessions of the user, and only OpenCode 2 can load it.
  opencode: {
    async add() {
      await opencode.checkedCli()
      opencodeParts.add()
    },
    remove: opencodeParts.remove,
  },
}

export async function setup({ note, isRemoval }) {
  let code = 0
  let changed = 0
  for (const [tool, part] of Object.entries(parts)) {
    const isThere = await (part.isInstalled ?? tools[tool].isInstalled)()
    try {
      // What setup added outlasts a tool that is gone, and another app can read it. Only Claude Code has to take it out itself.
      if (isRemoval ? isThere || tool !== 'claude' : isThere) await (isRemoval ? part.remove() : part.add())
      note(`${label(tool)}: ${isThere ? (isRemoval ? 'removed' : 'ready') : (part.missing ?? 'not on this computer')}`)
      if (isThere) changed++
    } catch (error) {
      note(`${label(tool)}: ${error.message}`)
      code = 1
    }
  }
  if (changed) note(isRemoval ? `your chats are still in ${home}` : 'sessions that are open now see it after a restart. Next: hwyl open')
  return code
}
