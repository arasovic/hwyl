// Which call of an OpenCode tool needs the user, for the sessions that Hwyl keeps (hosted/) and those that join (joined/).
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

import { isHwylMessage } from '../../lib/gate.mjs'
import { isReading } from '../../lib/reading.mjs'
import { isRisky } from '../../lib/risky.mjs'

const DETAIL_CHARS = 2000
const EDITS = new Set(['write', 'edit', 'patch'])
// "execute" runs JavaScript that can only call other tools and the web, and each of those is judged by itself.
const READS = new Set(['read', 'glob', 'grep', 'webfetch', 'websearch', 'skill', 'execute'])
// These stay inside the session, or what they start is judged call by call.
const SAFE = new Set([...READS, 'subagent', 'todowrite', 'todoread', 'cancel', 'cd'])
// Every other name is a tool of a server or a plugin, or one of OpenCode's that reaches outside the session.
const OWN = new Set([...SAFE, ...EDITS, 'shell', 'question'])
// What is written here can make git or OpenCode run a program, or change what OpenCode asks about.
const GUARDED = /^(\.git|\.opencode|opencode\.jsonc?)$/i
const LOOKS = /^(GET|HEAD|OPTIONS)$/i
// Code Mode and the shell can drive OpenCode itself through this, also to answer its permission requests.
const DRIVES = /^opencode api (?!(GET|HEAD|OPTIONS)\b)/i

// Follows links, also for a file that is not there yet.
function real(path) {
  try {
    return realpathSync(path)
  } catch {
    return dirname(path) === path ? path : join(real(dirname(path)), basename(path))
  }
}

function isOutside(file, project, cwd) {
  if (typeof file !== 'string' || !file) return true
  const way = relative(real(project), real(resolve(cwd, file.replace(/^~(?=\/|$)/, homedir()))))
  const parts = way.split(sep)
  return isAbsolute(way) || parts[0] === '..' || parts.some(part => GUARDED.test(part))
}

// The files of a patch. More lines than OpenCode takes as headers may count, never fewer.
const patched = text => [...String(text ?? '').matchAll(/^\s*\*\*\* (?:(?:Add|Update|Delete) File|Move to):(.*)$/gm)].map(([, path]) => path.trim())

export const toolQuestion = (tool, input) => ({ tool, title: 'OpenCode wants to use ' + tool, detail: JSON.stringify(input ?? {}).slice(0, DETAIL_CHARS) })
export const commandQuestion = command => ({ command, title: 'OpenCode wants to run a command', detail: command })
const editQuestion = (tool, files) => ({ tool, title: 'OpenCode wants to change a file outside the project, or one that can run programs', detail: files.join('\n').slice(0, DETAIL_CHARS) })

const riskyCommand = command => (isRisky(command) && !isHwylMessage(command) ? commandQuestion(command) : undefined)

// A session that Hwyl keeps. `project` is its folder, `cwd` where OpenCode works now, which the model can change.
export function questionOf(tool, input, { project, cwd = project }) {
  // With "machine" a call works on another computer.
  if (tool === 'shell' && typeof input?.command === 'string' && !input.machine) return riskyCommand(input.command)
  if (EDITS.has(tool)) {
    const files = tool === 'patch' ? patched(input?.patchText) : [input?.path]
    const isOwn = !input?.machine && files.length > 0 && files.every(file => !isOutside(file, project, cwd))
    return isOwn ? undefined : editQuestion(tool, files)
  }
  if (!SAFE.has(tool)) return toolQuestion(tool, input)
}

// What OpenCode checks while a tool runs, for what the call of the tool does not show.
export function permissionQuestion({ action, resources, metadata }, { project, cwd = project, isCleared }) {
  if (action === 'shell' && resources.some(resource => DRIVES.test(resource))) return toolQuestion('opencode api', { resources })
  if (action === 'webfetch' && metadata?.method && !LOOKS.test(metadata.method)) return toolQuestion(`fetch ${metadata.method}`, metadata)
  if (action === 'edit' && !isCleared && resources.some(file => isOutside(file, project, cwd))) return editQuestion('edit', resources)
}

export const isReadingCall = (tool, input) => (tool === 'shell' ? !input?.machine && isReading(input?.command) : READS.has(tool))

export function isReadingPermission({ action, resources, metadata }) {
  if (action === 'edit') return false
  if (action === 'shell') return resources.every(isReading)
  return action !== 'webfetch' || !metadata?.method || LOOKS.test(metadata.method)
}

// A session that the user opened: what is risky, and every call of a tool that is not OpenCode's usual one.
export function joinedQuestion(tool, input) {
  if (tool === 'shell' && typeof input?.command === 'string') return riskyCommand(input.command)
  if (!OWN.has(tool)) return toolQuestion(tool, input)
}

// What the settings of the user ask about in such a session. It goes as a tool, so that the page asks also about a command
// that is not risky, and "Always" there holds for this kind of call.
export const askedQuestion = (action, resources) => ({ tool: action, title: action === 'shell' ? 'OpenCode wants to run a command' : 'OpenCode wants to use ' + action, detail: resources.join('\n').slice(0, DETAIL_CHARS) })
