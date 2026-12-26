import assert from 'node:assert/strict'
import { test } from 'node:test'

import { blocks, excerpt, glance, inline, quote, rows, unquoted } from '../page/text.js'

const text = text => ({ type: 'text', text })
// Stands for a part of the page.
const node = (nodeName, ...children) => ({ nodeName, childNodes: children.map(child => (typeof child === 'string' ? { data: child } : child)) })

test('a list keeps its numbers, its nested lists and the code in it', () => {
  const [list, code, rest] = blocks('2. One\n   more\n\n3. Two\n   - a\n   - b\n\n     ```js\n     x()\n       y()\n     ```\n\n```\n1. no list\n```\n4. Three')
  assert.deepEqual([list.isNumbered, list.start, list.items.length], [true, 2, 2])
  assert.deepEqual(list.items[0], [text('One\nmore')])
  assert.deepEqual(list.items[1], [text('Two'), { type: 'list', isNumbered: false, start: 1, items: [[text('a')], [text('b'), { type: 'code', text: 'x()\n  y()' }]] }])
  assert.deepEqual(code, { type: 'code', text: '1. no list' })
  assert.deepEqual([rest.start, rest.items], [4, [[text('Three')]]])
})

test('headings, quotes, rules and tables stand apart from the text around them', () => {
  assert.deepEqual(blocks('Intro\n## Plan ##\nline one\nline two\n\n---\n> said\n> twice\n| a | b |\n|---|:-:|\n| 1 | x \\| y |\nend'), [
    text('Intro'),
    { type: 'heading', text: 'Plan' },
    text('line one\nline two'),
    { type: 'rule' },
    { type: 'quote', blocks: [text('said\ntwice')] },
    { type: 'table', head: ['a', 'b'], rows: [['1', 'x | y']] },
    text('end'),
  ])
})

test('text that only looks like a mark stays text', () => {
  for (const plain of ['We meet on\n12. May', 'a | b', '#41 is fixed', '-5 degrees', '1.5 times']) assert.deepEqual(blocks(plain), [text(plain)])
  for (const plain of ['2 * 3 * 4', 'snake_case_name', '<b>no</b>', 'a ** b ** c']) assert.deepEqual(inline(plain), [plain])
  assert.deepEqual(blocks('```\nnever closed'), [{ type: 'code', text: 'never closed' }])
  assert.deepEqual(blocks(' \n\n'), [])
})

test('marks inside a line', () => {
  assert.deepEqual(inline('**Use `a*b*c`** and *this*, see https://x.dev/a_b.'), [
    { type: 'strong', parts: ['Use ', { type: 'code', text: 'a*b*c' }] },
    ' and ',
    { type: 'em', parts: ['this'] },
    ', see ',
    { type: 'link', target: 'https://x.dev/a_b', text: 'https://x.dev/a_b' },
    '.',
  ])
  assert.deepEqual(inline('[docs](https://x.dev) [`room.mjs`](lib/room.mjs) [run](javascript:alert(1))'), [
    { type: 'link', target: 'https://x.dev', text: 'docs' },
    ' ',
    { type: 'code', text: 'room.mjs', title: 'lib/room.mjs' },
    ' ',
    { type: 'code', text: 'run', title: 'javascript:alert(1' },
    ')',
  ])
})

test('a long line counts as the rows it takes', () => assert.equal(rows('a\n\n' + 'x'.repeat(200)), 5))

test('a quote says who wrote it, and stands apart from what is said about it', () => {
  const said = quote('Codex', excerpt(node('DIV', node('P', 'One ', node('STRONG', 'more')), node('P', 'ask @pi '))))
  assert.equal(said, '> Codex: One more\n>\n> ask @pi')
  assert.equal(unquoted(`${said}\n\nWhy, @claude?\n\n${said}\n\nAnd this?`), 'Why, @claude?\n\nAnd this?')
  assert.equal(quote('Pi', excerpt({ data: '\n  # no heading\n\n\n  x()\n' }, true)), '> Pi:\n>\n> ```\n>   # no heading\n>\n>\n>   x()\n> ```')
})

test('a quote keeps lists, code and tables', () => {
  const inner = node('UL', node('LI', node('P', 'a')), node('LI', node('P', 'b'), node('PRE', 'x()\n  y()')))
  const list = node('OL', { ...node('LI', node('P', 'Two')), value: 2 }, { ...node('LI', node('P', 'Run ', node('CODE', 'npm test')), inner), value: 3 })
  const table = node('TABLE', node('TR', node('TH', 'k'), node('TH', 'v')), node('TR', node('TD', '1'), node('TD', 'x | y')))
  const [{ blocks: [name, ...rest] }] = blocks(quote('Pi', excerpt(node('DIV', list, table, node('BLOCKQUOTE', node('P', 'said'))))))
  assert.deepEqual(name, text('Pi:'))
  assert.deepEqual(rest, [
    { type: 'list', isNumbered: true, start: 2, items: [[text('Two')], [text('Run `npm test`'), { type: 'list', isNumbered: false, start: 1, items: [[text('a')], [text('b'), { type: 'code', text: 'x()\n  y()' }]] }]] },
    { type: 'table', head: ['k', 'v'], rows: [['1', 'x | y']] },
    { type: 'quote', blocks: [text('said')] },
  ])
})

test('a card shows a quote in one line, without the marks of code and tables', () => {
  assert.equal(glance('Run this:\n\n~~~\nx()\n  y()\n~~~\n\n- a\n- b'.replaceAll('~', '\x60')), 'Run this: x() y() - a - b')
  assert.equal(glance('| k | v |\n| --- | --- |\n| 1 | 2 |'), '| k | v | | 1 | 2 |')
})
