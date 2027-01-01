import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, beforeEach, test } from 'node:test'

import { isFree, isInside, placeOf } from '../lib/inside.mjs'

// An edit in the project runs without a question. So what cannot be told, and what can make a tool run a program, is outside.
const root = realpathSync(mkdtempSync(join(tmpdir(), 'hwyl-inside-')))
after(() => rmSync(root, { recursive: true, force: true }))
process.env.HOME = root
const project = join(root, 'shop')
const other = join(root, 'other')
const TOOL = /^\.tool$/i

const folders = (...names) => names.forEach(name => mkdirSync(join(project, name), { recursive: true }))
const link = (name, to) => symlinkSync(to, join(project, name))
const all = (is, files, cwd, guarded) => files.forEach(file => assert.equal(isInside(file, project, cwd, guarded), is, JSON.stringify(file)))
beforeEach(() => {
  for (const folder of [project, other]) rmSync(folder, { recursive: true, force: true })
  folders('deep', 'config', '../other/deep')
  writeFileSync(join(project, 'file'), '')
})

test('an edit is inside only when it ends up in the project, however its path is written', () => {
  all(true, ['file', 'new/deeper/file', 'deep/../file', '..new', 'deep/~', join(project, 'file'), 'file://' + project + '/new', 'FILE://' + project + '/new', '~/shop/new'])
  all(false, ['..', 'deep/../../file', root, join(root, 'shop-2', 'file'), '/etc/hosts', '~', '~/file', 'FILE:///etc/hosts', 'file:/etc/hosts'])
  // The address ends at the "?", but some tools take it for a name that goes on.
  all(false, ['file:' + project + '/new?' + '/..'.repeat(40) + '/new'])
  all(true, ['../file'], join(project, 'deep'))
  all(false, ['../../file'], join(project, 'deep'))
  all(true, ['../shop/file', join(project, 'file')], other)
  all(false, ['file'], other)
  all(true, ['file'], 'file://' + project)
  assert.equal(isInside('file', join(root, 'not-yet')), true)
  // Nobody can tell where these are.
  all(false, [undefined, '', 1, [join(project, 'file')], 'a\0b', 'file://elsewhere.invalid/file', 'file:///%', 'file/below'])
  assert.equal(isInside('file', undefined), false)

  // Links count by where they lead, also to a file that is not there yet.
  link('in', 'deep')
  link('in-new', 'deep/new')
  link('out', other)
  link('out-deep', 'out/deep')
  link('out-new', '../other/new')
  link('out-twice', 'out-new')
  link('round', 'round')
  // More links than a system follows.
  for (let i = 0; i < 100; i++) link('chain-' + i, i ? 'chain-' + (i - 1) : 'file')
  all(true, ['in/file', 'in-new', 'chain-1'])
  all(false, ['out/new/file', 'out-new', 'out-twice', 'round/file', 'chain-99'])
  // The text of the first says "shop/file", but the system goes to "other/file". The second is the other way round.
  symlinkSync(join(project, 'deep'), join(other, 'back'))
  all(false, ['out-deep/../file', join(other, 'back') + '/../file'])
  // The project itself can be reached through a link too.
  const same = join(root, 'same')
  symlinkSync(project, same)
  for (const [file, is] of [['file', true], [join(project, 'new'), true], ['../file', false]]) assert.equal(isInside(file, same), is)
})

test('what can make git or a tool run a program is outside, under each name for it and where a link brings it from', () => {
  all(false, ['.git', '.git/hooks/pre-commit', '.GIT/config', 'deep/.Git/config'])
  all(true, ['.gitignore', '.github/x', 'shop.git/x', '.tool/x'])
  // The disks of macOS, or of Windows, take these for .grok and .cursor.
  for (const name of ['.gro\u212a', '.cur\u017for', '.g\u200crok', '\ufeff.cursor', '\uf029grok', '.cursor\uf02a', '.grok.', '.cursor ', 'GROK~1']) all(false, [name + '/x'], project, /^\.(grok|cursor)$/i)
  // A repository can have any name, for example where several working copies share it.
  folders('store/objects', 'store/refs')
  all(true, ['store/config'])
  writeFileSync(join(project, 'store', 'HEAD'), 'ref: refs/heads/main\n')
  all(false, ['store', 'store/hooks/post-commit'])
  // The folder that a link leads to counts by its own name too, but not one that only begins like it.
  link('.git', 'config')
  all(false, ['.git/x', 'config', 'config/x'])
  all(true, ['configs/x', 'deep/x'])

  folders('.tool/plugins/one/hooks', 'from', 'more', 'app/deep', 'app/.tool')
  link('.tool/plugins/one/hooks/run', '../../../../from/one')
  // The system goes to "app/from/one" here, and a tool that reads ".." from the text to "from/one".
  link('far', 'app/deep')
  all(false, ['.tool/x', 'from/one', 'from/one/below', 'far/../from/one'], project, TOOL)
  all(true, ['from/other', 'more/file'], project, TOOL)
  // Such a link can lead to a folder with more links, also back again.
  link('.tool/more', '../more')
  link('more/from', '../from')
  link('from/tool', '../.tool')
  all(false, ['more/file', 'from/other'], project, TOOL)
  // Settings count in every folder above the file, and in those above the session, which can be there through a link.
  link('app/.tool/one', '../scripts/one')
  link('app/.tool/config', '../../config')
  link('deep/.tool', '../config')
  all(false, ['app/scripts/one', 'deep/.tool/x'], project, TOOL)
  all(true, ['app/scripts/two', 'config/x', 'app/file', 'deep/file'], project, TOOL)
  for (const cwd of ['app', 'app/deep', '../same/app']) all(false, [join(project, 'config', 'x')], join(project, cwd), TOOL)
})

