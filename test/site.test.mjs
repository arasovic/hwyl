import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { tools } from '../lib/tools.mjs'
import { agents } from '../site/agents.js'
import { caption, copied, pulled, questions, resized, story, switched, words } from '../site/story.js'

const repo = fileURLToPath(new URL('..', import.meta.url))
const read = (...parts) => readFileSync(join(repo, ...parts), 'utf8')
const all = (text, pattern) => [...text.matchAll(pattern)].map(match => match[1])

const HOME = 'https://hwyl.dev/'
const html = read('site', 'index.html')
const files = readdirSync(join(repo, 'site')).filter(file => /\.(html|css|js)$/.test(file))
// What the browser loads because this file names it. A link for the visitor is not part of it.
const loads = file => [/\ssrc(?:set)?="([^"]+)"/g, /<link\s[^>]*?href="([^"]+)"/g, /url\(["']?([^"')]+)/g, /\b(?:from|import)\s*\(?\s*["']([^"']+)["']/g].flatMap(pattern => all(read('site', file), pattern))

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

test('every tool of Hwyl is on the site, with a name, a mark and a color', () => {
  const ids = agents.map(agent => agent.id), colors = all(read('site', 'theme.css'), /^\.([\w-]+) \{ --c: light-dark\(.+, .+\) \}$/gm)
  const missing = [...new Set([...Object.keys(tools), ...ids])].flatMap(id => {
    const agent = agents.find(agent => agent.id === id)
    const has = {
      'a tool in lib/tools.mjs': tools[id],
      'an entry in site/agents.js': agent,
      'a name in site/agents.js': agent?.name,
      'a mark in site/agents.js': agent?.mark,
      'one color in site/theme.css': colors.filter(color => color === id).length === 1,
    }
    return Object.keys(has).filter(what => !has[what]).map(what => `${id} needs ${what}`)
  })
  assert.deepEqual(missing, [])
})

test('the sentences about the site name its agents', () => {
  const names = agents.map(agent => agent.full ?? agent.name)
  const named = new Intl.ListFormat('en-GB').format([...names.slice(0, 3), ...(names.length > 3 ? ['more'] : [])])
  assert.deepEqual(all(html.replaceAll('&nbsp;', ' '), /<p class="about">(.+?)<\/p>/g), [`A local app for ${named}.`])
  const descriptions = all(html, /<meta (?:name="description"|property="og:description") content="(.+?)">/g)
  assert.equal(descriptions.length, 2)
  for (const description of descriptions) assert.ok(description.includes(named), `"${description}" has to name ${named}`)
})

test('everyone in the story is there and says something, and it shows every sentence of the page', () => {
  const ids = agents.map(agent => agent.id), known = [...ids, ...Object.keys(words.names)]
  // A text can depend on the screen, so it is read for each one.
  const screens = ['left', 'right', 'top', 'bottom'].flatMap(side => [true, false].map(is => ({ width: 1440, height: 900, side, finger: is, whole: is })))
  for (const scheme of ['dark', 'light']) {
    const told = story(scheme), answers = Object.values(questions(scheme)).flat()
    for (const step of [...told, ...answers, ...[...told, ...answers].flatMap(({ yes = [], no = [] }) => [...yes, ...no]), ...pulled(scheme, ids[0], ids[1]), copied(scheme), resized, switched, ...switched.by, caption]) {
      for (const key of ['from', 'to', 'join', 'end']) if (key in step) assert.ok(known.includes(step[key]), `${key} ${step[key]}`)
      if (step.measure) assert.ok(ids.includes(step.measure), `measure ${step.measure}`)
      for (const key of ['alone', 'text', 'ask', 'answered']) if (key in step) for (const screen of screens) {
        const text = typeof step[key] === 'function' ? step[key](screen) : step[key]
        assert.ok(typeof text === 'string' && text.trim() && !text.includes('undefined'), `${key} of ${step.from} is ${text}`)
      }
    }
    const sentences = all(html.match(/<ul class="points">.*?<\/ul>/s)[0], /<li>(.+?)<\/li>/g)
    assert.deepEqual(told.filter(step => 'point' in step).map(step => step.point), [...sentences.keys()])
    // What stays at the edge of the screen is the version for the other setting. When that one comes, it is the one who made it that says so.
    assert.equal(agents.find(agent => agent.id === told.find(step => step.end).end).look, scheme === 'dark' ? 'light' : 'dark')
    assert.equal(agents.find(agent => agent.id === switched.by.find(({ look }) => look === `for-${scheme}`).from).look, scheme)
  }
})

test('links to the repository go to files and headings that exist', () => {
  const links = all(html, /href="https:\/\/github\.com\/arasovic\/hwyl\/blob\/main\/([^"]+)"/g)
  assert.ok(links.length)
  for (const link of links) {
    const [file, heading] = link.split('#')
    assert.ok(existsSync(join(repo, file)), link)
    if (heading) assert.ok(all(read(file), /^#+ (.+)$/gm).some(title => title.toLowerCase().replace(/[^\w\- ]/g, '').replaceAll(' ', '-') === heading), link)
  }
})

test('every file that the site names is in it, with the license of each font', () => {
  const links = files.flatMap(file => all(read('site', file), /<a\s[^>]*?href="(?!https:|mailto:)([^"]+)"/g))
  assert.ok(links.includes('privacy.html'))
  const missing = [...files.flatMap(loads), ...links, ...all(html, /content="(https:\/\/hwyl\.dev\/[^"]*)"/g)].filter(name => !existsSync(join(repo, 'site', new URL(name, HOME).pathname)))
  assert.deepEqual(missing, [])
  const fonts = readdirSync(join(repo, 'site', 'fonts'))
  assert.deepEqual(fonts.filter(font => font.endsWith('.woff2') && !fonts.includes(font.replace('.woff2', '-OFL.txt'))), [])
})

test('the site shows the app with the pictures of the README, and they are not older', () => {
  const shown = read('README.md').match(/<picture>.+?<\/picture>/s)[0], pictures = all(shown, /\/docs\/([^"]+)"/g), tags = all(html, /(<img [^>]+>)/g)
  assert.deepEqual(tags.flatMap(tag => all(tag, / src="(.+?)"/g)).sort(), pictures.toSorted())
  assert.ok(pictures.includes(all(html, /class="real" href="(.+?)"/g)[0]))
  for (const tag of tags) assert.deepEqual(all(tag, / alt="(.+?)"/g), all(shown, / alt="(.+?)"/g))
  for (const name of readdirSync(join(repo, 'site')).filter(file => file.endsWith('.png'))) {
    const picture = readFileSync(join(repo, 'site', name)), tag = tags.find(tag => tag.includes(name))
    assert.ok(picture.equals(readFileSync(join(repo, 'docs', name))), `docs/${name} is newer, copy it to site/`)
    if (tag) assert.deepEqual(all(tag, / (?:width|height)="(\d+)"/g).map(Number), [picture.readUInt32BE(16), picture.readUInt32BE(20)], `the size of ${name} in index.html`)
  }
})

test('a browser can read every script of the site', () => {
  for (const file of files.filter(file => file.endsWith('.js'))) {
    const { status, stderr } = spawnSync(process.execPath, ['--check', join(repo, 'site', file)], { encoding: 'utf8' })
    assert.equal(status, 0, stderr)
  }
})

test('the site runs under a strict content security policy and asks no other site for anything', () => {
  assert.match(read('site', '_headers'), /^ {2}Content-Security-Policy: default-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'$/m)
  for (const file of files) {
    assert.deepEqual(all(read('site', file), /(<script(?![^>]*\ssrc=)|<style\b|(?<![\w-])(?:style|on[a-z]+)=["'].*)/g), [], file)
    assert.deepEqual(loads(file).filter(name => new URL(name, HOME).origin !== new URL(HOME).origin), [], file)
    // A script can also ask for something in ways that are not in `loads`.
    assert.deepEqual(all(read('site', file), /(https?:\/\/[^\s"'`)]+)/g).filter(url => !/^https:\/\/(hwyl\.dev|github\.com\/arasovic\/hwyl)([/#]|$)/.test(url)), [], file)
  }
})
