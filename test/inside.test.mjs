import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

import { isInside } from '../lib/inside.mjs'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'hwyl-inside-')))
after(() => rmSync(root, { recursive: true, force: true }))
const project = join(root, 'shop')
const other = join(root, 'other')
for (const folder of [join(project, 'deep'), join(project, 'config'), join(other, 'deep')]) mkdirSync(folder, { recursive: true })
writeFileSync(join(project, 'file'), '')
process.env.HOME = root

const link = (to, name) => symlinkSync(to, join(project, name))
const all = (is, files, ...where) => files.forEach(file => assert.equal(isInside(file, project, ...where), is, JSON.stringify(file)))

test('a file in the folder is inside, however it is named and also when it is not there yet', () => {
  all(true, ['file', './file', 'new', 'new/deeper/file', 'deep/../file', join(project, 'file'), 'file://' + project + '/new', 'FILE://' + project + '/new', '~/shop/new', '..new', 'deep/~'])
  all(true, ['file', '../file'], join(project, 'deep'))
  all(true, ['../shop/file', join(project, 'file')], other)
  all(true, ['file'], 'file://' + project)
  assert.equal(isInside('file', 'file://' + project), true)
})

test('what leads out of the folder is outside', () => {
  all(false, ['../file', '..', 'deep/../../file', root, join(root, 'shop-2', 'file'), '/etc/hosts', '~', '~/file', 'file:///etc/hosts', 'FILE:///etc/hosts', 'file:/etc/hosts'])
  all(false, ['../../file'], join(project, 'deep'))
  all(false, ['file'], other)
})

test('a name that cannot be read is outside', () => {
  all(false, [undefined, null, '', 1, {}, [join(project, 'file')], 'a\0b', 'file://elsewhere.invalid/file', 'file:///%', 'file/below'])
  assert.equal(isInside('file', undefined), false)
})

test('links count by where they lead, also to a file that is not there yet', () => {
  link(other, 'out')
  link(join(other, 'new'), 'out-new')
  link('../other/new', 'out-relative')
  link('out-new', 'out-twice')
  link('round', 'round')
  link('out/deep', 'out-deep')
  all(false, ['out/file', 'out/new/file', 'out-new', 'out-relative', 'out-twice', 'round', 'round/file', 'out-deep/file'])
  link('deep', 'in')
  link('deep/new', 'in-new')
  all(true, ['in/file', 'in-new'])
  // More links than a system follows.
  for (let i = 0; i < 100; i++) link(i ? 'chain-' + (i - 1) : 'file', 'chain-' + i)
  all(true, ['chain-1'])
  all(false, ['chain-99'])
  // The text of the first says "shop/file", but the system goes to "other/file". The second is the other way round.
  symlinkSync(join(project, 'deep'), join(other, 'back'))
  all(false, ['out-deep/../file', join(other, 'back', '..') + '/file', join(other, 'back') + '/../file'])
  // The folder itself can be reached through a link too.
  symlinkSync(project, join(root, 'same'))
  assert.equal(isInside('file', join(root, 'same')), true)
  assert.equal(isInside(join(project, 'new'), join(root, 'same')), true)
  assert.equal(isInside('../file', join(root, 'same')), false)
})

test('what can make git run a program is outside, and so is every other name that a tool guards', () => {
  all(false, ['.git', '.git/hooks/pre-commit', '.GIT/config', 'deep/.Git/config', join(project, '.git', 'config'), 'file://' + project + '/.git/config'])
  all(true, ['.gitignore', '.github/x', 'shop.git/x', '.opencode/x'])
  // A link to it, and it as a link.
  mkdirSync(join(project, 'deep', '.git'))
  link('deep/.git', 'to-git')
  link('config', '.git')
  all(false, ['to-git/config', '.git/config', '.git'])
  assert.equal(isInside('.opencode/x', project, project, /^\.opencode$/), false)
})
