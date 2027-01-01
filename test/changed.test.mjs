// The shell itself is the judge here: each command runs in a made-up project, and the user is asked when it changes something next to it.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

import { changedBy, changeQuestion } from '../lib/changed.mjs'
import { isInside } from '../lib/inside.mjs'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'hwyl-changed-')))
after(() => rmSync(root, { recursive: true, force: true }))
const project = join(root, 'project')
const other = join(root, 'other')
Object.assign(process.env, { HOME: other, TMPDIR: root })

const state = () => String(readdirSync(other).map(name => [name, lstatSync(join(other, name)).mode, lstatSync(join(other, name)).mtimeMs]))
const isAsked = command => changedBy(command, project).some(file => !isInside(file, project))

function isChanged(command) {
  for (const folder of [project, other]) {
    rmSync(folder, { recursive: true, force: true })
    mkdirSync(folder)
    writeFileSync(join(folder, 'a'), 'a\n')
  }
  mkdirSync(join(other, 'deep'))
  symlinkSync(join(other, 'deep'), join(project, 'link'))
  symlinkSync(join(project, 'a'), join(other, 'tool'))
  const before = state()
  spawnSync('/bin/sh', ['-c', command], { cwd: project })
  return state() !== before
}

const CHANGES = [
  'echo a >> ../other/x 2> /dev/null', `echo a 2>&1 > ../other/"x y"`, 'echo a | tee ../other/x', 'touch a ~/x', 'rm ../other/a', 'mv ../other/a .', 'chmod 400 ../other/a', 'cp a ../other/x', 'ln -s a ../other/x',
  `sed -i.bak 's/a/b/' ../other/a`, `perl -pi -e 's/a/b/' ../other/a`, 'D=../other; mkdir -p "$D/x"', 'touch link/../x', 'rm ../other/tool', 'ln -sf a ../other/tool', 'cd ../other && cp ../project/a x; cd -', '(cd ../other; touch x); touch y',
  'if true; then touch ../other/x; fi', 'for f in a; do cp $f ../other/x; done', 'X=$(cd ../other && touch x)',
  // What stands between the two words is text, and after it come commands again.
  `cat <<'EOF' > ../other/x\nit's "a\nEOF`, `cat <<'EOF'\nit's "a\nEOF\nmkdir -p d && \\\n  cp a ../other/x`, `# it's\ntouch ../other/x`, `echo $((1 << 4))\ntouch ../other/x`,
]
const QUIET = [
  'cat ../other/a > x 2> /dev/null', 'cp ../other/a .', `sed 's/a/b/' ../other/a`, '(cd ../other && ls); touch x', 'cd link/.. && touch x', 'cd ../other && cat a; cd - && touch x', 'X=../other; X=.; touch $X/x', 'X=`pwd`; touch $X/x', 'cd "$(mktemp -d)" && touch ../y; rm ../y; rmdir "$PWD"',
  `echo "a > ../other/x; rm ../other/a" 'b > ../other/x' \\> ../other/x`, 'echo a # > ../other/x', `cat <<'EOF'\nrm ../other/a\ncd ../other > ../other/x\nEOF\ntouch x`, 'grep -c "$(echo a)" ../other/a',
]

test('the user is asked about a command when it changes a file outside, and not when its words only look like it', () => {
  assert.deepEqual(CHANGES.filter(command => !isChanged(command)), [])
  assert.deepEqual(CHANGES.filter(command => !isAsked(command)), [])
  assert.deepEqual(QUIET.filter(isChanged), [])
  assert.deepEqual(QUIET.filter(isAsked), [])
  // In a folder that is there a copy gets the name of the file, which can be one that git reads.
  assert.deepEqual(changedBy('cp a ../other; mv ../other/.git/ .; cp -R ../other/. link; rm -r .g*/a .*', project), ['../other/a', '../other/.git/', './.git', 'link/*', '.git/a', '.git'].map(file => `${project}/${file}`))
  const placesOf = command => changeQuestion('Pi', command, project, () => false, project).folders
  assert.equal(changeQuestion('Pi', 'touch {a,deep/../b}', project, () => true, project), undefined)
  assert.deepEqual(['rm ../other/deep/*', 'rm ../*/deep/a', 'touch ../other/deep/{a,../../x}'].map(placesOf), [[join(other, 'deep')], undefined, undefined])
})
