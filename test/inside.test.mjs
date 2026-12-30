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
  assert.equal(isInside('file', join(root, 'not-yet')), true)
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
  // The folder that a guarded name leads to, by its own name.
  all(false, ['config/x', 'config'])
  all(true, ['configs/x', 'deep/x'])
  rmSync(join(project, '.git'))
  all(true, ['config/x'])
  // A repository can have any name, for example where several working copies share it.
  for (const name of ['objects', 'refs']) mkdirSync(join(project, 'store', name), { recursive: true })
  all(true, ['store/config'])
  writeFileSync(join(project, 'store', 'HEAD'), 'ref: refs/heads/main\n')
  all(false, ['store/config', 'store/hooks/post-commit', 'store'])
  all(true, ['stores/config', 'file'])
  // The disks of macOS, or of Windows, take these for .grok and .cursor.
  for (const name of ['.gro\u212a', '.cur\u017for', '.g\u200crok', '\ufeff.cursor', '\uf029grok', '.cursor\uf02a', '.grok.', '.cursor ', 'GROK~1']) assert.equal(isInside(name + '/x', project, project, /^\.(grok|cursor)$/i), false, name)
})

test('the settings of a tool are outside too where a link brings them from', () => {
  const tool = /^\.tool$/i
  const is = (inside, files, cwd = project) => files.forEach(file => assert.equal(isInside(file, project, cwd, tool), inside, file))
  const make = (...folders) => folders.forEach(folder => mkdirSync(join(project, folder), { recursive: true }))
  make('.tool/plugins/one/hooks', 'from', 'more', 'app/deep', 'app/.tool')
  link('../../../../from/one', '.tool/plugins/one/hooks/run')
  is(false, ['from/one', 'from/one/below'])
  is(true, ['from/other', 'more/file'])
  // The system goes to "app/from/one" here, and a tool that reads ".." from the text to "from/one".
  link('app/deep', 'far')
  is(false, ['far/../from/one'])
  // Such a link can lead to a folder with more links, also back again.
  link('../more', '.tool/more')
  link('../from', 'more/from')
  link('../.tool', 'from/tool')
  is(false, ['more/file', 'from/other'])
  is(true, ['file', 'app/file', 'deep/file'])
  // Settings count in every folder above the file, and in those above the session, which can be there through a link.
  link('../scripts/one', 'app/.tool/one')
  link('../../config', 'app/.tool/config')
  is(false, ['app/scripts/one'])
  is(true, ['app/scripts/two', 'config/x'])
  for (const cwd of [join(project, 'app'), join(project, 'app', 'deep'), join(root, 'same', 'app')]) is(false, [join(project, 'config', 'x')], cwd)
  link('../config', 'deep/.tool')
  is(false, ['deep/.tool/x'])
})

test('a link in the settings of a tool is no reason to ask about everything', () => {
  const is = (inside, files) => files.forEach(file => assert.equal(isInside(file, project, project, /^\.tool$/i), inside, file))
  const again = () => rmSync(join(project, '.tool'), { recursive: true, force: true })
  again()
  mkdirSync(join(project, '.tool', 'node_modules'), { recursive: true })
  // In a circle, through a file, to the whole project or above it, and to the code of a package.
  for (const [to, name] of [['round', 'round'], ['../file/below', 'below'], ['..', 'all'], ['../..', 'above'], ['../../deep', 'node_modules/deep']]) link(to, '.tool/' + name)
  is(true, ['file', 'deep/file', 'new'])
  again()
  link('deep', 'node_modules')
  mkdirSync(join(project, '.tool'))
  link('../node_modules', '.tool/node_modules')
  is(true, ['deep/file'])
  // The user is still asked when nobody can tell where a link leads.
  link('x'.repeat(300), '.tool/long')
  is(false, ['file'])
  // The whole project can be the settings.
  again()
  link('.', '.tool')
  is(false, ['file'])
  // What a link names can still be missing. The disks of macOS take it with other letters too.
  again()
  link('Caf\u00e9-STRASSE', '.tool')
  is(false, ['Caf\u00e9-STRASSE/x', 'caf\u00e9-strasse/x', 'cafe\u0301-strasse/x', 'caf\u00e9-stra\u00dfe'])
  is(true, ['caf\u00e9-strasse-2/x', 'deep/file'])
})
