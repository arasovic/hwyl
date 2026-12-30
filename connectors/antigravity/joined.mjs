// Hwyl's hook before a tool in a chat of the Antigravity app that the user opened. In a chat that is in Hwyl, what is risky
// and every MCP call wait for the user's OK on Hwyl's page. When Hwyl cannot ask, the app asks about a command, and an MCP
// call does not run, or goes on as the app has it when Hwyl is closed and no message from it is being answered. This hook
// sends a message to Hwyl itself, because the app's sandbox cannot. A chat that is not in Hwyl, and all else in one that is,
// goes on as the app has it. "hwyl setup" adds this to the user's hooks, see hookCommand(). It is started as:
//   node joined.mjs <Hwyl's folder> <seconds to wait>
// Antigravity can let a call run when a hook fails, so each failure here ends in "force_ask".
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, openSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { isHwylMessage, quoted, verdictOn } from '../../lib/gate.mjs'
import { isRisky } from '../../lib/risky.mjs'
import { TYPED } from './typed.mjs'

const DETAIL_CHARS = 2000
const CLI = fileURLToPath(new URL('../../bin/hwyl', import.meta.url))

const [home, seconds] = process.argv.slice(2)
const isMember = id => /^[\w-]+$/.test(id ?? '') && existsSync(join(home, 'members', `antigravity-${id}.json`))

// The sandbox does not run what is in the user's folders, and cannot write to Hwyl's. So this hook, which runs outside it,
// does "hwyl reply" and "hwyl tell" itself, and the command in the sandbox only prints what Hwyl said. Nothing leaves the
// sandbox. For "tell" this waits for the answer, as the command does. What Hwyl said is in a file that only the user can
// read, because others on the computer can read a command. The sandbox can read the system's folder for such files, which
// the system empties.
function send(command, id) {
  const [first, ...lines] = command.trimEnd().split('\n')
  const words = first.slice(0, first.indexOf('<<')).trim().split(/ +/).slice(1)
  const env = { ...process.env, HWYL_HOME: home, HWYL_ME: 'antigravity:' + id }
  const file = join(tmpdir(), `hwyl-${randomUUID()}.txt`)
  const said = openSync(file, 'wx', 0o600)
  const { status, error } = spawnSync(process.execPath, [CLI, ...words], { env, input: lines.slice(0, -1).join('\n'), stdio: ['pipe', said, said] })
  if (error) throw error
  return { overwrite: { CommandLine: `command cat ${quoted(file)}; (exit ${status ?? 1})`, BypassSandbox: false } }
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
  const app = { decision: 'force_ask', reason: 'This chat is in Hwyl, so this waits for your OK' }
  const answers = {
    // The user said yes on the page, so the app does not ask the same again. Their own rules in the app still count.
    yes: { decision: 'auto_approve' },
    no: { decision: 'deny', reason: 'The user did not allow this on the Hwyl page. Do not look for another way.' },
    app,
    lost: app,
    free: {},
  }
  const off = { decision: 'deny', reason: 'Hwyl could not ask the user about this MCP call, so it does not run. They can open Hwyl and try again. Do not look for another way.' }
  return answers[await verdictOn(home, 'antigravity-' + id, question, Number(seconds))] ?? off
}

let decision
try {
  decision = await decide()
} catch (error) {
  decision = { decision: 'force_ask', reason: 'Hwyl could not check this: ' + error.message }
}
process.stdout.write(JSON.stringify(decision))
