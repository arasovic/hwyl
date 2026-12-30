// One entry for each agent. A new tool needs an entry here and a color in theme.css, `npm test` says what is missing.
// `full` is the whole name, for the sentences in index.html.
// `look` is the version of the page an agent made, `alone` what it says in a window of its own in the opening.
// Agents without `alone` have no window. They join when the chats become one.
const burst = Array.from({ length: 96 }, (_, i) => {
  const angle = (i / 96) * 2 * Math.PI, radius = 41 + 7 * Math.cos(8 * angle)
  return [Math.cos(angle), Math.sin(angle)].map(part => (50 + radius * part).toFixed(1)).join(' ')
})
export const agents = [
  { id: 'claude', name: 'Claude', full: 'Claude Code', look: 'light', alone: 'Done. I made it light.', mark: 'M' + burst.join('L') + 'Z' },
  { id: 'codex', name: 'Codex', look: 'dark', alone: 'Done. I made it dark.', mark: 'M50 4 90 27V73L50 96 10 73V27Z' },
  { id: 'pi', name: 'Pi', look: 'draft', alone: 'Which one do I test?', mark: 'M6 12H94V34H82V92H60V34H40V92H18V34H6Z' },
  { id: 'copilot', name: 'Copilot', full: 'GitHub Copilot', mark: 'M30 20H70C86 20 94 30 94 46V60C94 76 78 86 50 86S6 76 6 60V46C6 30 14 20 30 20ZM34 48V68H44V48ZM56 48V68H66V48Z' },
  { id: 'deepseek', name: 'DeepSeek', full: 'DeepSeek Harness', mark: 'M50 94C48 74 42 64 28 58C14 52 4 38 4 14C24 12 42 22 50 42C58 22 76 12 96 14C96 38 86 52 72 58C58 64 52 74 50 94Z' },
  { id: 'antigravity', name: 'Antigravity', mark: 'M4 92C20 88 27 8 50 8S80 88 96 92C78 96 68 58 50 58S22 96 4 92Z' },
  { id: 'grok', name: 'Grok', full: 'Grok Build', mark: 'M50 12a38 38 0 1 1 0 76a38 38 0 1 1 0-76ZM50 27a23 23 0 1 0 0 46a23 23 0 1 0 0-46ZM80 2L94 12L20 98L6 88Z' },
  { id: 'opencode', name: 'OpenCode', mark: 'M16 4H84V96H16ZM32 22V78H68V22ZM40 46H60V70H40Z' },
]
