// Whether an edit stays in the project, where it needs no question.
import { existsSync, lstatSync, readdirSync, readlinkSync, realpathSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

// What is in .git can make git run a program. The disks of macOS and Windows take .GIT for the same folder.
const GIT = /^\.git$/i

// One text for the names that a disk takes for the same. The disks of macOS take the long s and the sign of Kelvin for letters,
// and "ß" for "ss", which only a way through the capital letters shows. The older ones leave out what has no width.
const fold = name => name.normalize('NFKD').replace(/\p{DI}/gu, '').toLowerCase().toUpperCase().toLowerCase()
// exFAT takes some signs of the private range for a dot, or leaves them out. Windows leaves out a dot or a space at the end, and
// GIT~1 can be its short name for .git.
const isGuarded = (name, guarded) => /[\uf000-\uf0ff]|~\d|[^.][. ]+$/.test(name) || guarded.test(fold(name))
const isIn = (path, folder) => fold(join(path, sep)).startsWith(fold(join(folder, sep)))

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

// Where these come up, a tool finds no settings either: a link in a circle, or a folder that git has just removed.
const NOTHING = /^E(NOENT|NOTDIR|LOOP|ACCES|PERM)$/
const tried = look => {
  try {
    return look()
  } catch (error) {
    if (NOTHING.test(error.code)) return []
    throw error
  }
}

// The links in a folder, down to its fourth level. What npm and git keep in these two can be very large and is no setting.
const linksIn = (folder, levels = 4) =>
  tried(() => readdirSync(folder, { withFileTypes: true })).flatMap(entry => {
    const path = join(folder, entry.name)
    if (entry.name === 'node_modules') return []
    if (entry.isSymbolicLink()) return path
    return entry.isDirectory() && entry.name !== 'objects' && levels > 1 ? linksIn(path, levels - 1) : []
  })

// Where the settings in these folders lead: the guarded names, and the links in there.
function settingsOf(folders, guarded, project) {
  const named = folders.flatMap(folder => tried(() => readdirSync(folder)).filter(name => isGuarded(name, guarded)).map(name => join(folder, name)))
  const found = new Set(named.flatMap(path => tried(() => [real(path)])))
  // A link in there can lead to more of them, so the set grows while it is read. One to the whole project names no settings.
  for (const place of found) {
    if (isIn(project, place) || !isIn(place, project)) continue
    for (const to of linksIn(place).flatMap(link => tried(() => [real(link)]))) if (!isIn(project, to)) found.add(to)
  }
  return [...found]
}

// A folder and the ones above it, up to the project.
const up = (folder, project) => (folder === project || !isIn(folder, project) ? [project] : [folder, ...up(dirname(folder), project)])

// Git takes a folder with these for a repository, whatever its name is.
const isRepository = folder => ['HEAD', 'objects', 'refs'].every(name => existsSync(join(folder, name)))

// Whether a folder holds a path, whatever else lies there. A yes does not make an edit fine: some disks keep names apart that are the
// same here.
export const holds = (folder, path) => isIn(real(path), real(plain(folder)))

// Some tools take ".." from the text of a path. Others leave it to the system, which follows the link before it first. And some
// take "file:" for a name.
const endsOf = (file, base) => [...new Set([plain(file), file].flatMap(way => [resolve(base, way), from(base, way)]))].map(real)

// What cannot be told counts as outside, so that the user is asked. "guarded" are the names that count as outside anywhere.
export function isInside(file, folder, cwd = folder, guarded = GIT) {
  if (!file) return false
  try {
    const [top, base, path] = [folder, cwd, file].map(plain)
    const ends = endsOf(file, base)
    const project = real(top)
    const ways = ends.map(end => relative(project, end))
    // A guarded name can be a link, or be what a link leads to.
    const names = [relative(top, resolve(base, path)), ...ways].flatMap(way => way.split(sep))
    if (ways.some(way => isAbsolute(way) || way.split(sep)[0] === '..') || names.some(name => isGuarded(name, guarded))) return false
    // The tool can read settings in every folder above the file, and in those above its session. This comes last, because it reads
    // whole folders.
    const above = ends.flatMap(end => up(end, project))
    const settings = settingsOf([...new Set([...above, real(base), ...up(real(base), project)])], guarded, project)
    return !above.some(isRepository) && !settings.some(place => ends.some(end => isIn(end, place)))
  } catch {
    return false
  }
}

// The computer's folders for temporary files. Nothing of the user stays there, so a change needs no question either. On macOS the
// system names one for each user, and agents write to /tmp all the same.
export const temporary = () => [tmpdir(), ...(process.platform === 'darwin' ? ['/tmp'] : [])]
export const isFree = (file, project, cwd = project, guarded = GIT) => [project, ...temporary()].some(folder => isInside(file, folder, cwd, guarded))

// Where an "always" counts when the user allows a change of this file: the repository that the file is in, else its folder. Nowhere for a
// guarded file, as each one in the project is that needs a question, and nowhere when that folder would be the one with everything of
// the user, or with the project and its neighbors.
export function placeOf(file, project, cwd = project, guarded = GIT) {
  try {
    const [own, base, home] = [project, cwd, homedir()].map(path => real(plain(path)))
    const [end] = endsOf(file, base)
    const above = up(dirname(end), parse(end).root)
    const repository = above.find(folder => existsSync(join(folder, '.git')) && !isIn(home, folder))
    const place = repository ?? dirname(end)
    if (isIn(end, own) || (!repository && (isIn(home, place) || isIn(own, place)))) return
    // isInside() looks no further than that folder: not at the names above it, and not where the settings of the project lead.
    if (above.some(folder => isRepository(folder) || isGuarded(basename(folder), guarded))) return
    if (settingsOf(up(base, own), guarded, own).some(setting => isIn(end, setting))) return
    // A tool that takes "~" or "file:" for a name writes in the project.
    return [...new Set([plain(file), from(base, file)])].every(way => isInside(way, place, cwd, guarded) || isFree(way, project, cwd, guarded)) ? place : undefined
  } catch {}
}

// The files of a patch. More lines than a tool takes as headers may count, never fewer. DeepSeek Harness takes U+0085 before one for a
// space. For OpenCode a name ends at the line feed only, and for Copilot also at a carriage return, so both ways count.
export const patched = text => [...new Set([...String(text ?? '').matchAll(/^[\s\u0085]*\*\*\* (?:(?:Add|Update|Delete) File|Move to):(?=([^\n]*))([^\r\n]*)/gm)].flatMap(([, ...names]) => names.map(name => name.trim())))]
