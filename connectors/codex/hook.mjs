// Codex runs this before each command. A command the user's Codex rules allow in advance would never reach Hwyl.
// The extra line changes nothing in what the command does, and no rule allows it, so Codex asks. Codex goes by each line, so what the
// rules forbid stays forbidden.
import { changedBy } from '../../lib/changed.mjs'
import { isReading, ONLY_READ } from '../../lib/reading.mjs'
import { isRisky } from '../../lib/risky.mjs'

export const MARK = ': HWYL_ASKS\n'
// Codex asks nobody about what an agent types into a shell that it opened, so the user decides on the shell. In front of its name
// can be words such as "env -i A=1".
export const isShell = command => /^\s*(?!command\s+-[vV])(?:(?=-|\w+=|(?:\S*\/)?(?:exec|command|env)\s)\S+\s+)*"?(?:\$\{?SHELL\}?|(?:\S*\/)?(?:ba|z|da|k|mk|c|tc|fi|pw)?sh)"?(?!\s+--?(?:version|help)\b)(?:\s+(?:-|\d?>&)\S*)*\s*$/.test(command)

const say = output => process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', ...output } }))

// run.mjs loads this file for the mark. Codex starts it with "run", or with "aside" in a side chat.
const mode = process.argv[2]
if (mode === 'run' || mode === 'aside') {
  let text = ''
  for await (const chunk of process.stdin) text += chunk
  const { tool_input: input } = JSON.parse(text)
  // After an error Codex does not run the command.
  if (typeof input.command !== 'string') throw new Error('Hwyl cannot read this command')
  // A command that the user's rules allow would run outside the sandbox.
  if (mode === 'aside' && !isReading(input.command)) say({ permissionDecision: 'deny', permissionDecisionReason: ONLY_READ })
  // Which files are outside the project, run.mjs knows better: it learns where the command runs.
  if (mode === 'run' && (isRisky(input.command) || isShell(input.command) || changedBy(input.command, '/').length)) say({ permissionDecision: 'allow', updatedInput: { ...input, command: MARK + input.command } })
}
