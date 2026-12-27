// Hwyl's hook before a tool in a chat of the Antigravity app that the user opened. In a chat that is in Hwyl, what is risky
// and every MCP call wait for the user's OK on Hwyl's page. When Hwyl cannot ask, the app asks about a command, and an MCP
// call goes on as the app has it, or does not run while a message from Hwyl is being answered. This hook sends a message to
// Hwyl itself, because the app's sandbox cannot. A chat that is not in Hwyl, and all else in one that is, goes on as the
// app has it. "hwyl setup" adds this to the user's hooks. Antigravity starts it as:
//   node joined.mjs <Hwyl's folder> <seconds to wait>
// Antigravity lets a call run when a hook fails, so each failure here ends in "force_ask".
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { askPage, isAnswering, isHwylMessage } from '../../lib/gate.mjs'
import { isRisky } from '../../lib/risky.mjs'

// The tools whose words run as a command, and where the words are.
const TYPED = { run_command: 'CommandLine', run_workflow: 'Script', manage_task: 'Input' }
const DETAIL_CHARS = 2000
const CLI = fileURLToPath(new URL('../../bin/hwyl', import.meta.url))

const [home, seconds] = process.argv.slice(2)
const isMember = id => /^[\w-]+$/.test(id ?? '') && existsSync(join(home, 'members', `antigravity-${id}.json`))
const quoted = text => `'${text.replaceAll("'", "'\\''")}'`

// The sandbox does not run what is in the user's folders, and cannot write to Hwyl's. So this hook, which runs outside it,
// does "hwyl reply" and "hwyl tell" itself, and the command in the sandbox only prints what Hwyl said. Nothing leaves the
// sandbox. For "tell" this waits for the answer, as the command does.
function send(command, id) {
  const [first, ...lines] = command.trimEnd().split('\n')
  const words = first.slice(0, first.indexOf('<<')).trim().split(/ +/).slice(1)
  const env = { ...process.env, HWYL_HOME: home, HWYL_ME: 'antigravity:' + id }
  const { stdout, stderr, status, error } = spawnSync(process.execPath, [CLI, ...words], { env, input: lines.slice(0, -1).join('\n'), encoding: 'utf8' })
  if (error) throw error
  return { overwrite: { CommandLine: `printf %s ${quoted(stderr + stdout)}; (exit ${status ?? 1})`, BypassSandbox: false } }
}

function questionOf({ name, args = {} }) {
  // A tool of a server comes as "call_mcp_tool", or under a name of its own when the server loads its tools at once.
  if (name === 'call_mcp_tool' || name.startsWith('mcp_')) {
    const isCall = name === 'call_mcp_tool'
    const tool = isCall ? `${args.ServerName}/${args.ToolName}` : name
    const input = (isCall ? args.Arguments : args) ?? ''
    return { tool, title: `Antigravity wants to use ${tool}`, detail: (typeof input === 'string' ? input : JSON.stringify(input)).slice(0, DETAIL_CHARS) }
  }
  const command = args[TYPED[name]]
  if (typeof command !== 'string' || !isRisky(command) || isHwylMessage(command)) return
  const isOutside = name === 'run_command' && String(args.BypassSandbox) === 'true'
  return { command, title: `Antigravity wants to run a command${isOutside ? ' outside its sandbox' : ''}`, detail: command }
}

async function decide() {
  const { toolCall, conversationId, rootConversationId } = JSON.parse(readFileSync(0, 'utf8'))
  // A subagent counts as the chat at the top.
  const id = [rootConversationId, conversationId].find(isMember)
  if (!id) return {}
  const { name, args } = toolCall
  if (name === 'run_command' && typeof args?.CommandLine === 'string' && isHwylMessage(args.CommandLine)) return send(args.CommandLine, id)
  const question = questionOf(toolCall)
  if (!question) return {}
  const member = 'antigravity-' + id
  const said = await askPage(home, { member, ...question }, Number(seconds))
  // The user said yes on the page, so the app does not ask the same again. Their rules in the app that forbid still count.
  if (said === true) return { decision: 'auto_approve' }
  if (said === false) return { decision: 'deny', reason: 'The user did not allow this on the Hwyl page. Do not look for another way.' }
  if (question.command) return { decision: 'force_ask', reason: 'This chat is in Hwyl, so this waits for your OK' }
  if (said !== 'lost' && !isAnswering(home, member)) return {}
  return { decision: 'deny', reason: 'Hwyl could not ask the user about this MCP call, so it does not run. They can open Hwyl and try again. Do not look for another way.' }
}

let decision
try {
  decision = await decide()
} catch (error) {
  decision = { decision: 'force_ask', reason: 'Hwyl could not check this: ' + error.message }
}
process.stdout.write(JSON.stringify(decision))
