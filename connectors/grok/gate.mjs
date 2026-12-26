// Hwyl's hook before a shell command or an MCP call of a Grok chat. "ask" makes Grok ask its user in the app, also for
// what the app otherwise runs by itself. Grok cannot ask about an MCP call from a hook, so in a chat that is in Hwyl none
// runs. "hwyl setup" adds this to the user's hooks. A chat that is not in Hwyl, and all else in one that is, goes on as
// the app has it. Grok starts it as: node gate.mjs <Hwyl's folder>
// Grok lets the command run when a hook fails, so each failure here ends in "ask".
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { isRisky } from '../../lib/risky.mjs'
import { call } from './daemon.mjs'

const LOOKUP_MS = 5_000
// An answer or a message may name what was done. The shell takes a quoted heredoc as it is, so nothing in it runs.
const HWYL = /^hwyl (?:reply|tell)(?: +[\w@.-]+)* *<< *'(\w+)'$/

function isHwylMessage(command) {
  const [first, ...rest] = command.trimEnd().split('\n')
  const end = HWYL.exec(first)?.[1]
  // The message must end the command: after its last line nothing else runs.
  return !!end && rest.indexOf(end) === rest.length - 1
}

const home = process.argv[2]
const isMember = id => /^[\w-]+$/.test(id ?? '') && existsSync(join(home, 'members', `grok-${id}.json`))

// A subagent has a chat id of its own. Its calls name the agent above it, which may be a subagent too.
async function isInHwyl({ conversation_id: conversation, session_id: session, parent_agent_id: above }) {
  if ([conversation, session, above].some(isMember)) return true
  if (!above) return false
  const { sessions = [] } = await call('ListSessions', { parentSessionId: above, allWorkspaces: true }, LOOKUP_MS)
  const root = sessions.find(chat => chat.sessionId === conversation)?.parent?.rootSessionId
  // When the app does not say which chat the subagent works for, the user decides.
  return !root || isMember(root)
}

const ask = {
  permission: 'ask',
  user_message: 'This chat is in Hwyl, so this waits for your OK',
  agent_message: 'Hwyl asks the user before this runs. When they say no, do not look for another way.',
}
const off = {
  permission: 'deny',
  user_message: 'This chat is in Hwyl, and Grok cannot ask you about an MCP call here, so it does not run',
  agent_message: 'Hwyl turns MCP tools off in this chat. Tell the user, and do not look for another way.',
}

async function answer() {
  const input = JSON.parse(readFileSync(0, 'utf8'))
  const { hook_event_name: step, command = '' } = input
  // What an MCP tool does is not known. Its "command" is the server's, not one to judge.
  if (step === 'beforeMCPExecution') return (await isInHwyl(input)) ? off : {}
  return isRisky(command) && !isHwylMessage(command) && (await isInHwyl(input)) ? ask : {}
}

process.stdout.write(JSON.stringify(await answer().catch(() => ask)))
