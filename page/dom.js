// What the parts of the page are made with.
const SVG = 'http://www.w3.org/2000/svg'

// The mark of each tool. room.css has their colors. A tool that is not here gets a dot in a color of its own.
const burst = Array.from({ length: 96 }, (_, i) => {
  const angle = (i / 96) * 2 * Math.PI
  const radius = 41 + 7 * Math.cos(8 * angle)
  return [Math.cos(angle), Math.sin(angle)].map(part => (50 + radius * part).toFixed(1)).join(' ')
})
const MARKS = {
  claude: 'M' + burst.join('L') + 'Z',
  codex: 'M50 4 90 27V73L50 96 10 73V27Z',
  pi: 'M6 12H94V34H82V92H60V34H40V92H18V34H6Z',
  copilot: 'M30 20H70C86 20 94 30 94 46V60C94 76 78 86 50 86S6 76 6 60V46C6 30 14 20 30 20ZM34 48V68H44V48ZM56 48V68H66V48Z',
  deepseek: 'M50 94C48 74 42 64 28 58C14 52 4 38 4 14C24 12 42 22 50 42C58 22 76 12 96 14C96 38 86 52 72 58C58 64 52 74 50 94Z',
  antigravity: 'M4 92C20 88 27 8 50 8S80 88 96 92C78 96 68 58 50 58S22 96 4 92Z',
  grok: 'M50 12a38 38 0 1 1 0 76a38 38 0 1 1 0-76ZM50 27a23 23 0 1 0 0 46a23 23 0 1 0 0-46ZM80 2L94 12L20 98L6 88Z',
  opencode: 'M16 4H84V96H16ZM32 22V78H68V22ZM40 46H60V70H40Z',
}
const DOT = 'M50 10a40 40 0 1 0 0 80a40 40 0 1 0 0-80Z'

export const at = id => document.getElementById(id)

export function make(tag, props = {}, ...children) {
  const element = Object.assign(document.createElement(tag), props)
  element.append(...children.filter(child => child !== undefined && child !== false))
  return element
}
export const button = (text, onclick, props = {}) => make('button', { type: 'button', textContent: text, onclick, ...props })

export function paint(element, tool) {
  const hue = [...tool].reduce((sum, letter) => (sum * 31 + letter.charCodeAt(0)) % 360, 7)
  element.style.setProperty('--c', MARKS[tool] ? `var(--${tool})` : `light-dark(hsl(${hue} 55% 38%), hsl(${hue} 65% 70%))`)
  return element
}

export function mark(tool, isBusy) {
  const svg = document.createElementNS(SVG, 'svg')
  svg.setAttribute('viewBox', '0 0 100 100')
  svg.setAttribute('class', isBusy ? 'mark busy' : 'mark')
  svg.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS(SVG, 'path')
  path.setAttribute('d', MARKS[tool] ?? DOT)
  svg.append(path)
  return paint(svg, tool)
}
