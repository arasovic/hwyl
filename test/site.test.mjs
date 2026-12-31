import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { tools } from '../lib/tools.mjs'
import { agents } from '../site/agents.js'
import { copied, questions } from '../site/story.js'

const repo = fileURLToPath(new URL('..', import.meta.url))
const read = (...parts) => readFileSync(join(repo, ...parts), 'utf8')
const all = (text, pattern) => [...text.matchAll(pattern)].map(match => match[1])
const html = read('site', 'index.html')

test('the site gives the commands of the README and the Node version of the package', () => {
  const commands = read('README.md').match(/## Quick start\s+```sh\n(.+?)\n```/s)[1].split('\n')
  assert.deepEqual(all(html, /<div class="install">.*?<code translate="no">(.+?)<\/code>/g), [commands[0]])
  for (const scheme of ['dark', 'light']) {
    const start = questions(scheme)['How do I start?'].map(step => step.text).join(' ')
    assert.deepEqual(all(start, /<code translate="no">(.+?)<\/code>/g), commands)
    assert.deepEqual(all(copied(scheme).text, /<code translate="no">(.+?)<\/code>/g), commands.slice(1))
    assert.deepEqual(all(start, /Node ([\d.]+)/g), [JSON.parse(read('package.json')).engines.node.replace('>=', '')])
  }
})

// docs/add-a-tool.md promises that this says what is missing.
test('every tool of Hwyl is on the site, with a name, a mark and a color', () => {
  const colors = all(read('site', 'theme.css'), /^\.([\w-]+) \{ --c: light-dark\(.+, .+\) \}$/gm)
  const missing = [...new Set([...Object.keys(tools), ...agents.map(({ id }) => id)])].flatMap(id => {
    const agent = agents.find(agent => agent.id === id)
    const has = { 'a tool in lib/tools.mjs': tools[id], 'a name in site/agents.js': agent?.name, 'a mark in site/agents.js': agent?.mark, 'one color in site/theme.css': colors.filter(color => color === id).length === 1 }
    return Object.keys(has).filter(what => !has[what]).map(what => `${id} needs ${what}`)
  })
  assert.deepEqual(missing, [])
})

test('the site runs only what is in it, and has all that it names', () => {
  assert.match(read('site', '_headers'), /^ {2}Content-Security-Policy: default-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'$/m)
  for (const file of readdirSync(join(repo, 'site')).filter(file => /\.(html|css|js)$/.test(file))) {
    const text = read('site', file)
    // The header blocks these, so they would only be broken.
    assert.deepEqual(all(text, /(<script(?![^>]*\ssrc=)|<style\b|(?<![\w-])(?:style|on[a-z]+)=["'].*)/g), [], file)
    assert.deepEqual(all(text, /(https?:\/\/[^\s"'`)]+)/g).filter(url => !/^https:\/\/(hwyl\.dev|github\.com\/arasovic\/hwyl)([/#]|$)/.test(url)), [], file)
    const named = [/\s(?:src(?:set)?|href)="(?!mailto:)([^"]+)"/g, /content="(https:[^"]+)"/g, /url\(["']?([^"')]+)/g, /\b(?:from|import)\s*\(?\s*["']([^"']+)["']/g].flatMap(pattern => all(text, pattern))
    for (const name of named) {
      const { origin, pathname } = new URL(name, 'https://hwyl.dev/')
      const place = origin === 'https://hwyl.dev' ? 'site' + pathname : /\/blob\/main\/(.+)/.exec(pathname)?.[1] ?? ''
      assert.ok(existsSync(join(repo, place)), `${file} names ${name}`)
    }
  }
})
