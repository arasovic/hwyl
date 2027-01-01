// Which call of an OpenCode tool needs the user, for the sessions that Hwyl keeps (hosted/) and those that join (joined/).
import { homedir } from 'node:os'
import { resolve } from 'node:path'

import { changeQuestion } from '../../lib/changed.mjs'
import { isHwylMessage } from '../../lib/gate.mjs'
import { isFree, patched } from '../../lib/inside.mjs'
import { isReading } from '../../lib/reading.mjs'
import { detailOf, inPlaces, isRisky, outsideQuestion, whereOf } from '../../lib/risky.mjs'

const EDITS = new Set(['write', 'edit', 'patch'])
// "execute" runs JavaScript that can only call other tools, the web and, with a setting of OpenCode, files. Each of those is
// judged by itself.
const READS = new Set(['read', 'glob', 'grep', 'webfetch', 'websearch', 'skill', 'execute'])
// These stay inside the session, or what they start is judged call by call.
const SAFE = new Set([...READS, 'subagent', 'todowrite', 'todoread', 'cancel'])
// Every other name is a tool of a server or a plugin, or one of OpenCode's that reaches outside the session.
const OWN = new Set([...SAFE, ...EDITS, 'shell', 'question', 'cd'])
// What is written here can make git or OpenCode run a program, or change what OpenCode asks about.
const GUARDED = /^(\.git|\.opencode|opencode\.jsonc?)$/i
const LOOKS = /^(GET|HEAD|OPTIONS)$/i

// What isFree() would look for in the wrong place: OpenCode takes a URL for the name of a folder, and with its setting for
// machines "gpu:~/x" is on another computer.
const ELSEWHERE = /^(file:|[^/:]{2,}:([/~\\]|[a-z]:[/\\]))/i
const isOutside = (file, project, cwd) => ELSEWHERE.test(file) || !isFree(file, project, cwd, GUARDED)
const isAway = input => !!input?.machine || ELSEWHERE.test(input?.workdir)
// What is not here has no folder for an "always" either.
const editQuestion = (files, change, isOwn, project, cwd) => outsideQuestion('OpenCode', files, change, isOwn, ...(change?.machine || files.some(file => ELSEWHERE.test(file)) ? [] : [project, cwd, GUARDED]))

const filesOf = (tool, input) => (tool === 'patch' ? patched(input?.patchText) : [input?.path])

const toolQuestion = (tool, input) => ({ tool, title: 'OpenCode wants to use ' + tool, detail: detailOf(JSON.stringify(input ?? {})) })
// The files or commands by name, and what OpenCode says of them, such as the change to a file.
const namedDetail = (names, more) => detailOf([...names, JSON.stringify(more)].filter(Boolean).join('\n'))

// A folder with a whole path counts alone, any other one from the folder of the session that calls.
const isWhole = folder => /^[/~]/.test(folder) || ELSEWHERE.test(folder)
function placeOf({ machine, workdir }, project, cwd) {
  if (machine) return ` on ${machine}` + whereOf(workdir)
  return isWhole(workdir) ? whereOf(workdir, project) : whereOf(cwd, project) + whereOf(workdir)
}
const riskyCommand = (input, ...folders) => (isRisky(input.command) && !isHwylMessage(input.command) ? { command: input.command, title: 'OpenCode wants to run a command' + placeOf(input, ...folders), detail: input.command } : undefined)

// With fetch() a script can use the API of OpenCode, and no call of a tool shows that. OpenCode checks it as the command that does
// the same, "opencode api". Of all checks for a command only this one has a method.
export const scriptedQuestion = ({ action, resources, metadata }) => (action === 'shell' && metadata?.method ? riskyCommand({ command: resources.join('\n') }) : undefined)

// A session that Hwyl keeps. `project` is its folder, `cwd` the one of the session that calls, which can be another one.
export function questionOf(tool, input, { project, cwd = project }) {
  if (tool === 'shell') {
    // A command that Hwyl cannot read gets no "always".
    if (typeof input?.command !== 'string') return { ...toolQuestion(tool, input), tool: undefined }
    const question = riskyCommand(input, project, cwd)
    if (question) return question
    const folder = resolve(cwd, String(input.workdir ?? '').replace(/^~(?=\/|$)/, homedir()))
    // On another computer each command needs the user.
    if (!isAway(input)) return changeQuestion('OpenCode', input.command, folder, file => !isOutside(file, project, cwd), project, GUARDED)
  }
  if (EDITS.has(tool)) return editQuestion(filesOf(tool, input), input, file => !input?.machine && !isOutside(file, project, cwd), project, cwd)
  if (!SAFE.has(tool)) return toolQuestion(tool, input)
}

// What OpenCode checks while a tool runs, for what the call of the tool does not show. "calls" has the call that OpenCode names
// and, when that is a script, all that the script can have called.
export function permissionQuestion({ action, resources, metadata, effect }, { project, cwd = project, calls = [] }) {
  if (action === 'shell') return scriptedQuestion({ action, resources, metadata })
  if (action === 'webfetch' && metadata?.method && !LOOKS.test(metadata.method)) return toolQuestion(`fetch ${metadata.method}`, metadata)
  // An edit was judged by its call. A script can also write by itself, so there only the files of the edits that it called were.
  const isJudged = file => EDITS.has(calls[0]?.tool) || calls.some(call => EDITS.has(call?.tool) && filesOf(call.tool, call.input).some(path => resolve(cwd, String(path)) === resolve(cwd, file)))
  if (action === 'edit' && resources.length) return editQuestion(resources, metadata, file => !isOutside(file, project, cwd) || isJudged(file), project, cwd)
  // A command that was asked about got its yes as a whole.
  const commands = calls.filter(call => call?.tool === 'shell' && !call.isAsked && !isReadingCall('shell', call.input)).map(({ input }) => input.command)
  if (action === 'external_directory' && effect === 'ask' && commands.length) return inPlaces({ tool: action, title: 'OpenCode wants to run a command outside the project', detail: `${commands.join('\n')}\n\nin ${resources.join('\n')}` }, resources, project, cwd, GUARDED)
}

export const isReadingCall = (tool, input) => (tool === 'shell' ? !isAway(input) && isReading(input?.command) : READS.has(tool))

export function isReadingPermission({ action, resources, metadata }) {
  if (action === 'edit') return false
  if (action === 'shell') return resources.every(isReading)
  return action !== 'webfetch' || !metadata?.method || LOOKS.test(metadata.method)
}

// A session that the user opened: what is risky, and every call of a tool that is not OpenCode's usual one.
export function joinedQuestion(tool, input) {
  if (tool === 'shell' && typeof input?.command === 'string') return riskyCommand(input)
  if (!OWN.has(tool)) return toolQuestion(tool, input)
}

// What the settings of the user ask about. It goes as a tool, so that "Always" on the page holds for this kind of call. OpenCode
// names only parts of a command, without "export", "cd" and its folder, so the user sees what the call got.
export function askedQuestion({ action, resources, metadata }, input) {
  const detail = namedDetail(resources, metadata ?? input)
  if (action !== 'shell') return { tool: action, title: 'OpenCode wants to use ' + action, detail }
  return { tool: action, title: 'OpenCode wants to run a command' + placeOf(input ?? {}), detail: typeof input?.command === 'string' ? detailOf(input.command) : detail }
}
