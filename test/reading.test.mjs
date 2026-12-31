import assert from 'node:assert/strict'
import { test } from 'node:test'

import { isReading } from '../lib/reading.mjs'

// A side chat gets these without a question, and it gets nothing else.
const READING = [
  'ls -la src && cat package.json | head -20', "rg -n 'a > b; rm -rf x' src", 'grep -rn "total(" . 2>/dev/null | sort -u | wc -l', "sed -n '10,40p' lib/room.mjs", 'find . -name "*.ts" -not -path "./node_modules/*"', 'cd lib &&\ncat room.mjs', 'cat a.txt \\\n  b.txt', 'echo "two  words" 2>&1', 'sort -t, -k2,2 --ignore-case a',
  'which node &>/dev/null && echo yes; ls x &>/dev/null; ls y &> /dev/null',
  'git log --oneline -20; git status --short', 'git -C ../shop diff HEAD~1 -- src/cart.js', 'git --no-pager show abc123:src/cart.js', 'git branch -a', 'git remote -v', 'git worktree list',
  // Some words only look like an option that writes, and some are filled in by the shell where they can do no harm.
  'git log --extended-regexp --grep x', 'git log -Smax-output -L1,5:some-options.md', 'rg --pretty -tzig -g"!*-config.js" -g"*.gz" x', 'git log -S"\\`a" @{u}..HEAD^{tree}',
  'grep -rn --include=*.mjs --exclude-dir={a,b} "x$FILE" lib', 'diff "old/$FILE" "x$FILE"', 'rg "a$|b$" $HOME/x "$HOME/y" lib/*.mjs src/{a,b}.js', 'ls *.md "$FILE" $FILES',
]
const OTHER = [
  '', undefined, ['echo hi', 'git push'],
  // Another command, also one behind a harmless one or in it.
  'rm x', './ls', 'X=1 ls', 'sudo ls', 'npm test', 'awk 1 a', 'env rm x', "\\rm x", 'ls; rm x', 'ls\nrm x', 'ls & rm x', 'ls || rm x', 'ls | xargs rm', '(rm x)', '{ rm x; }', 'echo $(rm x)', 'echo "$(rm x)"', 'echo `rm x`', 'echo "`rm x`"', 'cat <(rm x)', "ls a*(e:'rm x':)", 'ls "unclosed', "ls 'unclosed",
  // Output into a file. Some shells end a command at "&>", and for some only a space, a tab or a new line ends a word.
  'cat a > b', 'cat a >> b', 'echo x >| b', 'cat a &> b', 'cat a > /dev/nullx', 'cat <<EOF > b\nx\nEOF', 'ls2>/dev/null x', 'ls &>/dev/null rm x', 'echo x 1>&1\vb', 'echo x 1>&1\u00a0b',
  // Options that write, run something, or never end.
  'find . -delete', 'find . -name a -rm', 'find . -exec rm a \\;', 'find . -okdir rm a \\;', 'find . -fprint b', 'find . -fls b', 'sort -o b a', 'sort -uo b a', 'sort --output=b a', 'sort --compress-program=x a', 'sort -s-output=b a', 'tree -ao b', 'tree --output=b', 'tail -f a', 'tail +1f a', 'tail --follow a', 'uniq a b',
  "sed 's/a/b/w c' a", "sed -n '1w b' a", 'sed -i 1p a', 'sed -n 1p -i a',
  // In some shells these are bat, delta, ugrep, rg or bfs, and a file can have the name of an option.
  'cat --generate-config-file', 'cat cache -b', 'diff git clean', 'diff rg --pre=x a', 'diff -n@--output=b a b', ...['diff-args=--output=b', 'pager=x', 'config=x'].map(option => `diff --${option} a b`),
  ...['config=x', "filter='*:x'", '-x', 'save-config=b', 'pager=x', 'view=x'].flatMap(option => ['grep', 'egrep', 'fgrep'].map(name => `${name} --${option} a b`)), 'grep -n-filter=x a b', "rg --pre 'sh x' a", 'rg --hostname-bin=x a', 'rg -nz x', 'rg -.z x', 'rg --z x', 'rg --search-zip x',
  // Git.
  ...['push', 'commit -m x', 'checkout .', 'branch new', 'branch -D old', 'tag v1', 'stash', 'stash drop', 'worktree add ../x', 'remote add x y', 'reflog expire --all', 'config alias.x y', '-c core.pager=x log', '--exec-path=. log'].map(words => 'git ' + words),
  ...['diff --output=b', 'diff --ext-diff', 'log --ext', 'log -q-output=b', 'grep -O a', 'grep -nOx a', 'grep --open-files-in-pager=rm a'].map(words => 'git ' + words),
  // What the shell makes of a word: an option, or another command, such as "trap" from an empty variable.
  'cat *', 'cat c* -b', 'cat "cach$1e" -b', 'rg a *', 'tail ?', 'sort [-]o', 'find . -d*', 'git log ^a', 'diff "gi$1t" clean', 'diff g{it,} clean', 'diff "r$1g" --files', 'find . -{delete,print}', 'rg --{pre=x,hidden} a', 'git diff --{output=b,stat}', 'git -C c{md,lean} log .', 'git -C i* log',
  "tr$1ap 'rm x' EXIT", 'find . "$X"', 'find . -$X"delete"', 'find . "-$X"delete', 'echo "a -delete"; find . a$_', "find . $'\\x2ddelete'", 'find . $"-delete"', 'find . $HOMEDIR', 'find . $HOME{DIR,X}', 'find . $HOMEé', "find . -$é''delete", 'rg "a\\ --pre=x$@" b',
  // The shell joins lines first. Behind "}" zsh then begins a new command.
  'echo "$\\\n(rm x)"', "find . $\\\n'\\x2ddelete'", 'find . $\\\nX', 'find . $HOME\\\nDIR', 'find . \\\n-delete', 'find . "-\\\ndelete"', 'ls a}\\\n rm x',
  // Zsh makes many words of these, also in quotes, looks for a sum, or runs a command that it finds there.
  ...['path[@]', '=IFS', '~path[@]', '^path[@]', '+path[@]'].map(name => `find . -name "a$${name}-delete"`), 'find . -#delete', 'find . "$HOME[1]"', 'find . $HOME:s_/Users/me_-delete_', 'echo "${x:=1}"', "ls $*['$(rm x)']", "ls $HOME:h:F:'$(rm x)':h", 'ls "$?:F:PATH=.:h"', 'ls "$X:&:F:PATH=.:h"',
]

test('a side chat runs what only reads, and nothing that writes, runs something else or never ends', () => {
  for (const line of READING) assert.equal(isReading(line), true, line)
  for (const line of OTHER) assert.equal(isReading(line), false, String(line))
})
