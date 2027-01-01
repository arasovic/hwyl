// The files that a shell command changes, as far as its words tell. A seatbelt like risky.mjs: what a script does, or a program such as
// git, is not seen here, and a word with a part that nobody knows before it runs, such as "$(...)", is left out.
import { existsSync, lstatSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, resolve } from 'node:path'

import { outsideQuestion } from './risky.mjs'

const PART = String.raw`'[^']*'|"(?:\\[^]|[^"\\])*"|\\[^\n]|[^\s;&|<>()'"\\\x60]`
// First what has signs of its own: a line that goes on, "(( ))", "[[ ]]" and a comment.
const TOKEN = String.raw`\\\n|\(\(.{0,300}?\)\)|\[\[ .{0,300}? \]\]|(?<![^\s;&|()])#.*|\d*[<>]&[\d-]+|<<-?[ \t]*(?<border>(?:${PART})+)|(?<arrow>(?:\d*|&)>[>|&]?|<<<|\d*<>?)|(?<word>(?:${PART})+)|(?<stop>[;&|()\n\x60])`
const VALUE = /^(\w+)(\+?)=([^]*)$/
// What is longer is no path. A command can make a value longer and longer.
const PATH_CHARS = 1000
// What can stand before a command.
const FRONT = /^([!{]|command|do|elif|else|env|exec|export|if|nohup|sudo|then|time|until|while)$/
// Of these every word counts as a file that they change. So does the mode in "chmod 755", which matters only after a "cd" outside.
const EACH = /^(chmod|chown|mkdir|rm|rmdir|tee|touch|truncate|unlink)$/
const LAST = /^(cp|ditto|install|ln|mv|rsync)$/
const NO_FILE = /^\/dev\/(null|tty|std\w+|(fd|tcp|udp)\/.*)$/

function filesOf(name, words, isFolder) {
  const isScript = word => /^-\w*e$/.test(word)
  const files = words.filter((word, at) => word !== '' && !/^-./.test(word) && !isScript(words[at - 1]))
  if (EACH.test(name)) return files
  if (LAST.test(name)) {
    // With one word the new file gets the same name in this folder.
    const to = files.length > 1 ? files.pop() : '.'
    // In a folder that is there each file keeps its name. What stands before the last word of rsync can also be a name to leave out.
    const names = name === 'rsync' ? ['*'] : files.map(file => basename(file ?? '').replace(/^\.{0,2}$/, '*'))
    const made = isFolder(to) ? names.map(name => `${to.replace(/\/$/, '')}/${name}`) : [to]
    return name === 'mv' ? [...files, ...made] : made
  }
  const isInPlace = /^(perl|sed)$/.test(name) && words.some(word => /^(-[^-eIMm]*i|--in-place)/.test(word))
  return isInPlace ? files.slice(words.some(isScript) ? 0 : 1) : []
}

export function changedBy(command, cwd) {
  const known = { __proto__: null, HOME: homedir(), TMPDIR: tmpdir(), PWD: cwd }
  const found = new Set()
  const around = []
  const borders = []
  let isTicked = false
  const words = []
  let arrow

  const keep = (name, value) => (known[name] = value?.length < PATH_CHARS ? value : undefined)
  // The text of a word, or nothing when a part of it is not known.
  function read(word) {
    if (word.length > PATH_CHARS) return
    let isKnown = true
    const fill = text => text.replace(/\$(?:(\w+)|\{(\w+)\})|[$`]/g, (_, name, other) => known[name ?? other] ?? ((isKnown = false), ''))
    const text = word.replace(/'([^']*)'|"((?:\\[^]|[^"\\])*)"|\\([^])|[^'"\\]+/g, (part, single, double, letter) => single ?? letter ?? fill(double?.replace(/\\(["\\])/g, '$1') ?? part))
    return isKnown ? text.replace(/^~(?=\/|$)/, () => known.HOME) : undefined
  }
  // With each "..", because the system follows a link that stands before it. A "cd" does not.
  const whole = path => (!path || path.startsWith('/') ? path : known.PWD && `${known.PWD}/${path}`)
  // A name like ".g*" can stand for ".git".
  const note = path => found.add(whole(path)?.replace(/(?<=\/)\.(g(it?)?)?[*?[{][^/]*/g, '.git'))
  const isFolder = path => !!whole(path) && existsSync(whole(path) + '/.')
  const isLink = path => {
    try {
      return lstatSync(whole(path)).isSymbolicLink()
    } catch {
      return false
    }
  }

  function end() {
    arrow = undefined
    const said = words.splice(0)
    const at = said.findIndex(word => {
      const [, name, isMore, value] = VALUE.exec(word) ?? []
      if (name) keep(name, isMore ? undefined : read(value))
      return !name && !FRONT.test(word)
    })
    if (at < 0) return
    const [name, ...rest] = said.slice(at).map(read)
    if (name === 'cd') {
      const to = rest.length ? whole(rest.find(word => !/^-/.test(word))) : known.HOME
      keep('PWD', to && resolve(to))
    } else if (name) {
      const tool = basename(name)
      filesOf(tool, rest, isFolder).forEach(note)
      // These take away or replace a link itself, so the folder that it is in changes, and not where it leads.
      const links = /^(mv|rm|unlink)$/.test(tool) ? rest : tool === 'ln' ? rest.slice(-1) : []
      links.filter(isLink).forEach(path => note(dirname(path) + '/*'))
    }
  }

  const token = new RegExp(TOKEN, 'g')
  for (let next; (next = token.exec(command)); ) {
    const { border, arrow: sign, word, stop } = next.groups
    if (border) borders.push(read(border) ?? border)
    else if (sign) arrow = sign
    else if (word && arrow) {
      if (arrow.includes('>')) note(read(word))
      arrow = undefined
    } else if (word) words.push(word)
    else if (stop) {
      // The word before this sign goes on with what the command between two of them says.
      if (stop === '`' && (isTicked = !isTicked) && words.length && /\S/.test(command[next.index - 1])) words.push(words.pop() + stop)
      end()
      if (stop === '(') around.push(known.PWD)
      if (stop === ')' && around.length) known.PWD = around.pop()
      // What a command reads from the lines below it is no command.
      for (const border of stop === '\n' ? borders.splice(0) : []) {
        const last = new RegExp(`^\\t*${border.replace(/\W/g, '\\$&')}$`, 'gm')
        last.lastIndex = token.lastIndex
        token.lastIndex = last.test(command) ? last.lastIndex : command.length
      }
    }
  }
  end()
  return [...found].filter(file => file && !NO_FILE.test(file))
}

// The question about a command that changes a file which is not the agent's own, or nothing.
export function changeQuestion(agent, command, cwd, isOwn, project, guarded) {
  const files = changedBy(command, cwd)
  const question = files.length ? outsideQuestion(agent, files, command, isOwn, project, cwd, guarded) : undefined
  // "../*/x" and "{a,../b}" stand for names in more than one folder.
  const isMany = question?.folders?.some(folder => /[*?[{]/.test(folder)) || files.some(file => /\{[^]*\.\./.test(file))
  return question && isMany ? { ...question, tool: undefined, folders: undefined } : question
}
