// Shell commands that only read. A side chat may run these and no others, so whatever is not surely one of them does not count.
const PLAIN = 'basename cd cut dirname du echo head jq ls nl pwd realpath stat tr true wc which'.split(' ')
// The shells of Claude Code and Grok know the user's aliases and have functions of their own. There grep can be ugrep or rg, cat can
// be bat, diff can be delta, and find can be bfs. So what those would run or write counts too. What follows -e, -g, -t or -T is a
// value: "-tzig" is a type of file, not "-z".
const GREPS = /^-[^-egtT]*z|^-[^-egt]*-(-|config|filter|hostname|pag|pre(?!t)|save|search-z|view|z)/
// The options with which these write, run something else, or never end. ugrep, the sort of macOS, and git below, take "-s-output"
// for "-s --output". bat has the command cache, delta has git and rg, and "\0" stands for the UNKNOWN below.
const NEVER = {
  cat: /^(--|cache$|ca?c?h?e?\0)/,
  diff: /^(-\w*@|git$|rg$|gi?t?\0|rg?\0|--(config|diff-|pag))/,
  egrep: GREPS,
  fgrep: GREPS,
  find: /^-(exec|ok|delete|rm|fprint|fls)/,
  grep: GREPS,
  rg: GREPS,
  sort: /^-\w*([oT]|-[oct])/,
  tail: /^[-+]\w*[fF]|^--f/,
  tree: /^-\w*[oR]|^--o/,
}
const GIT_READS = 'blame cat-file describe diff grep log ls-files ls-tree merge-base rev-list rev-parse shortlog show status'.split(' ')
const GIT_LISTS = /^(branch( (-a|-r|-v+|--all|--list|--show-current))*|remote( -v)?|(worktree|stash) list|tag)$/
// Output that is thrown away, or that goes where the other output goes. After "&>" the command must end, because some shells end it
// at the "&".
const QUIET = /^((\d?>{1,2}[ \t]*\/dev\/null|\d>&\d)(?=[ \t\n;|]|$)|&>[ \t]*\/dev\/null(?=[ \t]*([\n;|]|&&|$)))/

// Stands for what the shell puts in the place of a variable, a wildcard or a list in braces.
const UNKNOWN = '\0'
// What makes a dollar sign a variable. Its name can have any letter. HOME is not one here, because it is always a path.
const VARIABLE = /^(?!HOME(?![\w\x80-\uffff{]))[\w\x80-\uffff*#?$!-]/
// What makes it a command, a sum, a list or a sign of zsh, which can be many words also in quotes. In "$X[...]" and "$X:F..." zsh
// even runs a command that it finds in a text.
const DEEPER = /^([({@=~^+]|[\w\x80-\uffff*@#?$!-]*(\[|:[A-Za-z&]))/

// The words of each command in a line, or nothing when the line holds more than words, pipes and quotes.
function commandsOf(text) {
  const commands = [[]]
  let word
  let isQuoted = false
  const add = part => (word = (word ?? '') + part)
  const endWord = () => {
    if (word !== undefined) commands.at(-1).push(word)
    word = undefined
  }
  for (let i = 0; i < text.length; i++) {
    const letter = text[i]
    const next = text[i + 1] ?? ''
    const quiet = word === undefined && QUIET.exec(text.slice(i))
    if (quiet) i += quiet[0].length - 1
    else if (letter === '\\') {
      // Where a word goes on in the next line, "$X" gets a longer name, and behind "}" zsh begins a new command.
      if (next === '\n' && word !== undefined) return
      if (next !== '\n') add(next)
      i++
    } else if (letter === '"') {
      isQuoted = !isQuoted
      add('')
    } else if (letter === '`' || (letter === '$' && (DEEPER.test(text.slice(i + 1)) || (!isQuoted && /["']/.test(next))))) return
    else if (letter === '$' && VARIABLE.test(text.slice(i + 1))) {
      // Outside quotes its value can be more than one word. In the name of a command it makes another name.
      if (!isQuoted && commands.at(-1).length) endWord()
      add(UNKNOWN)
    } else if (isQuoted) add(letter)
    else if (letter === "'") {
      const end = text.indexOf("'", i + 1)
      if (end < 0) return
      add(text.slice(i + 1, end))
      i = end
    } else if (letter === ' ' || letter === '\t') endWord()
    else if (';|\n'.includes(letter) || (letter === '&' && next === '&')) {
      endWord()
      commands.push([])
      if (letter === '&') i++
    } else if ('&<>()#'.includes(letter) || (word === undefined && letter === '{')) return
    else add('*?[{^'.includes(letter) ? UNKNOWN : letter)
  }
  if (isQuoted) return
  endWord()
  return commands.filter(words => words.length)
}

function isGitReading(words) {
  if (words[0] === '--no-pager') return isGitReading(words.slice(1))
  // A folder that the shell fills in can be more than one word, and the second one is the command.
  if (words[0] === '-C') return !words[1]?.includes(UNKNOWN) && isGitReading(words.slice(2))
  const [name, ...options] = words
  if (GIT_LISTS.test(words.join(' '))) return true
  return GIT_READS.includes(name) && !options.some(option => /^-[a-z]*-(ou|op|ext(-|$))/.test(option) || (name === 'grep' && /^-\w*O/.test(option)))
}

function isReadingOne([name, ...options]) {
  if (PLAIN.includes(name)) return true
  // A word that begins with the unknown can be any option, also through the name of a file. After "--name=" it is only a value.
  if (options.some(option => /^(\0|-(?!-[\w-]+=)[^]*\0)/.test(option))) return false
  if (name === 'git') return isGitReading(options)
  if (name === 'sed') return options[0] === '-n' && /^[\d,$]+p$/.test(options[1]) && !options.slice(2).some(option => option.startsWith('-'))
  return !!NEVER[name] && !options.some(option => NEVER[name].test(option))
}

export function isReading(line) {
  const commands = typeof line === 'string' && commandsOf(line)
  return !!commands?.length && commands.every(isReadingOne)
}

export const ONLY_READ = 'This is a side chat, so you can only read. Read files, or run plain commands such as rg, grep, find, ls, cat, sed -n, git log or git diff, without writing to a file. Write ./* instead of *.'
