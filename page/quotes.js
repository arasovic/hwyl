// Quotes: the user selects text in the messages, says something about it in a small box right there, and it becomes a card
// above the box for the next message. The boxes stand inside the area that scrolls, so they move with the text.
import { at, button, make, paint } from './dom.js'
import { excerpt, glance, quote } from './text.js'

const GAP = 8
const SETTLE_MS = 120
// What a user can quote, and what may hide a part of it.
const SAID = '.text, .question'
const CLIPS = '.message, .folded, .table, pre'

// An area has messages and the form to answer them: { scroll, list, form, input, cards, other }. "other" says what the second
// button does with the selected text: { text, use(quote) }.
const areas = []
let isPressing = false
let selected
// The quote whose comment is open. A new one is no card yet.
let open

// What the user wrote themselves has no color.
const tint = (element, { from }) => (from ? paint(element, from.split('-')[0]) : element)
const elementOf = node => (node.closest ? node : node.parentElement)
const areaOf = node => areas.find(({ list }) => list.contains(node))

// The selected part of each message. A selection may reach over several of them.
function selectedParts() {
  const selection = getSelection()
  if (isPressing || !selection.rangeCount || selection.isCollapsed) return
  const range = selection.getRangeAt(0)
  const area = areaOf(range.startContainer) ?? areaOf(range.endContainer) ?? areas.find(({ list }) => range.intersectsNode(list))
  if (!area) return
  const parts = [...area.list.querySelectorAll(SAID)].filter(element => element.closest('[data-id]') && range.intersectsNode(element) && element.checkVisibility()).map(element => {
    const part = document.createRange()
    part.selectNodeContents(element)
    if (range.compareBoundaryPoints(Range.START_TO_START, part) > 0) part.setStart(range.startContainer, range.startOffset)
    if (range.compareBoundaryPoints(Range.END_TO_END, part) < 0) part.setEnd(range.endContainer, range.endOffset)
    return part
  }).filter(part => part.toString().trim())
  return parts.length ? { area, ranges: parts } : undefined
}

// A part of a message as the user can find it again, also after the messages were drawn anew.
function partOf(range) {
  const element = elementOf(range.commonAncestorContainer)
  const said = element.closest(SAID)
  const message = element.closest('.message')
  const before = document.createRange()
  before.selectNodeContents(said)
  before.setEnd(range.startContainer, range.startOffset)
  return {
    name: message.querySelector('header b')?.textContent,
    from: message.dataset.from,
    said: excerpt(range.cloneContents(), !!element.closest('pre')),
    id: message.dataset.id,
    nth: [...message.querySelectorAll(SAID)].indexOf(said),
    start: before.toString().length,
    text: range.toString(),
  }
}

function rangeOf({ list }, { id, nth, start, text }) {
  const said = list.querySelector(`[data-id="${CSS.escape(id)}"]`)?.querySelectorAll(SAID)[nth]
  if (!said) return
  const range = document.createRange()
  const walker = document.createTreeWalker(said, NodeFilter.SHOW_TEXT)
  const end = start + text.length
  let passed = 0
  let isStarted = false
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const next = passed + node.length
    if (!isStarted && start < next) {
      range.setStart(node, start - passed)
      isStarted = true
    }
    if (isStarted && end <= next) {
      range.setEnd(node, end - passed)
      return range.toString() === text ? range : undefined
    }
    passed = next
  }
}
const rangesOf = ({ area, parts }) => parts.map(part => rangeOf(area, part)).filter(Boolean)

// The part of a box that can be seen, when a message is folded or a wide line is cut off.
function clip(rect, node) {
  let { top, bottom, left, right } = rect
  for (let element = elementOf(node).closest(CLIPS); element; element = element.parentElement.closest(CLIPS)) {
    const edge = element.getBoundingClientRect()
    top = Math.max(top, edge.top)
    bottom = Math.min(bottom, edge.bottom)
    left = Math.max(left, edge.left)
    right = Math.min(right, edge.right)
  }
  return bottom > top && right >= left ? { top, bottom, left, right } : undefined
}
function boundsOf(ranges) {
  const seen = ranges.map(range => clip(range.getBoundingClientRect(), range.commonAncestorContainer)).filter(Boolean)
  if (!seen.length) return
  const all = (side, pick) => pick(...seen.map(rect => rect[side]))
  return { top: all('top', Math.min), bottom: all('bottom', Math.max), left: all('left', Math.min), right: all('right', Math.max) }
}

// Safari drops a press on a button whose text is written anew meanwhile.
const relabel = (element, text) => element.textContent === text || (element.textContent = text)

const isCalm = matchMedia('(prefers-reduced-motion: reduce)')
const rise = box => isCalm.matches || box.animate([{ opacity: 0, translate: '0 4px' }, {}], { duration: 120, easing: 'ease-out' })

