// Hwyl's hook before a shell command or an MCP call of a Grok chat that the user opened. In a chat that is in Hwyl, what is
// risky and every MCP call wait for the user's OK on Hwyl's page, also what the app otherwise runs by itself. When Hwyl
// cannot ask, "ask" makes Grok ask about a command in the app. It cannot ask about an MCP call from a hook, so that does not
// run, or goes on as the app has it when Hwyl is closed and no message from it is being answered. This hook sends a message to
// Hwyl itself, because the app's sandbox cannot. While no browser shows the page, the app first asks about one to another
// agent. A chat that is not in Hwyl, and all else in one that is, goes on as the app has it. "hwyl setup" adds this to the
// user's hooks, see hookCommand(). It is started as:
//   node joined.mjs <Hwyl's folder> <seconds to wait>
// Grok lets a command run when a hook fails, unless its entry says otherwise, so each failure here ends in "ask", or in a no
// to an MCP call. When only the sending fails, the command goes on and is judged at the step after it.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { isHwylMessage, isUnseen, send, UNSEEN, verdictOn } from '../../lib/gate.mjs'
import { detailOf, isRisky, whereOf } from '../../lib/risky.mjs'
import { call } from './daemon.mjs'

const LOOKUP_MS = 5_000

// Without the seconds this was started by the entry of an older Hwyl, which Grok stops long before a user answers.
const [home, seconds] = process.argv.slice(2)

const isHosted = file => {
  try {
    return JSON.parse(readFileSync(file, 'utf8')).isHosted
  } catch {}
}

// The chats of the app that are in Hwyl. A Grok that Hwyl started is a member too, but no helper in the app works for it.
function joinedChats() {
  const folder = join(home, 'members')
  const names = existsSync(folder) ? readdirSync(folder).filter(name => /^grok-.+\.json$/.test(name)) : []
  return names.filter(name => !isHosted(join(folder, name))).map(name => name.slice('grok-'.length, -'.json'.length))
}

// The member a call belongs to: the chat itself, or the one a subagent works for. Nothing when it is not in Hwyl, and ''
// when that cannot be told. A subagent has a chat id of its own. Its calls name the agent above it, or only the task it got.
async function memberOf({ conversation_id: conversation, session_id: session, parent_agent_id: above, parent_tool_call_id: task, agent_type: kind }, joined) {
  const own = [conversation, session, above].find(id => joined.includes(id))
  if (own) return 'grok-' + own
  if (!above && !task && !kind) return
  let root
  try {
    const { sessions } = await call('ListSessions', { sessionId: conversation, includeChildren: true, allWorkspaces: true }, LOOKUP_MS)
    root = sessions.find(chat => chat.sessionId === conversation).parent.rootSessionId
  } catch {}
  // When the app does not say which chat the subagent works for, the user decides.
  if (!root) return ''
  if (joined.includes(root)) return 'grok-' + root
}

const ask = {
  permission: 'ask',
  user_message: 'This chat is in Hwyl, so this waits for your OK',
  agent_message: 'Hwyl asks the user before this runs. When they say no, do not look for another way.',
}
const refused = {
  permission: 'deny',
  user_message: 'This got no OK on the Hwyl page, so it does not run',
  agent_message: 'The user gave no OK for this. Do not look for another way.',
}
const off = {
  permission: 'deny',
  user_message: 'This chat is in Hwyl, and Hwyl could not ask you about this MCP call, so it does not run. Open Hwyl and try again',
  agent_message: 'Hwyl could not ask the user about this MCP call. Tell them, and do not look for another way.',
}

// The same two for a helper of a chat that Hwyl cannot find out.
const LOST = 'Hwyl cannot tell which chat this helper works for'
const askLost = { ...ask, user_message: `${LOST}, so this waits for your OK` }
const HOLD = `${LOST}, so a message of it does not go. Let the chat itself send it`
const unsentLost = { permission: 'deny', user_message: HOLD, agent_message: HOLD }
const offLost = { ...off, user_message: `${LOST}, and Grok cannot ask you about an MCP call, so it does not run. Let the chat itself make the call` }

const askUnseen = { ...ask, user_message: UNSEEN }
// Also after a yes the app runs a command in the sandbox when the chat did not ask to leave it, and there it cannot reach Hwyl.
const LEAVE = 'No browser shows Hwyl\'s page, so the user has to allow this message. Run the same command again with required_permissions: ["all"], and the app asks them. If you cannot, tell them to run: hwyl open'
const boxed = { permission: 'deny', user_message: LEAVE, agent_message: LEAVE }

// "Always" on the page counts for one tool of one server.
function mcpQuestion({ mcp_server_name: server, url, command, tool_name: name, tool_input: input }) {
  const tool = `${server ?? url ?? command}/${name}`
  return { tool, title: `Grok wants to use ${tool}`, detail: detailOf(String(input ?? '')) }
}

// A helper has an id of its own, and that one is not in Hwyl. So where the app runs a command of it that talks in the chat, such as
// "hwyl wait" or a message after the user's yes, this hook has put the id of the chat before it. The app sets this variable anew for
// each command. Any other one would stay for the next commands of the helper.
const TALKS = /\bhwyl +(?:tell|reply|wait|who|log)\b/
const NAME = /^export CURSOR_CONVERSATION_ID=[\w-]+; /

let step
async function answer() {
  const input = JSON.parse(readFileSync(0, 'utf8'))
  step = input.hook_event_name
  const joined = joinedChats()
  if (step === 'preToolUse') {
    // Only here a hook can change a command. What it leaves is judged at the next step as any other.
    const command = String(input.tool_input?.command).replace(NAME, '')
    const member = TALKS.test(command) && (await memberOf(input, joined))
    if (!member) return {}
    if (isHwylMessage(command) && !(await isUnseen(home, command))) return { updated_input: { command: send(home, member, command, Number(seconds)) } }
    return member === 'grok-' + input.conversation_id ? {} : { updated_input: { command: `export CURSOR_CONVERSATION_ID=${member.slice('grok-'.length)}; ${command}` } }
  }
  const given = String(input.command ?? '')
  const message = given.replace(NAME, '')
  const command = isHwylMessage(message) ? message : given
  // What an MCP tool does is not known. Its "command" is the server's, not one to judge.
  const isMcp = step === 'beforeMCPExecution'
  const isAsked = isMcp || (isRisky(command) && !isHwylMessage(command))
  if (!joined.length || (!isAsked && !(await isUnseen(home, command)))) return {}
  const member = await memberOf(input, joined)
  if (member === undefined) return {}
  if (!isAsked && !member) return unsentLost
  if (!isAsked) return input.sandbox ? boxed : askUnseen
  if (!member) return isMcp ? offLost : askLost
  if (!seconds) return isMcp ? off : ask
  const question = isMcp ? mcpQuestion(input) : { command, title: 'Grok wants to run a command' + whereOf(input.cwd, input.workspace_roots?.[0]), detail: command }
  // Grok's own rules still count after a yes.
  const answers = { yes: { permission: 'allow' }, no: refused, app: ask, lost: ask, free: {} }
  return answers[await verdictOn(home, member, question, Number(seconds))] ?? off
}

const failed = () => ({ preToolUse: {}, beforeMCPExecution: off })[step] ?? { ...ask, user_message: 'Hwyl could not check this, so it waits for your OK' }
process.stdout.write(JSON.stringify(await answer().catch(failed)))
