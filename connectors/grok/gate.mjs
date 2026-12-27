// Hwyl's hook before a shell command or an MCP call of a Grok chat. In a chat that is in Hwyl, what is risky and every MCP
// call wait for the user's OK on Hwyl's page, also what the app otherwise runs by itself. When Hwyl cannot ask, "ask" makes
// Grok ask about a command in the app. It cannot ask about an MCP call from a hook, so that goes on as the app has it, or
// does not run while a message from Hwyl is being answered. A chat that is not in Hwyl, and all else in one that is, goes
// on as the app has it. "hwyl setup" adds this to the user's hooks. Grok starts it as:
//   node gate.mjs <Hwyl's folder> <seconds to wait>
// Grok lets a command run when a hook fails, unless its entry says otherwise, so each failure here ends in "ask".
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { askPage, isAnswering, isHwylMessage } from '../../lib/gate.mjs'
import { isRisky } from '../../lib/risky.mjs'
import { call } from './daemon.mjs'

const LOOKUP_MS = 5_000
const DETAIL_CHARS = 2000

// Without the seconds this was started by the entry of an older Hwyl, which Grok stops long before a user answers.
const [home, seconds] = process.argv.slice(2)
const isMember = id => /^[\w-]+$/.test(id ?? '') && existsSync(join(home, 'members', `grok-${id}.json`))

// The member a call belongs to: the chat itself, or the one a subagent works for. Nothing when it is not in Hwyl, and ''
// when that cannot be told. A subagent has a chat id of its own, and its calls name the agent above it.
async function memberOf({ conversation_id: conversation, session_id: session, parent_agent_id: above }) {
  const own = [conversation, session, above].find(isMember)
  if (own) return 'grok-' + own
  if (!above) return
  const { sessions = [] } = await call('ListSessions', { parentSessionId: above, allWorkspaces: true }, LOOKUP_MS)
  const root = sessions.find(chat => chat.sessionId === conversation)?.parent?.rootSessionId
  // When the app does not say which chat the subagent works for, the user decides.
  if (!root) return ''
  if (isMember(root)) return 'grok-' + root
}

const ask = {
  permission: 'ask',
  user_message: 'This chat is in Hwyl, so this waits for your OK',
  agent_message: 'Hwyl asks the user before this runs. When they say no, do not look for another way.',
}
const refused = {
  permission: 'deny',
  user_message: 'This got no OK on the Hwyl page, so it does not run',
  agent_message: 'The user did not allow this. Do not look for another way.',
}
const off = {
  permission: 'deny',
  user_message: 'This chat is in Hwyl, and Hwyl could not ask you about this MCP call, so it does not run. Open Hwyl and try again',
  agent_message: 'Hwyl could not ask the user about this MCP call. Tell them, and do not look for another way.',
}

// "Always" on the page counts for one tool of one server.
function mcpQuestion({ mcp_server_name: server, url, command, tool_name: name, tool_input: input }) {
  const tool = `${server ?? url ?? command}/${name}`
  return { tool, title: `Grok wants to use ${tool}`, detail: String(input ?? '').slice(0, DETAIL_CHARS) }
}

async function answer() {
  const input = JSON.parse(readFileSync(0, 'utf8'))
  const { hook_event_name: step, command = '' } = input
  // What an MCP tool does is not known. Its "command" is the server's, not one to judge.
  const isMcp = step === 'beforeMCPExecution'
  if (!isMcp && (!isRisky(command) || isHwylMessage(command))) return {}
  const member = await memberOf(input)
  if (member === undefined) return {}
  if (!member || !seconds) return isMcp ? off : ask
  const question = isMcp ? mcpQuestion(input) : { command, title: 'Grok wants to run a command', detail: command }
  const said = await askPage(home, { member, ...question }, Number(seconds))
  // Grok's own rules still count after this.
  if (said === true) return { permission: 'allow' }
  if (said === false) return refused
  if (!isMcp) return ask
  return said === 'lost' || isAnswering(home, member) ? off : {}
}

process.stdout.write(JSON.stringify(await answer().catch(() => ask)))
