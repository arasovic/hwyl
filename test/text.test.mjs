import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'

import { blocks, excerpt, inline, quote, unquoted } from '../page/text.js'

test('what an agent writes becomes text and links to the web, and nothing of it runs in the page', () => {
  assert.deepEqual(inline('<img src=x onerror=alert(1)> [docs](https://x.invalid) https://x.invalid/a_b.'), [
    '<img src=x onerror=alert(1)> ',
    { type: 'link', target: 'https://x.invalid', text: 'docs' },
    ' ',
    { type: 'link', target: 'https://x.invalid/a_b', text: 'https://x.invalid/a_b' },
    '.',
  ])
  for (const target of ['javascript:alert`1`', 'JavaScript:alert`1`', 'data:text/html,x', 'file:///etc/passwd', '//x.invalid', 'javascript:"https://x.invalid"']) assert.deepEqual(inline(`[docs](${target})`), [{ type: 'code', text: 'docs', title: target }])
  // The page makes its elements one by one, and none of its files hands a text to the browser to read it as a page.
  const page = new URL('../page/', import.meta.url)
  for (const name of readdirSync(page).filter(name => name.endsWith('.js'))) assert.doesNotMatch(readFileSync(new URL(name, page), 'utf8'), /(inner|outer)HTML|insertAdjacentHTML|createContextualFragment|document\.write|srcdoc|DOMParser|setHTML/, name)
})

test('no word of an answer gets lost in the page, whatever marks are around it', () => {
  const LINES = ['', '', '# ', '- ', '  - ', '   * ', '1. ', '12) ', '     ', '\t', '> ', '> - ', '> > ', '| ', '```', '~~~', '---', '|---|:-:|']
  const AROUND = ['_', '_', '**_**', '*_*', '`_`', '[_](https://x.invalid)', '[`_`](lib/x.mjs)', '**a `_`* b**', '<b>_</b>', '_ |', '| _', '\\|_', '**_', '*_ ', '[_', '`_', '_#']
  // It gives the same numbers each time.
  let seed = 1
  const any = list => list[(seed = (seed * 48271) % 2147483647) % list.length]
  const wordsOf = text => text.match(/w\d+/g) ?? []
  // The page reads the marks inside a line everywhere but in code.
  const shown = part => (typeof part === 'string' ? wordsOf(JSON.stringify(inline(part))) : part.type === 'code' ? wordsOf(part.text) : Object.values(part).flatMap(value => shown(value)))
  for (let times = 0; times < 3000; times++) {
    let count = 0
    const text = Array.from({ length: 12 }, () => {
      const line = any(LINES)
      return /^(```|~~~|---|\|---)/.test(line) ? line : line + any([[], [1], [1, 2, 3]]).map(() => any(AROUND).replace('_', 'w' + count++)).join(' ')
    }).join('\n')
    assert.deepEqual(blocks(text).flatMap(shown), wordsOf(text), text)
  }
  // The user may copy code, so its marks stay.
  assert.deepEqual(inline('Run `rm **/a*b*.log`.'), ['Run ', { type: 'code', text: 'rm **/a*b*.log' }, '.'])
  // And the page does not hang on a long one.
  for (const part of ['**a ', '*a ', '[a ', '[', '`a ', '- a\n', '1. a\n\n', '| a ', '```\n', '> a\n', '>']) {
    const start = performance.now()
    const text = part.repeat(5000 / part.length)
    inline(text)
    blocks(text)
    assert.ok(performance.now() - start < 1000, part)
  }
})

test('an agent gets a quote as it was said, with who said it and apart from what the user says', () => {
  // Stands for a part of the page.
  const node = (nodeName, ...children) => ({ nodeName, childNodes: children.map(child => (typeof child === 'string' ? { data: child } : child)) })
  const inner = node('UL', node('LI', node('P', 'a')), node('LI', node('P', 'b'), node('PRE', 'x()\n  y()')))
  const list = node('OL', { ...node('LI', node('P', 'One ', node('STRONG', 'more'))), value: 2 }, { ...node('LI', node('P', 'Run ', node('CODE', 'npm test')), inner), value: 3 })
  const table = node('TABLE', node('TR', node('TH', 'k'), node('TH', 'v')), node('TR', node('TD', '1'), node('TD', 'x | y')))
  const said = quote('Pi', excerpt(node('DIV', list, table, node('BLOCKQUOTE', node('P', 'ask @codex')))))
  const text = text => ({ type: 'text', text })
  assert.deepEqual(blocks(said), [{ type: 'quote', blocks: [
    text('Pi:'),
    { type: 'list', isNumbered: true, start: 2, items: [[text('One more')], [text('Run `npm test`'), { type: 'list', isNumbered: false, start: 1, items: [[text('a')], [text('b'), { type: 'code', text: 'x()\n  y()' }]] }]] },
    { type: 'table', head: ['k', 'v'], rows: [['1', 'x | y']] },
    { type: 'quote', blocks: [text('ask @codex')] },
  ] }])
  const code = quote('Pi', excerpt({ data: '\n  # no heading\n\n\n  x()\n' }, true))
  assert.equal(code, '> Pi:\n>\n> ```\n>   # no heading\n>\n>\n>   x()\n> ```')
  // A message goes to those that the user names, not to one whose name is in a quote.
  assert.equal(unquoted(`${said}\n\nWhy, @claude?\n\n${code}\n\nAnd this?`), 'Why, @claude?\n\nAnd this?')
})
