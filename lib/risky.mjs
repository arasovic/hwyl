import { placeOf } from './inside.mjs'

// Commands that leave this computer or cannot be undone: the user decides on them.
// A seatbelt against the common ones, not a sandbox: scripts and aliases get past it.
const RISKY = [
  /\bgit(?:\s+(?:-[Cc]|--git-dir|--work-tree|--namespace)\s+(?:"[^"]*"|'[^']*'|[^\s"'])+|\s+(?!(?:-[Cc]|--git-dir|--work-tree|--namespace)\s)-[\w-]+(?:=\S+)?){0,20}\s+(?:(?:subtree|lfs)\s+)?push\b/,
  /\b(?:gh|glab)(?:\s+(?:-R|--repo)[\s=]\S+){0,3}\s+(?:(?:[\w-]+\s+)?(?:merge|delete)|release\s+(?:create|edit|upload)|workflow\s+run|gist\s+create|repo\s+(?:create|edit|archive|rename))\b/,
  /\bgh\s+api\b(?:"[^"]*"|'[^']*'|[^|;&"'\n]){0,300}?\s(?:-X|--method)[\s=]*(?:DELETE|PUT|POST|PATCH)\b/i,
  // With a field and no method, "gh api" sends a POST.
  /\bgh\s+api\b(?!\s+graphql\b)(?!(?:"[^"]*"|'[^']*'|[^|;&"'\n]){0,300}?\s(?:-X|--method)[\s=]*GET\b)(?:"[^"]*"|'[^']*'|[^|;&"'\n]){0,300}?\s(?:-[fF]|--(?:raw-)?field|--input)\b/,
  /\bgh\s+api\s[^|;&]{0,300}\bgraphql\b[^]{0,2000}\bmutation\b/,
  /\b(?:npm|pnpm|yarn|bun|cargo)(?:\s+-\S+(?:\s+(?!-)\S+)?){0,20}(?:\s+(?:run|npm|workspace\s+\S+)(?:\s+-\S+(?:\s+(?!-)\S+)?){0,20})?\s+(?:(?:un)?publish|deprecate|deploy|release)\b/,
  /\b(?:changeset|lerna|jsr|vsce|ovsx|poetry|uv|hatch|flit|gradlew?|mvnw?|sbt|gem|nuget|helm)\s(?:[^|;&\n]{0,300}\s)?(?:publish|push|deploy)\b|\btwine\s+upload\b|\b(?:npx|pnpx|bunx|dlx|exec)\s+(?:-\S+\s+){0,5}(?:semantic-release|release-it|gh-pages|np)\b/,
  /\b(?:wrangler|vercel|netlify|flyctl|fly|firebase|serverless|sls|sst|cdk|gcloud|supabase|kamal|amplify|railway|pulumi)(?:\s+-\S+(?:\s+(?!-)\S+)?){0,20}\s+(?:[\w-]+\s+){0,3}(?:deploy|publish|delete|destroy)\b|\bvercel\b[^|;&]{0,300}\s--prod\b/,
  /\b(?:pulumi|railway)\s+(?:up|down)\b|\bheroku\s+\S*:destroy\b|\b(?:make|just|task)\s+(?:[^|;&\n]{0,300}\s)?(?:deploy|publish)\b|\baws\s(?:[^|;&\n]{0,300}\s)?(?:s3\s+(?:rm|rb|mv|sync)|(?:delete|terminate|remove)-[\w-]+)\b/,
  /\bkubectl(?:\s+-\S+(?:\s+(?!-)\S+)?){0,20}\s+(?:apply|delete|replace|patch|scale|drain|rollout\s+(?:restart|undo))\b|\bhelm\s(?:[^|;&\n]{0,300}\s)?(?:install|upgrade|uninstall|rollback)\b|\bterraform(?:\s+-\S+(?:\s+(?!-)\S+)?){0,20}\s+(?:apply|destroy)\b/,
  /\bdocker(?:\s+-\S+(?:\s+(?!-)\S+)?){0,20}\s+(?:(?:compose|image)(?:\s+-\S+(?:\s+(?!-)\S+)?){0,20}\s+)?push\b|\bdocker\s(?:[^|;&\n]{0,300}\s)?(?:--push|prune|volume\s+rm|down\s(?:[^|;&\n]{0,300}\s)?(?:-v|--volumes))\b/,
  /\bcurl\b(?:"[^"]*"|'[^']*'|[^|;&"']){0,300}?\s(?:-X\s*|--request[\s=])DELETE\b/i,
  /(?<!--)\brm\s+(?:[^|;&\n]{0,300}\s)?-(?:\w{0,20}[rR]|-recursive)|\bfind\s(?:[^|;&\n]{0,300}\s)?-(?:delete|exec(?:dir)?\s+(?:\S*\/)?(?:rm|unlink|shred))\b|\bxargs\s(?:[^|;&\n]{0,300}\s)?rm\b|\brsync\s(?:[^|;&\n]{0,300}\s)?--delete/,
  /\bgit\b[^|;&]{0,300}\s(?:reset\s[^|;&]{0,300}--hard|clean\s[^|;&]{0,300}-\w{0,20}f|branch\s[^|;&]{0,300}(?:-D\b|--delete\s+--force|--force\s+--delete)|tag\s+(?:-d|--delete)\b|stash\s+(?:drop|clear)|worktree\s+remove\s[^|;&]{0,300}(?:-f|--force))/,
  /\bgit\b[^|;&]{0,300}\s(?:checkout|restore(?!\s+--staged\s+(?:--\s+)?\.(?![^|;&\n]{0,300}\s-)(?:\s|$)))\s+(?:[^|;&\n]{0,300}\s)?\.(?:\s|$)/,
  /\b(?:drop|truncate)\s+(?:table|database|schema)\b|\bdelete\s+from\b|\b(?:dropdb|flushall|flushdb)\b|\bdb:(?:drop|reset)\b/i,
  /\bprisma\s+(?:migrate\s+(?:reset|deploy)|db\s+push)\b|\bdrizzle-kit\s+push\b|\bsupabase\s+db\s+(?:push|reset)\b/,
  // This can also answer what OpenCode asks the user.
  /\bopencode["']?(?:\s+-\S+(?:\s+(?!-)\S+)?){0,20}\s+api\s+(?!\s|(?:get|head|options)\s)/i,
]
// A "\" at the end of a line joins it with the next one, and so does a " `" in PowerShell and a " ^" in cmd. Nobody says which of them runs it, so both ways count.
export const isRisky = command => [/ ?\\\n[ \t]*/g, /(?: ?\\|(?<=[ \t])[`^])\r?\n[ \t]*/g].some(end => RISKY.some(pattern => pattern.test(command.replace(end, ' '))))

// For the title of a question: the folder of a command when it is not that of the chat. Not in the detail, where the command
// itself could end with the same words.
export const whereOf = (folder, usual) => (folder && folder !== usual ? ` in ${folder}` : '')

// What a question shows of a call that the user decides on. When that is not all, they have to know.
const DETAIL_CHARS = 20_000
export const detailOf = (text, chars = DETAIL_CHARS) => (text.length > chars ? `${text.slice(0, chars)}\n\n${text.length - chars} more characters are not shown here.` : text)

// An "always" on a question about files counts only in their folders, and there is none when one of them has no place.
export function inPlaces(question, files, ...where) {
  const folders = files.map(file => placeOf(file, ...where))
  return { ...question, ...(folders.length && folders.every(Boolean) ? { folders: [...new Set(folders)] } : { tool: undefined }) }
}

// The question about an edit or a command that changes these files, or nothing when all of them are the agent's own. From "project" on
// it takes what placeOf() in inside.mjs takes.
export function outsideQuestion(agent, files, change, isOwn, project, cwd = project, guarded) {
  const others = [...new Set(files)].filter(file => !isOwn(file))
  if (files.length && !others.length) return
  const names = [cwd !== project && `In ${cwd}:`, ...others].filter(Boolean).join('\n')
  const detail = detailOf([names, typeof change === 'string' ? change : JSON.stringify(change)].filter(Boolean).join('\n\n'))
  return inPlaces({ tool: 'outside', title: `${agent} wants to change a file outside the project, or one that can run programs`, detail }, others, project, cwd, guarded)
}
