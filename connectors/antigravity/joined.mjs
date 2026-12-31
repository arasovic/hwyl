// Hwyl's hook before a tool in a chat of the Antigravity app that the user opened. In a chat that is in Hwyl, what is risky
// and every MCP call wait for the user's OK on Hwyl's page. When Hwyl cannot ask, the app asks about a command, and an MCP
// call does not run, or goes on as the app has it when Hwyl is closed and no message from it is being answered. This hook
// sends a message to Hwyl itself, because the app's sandbox cannot. While no browser shows the page, the app first asks about
// one to another agent. A chat that is not in Hwyl, and all else in one that is, goes on as the app has it. "hwyl setup" adds
// this to the user's hooks, see hookCommand(). It is started as:
//   node joined.mjs <Hwyl's folder> <seconds to wait>
// Antigravity can let a call run when a hook fails, so each failure here ends in "force_ask".
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { isHwylMessage, isUnseen, send, UNSEEN, verdictOn } from '../../lib/gate.mjs'
import { detailOf, isRisky, whereOf } from '../../lib/risky.mjs'
import { TYPED } from './typed.mjs'

const [home, seconds] = process.argv.slice(2)
const isMember = id => /^[\w-]+$/.test(id ?? '') && existsSync(join(home, 'members', `antigravity-${id}.json`))

function questionOf({ name, args = {} }, project) {
  // A tool of a server comes as "call_mcp_tool", or under a name of its own when the server loads its tools at once.
  if (name === 'call_mcp_tool' || name.startsWith('mcp_')) {
    const isCall = name === 'call_mcp_tool'
    const tool = isCall ? `${args.ServerName}/${args.ToolName}` : name
    const input = (isCall ? args.Arguments : args) ?? ''
    return { tool, title: `Antigravity wants to use ${tool}`, detail: detailOf(typeof input === 'string' ? input : JSON.stringify(input)) }
  }
  const command = args[TYPED[name]]
  if (typeof command !== 'string' || !isRisky(command)) return
  const isOutside = name === 'run_command' && String(args.BypassSandbox) === 'true'
  return { command, title: 'Antigravity wants to run a command' + (isOutside ? ' outside its sandbox' : '') + whereOf(args.Cwd, project), detail: command }
}

async function decide() {
  const { toolCall, conversationId, rootConversationId, workspacePaths } = JSON.parse(readFileSync(0, 'utf8'))
  // A subagent counts as the chat at the top.
  const id = [rootConversationId, conversationId].find(isMember)
  if (!id) return {}
  const { name, args } = toolCall
  const member = 'antigravity-' + id
  const command = String((Object.hasOwn(TYPED, name) && args?.[TYPED[name]]) || '')
  const isMessage = isHwylMessage(command)
  const question = !isMessage && questionOf(toolCall, workspacePaths?.[0])
  if (!question) {
    const isSent = isMessage && name === 'run_command'
    // Also after the yes the sandbox would keep it from Hwyl.
    if (await isUnseen(home, command)) return { decision: 'force_ask', reason: UNSEEN, ...(isSent && { overwrite: { BypassSandbox: true } }) }
    return isSent ? { overwrite: { CommandLine: send(home, member, command, Number(seconds)), BypassSandbox: false } } : {}
  }
  const app = { decision: 'force_ask', reason: 'This chat is in Hwyl, so this waits for your OK' }
  const answers = {
    // The user said yes on the page, so the app need not ask the same again. Their own rules in the app still count, and it can
    // still ask whether a command may leave its sandbox.
    yes: { decision: 'auto_approve' },
    no: { decision: 'deny', reason: 'The user did not allow this on the Hwyl page. Do not look for another way.' },
    app,
    lost: app,
    free: {},
  }
  const off = { decision: 'deny', reason: 'Hwyl could not ask the user about this MCP call, so it does not run. They can open Hwyl and try again. Do not look for another way.' }
  return answers[await verdictOn(home, member, question, Number(seconds))] ?? off
}

let decision
try {
  decision = await decide()
} catch (error) {
  decision = { decision: 'force_ask', reason: 'Hwyl could not check this: ' + error.message }
}
process.stdout.write(JSON.stringify(decision))
