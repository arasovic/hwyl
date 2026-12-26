// Shell commands that only read. A side chat may run these and no others, so whatever is not surely one of them does not count.
const PLAIN = 'basename cat cd cut diff dirname du echo egrep fgrep grep head jq ls nl pwd realpath stat tr true wc which'.split(' ')
// The options with which these write, run something else, or never end.
const NEVER = {
  find: /^-(exec|ok|delete|fprint|fls)/,
  rg: /^--(pre|hostname)/,
  sort: /^-\w*[oT]|^--[oct]/,
  tail: /^-\w*[fF]|^--f/,
  tree: /^-\w*[oR]|^--o/,
}
const GIT_READS = 'blame cat-file describe diff grep log ls-files ls-tree merge-base rev-list rev-parse shortlog show status'.split(' ')
const GIT_LISTS = /^(branch( (-a|-r|-v+|--all|--list|--show-current))*|remote( -v)?|(worktree|stash) list|tag)$/
const QUIET = /(^|\s)((\d?|&)>{1,2}[ \t]*\/dev\/null|\d>&\d)(?=[\s;|]|$)/g

// The words of each command in a line, or nothing when the line holds more than words, pipes and quotes.
function commandsOf(line) {
  const text = line.replace(QUIET, '$1')
  const commands = [[]]
  let word
  const endWord = () => {
    if (word !== undefined) commands.at(-1).push(word)
    word = undefined
  }
  for (let i = 0; i < text.length; i++) {
    const letter = text[i]
    const next = text[i + 1] ?? ''
    if (letter === "'") {
      const end = text.indexOf("'", i + 1)
      if (end < 0) return
      word = (word ?? '') + text.slice(i + 1, end)
      i = end
    } else if (letter === '"') {
      const [quoted, inner] = /^"((?:[^"\\]|\\[^])*)"/.exec(text.slice(i)) ?? []
      if (quoted === undefined || /`|\$[({[]/.test(inner)) return
      word = (word ?? '') + inner.replace(/\\([^])/g, '$1')
      i += quoted.length - 1
    } else if (letter === '\\') {
      if (next !== '\n') word = (word ?? '') + next
      i++
    } else if (letter === ' ' || letter === '\t') endWord()
    else if (';|\n'.includes(letter) || (letter === '&' && next === '&')) {
      endWord()
      commands.push([])
      if (letter === '&') i++
    } else if ('&<>()`'.includes(letter) || (letter === '$' && /["'({[]/.test(next)) || (word === undefined && '#{'.includes(letter))) return
    else word = (word ?? '') + letter
  }
  endWord()
  return commands.filter(words => words.length)
}

function isGitReading(words) {
  if (words[0] === '--no-pager') return isGitReading(words.slice(1))
  if (words[0] === '-C') return isGitReading(words.slice(2))
  const [name, ...options] = words
  if (GIT_LISTS.test(words.join(' '))) return true
  return GIT_READS.includes(name) && !options.some(option => /^--(ou|op|ext)/.test(option) || (name === 'grep' && /^-\w*O/.test(option)))
}

function isReadingOne([name, ...options]) {
  if (name === 'git') return isGitReading(options)
  if (name === 'sed') return options[0] === '-n' && /^[\d,$]+p$/.test(options[1]) && !options.slice(2).some(option => option.startsWith('-'))
  if (NEVER[name]) return !options.some(option => NEVER[name].test(option))
  return PLAIN.includes(name)
}

export function isReading(line) {
  const commands = commandsOf(String(line ?? ''))
  return !!commands?.length && commands.every(isReadingOne)
}

export const ONLY_READ = 'This is a side chat, so you can only read. Read files, or run plain commands such as rg, grep, find, ls, cat, sed -n, git log or git diff, without writing to a file.'
