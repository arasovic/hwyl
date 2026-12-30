// Whether an edit stays in a folder, for the hooks that let such an edit run without a question.
import { lstatSync, readlinkSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

// What is in .git can make git run a program. The disks of macOS and Windows take .GIT for the same folder.
const GIT = /^\.git$/i

const plain = path => (/^file:/i.test(path) ? fileURLToPath(path) : path.replace(/^~(?=\/|$)/, homedir()))
const from = (folder, path) => (isAbsolute(path) ? path : folder + sep + path)

// Where a path leads, also when it or the file that its link names is not there yet.
function real(path) {
  try {
    return realpathSync.native(path)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const folder = real(dirname(path))
  const file = join(folder, basename(path))
  return lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() ? real(from(folder, readlinkSync(file))) : file
}

// What cannot be told counts as outside, so that the user is asked. "guarded" are the names that count as outside anywhere.
export function isInside(file, folder, cwd = folder, guarded = GIT) {
  if (!file) return false
  try {
    const [top, base, path] = [folder, cwd, file].map(plain)
    // Some tools take ".." from the text of a path. Others leave it to the system, which follows the link before it first.
    const ways = [resolve(base, path), from(base, path)].map(path => relative(real(top), real(path)))
    // A guarded name can be a link, or be what a link leads to.
    const names = [relative(top, resolve(base, path)), ...ways].flatMap(way => way.split(sep))
    return ways.every(way => !isAbsolute(way) && way.split(sep)[0] !== '..') && !names.some(name => guarded.test(name))
  } catch {
    return false
  }
}
