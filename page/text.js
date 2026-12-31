// Reads the marks agents write in their messages. It gives plain objects and no HTML, so text from an agent is never read
// as a page, and a test needs no browser.
const FENCE = /^\s*(`{3,}|~{3,})[^`]*$/
const HEADING = /^ {0,3}#{1,6}\s+(.+?)\s*#*$/
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/
const QUOTE = /^\s*> ?/
const ITEM = /^\s*([-*+•]|\d{1,3}[.)])\s+(\S.*)$/
const TABLE_LINE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/
const INLINE = /(`[^`\n]+`|\*\*(?=\S).+?(?<=\S)\*\*|(?<![\w*])\*(?=[^\s*])[^*\n]*(?<=[^\s*])\*(?![\w*])|\[[^\]\n]+\]\([^)\s]+\)|https?:\/\/[^\s<>)\]]*[^\s<>)\].,;:!?'"*])/

// A browser cannot draw thousands of quotes in each other. What is deeper than this is plain text.
const LEVELS = 20

const isBlank = line => !line.trim()
const indentOf = line => /^\s*/.exec(line)[0].replaceAll('\t', '    ').length
const outdent = (line, columns) => line.replace(new RegExp('^\\s{0,' + columns + '}'), '')
const isTable = (line, next) => line.includes('|') && !!next?.includes('|') && TABLE_LINE.test(next)
const cells = line => line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map(cell => cell.trim().replaceAll('\\|', '|'))
const isNumber = marker => /\d/.test(marker)
// A sentence that wraps before "12. May" is no list.
const endsText = line => FENCE.test(line) || HEADING.test(line) || QUOTE.test(line) || RULE.test(line) || /^\s*([-*+•]|1[.)])\s+\S/.test(line)

function readList(lines, start, level) {
  const indent = indentOf(lines[start])
  const [, first] = ITEM.exec(lines[start])
  const isNext = line => line !== undefined && ITEM.test(line) && !RULE.test(line) && indentOf(line) === indent && isNumber(ITEM.exec(line)[1]) === isNumber(first)
  const items = []
  let i = start
  while (isNext(lines[i])) {
    const [, , text] = ITEM.exec(lines[i])
    const column = lines[i].length - text.length
    const own = [text]
    for (i++; i < lines.length; i++) {
      const next = lines.slice(i).find(line => !isBlank(line))
      if (next === undefined || indentOf(next) <= indent) break
      own.push(outdent(lines[i], column))
    }
    items.push(readBlocks(own, level + 1))
    const next = lines.findIndex((line, at) => at >= i && !isBlank(line))
    if (isNext(lines[next])) i = next
  }
  return [{ type: 'list', isNumbered: isNumber(first), start: parseInt(first) || 1, items }, i]
}

function readBlock(lines, i, level) {
  const line = lines[i]
  const fence = FENCE.exec(line)?.[1]
  if (fence) {
    const length = lines.slice(i + 1).findIndex(other => other.trim().startsWith(fence) && !other.trim().replaceAll(fence[0], ''))
    const end = length < 0 ? lines.length : i + 1 + length
    return [{ type: 'code', text: lines.slice(i + 1, end).map(other => outdent(other, indentOf(line))).join('\n') }, end + 1]
  }
  if (HEADING.test(line)) return [{ type: 'heading', text: HEADING.exec(line)[1] }, i + 1]
  if (RULE.test(line)) return [{ type: 'rule' }, i + 1]
  if (ITEM.test(line)) return readList(lines, i, level)
  const until = isEnd => {
    const length = lines.slice(i + 1).findIndex(isEnd)
    return length < 0 ? lines.length : i + 1 + length
  }
  if (QUOTE.test(line)) {
    const end = until(other => !QUOTE.test(other))
    return [{ type: 'quote', blocks: readBlocks(lines.slice(i, end).map(other => other.replace(QUOTE, '')), level + 1) }, end]
  }
  if (isTable(line, lines[i + 1])) {
    const end = until(other => !other.includes('|'))
    return [{ type: 'table', head: cells(line), rows: lines.slice(i + 2, end).map(cells) }, end]
  }
  const end = until(other => isBlank(other) || endsText(other))
  return [{ type: 'text', text: lines.slice(i, end).join('\n').trim() }, end]
}

function readBlocks(lines, level = 0) {
  if (level > LEVELS) return [{ type: 'text', text: lines.join('\n').trim() }]
  const blocks = []
  for (let i = 0; i < lines.length; ) {
    if (isBlank(lines[i])) {
      i++
      continue
    }
    const [block, next] = readBlock(lines, i, level)
    blocks.push(block)
    i = next
  }
  return blocks
}

export const blocks = text => readBlocks(text.replaceAll('\r', '').split('\n'))

// Strings, and objects for what stands out.
export function inline(text) {
  return text.split(INLINE).flatMap((part, i) => {
    if (i % 2 === 0) return part ? [part] : []
    if (part[0] === '`') return [{ type: 'code', text: part.slice(1, -1) }]
    if (part.startsWith('**')) return [{ type: 'strong', parts: inline(part.slice(2, -2)) }]
    if (part[0] === '*') return [{ type: 'em', parts: inline(part.slice(1, -1)) }]
    const [, label, target] = /^\[(.+)\]\((.+)\)$/.exec(part) ?? [, part, part]
    if (/^https?:/.test(target)) return [{ type: 'link', target, text: label.replaceAll('`', '') }]
    return [{ type: 'code', text: label.replaceAll('`', ''), title: target }]
  })
}