// Above the text, or below it when there is no room, or at the lower edge when the text fills all that can be seen.
function float(box, { scroll }, rect) {
  if (box.parentElement !== scroll) scroll.append(box)
  const isNew = box.hidden
  box.hidden = false
  const edge = scroll.getBoundingClientRect()
  const { scrollTop, clientHeight, clientWidth } = scroll
  const { offsetHeight: height, offsetWidth: width } = box
  const start = rect.top - edge.top + scrollTop
  const end = rect.bottom - edge.top + scrollTop
  const bottom = scrollTop + clientHeight
  const isInView = end > scrollTop && start < bottom
  const isAbove = start - GAP - height >= (isInView ? scrollTop : 0)
  const isBelow = !isAbove && (!isInView || end + GAP + height <= bottom)
  // One that stands above grows upwards while the user types.
  box.classList.toggle('below', isBelow)
  box.style.top = `${isAbove ? start - GAP : isBelow ? end + GAP : bottom - GAP}px`
  box.style.left = `${Math.max(GAP, Math.min((rect.left + rect.right - width) / 2 - edge.left, clientWidth - width - GAP))}px`
  if (isNew) rise(box)
}

const lowerEdge = ({ scroll }) => {
  const { left, right, bottom } = scroll.getBoundingClientRect()
  return { left, right, top: bottom, bottom }
}

function placeSelected() {
  selected = selectedParts()
  const rect = selected && boundsOf(selected.ranges)
  if (!rect) return void (at('selected').hidden = true)
  relabel(at('use'), selected.area.other.text)
  float(at('selected'), selected.area, rect)
}

function placeComment() {
  if (!open) return
  const ranges = rangesOf(open.quote)
  const rect = boundsOf(ranges)
  if (rect) float(at('comment'), open.quote.area, rect)
  // Its message is folded away, or it is in another chat.
  else if (ranges.length) at('comment').hidden = true
  else float(at('comment'), open.area, lowerEdge(open.area))
}

// A number at the corner of each quoted text, which opens the comment.
function placePins(area) {
  const { scroll } = area
  const edge = scroll.getBoundingClientRect()
  const pins = area.quotes.flatMap((quote, i) => {
    const rect = quote.area === area && quote !== open?.quote && boundsOf(rangesOf(quote))
    if (!rect) return []
    quote.pin ??= tint(button('', () => edit(area, quote), { className: 'pin' }), quote)
    relabel(quote.pin, String(i + 1))
    quote.pin.title = quote.comment || 'Add a comment'
    quote.pin.style.top = `${rect.top - edge.top + scroll.scrollTop}px`
    quote.pin.style.left = `${Math.min(rect.right - edge.left, scroll.clientWidth - 24)}px`
    return [quote.pin]
  })
  for (const pin of scroll.querySelectorAll('.pin')) if (!pins.includes(pin)) pin.remove()
  for (const pin of pins) if (!pin.isConnected) scroll.append(pin)
}

// Everything that stands at a text goes to where the text is now.
export function place() {
  const all = [...areas.flatMap(({ quotes }) => quotes), ...(open ? [open.quote] : [])]
  CSS.highlights?.set('quoted', new Highlight(...all.flatMap(rangesOf)))
  areas.forEach(placePins)
  placeSelected()
  placeComment()
}

// A box that scrolled out of sight comes back when a part of its text is still there.
function follow({ scroll }) {
  const edge = scroll.getBoundingClientRect()
  for (const [id, placeIt] of [['selected', placeSelected], ['comment', placeComment]]) {
    const box = at(id)
    if (box.hidden || box.parentElement !== scroll) continue
    const { top, bottom } = box.getBoundingClientRect()
    if (top >= edge.top && bottom <= edge.bottom) continue
    placeIt()
    if (!box.hidden && box.getBoundingClientRect().top !== top) rise(box)
  }
}

function drawCards(area) {
  area.cards.hidden = !area.quotes.length
  area.cards.replaceChildren(
    ...area.quotes.map((quote, i) => {
      const row = button('', () => edit(area, quote), { className: 'open', title: 'Show it and change the comment' })
      row.append(make('span', { textContent: `“${glance(quote.parts.map(({ said }) => said).join(' '))}”` }), quote.comment && make('b', { textContent: quote.comment }))
      const out = button('×', () => {
        if (open?.quote === quote) shut()
        area.quotes = area.quotes.filter(other => other !== quote)
        changed(area)
        area.input.focus()
      }, { className: 'out', ariaLabel: 'Take this quote out', title: 'Take this quote out' })
      return tint(make('li', {}, make('i', { textContent: i + 1 }), row, out), quote)
    }),
  )
}

function changed(area) {
  drawCards(area)
  area.cards.scrollTop = area.cards.scrollHeight
  place()
  area.onChange?.()
}

