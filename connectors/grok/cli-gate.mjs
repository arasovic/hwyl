// The hook that the Grok CLI runs before each tool of a session that Hwyl keeps, and what it shares with run.mjs: which
// call needs the user. Its "ask" sends a call to a person also where the user's settings would let it run by itself.
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { isReading, ONLY_READ } from '../../lib/reading.mjs'
import { isRisky } from '../../lib/risky.mjs'

const DETAIL_CHARS = 2000
const SHELLS = new Set(['run_terminal_command', 'monitor'])
const EDITS = new Set(['write', 'search_replace', 'hashline_edit'])
// The tools that change nothing.
const READS = new Set('read_file list_dir grep web_search web_fetch search_tool get_command_or_subagent_output scheduler_list'.split(' '))
// The others that need no question: they stay inside the session, or what they start is judged call by call.
const SAFE = new Set([...READS, ...'todo_write kill_command_or_subagent spawn_subagent enter_plan_mode exit_plan_mode ask_user_question'.split(' ')])

// Follows links, also for a file that is not there yet.
function real(path) {
  try {
    return realpathSync(path)
  } catch {
    return dirname(path) === path ? path : join(real(dirname(path)), basename(path))
  }
}

function isInside(file, folder, cwd) {
  if (typeof file !== 'string') return false
  const path = file.startsWith('file://') ? fileURLToPath(file) : file.replace(/^~(?=\/|$)/, homedir())
  const way = relative(real(folder), real(resolve(cwd, path)))
  const parts = way.split(sep)
  // What is in .git can make git run a program.
  return !isAbsolute(way) && parts[0] !== '..' && !parts.includes('.git')
}

// In plan mode Grok writes its plan into the folder of the session.
const isPlan = (file, cwd) => isInside(file, join(process.env.GROK_HOME || join(homedir(), '.grok'), 'sessions'), cwd) && basename(file) === 'plan.md'

export function toolQuestion(tool, input) {
  // An MCP tool is asked about by its own name, so that "always" covers that one tool.
  const name = (tool === 'use_tool' && input?.tool_name) || tool || 'an unknown tool'
  return { tool: name, title: 'Grok wants to use ' + name, detail: JSON.stringify(input ?? {}).slice(0, DETAIL_CHARS) }
}

// A shell command is judged by what it says, an edit by where it goes, and every tool that is not known is asked about.
export function questionOf(tool, input, project, cwd = project) {
  const command = SHELLS.has(tool) ? input?.command : undefined
  if (typeof command === 'string') return isRisky(command) ? { command, title: 'Grok wants to run a command', detail: command } : undefined
  const isOwnEdit = EDITS.has(tool) && (isInside(input?.file_path, project, cwd) || isPlan(input?.file_path, cwd))
  if (!SAFE.has(tool) && !isOwnEdit) return toolQuestion(tool, input)
}

export const isReadingCall = (tool, input) => (tool === 'run_terminal_command' ? isReading(input?.command) : READS.has(tool))

function decide([mode, project], { toolName, toolInput, cwd }) {
  if (mode === 'aside') return isReadingCall(toolName, toolInput) ? { decision: 'defer' } : { decision: 'deny', reason: ONLY_READ }
  return questionOf(toolName, toolInput, project, cwd) ? { decision: 'ask', reason: 'Hwyl asks you' } : { decision: 'defer' }
}

// As a hook it takes the call on stdin. When this fails, Grok does not run the call.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let text = ''
  for await (const chunk of process.stdin.setEncoding('utf8')) text += chunk
  process.stdout.write(JSON.stringify(decide(process.argv.slice(2), JSON.parse(text))))
}