const prefix = (text, first, others = first) => text.split('\n').map((line, i) => ((i ? others : first) + line).trimEnd()).join('\n')
const fence = text => '```\n' + text + '\n```'
const row = cells => '| ' + cells.map(cell => cell.trim().replaceAll('|', '\\|')).join(' | ') + ' |\n'
const isHead = ({ childNodes: [cell] }) => cell?.nodeName === 'TH'
// How a part of the page reads as text again. Bold text and headings lose their marks, which are only noise in the box.
const WRITTEN = {
  P: text => text + '\n\n',
  H4: text => text + '\n\n',
  CODE: text => '`' + text + '`',
  PRE: text => fence(text) + '\n\n',
  BLOCKQUOTE: text => prefix(text.trim(), '> ') + '\n\n',
  // A list right below the text of its item needs no empty line between them.
  LI: (text, { value }) => prefix(text.trim().replace(/\n\n(?=(-|\d+\.) )/g, '\n'), value ? value + '. ' : '- ', '   ') + '\n',
  UL: text => text + '\n',
  OL: text => text + '\n',
  TR: (text, node, cells) => row(cells) + (isHead(node) ? row(cells.map(() => '---')) : ''),
  TABLE: text => text + '\n',
}

function written(node) {
  if (node.data !== undefined) return node.data
  const parts = [...node.childNodes].map(written)
  const text = parts.join('')
  return WRITTEN[node.nodeName]?.(text, node, parts) ?? text
}

// What the user selected on the page, as text. The node is a copy of that part.
export function excerpt(node, isCode) {
  const text = written(node).replace(/^(\s*\n)+/, '').trimEnd()
  return isCode ? fence(text) : text.trimStart()
}

// An excerpt as a quote in a message, with the name of who wrote it, and in one line for a card.
export const quote = (name, said) => prefix(name + (/^(```|[|>] |- |\d+\. )/.test(said) ? ':\n\n' : ': ') + said, '> ')
export const glance = said => said.replace(/^(\s*```|\|( --- \|)+)$/gm, '').replace(/\s+/g, ' ').trim()

// What a message says apart from its quotes.
export const unquoted = text => text.replace(/^\s*>.*$/gm, '').replace(/\n{3,}/g, '\n\n').trim()

// About how many rows a text takes on the page.
const ROW_CHARS = 90
export const rows = text => text.split('\n').reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / ROW_CHARS)), 0)