export function add(area, quote) {
  area.quotes = [...area.quotes, quote]
  changed(area)
}

function shut() {
  open = undefined
  at('comment').hidden = true
  place()
}

function edit(area, quote, isNew = false) {
  keep()
  // Before the comment opens, because the presses in it would close it.
  if (!isNew) reveal(quote)
  at('comment-on').textContent = glance(quote.parts.map(({ said }) => said).join(' '))
  at('comment-text').value = quote.comment
  open = { area, quote, isNew }
  place()
  at('comment-text').focus({ preventScroll: true })
}

// Opens what the text is folded into and scrolls to it.
function reveal(quote) {
  const [range] = rangesOf(quote)
  if (!range) return
  const element = elementOf(range.startContainer)
  const talk = element.closest('.between > ol')
  if (talk?.hidden) talk.previousElementSibling.click()
  const folded = element.closest('.folded')
  const { scroll } = quote.area
  const { top, bottom } = range.getBoundingClientRect()
  if (folded && bottom > folded.getBoundingClientRect().bottom - 64) folded.nextElementSibling.click()
  const edge = scroll.getBoundingClientRect()
  if (top < edge.top + 120 || bottom > edge.bottom - GAP) scroll.scrollTop += top - edge.top - scroll.clientHeight / 3
}

// The open comment becomes a card, or changes the one it has.
export function keep() {
  if (!open) return
  const { area, quote, isNew } = open
  quote.comment = at('comment-text').value.trim()
  shut()
  if (isNew) add(area, quote)
  else changed(area)
}

// Closes a comment in which nothing was written.
const leave = () => open && at('comment-text').value.trim() === open.quote.comment && shut()

// What the message says: each quote with its comment, and then what is in the box.
export const written = ({ quotes, input }) =>
  [...quotes.flatMap(({ parts, comment }) => [...parts.map(({ name, said }) => quote(name ?? 'Me', said)), comment]), input.value.trim()].filter(Boolean).join('\n\n')

// Empties the box and gives back what was in it.
export function empty(area) {
  const { quotes, input: { value } } = area
  area.quotes = []
  area.input.value = ''
  changed(area)
  return { quotes, value }
}

// Puts that in again, before anything new that is there by now.
export const joined = (...drafts) => ({ quotes: drafts.flatMap(({ quotes }) => quotes), value: drafts.map(({ value }) => value).filter(value => value.trim()).join('\n\n') })
export function fill(area, draft) {
  const { quotes, value } = joined(draft, { quotes: area.quotes, value: area.input.value })
  area.quotes = quotes
  area.input.value = value
  changed(area)
}

// Whether the user holds something in an area, so that it must not scroll by itself.
export const isHeld = ({ scroll }) => isPressing || ['selected', 'comment'].some(id => !at(id).hidden && at(id).parentElement === scroll)

function takeSelected() {
  const { area, ranges } = selected
  const parts = ranges.map(partOf)
  getSelection().removeAllRanges()
  return { area, parts, from: parts[0].from, comment: '' }
}

export function addArea(area) {
  area.quotes = []
  areas.push(area)
  let timer
  // Also the scrolling of a wide line inside.
  area.scroll.addEventListener('scroll', () => {
    clearTimeout(timer)
    timer = setTimeout(() => (follow(area), placePins(area)), SETTLE_MS)
  }, { capture: true, passive: true })
  area.input.addEventListener('focus', keep)
  const sizes = new ResizeObserver(place)
  sizes.observe(area.scroll)
  sizes.observe(area.list)
  return area
}

at('quote').addEventListener('click', () => {
  const { area } = selected
  edit(area, takeSelected(), true)
})
at('use').addEventListener('click', () => {
  const { other } = selected.area
  other.use(takeSelected())
})
// A press on the buttons must not take the selection away.
at('selected').addEventListener('mousedown', event => event.preventDefault())

at('comment').addEventListener('submit', event => {
  event.preventDefault()
  const { area } = open
  keep()
  area.input.focus()
})
at('comment-text').addEventListener('keydown', event => {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return
  event.preventDefault()
  at('comment').requestSubmit()
})
new ResizeObserver(() => open && !at('comment').hidden && placeComment()).observe(at('comment-text'))

document.addEventListener('pointerdown', event => {
  if (at('selected').contains(event.target)) return
  isPressing = true
  at('selected').hidden = true
})
for (const type of ['pointerup', 'pointercancel']) document.addEventListener(type, () => ((isPressing = false), placeSelected()))
document.addEventListener('selectionchange', placeSelected)
document.addEventListener('click', ({ target }) => target.closest('#comment, .pin, .composer, #selected') || leave())
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || event.isComposing || event.target.closest?.('dialog')) return
  at('selected').hidden = true
  if (!open) return
  const { area } = open
  shut()
  area.input.focus({ preventScroll: true })
})
