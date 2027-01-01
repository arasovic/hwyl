// The hook that the Grok CLI runs before each tool of a session that Hwyl keeps, and what it shares with run.mjs: which
// call needs the user. Its "ask" sends a call to a person also where the user's settings would let it run by itself.
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { changeQuestion } from '../../lib/changed.mjs'
import { isFree, isInside } from '../../lib/inside.mjs'
import { isReading, ONLY_READ } from '../../lib/reading.mjs'
import { detailOf, isRisky, outsideQuestion } from '../../lib/risky.mjs'

const SHELLS = new Set(['run_terminal_command', 'monitor'])
const EDITS = new Set(['write', 'search_replace', 'hashline_edit'])
// The tools that change nothing.
const READS = new Set('read_file list_dir grep web_search web_fetch search_tool get_command_or_subagent_output scheduler_list'.split(' '))
// The others that need no question: they stay inside the session, or what they start is judged call by call.
const SAFE = new Set([...READS, ...'todo_write kill_command_or_subagent spawn_subagent enter_plan_mode exit_plan_mode ask_user_question'.split(' ')])

// From what is in here git or Grok can run a program. Grok also takes the hooks and servers that were made for other tools.
const GUARDED = /^(\.git|\.grok|\.claude|\.cursor|\.mcp\.json)$/i

// In plan mode Grok writes its plan into the folder of the session.
const isPlan = (file, cwd) => isInside(file, join(process.env.GROK_HOME || join(homedir(), '.grok'), 'sessions'), cwd) && basename(file) === 'plan.md'

export function toolQuestion(tool, input) {
  // An MCP tool is asked about by its own name, so that "always" covers that one tool. A call without a name gets no "always".
  const name = tool === 'use_tool' ? input?.tool_name : tool
  return { tool: name || undefined, title: 'Grok wants to use ' + (name || 'an unknown tool'), detail: detailOf(JSON.stringify(input ?? {})) }
}

// Grok takes spaces and quotes off both ends of a path.
const bare = file => String(file).replace(/^[\s\u0085"']+|[\s\u0085"']+$/g, '')

// A shell command is judged by what it says, an edit by where it goes, and every tool that is not known is asked about. A helper can
// work in another folder than the chat.
export function questionOf(tool, input, project, cwd = project) {
  const command = SHELLS.has(tool) ? input?.command : undefined
  const isOwn = file => isFree(file, project, cwd, GUARDED) || isPlan(file, cwd)
  if (typeof command === 'string') return isRisky(command) ? { command, title: 'Grok wants to run a command', detail: command } : changeQuestion('Grok', command, cwd, isOwn)
  if (EDITS.has(tool)) return [input?.file_path, bare(input?.file_path)].every(isOwn) ? undefined : outsideQuestion('Grok', [cwd !== project && `In ${cwd}:`, input?.file_path], input)
  // A command that Hwyl cannot read gets no "always".
  if (!SAFE.has(tool)) return { ...toolQuestion(tool, input), ...(SHELLS.has(tool) && { tool: undefined }) }
}

export const isReadingCall = (tool, input) => (tool === 'run_terminal_command' ? isReading(input?.command) : READS.has(tool))

// Grok passes the reason on to run.mjs, which learns from it where the call runs.
const ASKED = 'Hwyl asks you about a call in '
export const folderOf = reason => (reason?.startsWith(ASKED) ? reason.slice(ASKED.length) : undefined)

function decide([mode, project], { toolName, toolInput, cwd }) {
  if (mode === 'aside') return isReadingCall(toolName, toolInput) ? { decision: 'defer' } : { decision: 'deny', reason: ONLY_READ }
  return questionOf(toolName, toolInput, project, cwd) ? { decision: 'ask', reason: ASKED + cwd } : { decision: 'defer' }
}

// As a hook it takes the call on stdin. When this fails, Grok does not run the call.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let text = ''
  for await (const chunk of process.stdin.setEncoding('utf8')) text += chunk
  process.stdout.write(JSON.stringify(decide(process.argv.slice(2), JSON.parse(text))))
}
