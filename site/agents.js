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
]