test('a link in the settings of a tool is no reason to ask about every edit', () => {
  const again = (name, to) => (rmSync(join(project, '.tool'), { recursive: true, force: true }), name && link(name, to))
  folders('.tool/node_modules')
  // In a circle, through a file, to the whole project or above it, and to the code of a package.
  for (const [to, name] of [['round', 'round'], ['../file/below', 'below'], ['..', 'all'], ['../..', 'above'], ['../../deep', 'node_modules/deep']]) link('.tool/' + name, to)
  all(true, ['deep/file', 'new'], project, TOOL)
  again('node_modules', 'deep')
  folders('.tool')
  link('.tool/node_modules', '../node_modules')
  all(true, ['deep/file'], project, TOOL)
  // But the user is asked when nobody can tell where a link leads, and when the whole project is the settings.
  link('.tool/long', 'x'.repeat(300))
  all(false, ['file'], project, TOOL)
  again('.tool', '.')
  all(false, ['file'], project, TOOL)
  // What a link names can still be missing. The disks of macOS take it with other letters too.
  again('.tool', 'Caf\u00e9-STRASSE')
  all(false, ['caf\u00e9-strasse/x', 'cafe\u0301-strasse/x', 'caf\u00e9-stra\u00dfe'], project, TOOL)
  all(true, ['caf\u00e9-strasse-2/x', 'deep/file'], project, TOOL)
})

test('an edit of a temporary file is free as well, but not one of what can run programs there', () => {
  process.env.TMPDIR = join(root, 'tmp')
  folders('../tmp/clone/.git')
  symlinkSync(other, join(root, 'tmp', 'out'))
  const free = (is, files, project) => files.forEach(file => assert.equal(isFree(file, project, project, TOOL), is, file))
  free(true, ['file', '../tmp/x', join(root, 'tmp', 'new', 'x')], project)
  free(false, ['../x', '.tool/x', '../tmp/clone/.tool/x', '../tmp/out/x'], project)
  link('.tool', '../tmp/settings')
  free(false, ['../tmp/settings/x'], project)
  // The project itself can be a temporary folder.
  free(true, ['x', '../x'], join(root, 'tmp', 'clone'))
  free(false, ['.tool/x', '../../x'], join(root, 'tmp', 'clone'))
})

test('an "always" counts in the repository of a file or in its folder, and nowhere for what can run programs or for a folder that holds much more', () => {
  const at = (place, files, from = project, cwd = from) => files.forEach(file => assert.equal(placeOf(file, from, cwd, /^\.(git|tool)$/i), place, file))
  folders('.git', 'app/.tool', 'app/repo/.git', 'deep/.tool', '../other/repo/.git', '../other/repo/src', '../other/bare/objects', '../other/bare/refs', '../work/shop')
  writeFileSync(join(other, 'bare', 'HEAD'), 'ref: refs/heads/main\n')
  at(join(other, 'repo'), ['../other/repo/x', '../other/repo/src/new/x'])
  at(join(other, 'deep'), ['../other/deep/x', join(other, 'deep', 'x'), '~/other/deep/x', 'file://' + join(other, 'deep', 'x')])
  at(undefined, ['../other/repo/.git/hooks/x', '../other/repo/.tool', '../other/repo/.tool/x', '../other/.tool/deep/x', '../other/bare/hooks/x', undefined, 'a\0b'])
  // The home folder, and what holds it.
  at(undefined, ['../x', '~/x', '/x'])
  at(undefined, [join(root, 'x')], '/usr')
  folders('../.git')
  at(undefined, ['../x'])
  at(join(other, 'deep'), ['../other/deep/x'])
  // The folder with all projects, unless they are one repository.
  const work = join(root, 'work')
  at(undefined, ['../x'], join(work, 'shop'))
  folders('../work/.git')
  at(work, ['../x', '../lib/x'], join(work, 'shop'))
  // A link counts by where it leads. The last one is another file for some tools.
  link('out', '../other/deep')
  link('.git/hooks', '../../other/hooks')
  link('app/.tool/run', '../repo/run')
  link('deep/.tool/run', '../../../other/run')
  at(join(other, 'deep'), ['out/x'])
  at(undefined, ['../other/hooks/x', 'app/repo/run', 'out/../x'])
  at(undefined, ['../../other/run'], project, join(project, 'deep'))
})
