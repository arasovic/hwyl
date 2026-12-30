// Hwyl's hook before every tool of Antigravity. It says what runs by itself, what needs a yes, and what a side chat may
// do. Each "force_ask" reaches run.mjs as a request for permission, which answers it. run.mjs starts this file as:
//   node gate.mjs <run|aside> <folder of the conversations' own files>
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { isInside } from '../../lib/inside.mjs'
import { isReading, ONLY_READ } from '../../lib/reading.mjs'

const NOBODY = 'Nobody can answer here. Put the question in your final message.'
const ALLOW = { decision: 'allow' }
// What changes nothing.
const READS = ['read_file', 'search_web', 'search_marketplace', 'list_plugin_accounts', 'update_focus', 'update_steps']
// Steering helpers changes nothing either: what a helper does comes through here too.
const FREE = [...READS, 'invoke_subagent', 'define_subagent', 'manage_subagents', 'send_message']
const TASK_ACTIONS = ['list', 'status', 'kill']
const WRITES = ['write_file', 'edit_file']
const TIMER_SECONDS = 600
// What is in .git can make git run a program. From a folder with one of the other names Antigravity runs the project's hooks.
const GUARDED = /^(\.git|[._]agents?)$/i

const [mode, brain] = process.argv.slice(2)

// A timer that only wakes this conversation once, while the turn still goes on. Models set one to look at a long command.
const isShortTimer = args => !args.CronExpression && String(args.IsDaemon) !== 'true' && Number(args.DurationSeconds) <= TIMER_SECONDS

function decide({ toolCall: { name, args = {} }, cwd = '.', workspacePaths = [], conversationId }) {
  if (mode !== 'run') {
    const isShellReading = name === 'run_command' && String(args.BypassSandbox) !== 'true' && isReading(args.CommandLine)
    return READS.includes(name) || isShellReading ? ALLOW : { decision: 'deny', reason: ONLY_READ }
  }
  if (name === 'ask_question') return { decision: 'deny', reason: NOBODY }
  if (FREE.includes(name) || (name === 'manage_task' && TASK_ACTIONS.includes(args.Action)) || (name === 'schedule' && isShortTimer(args))) return ALLOW
  // Edits in the project, and in the notes of the conversation, need no question. The engine's own settings are not relied on.
  if (WRITES.includes(name) && [...workspacePaths, join(brain, conversationId)].some(folder => isInside(args.Path, folder, cwd, GUARDED))) return ALLOW
  return { decision: 'force_ask', reason: 'Hwyl asks the user' }
}

let decision
try {
  decision = decide(JSON.parse(readFileSync(0, 'utf8')))
} catch (error) {
  decision = { decision: 'deny', reason: 'Hwyl could not check this: ' + error.message }
}
process.stdout.write(JSON.stringify(decision))
