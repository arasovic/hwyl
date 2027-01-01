// Loaded only by run.mjs (pi -e). Pi has no permission system, so this is where Hwyl asks the user.
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'

import { changeQuestion } from '../../lib/changed.mjs'
import { isFree } from '../../lib/inside.mjs'
import { isReading, ONLY_READ } from '../../lib/reading.mjs'
import { detailOf, isRisky, outsideQuestion } from '../../lib/risky.mjs'

// Pi's own tools, and the search and web lookup tools of pi-fff and pi-web-access. Anything else has unknown effects.
const READS = ['read', 'grep', 'find', 'ls', 'tool_search', 'ffgrep', 'fffind', 'fff-multi-grep', 'web_search', 'fetch_content', 'get_search_content', 'source_check']
const SAFE = new Set([...READS, 'edit', 'write', 'codemode'])

function question(tool: string, input: Record<string, unknown>, project: string) {
  const isShell = tool === 'bash' || tool === 'powershell'
  const command = isShell ? input.command : undefined
  const isOwn = (file: unknown) => isFree(file, project)
  if (typeof command === 'string') return isRisky(command) ? { command, title: 'Run a risky command', detail: command } : changeQuestion('Pi', command, project, isOwn)
  // An older Pi leaves out an "@" at the start of a path.
  if ((tool === 'edit' || tool === 'write') && ![input.path, String(input.path).replace(/^@/, '')].every(isOwn)) return outsideQuestion('Pi', [input.path], input)
  // A command that Hwyl cannot read gets no "always".
  if (!SAFE.has(tool)) return { tool: isShell ? undefined : tool, title: `Use the tool ${tool}`, detail: detailOf(JSON.stringify(input)) }
}

// In a side chat only these run. Pi still lists the others, because another list makes it read the whole conversation again.
const canAside = (tool: string, input: Record<string, unknown>) => (tool === 'bash' ? isReading(input.command) : READS.includes(tool))

export default function (pi: ExtensionAPI) {
  pi.on('before_agent_start', event => {
    const instructions = process.env.HWYL_INSTRUCTIONS
    if (instructions) (event.systemPromptOptions.sections ??= {}).hwyl = instructions
  })

  pi.on('tool_call', async (event, ctx) => {
    if (process.env.HWYL_ASIDE) return canAside(event.toolName, event.input as Record<string, unknown>) ? undefined : { block: true, reason: ONLY_READ }
    const asked = question(event.toolName, event.input as Record<string, unknown>, ctx.cwd)
    if (asked && !(await ctx.ui.confirm('hwyl:ask', JSON.stringify(asked)))) return { block: true, reason: 'The user said no.' }
  })
}
