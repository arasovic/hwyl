// Plays the story. The words are in story.js and index.html, the looks in site.css.
import { agents } from './agents.js'
import { caption, copied, pulled, questions, resized, story, switched, words } from './story.js'

const page = document.getElementById('page')
const query = new URLSearchParams(location.search)
const alone = agents.filter(agent => agent.alone)
const agentOf = id => agents.find(agent => agent.id === id)

// ---- Time

const LARGE = 'cubic-bezier(.62, 0, .12, 1)', AHEAD = 'cubic-bezier(.36, 0, .1, 1)', SMALL = 'cubic-bezier(.3, .1, .1, 1)'
const reading = (text, word = 300) => 600 + word * text.trim().split(/\s+/).length

// `fast` skips every rest and movement: for Skip, ?at= and a second visit. `hurry` ends the rest of this moment.
let fast = false, hurry = () => {}
// Reading the height settles what changed until now. So nothing of it fades when `still` goes.
const hasten = on => { page.offsetHeight; fast = on; document.documentElement.classList.toggle('still', on) }

// A rest counts frames, so the show stands still while the tab is hidden. What it takes too long, the next one is shorter.
// `subject` counts what has begun: a show, or a talk after it. Nobody comes back from a rest of something older.
let late = 0, frame = 0, subject = 0
const wait = ms => fast ? null : new Promise(done => {
  const mine = subject
  hurry = () => mine === subject && done()
  let last = performance.now() - frame > 50 ? performance.now() : frame
  ms += late
  const next = now => {
    if (mine !== subject) return
    ms -= Math.min(now - last, 100)
    last = frame = now
    if (ms > 0) return requestAnimationFrame(next)
    late = Math.max(ms, -50)
    done()
  }
  if (ms < Infinity) requestAnimationFrame(next)
})

// ---- The versions. The real page lies at the bottom. The others are copies on top of it, each cut to its part of the screen.

const stage = document.createElement('div')
stage.className = 'versions'
document.body.append(stage)

let scheme, copies = [], borders = [], where = () => []
const versions = () => [page, ...copies.map(copy => copy.el)]
const every = (selector, change) => versions().forEach(version => version.querySelectorAll(selector).forEach(change))
const sideBySide = () => getComputedStyle(page).getPropertyValue('--versions').trim() === 'x'
const length = () => sideBySide() ? page.clientWidth : page.clientHeight

const part = (place, borders) => {
  const all = length(), from = borders[place - 1] ?? 0, rest = all - (borders[place] ?? all)
  return sideBySide() ? `inset(0 ${rest}px 0 ${from}px)` : `inset(${from}px 0 ${rest}px)`
}
const cut = to => { borders = to; for (const { el, place } of copies) el.style.clipPath = part(place, borders) }

// `where` tells where the borders are at this moment of the show, also after the window changed.
const put = now => { where = now; cut(where()) }

const dress = (el, look) => { el.classList.remove('light', 'dark'); el.classList.add(look) }
const paint = look => { scheme = look; dress(document.documentElement, look); dress(page, look) }

const split = () => {
  copies = alone.flatMap((agent, place) => agent.look === scheme ? [] : [{ agent, place, el: page.cloneNode(true) }])
  for (const { agent, el } of copies) {
    el.removeAttribute('id')
    el.classList.add('copy')
    agent.look === 'draft' ? el.classList.add('draft', agent.id) : dress(el, agent.look)
    el.inert = el.ariaHidden = true
  }
  stage.replaceChildren(...copies.map(copy => copy.el))
}

// ---- The parts of a chat

// The id of an agent is also its class, and theme.css has a color for it. A style in these strings would do nothing, the security policy of the site blocks it.
const mark = agent => `<svg class="mark ${agent.id}" viewBox="0 0 100 100" aria-hidden="true"><path d="${agent.mark}"/></svg>`
// With a `look` only the version that has it shows this name, see site.css.
const speaker = ({ look = '', from, to }) => {
  const agent = agentOf(from), name = agentOf(to)?.name ?? words.names[to]
  return agent
    ? `<p class="who ${look}"><b>${agent.name}</b>${to ? ` ${words.to} ${name}` : ''}</p><span class="tile ${agent.id} ${look}">${mark(agent)}</span>`
    : `<p class="who">${words.you}${to ? ` ${words.to} ${name} ${agents.map(mark).join('')}` : ''}</p>`
}
const message = ({ from, to, text, now, by = [{ from, to }] }, state = '') => `<li class="message ${from} ${state}" ${now ? `data-now="${now}"` : ''}>${by.map(speaker).join('')}<p class="text">${text}</p></li>`
const card = ({ from, ask }) => `<li class="need"><p>${words.wants(agentOf(from).name)}</p><code translate="no">${ask}</code><div><button type="button" class="yes">${words.yes}</button><button type="button" class="no">${words.no}</button></div></li>`

// ---- What is true on this screen

// The place of something on the page, and not where it is, because it can be on its way.
const spot = el => {
  const at = { x: 0, y: 0, width: el.offsetWidth }
  for (; el; el = el.offsetParent) { at.x += el.offsetLeft; at.y += el.offsetTop }
  return at
}
// Is everything on the page whole? Pi says so only if it is true, also while something moves.
const whole = () => document.documentElement.scrollWidth <= innerWidth
  && [...chat.children].every(row => row.matches('.gone') || row.offsetTop >= 0 && row.offsetTop + row.offsetHeight <= chat.clientHeight)
  && [...page.querySelectorAll('p, li, span, code, button, a')].every(el => {
    const { x, width } = spot(el)
    // Only while a sentence moves its triangle counts as something that does not fit.
    return el.closest('.gone, .measure') || (el.scrollWidth <= width + 1 || el.closest('.points')) && x >= 0 && x + width <= innerWidth
  })
// Some windows are too small for the show, like a small phone on its side. They get the finished page at once.
const tooSmall = () => page.offsetHeight > innerHeight + 1 || [...page.querySelectorAll('.windows')].some(row => row.scrollWidth > row.clientWidth)
const side = () => (pull.matches('.first') ? ['left', 'top'] : ['right', 'bottom'])[+!sideBySide()]
const facts = () => ({ width: innerWidth, height: innerHeight, whole: whole(), side: side(), finger: matchMedia('(pointer: coarse)').matches })

// ---- Movement. The page is laid out once, then only transform, opacity and clip-path change.

const travels = () => !fast && !matchMedia('(prefers-reduced-motion: reduce)').matches
const animate = (el, frames, ms, easing = SMALL, more) => fast ? null : el.animate(frames, { duration: ms, easing, fill: 'backwards', ...more })
const slide = (el, x, y, ms, easing) => {
  if (!travels()) return
  // In a large movement up and down is a little ahead of sideways. So messages are in line before they come together.
  if (x) animate(el, { transform: [`translateX(${x}px)`, 'none'] }, ms, easing)
  if (y) animate(el, { translate: [`0 ${y}px`, '0 0'] }, ms, easing === LARGE ? AHEAD : easing)
}
const appear = (el, delay = 0) => { slide(el, 0, 14, 420); animate(el, { opacity: [0, 1] }, 260, 'ease-out', { delay }) }
const leave = (el, ms, opacity = 0) => {
  const gone = () => el.remove(), going = animate(el, { opacity }, ms, 'ease-out', { fill: 'both' })
  going ? going.finished.then(gone, gone) : gone()
}
// In the show everything lands. On the finished page only what goes to an edge of the window, the picture of the app, and the lines of an older measuring.
// What fades goes on.
const land = () => {
  const all = page.matches('.showing')
  for (const running of document.getAnimations()) {
    const { target } = running.effect
    if (all || (target === pull || target === copies[0]?.el) && !running.id || target.closest('.app') || !resting && target.closest('.measure')) running.finish()
  }
}

// The oldest messages go when they do not fit any more, but never half of one.
// A bubble with two lines is only as wide as the longer one.
const fit = () => {
  every('.text', text => text.style.width = '')
  const widths = [...page.querySelectorAll('.text')].map(text => {
    const range = document.createRange()
    range.selectNodeContents(text)
    const lines = [...range.getClientRects()].map(line => line.width)
    return lines.length > 1 ? `${Math.ceil(Math.max(...lines)) + 2 * parseFloat(getComputedStyle(text).paddingLeft)}px` : ''
  })
  every('.text', (text, i) => text.style.width = widths[i])
  const out = [...page.querySelector('.messages').children].map(row => row.offsetTop < 0)
  every('.messages > li', (row, i) => {
    if (out[i] !== row.matches('.gone')) fade(row, { from: +out[i], to: +!out[i], soon: true })
    row.classList.toggle('gone', out[i])
  })
}

// Where everything is now, and the way from there to its new place after the page has changed.
const find = version => [...version.querySelectorAll('.install > *, .points li, .window > li, .messages li:not(.joining), .questions, footer, .again, .real')]
const box = el => (el.querySelector('.text') ?? el).getBoundingClientRect()
const places = () => {
  // The window changed in this very moment. That comes first, or both would move everything by the same way.
  listen()
  const before = new Map(find(page).map(el => [el, box(el)]))
  // What only fades goes on, by `fade` or by a transition of site.css.
  for (const version of versions()) for (const el of find(version)) for (const old of el.getAnimations()) if (old.id !== 'fade' && !old.transitionProperty) old.cancel()
  return before
}
const settle = (before, ms, easing, delay = 90) => {
  fit()
  const ways = find(page).map(el => {
    const was = before.get(el), is = box(el)
    return is.width && (was?.width ? [was.left - is.left, was.top - is.top] : !el.matches('.gone, .waiting') && 'new')
  })
  for (const version of versions()) find(version).forEach((el, i) => ways[i] === 'new' ? appear(el, delay) : ways[i] && slide(el, ...ways[i], ms, easing))
  remember()
}
// Changes the page, and lets everything that was there before glide to its new place.
const glide = (change, ms = 420, easing = SMALL) => {
  const before = places()
  change(before)
  settle(before, ms, easing)
}

// `from` is the place on the screen where a message comes from, if there is one. It begins at the right end of that, so that the window does not cut it.
const arrive = (html, from) => glide(before => {
  every('.messages > li', row => row.style.minHeight = '')
  every('.messages', list => list.insertAdjacentHTML('beforeend', html))
  if (from) before.set(chat.lastElementChild, { width: from.width, left: from.right - box(chat.lastElementChild).width, top: from.top })
})

// A border may cut a bubble in two, but it does not rest on the edge of one. Where the versions lie on top of each other
// it rests between two lines. `soon` are the messages that come while it rests.
const calm = (wanted, soon) => {
  const x = sideBySide(), list = page.querySelector('.messages'), top = list.getBoundingClientRect().top, taken = []
  const look = () => page.querySelectorAll(x ? '.messages :is(.text, .tile, .mark), .install, .install button' : '.page > :not(.messages, .points, .windows), .points .on, .messages > li').forEach(el => {
    const box = el.getBoundingClientRect(), [from, to] = x ? [box.left, box.right] : [box.top, box.bottom]
    if (to === from || list.contains(el) && box.top < top) return
    taken.push(...x ? [[from - 28, from + 28], [to - 28, to + 28]] : [[from - 3, to + 3]])
  })
  look()
  for (const step of soon) { list.insertAdjacentHTML('beforeend', message(step)); look() }
  for (const step of soon) list.lastElementChild.remove()
  // The last border first. The one before it keeps away from it, so that there is something to see between them.
  let next = length()
  return wanted.toReversed().map(want => {
    for (let away = 0; away < 160; away++) for (const at of [want - away, want + away]) {
      if (at < next - 50 && taken.every(([from, to]) => at <= from || at >= to)) return next = Math.round(at)
    }
    return next = Math.round(want)
  }).reverse()
}

// One above the other, the first version has the headline too. So the first third of the story ends lower there.
const spread = part => {
  const top = sideBySide() ? 0 : page.querySelector('.install').getBoundingClientRect().bottom / length()
  return Math.min(part * (1 + 2 * top), top + (1 - top) * part) * length()
}

const push = async (parts, soon, ms) => {
  const before = copies.map(({ el }) => el.style.clipPath)
  put(() => parts.some(part => part % 1) ? calm(parts.map(spread), soon) : parts.map(part => part * length()))
  if (travels()) copies.forEach(({ el }, i) => animate(el, { clipPath: [before[i], el.style.clipPath] }, ms, LARGE))
  // At the end it is so slow that the next thing can begin.
  await wait(ms * .72)
}

// ---- The strip. After the show the other version stays at its own edge of the screen. One border is left, and a handle moves it.

const pull = document.createElement('button')
pull.type = 'button'
const shift = way => sideBySide() ? `translateX(${way}px)` : `translateY(${way}px)`

// Where the border rests is where the handle stands, and that is in site.css.
const rest = () => {
  const [from, size] = sideBySide() ? [pull.offsetLeft, pull.offsetWidth] : [pull.offsetTop, pull.offsetHeight]
  return pull.matches('.first') ? from : from + size
}
const hang = ({ agent, place }) => {
  pull.className = `pull ${agent.look} ${place ? 'last' : 'first'}`
  pull.innerHTML = mark(agent)
  pull.ariaLabel = words.pull(agent.name)
  if (!pull.isConnected) stage.append(pull)
}
const hold = border => { cut([border]); pull.style.transform = shift(border - rest()) }
let halts = 0
const halt = () => { halts++; for (const one of [pull, copies[0].el]) for (const old of one.getAnimations()) old.cancel() }

// While something moves every version is a layer of its own (see site.css), so that no letter is drawn again in a frame.
const lift = on => document.documentElement.classList.toggle('moving', on)
// Is false if something newer came first. `halt` does not find a movement whose time is over but that has not said so yet, so it also counts.
const ended = ({ finished }, mine = halts) => finished.then(() => { if (mine !== halts) return false; lift(false); return true }, () => false)

// Keeps the handle at the border. Without it the browser moves the handle by itself, some frames ahead of the border, which it has to draw.
const TOGETHER = { composite: 'add' }

// Lets the border glide to another place. A hand on the handle stops it, then the answer is false.
const move = async (to, ms, easing, delay = 0) => {
  const [{ el }] = copies, clip = getComputedStyle(el).clipPath, stood = new DOMMatrix(getComputedStyle(pull).transform)
  halt()
  hold(to)
  lift(travels())
  if (!travels()) return true
  animate(el, { clipPath: [clip, el.style.clipPath] }, ms, easing, { delay })
  const way = new DOMMatrix(pull.style.transform).inverse().multiply(stood)
  return ended(animate(pull, { transform: [`${way}`, 'none'] }, ms, easing, { delay, ...TOGETHER }))
}

// The other version takes the page. What is left of the old one at the far edge is its strip from now on.
const over = async (ms, easing) => {
  unmeasure()
  const [copy] = copies, going = move(length() - rest(), ms, easing)
  if (travels()) animate(pull, { opacity: [1, 0] }, ms * .2, 'linear', { delay: ms * .8, fill: 'both' })
  // A new show has other copies.
  if (!await going || copies[0] !== copy) return
  // Now the real page puts on the other version, because the copy cannot be touched. The picture stays the same.
  const { el, agent: back, place } = copy, gone = alone.find(agent => agent.look === scheme)
  paint(back.look)
  dress(el, gone.look)
  copies = [{ el, agent: gone, place: 1 - place }]
  halt()
  hang(copies[0])
  hold(rest())
  remember()
  if (travels()) animate(pull, { transform: [shift((place ? -1 : 1) * (sideBySide() ? pull.offsetWidth : pull.offsetHeight)), 'none'] }, 350)
  // The line about the strip was true until now. If the setting has turned the page, somebody has to say so after it.
  every('[data-now=side]', row => { row.removeAttribute('data-now'); told = null })
  return [back.id, gone.id]
}
const turn = async (ms, easing) => {
  const both = await over(ms, easing)
  // After a question the strip says nothing, because somebody may read the answer.
  if (!both || page.matches('.asking')) return
  // They thank you once. If the page goes back in the middle of it, the rest is not true any more.
  if (!page.matches(':has([data-now=thanks])')) talk(pulled(scheme, ...both))
  else if (quiet !== subject) talk([])
}

let dragged = false
const release = () => { pull.onpointermove = pull.onpointerup = pull.onpointercancel = null }
pull.addEventListener('pointerdown', down => {
  // The menu of the browser would swallow the end of this pull.
  if (down.button || down.ctrlKey) return
  const at = event => sideBySide() ? event.clientX : event.clientY + scrollY
  const box = pull.getBoundingClientRect(), first = pull.matches('.first')
  const start = sideBySide() ? (first ? box.left : box.right) : (first ? box.top : box.bottom) + scrollY
  const ends = [rest(), length() - rest()].sort((a, b) => a - b), middle = sideBySide() ? innerWidth / 2 : scrollY + innerHeight / 2
  halt()
  unmeasure()
  hold(start)
  lift(true)
  pull.setPointerCapture(down.pointerId)
  dragged = false
  pull.onpointermove = event => {
    const way = at(event) - at(down)
    hold(Math.min(Math.max(start + way, ends[0]), ends[1]))
    // A finger is never quite still, so a very short way is still a click.
    dragged ||= Math.abs(way) > (down.pointerType === 'mouse' ? 3 : 10)
  }
  pull.onpointerup = pull.onpointercancel = () => {
    release()
    const passed = dragged && first === borders[0] > middle, way = Math.abs(borders[0] - (passed ? length() - rest() : rest()))
    const ms = 200 + 400 * way / length()
    passed ? turn(ms, SMALL) : move(rest(), ms, SMALL)
  }
})
// Without this the browser would drag a link that lies below the handle.
pull.addEventListener('mousedown', event => event.preventDefault())
// A click does the whole way. The one that ends a drag does not count.
pull.addEventListener('click', event => {
  if (!dragged || !event.detail) turn(1000, LARGE)
  dragged = false
})

// Shows once that the strip can be pulled, if the hand is not there already.
const nudge = () => {
  const [{ el, place }] = copies, way = place ? -10 : 10, clip = el.style.clipPath
  if (!travels() || borders[0] !== rest() || pull.getAnimations().length || pull.matches(':hover, :active')) return
  const easing = ['ease-out', 'ease-in-out']
  animate(el, { clipPath: [clip, part(place, [borders[0] + way]), clip], easing }, 800, 'linear')
  lift(true)
  ended(animate(pull, { transform: ['none', shift(way), 'none'], easing }, 800, 'linear', TOGETHER))
}

// ---- The talk after the show. Something newer ends it.

const chat = page.querySelector('.messages')
const kindOf = step => Object.keys(steps).find(kind => kind in step)
const act = (step, more) => steps[kindOf(step)]({ ...step, ...step.text && { text: typeof step.text === 'string' ? step.text : step.text(facts()) }, ...more })
// It answers the visitor, so a screen reader reads it out. The whole show would be too much for that.
// And it is faster than the show, because it stays there until the next question.
const say = async (step, pause = 400) => {
  if (page.matches('.showing')) return act(step)
  const mine = subject
  // Again for each answer, because `refresh` turns it off.
  chat.ariaLive = 'polite'
  if (pause) await wait(pause)
  await act(step, { less: 400, word: 170 })
  // The page can move in a step. When something newer has begun in that time, the rest is not said.
  if (mine !== subject) await new Promise(() => {})
}
const talk = async said => {
  subject++
  for (const step of said) await say(step)
  silence()
}
// A rest that goes on while the strip is on its way or in a hand.
const pause = async ms => { do await wait(ms); while (borders[0] !== rest() || pull.getAnimations().length) }
// Nobody speaks any more, after the show or a talk. Who has copied the command by now hears what comes after it.
let due, quiet
const silence = async () => {
  quiet = subject
  if (!due) return
  await pause(800)
  due = false
  if (!page.matches(':has([data-now=more]:not(.gone))')) say(copied(scheme), 0)
}

// Before the chat, so that a question that flies into it is on top, and the key that leaves the questions leads to the card.
chat.insertAdjacentHTML('beforebegin', `<div class="questions" role="group" aria-label="${words.questions}">${Object.keys(questions('dark')).map(text => `<button type="button">${text}</button>`).join('')}</div>`)
// Where a talk needs the room of other parts, those fade. site.css says which ones with `--seen`, but it does not fade them itself, because they also fade when
// the window changes, and of two fades of one part the lower one comes up when the other ends.
const asking = (on, late) => {
  const before = stood
  for (const version of versions()) version.classList.toggle('asking', on)
  remember()
  // A message can be too new for `before`.
  const ways = parts(page).map(el => [before, stood].map(({ places }) => places.get(el)?.seen ?? 1))
  for (const version of versions()) parts(version).forEach((el, i) => {
    const [from, to] = ways[i]
    if (from !== to) fade(el, { from, to, late, soon: true })
  })
}
let asker
const send = async button => {
  // The same question waits for the end of its answer. Another one takes its place.
  if (button === asker) return
  // Found by its place, because the browser may have translated its words.
  const at = [...button.parentElement.children].indexOf(button), [text, answers] = Object.entries(questions(scheme))[at]
  asker = button
  asking(true)
  every('.questions button', (one, i) => one.ariaDisabled = i === at || null)
  // The chat has one question and its answer. What was there before lies above, so nothing moves when it is gone.
  every('.gone', row => row.remove())
  arrive(message({ from: 'you', to: 'everyone', text }), button.getBoundingClientRect())
  every('.messages > li:last-child .who', who => animate(who, { opacity: [0, 1] }, 300, 'ease-out', { delay: 200 }))
  every('.messages > li:not(:last-child)', row => leave(row, 200))
  await talk(answers)
  asker = null
  every('.questions button', one => one.ariaDisabled = null)
}

// On a phone a talk takes the page, and this gives it back.
page.querySelector('.again').insertAdjacentHTML('afterend', `<button type="button" class="back">${words.back}</button>`)
const back = async () => {
  if (!page.matches('.asking')) return
  subject++
  asker = null
  told = setting()
  every('.questions button', one => one.ariaDisabled = null)
  every('.messages > li', row => leave(row, 150))
  asking(false, 120)
  // The last word of the story is about the place where the strip rests.
  await pause(400)
  await say(story(scheme).at(-1), 0)
  silence()
}

// ---- The size of the window

// Another shape of the page, like one column in place of two, moves everything at once, and the browser has done it when we hear of it.
// So does a window that jumps to another size. So the page remembers where everything stood, and on the finished page everything goes on from there,
// while the hand still moves the window.
const title = page.querySelector('h1'), foot = page.querySelector('footer'), install = page.querySelector('.install')
const parts = version => [...version.querySelectorAll('.logo, nav, h1 span, .about, .install, .points button, .messages > li, .questions, footer, .more, .measure > *')]
let stood, gliding
const remember = () => {
  // The old places are the right ones then.
  if (changed()) return
  const x = sideBySide(), words = [...title.children], next = words.findIndex((word, i) => i && word.offsetLeft === words[0].offsetLeft)
  // How many words the first line of the headline has.
  const first = next < 0 ? words.length : next
  stood = {
    // One line more in a message or in the footer is another shape too, and so is the command of a phone.
    x, first, tall: install.offsetHeight, wide: innerWidth, high: innerHeight, outer: outerWidth, shape: [x, first, ...[...chat.children, foot, install].map(el => el.offsetHeight)].join(),
    places: new Map(parts(page).map(el => {
      const at = spot(el), row = el.matches('.messages > li'), word = words.indexOf(el), large = el.matches('h1 span, .points button')
      // A message stands on its lower end, because it can get another line. The large letters change their size around their middle.
      return [el, { ...at, y: at.y + el.offsetHeight * (row ? 1 : large ? .5 : 0), row, word, large, seen: +(getComputedStyle(el).getPropertyValue('--seen') || 1) }]
    })),
    handle: [pull.offsetLeft + pull.offsetWidth / 2, pull.offsetTop + pull.offsetHeight / 2], strip: edge(side(), pull.matches('.first') ? borders[0] : length() - borders[0]),
  }
}
// The strip at one edge of the window. This is right in every size of it.
const edge = (side, px) => `inset(${['bottom', 'left', 'top', 'right'].map(at => at === side ? `calc(100% - ${px}px)` : 0).join(' ')})`

const TURN = 1000, GO = 200
// What would go through something else fades. It goes where it is seen now, `x` and `y` from its new place, and comes at the new one.
const fades = new WeakMap()
const fade = (el, { x = 0, y = 0, wide = 1, turn = 0, from = 1, to = 1, soon, late = 0, clipPath }) => {
  const old = fades.get(el), runs = old?.fade?.playState === 'running'
  // When the hand turns back an older one can still be on its way. What is seen of it stands at its old place, unless a new message has moved it on.
  // `stay` does not know that, because Firefox tells the opacity of the last frame.
  if (runs) from = getComputedStyle(el).opacity
  const stays = runs && +from && old.stay && old.stay.playState === 'running'
  if (stays) { x += old.x; y += old.y; wide *= old.wide; turn += old.turn }
  if (runs) { old.fade.cancel(); if (old.stay) old.stay.cancel() }
  if (!+from && !to && !runs) return
  // One that is almost at its place only comes back. All others wait until everything has moved.
  const back = clipPath ? stays : (soon || +from) && Math.hypot(x, y) < 20, hold = clipPath ? !back : x || y || turn || wide !== 1
  const at = clipPath ? { clipPath } : { translate: `${x}px ${y}px`, scale: wide, rotate: `${turn}deg` }
  fades.set(el, {
    x, y, wide, turn,
    // It changes its place in the middle of the time in which nobody sees it.
    stay: hold && animate(el, [at, back ? { translate: '0 0', scale: 1, rotate: '0deg' } : at], back ? GO : .35 * TURN, 'linear', { composite: clipPath ? 'replace' : 'add', id: 'stay' }),
    fade: animate(el, back ? { opacity: [from, to] } : { opacity: [from, 0, 0, to], offset: [0, GO / TURN, .5, 1] }, back ? GO : TURN, 'linear', { id: 'fade', delay: late }),
  })
}
const soften = () => {
  const before = stood
  remember()
  if (!before || page.matches('.showing') || !travels()) return
  const wider = innerWidth / before.wide, higher = innerHeight / before.high, step = Math.abs(innerWidth - before.wide)
  const jumps = Math.max(step, Math.abs(innerHeight - before.high)) >= 100
  // Somebody makes everything larger. That takes no time in any page.
  const zooms = outerWidth === before.outer && Math.abs(wider - 1) > .05 && Math.abs(wider - higher) < .005
  if (zooms || !jumps && before.shape === stood.shape) return
  // Only a word that moves is a box of its own, because Chrome does not find "chat for you" in boxes.
  const { classList } = document.documentElement
  classList.add('gliding')
  clearTimeout(gliding)
  gliding = setTimeout(() => classList.remove('gliding'), TURN)
  // These have other words or another form on a phone and in two columns.
  const turned = before.x !== stood.x, phone = before.tall !== stood.tall, others = [turned && '.measure *', phone && '.install', (turned || phone) && 'footer, .more'].filter(Boolean).join() || ':not(*)'
  const other = turned || before.first !== stood.first, ways = parts(page).map(el => {
    const was = before.places.get(el), is = stood.places.get(el)
    if (!was) return
    const x = was.x - is.x, beyond = (at, { wide, high }) => Math.max(at.x + Math.min(was.width, is.width) - wide, at.y - high) > 100
    return {
      // What only goes with a hand at the window does that at once, as always.
      ...is, x: Math.abs(x) <= step && !jumps ? 0 : x, y: was.y - is.y, wide: is.large || el === install && !phone ? was.width / is.width : 1,
      from: is.row ? +getComputedStyle(el).opacity : was.seen, to: is.row ? +!el.matches('.gone') : is.seen,
      // Nothing flies in from outside of the new window, or to a place that was outside of the old one, if it could go through something else.
      out: other && (beyond(was, stood) || beyond(is, before)),
    }
  })
  // On the way no message comes closer to the next one than it is in the end.
  let least = Infinity
  for (const way of ways.toReversed()) if (way?.row) {
    way.push = Math.max(way.y - least, 0)
    way.y = least = Math.min(least, way.y)
  }
  // The chat stays together. All of it fades if one message was outside, or if they need much more room than they had.
  const apart = ways.some(way => way?.row && way.from && (way.out || way.push > 30))
  // Words can glide from one line to two and back. With more lines, or from outside of the window, they would go through each other.
  const [stay, most] = [before.first, stood.first].sort((a, b) => a - b), cross = stay < most && (most < title.children.length || ways.some(way => way?.word >= stay && way.out))
  // From two columns to one everything goes down before it goes back. The other way it goes on before it goes up. At this pace no line of the headline touches another one.
  const pace = [TURN, 'cubic-bezier(.4, 0, .2, 1)'], [sideways, upright] = !turned ? [pace, pace] : stood.x
    ? [[480, 'cubic-bezier(.3, 0, .2, 1)'], [TURN, 'cubic-bezier(.75, 0, .3, 1)']]
    : [pace, [340, SMALL]]
  for (const version of versions()) parts(version).forEach((el, i) => {
    const way = ways[i]
    if (!way) return
    const { x, y, wide, from, to, out, row, word, large, push } = way
    // It adds to what is moving already, so a hand that turns back makes no jump.
    const go = (frames, pace) => animate(el, frames, ...pace, { composite: 'add' })
    if (apart && row) return fade(el, { ...way, y: y + push })
    if (push) go({ translate: [`0 ${push}px`, '0 0'] }, [240, SMALL])
    if (out || !from || !to || el.matches(others) || cross && word >= stay) return fade(el, way)
    if (x) go({ translate: [`${x}px 0`, '0 0'] }, sideways)
    if (y) go({ translate: [`0 ${y}px`, '0 0'] }, upright)
    if (Math.abs(wide - 1) > .03) go({ scale: [`${wide} ${large ? wide : 1}`, '1 1'] }, sideways)
  })
  if (!turned) return
  fade(copies[0].el, { clipPath: before.strip })
  // The handle at the side is the one at the top or the bottom, turned.
  const [x, y] = before.handle.map((at, i) => at - stood.handle[i])
  fade(pull, { x, y, turn: stood.x ? 90 : -90 })
}

// Lines as wide and as high as the window come in, and later they leave at the other end.
const LEAVE = 550 // They leave while the last words are read.
const measure = agent => {
  if (agent) for (const version of versions()) version.insertAdjacentHTML('beforeend', `<div class="measure ${agent}" aria-hidden="true"><i></i><span>${innerWidth}</span><i></i><span>${innerHeight}</span></div>`)
  every('.measure i', (line, i) => {
    const way = i % 2 ? 'translateY' : 'translateX'
    if (travels()) animate(line, { transform: agent ? [`${way}(-100%)`, 'none'] : `${way}(100%)` }, agent ? 1000 : LEAVE, LARGE, { fill: 'both' })
  })
  every('.measure span', number => animate(number, { opacity: agent ? [0, 1] : 0 }, 250, 'ease-out', { delay: agent ? 450 : 100, fill: 'both' }))
  // This fades nothing. It takes them away when the time is over.
  if (!agent) every('.measure', lines => leave(lines, LEAVE, 1))
}

// On the finished page Pi measures again when the window changes. The lines stay until it has come to rest and Pi has said its size.
// Nothing here may use `wait`. A talk can go on at the same time, and `hurry` has to end the rest of that one.
let width, height, resting
// The window has another size already, but we have not heard of it.
const changed = () => width !== innerWidth || height !== innerHeight
const unmeasure = () => { clearTimeout(resting); resting = null; measure() }
const remeasure = () => {
  const turned = width !== innerWidth
  width = innerWidth
  height = innerHeight
  // On a phone the bars of the browser come and go. That is no other window.
  const counts = page.matches('.open') && !query.has('at') && (turned || !matchMedia('(pointer: coarse)').matches)
  // What Pi said before was true then. Only its last word goes with the window, if nobody has spoken since.
  if (counts) every('[data-now=size], [data-now=again]:not(:last-child)', row => row.removeAttribute('data-now'))
  refresh()
  soften()
  if (!counts) return
  if (!resting) { measure(resized.from); remember() }
  clearTimeout(resting)
  resting = setTimeout(() => {
    // After a question Pi only measures, because somebody may read the answer.
    if (!page.matches('.asking, :has([data-now=again])')) arrive(message({ ...resized, text: resized.text(facts()) }))
    resting = setTimeout(unmeasure, 2000)
  }, TURN)
}

// Safari draws one picture of the new size before it says so. It also gives another size to who only looks closer.
const listen = () => { if (visualViewport.scale === 1 && changed()) remeasure() }

// ---- The setting of the screen. It decides who is right, so when it changes that is the other one.

// It asks a new object, because Chrome sends no `change` to one that was asked in the moment of the change.
const dark = matchMedia('(prefers-color-scheme: dark)'), setting = () => matchMedia(dark.media).matches ? 'dark' : 'light'
let told
const follow = async () => {
  // Every word of the show depends on it. So the sentence of now begins again, as if the screen had always been like this.
  if (page.matches('.showing')) return play(false, [...page.querySelectorAll('.points li')].findIndex(li => li.matches('.on')))
  if (app.open) picture(setting()).loading = 'eager'
  // The newest thing wins. A hand that holds the strip loses it, and a version that is still on its way goes back.
  release()
  if (!await (scheme === setting() ? move(rest(), 1000, LARGE) : over(1000, LARGE))) return
  // Said once, it stays right in each version. After a question only the look changes, as with the strip.
  if (told !== setting() && !page.matches('.asking, :has([data-now=look])')) talk([switched])
}

// ---- The steps of the story

let answer, start, opened

const steps = {
  async alone({ alone: text }) {
    const windows = alone.map(agent => `<ol class="window">${message({ from: 'you', text })}${message({ from: agent.id, text: agent.alone }, 'waiting')}</ol>`)
    for (const version of versions()) version.insertAdjacentHTML('beforeend', `<div class="windows">${windows.join('')}</div>`)
    put(() => [...page.querySelectorAll('.window')].slice(0, -1).map(one => sideBySide() ? one.offsetLeft + one.offsetWidth : one.offsetTop + one.offsetHeight))
    if (tooSmall()) { hasten(true); start = -1 }
    await wait(1000)
    for (const [i, agent] of alone.entries()) {
      for (const version of versions()) {
        const row = version.querySelectorAll('.window > li:last-child')[i]
        row.classList.remove('waiting')
        appear(row)
      }
      await wait(reading(agent.alone))
    }
    await wait(500)
  },

  async point({ point }) {
    every('.points li', (li, i) => { li.classList.toggle('on', i === point); li.classList.toggle('past', i < point) })
    if (point) await wait(150)
  },

  // Your messages become one, and the answers line up below it.
  async join({ join: to }) {
    const text = page.querySelector('.window .you .text').textContent
    glide(() => {
      for (const version of versions()) {
        const list = version.querySelector('.messages')
        list.innerHTML = message({ from: 'you', to, text })
        list.firstElementChild.classList.add('joining')
        for (const row of version.querySelectorAll('.window > li')) row.matches('.you') ? list.firstElementChild.append(row) : list.append(row)
        version.querySelector('.windows').remove()
      }
      push([1 / 3, 2 / 3], [], 1100)
    }, 1100, LARGE)
    every('.joining .you .who', who => animate(who, { opacity: [1, 0] }, 300, 'ease-out', { fill: 'both' }))
    every('.joining > .who', who => animate(who, { opacity: [0, 1] }, 400, 'ease-out', { delay: 800 }))
    await wait(1100)
    every('.joining .you', ghost => ghost.remove())
    every('.joining', row => row.classList.remove('joining'))
    // One chat now. That has to be seen before somebody speaks in it.
    await wait(600)
  },

  async measure({ measure: agent }) {
    measure(agent)
    if (!agent) await wait(LEAVE)
  },

  async ask(step) { answer = null; arrive(card(step)) },

  // In the show the script presses the button if you do not.
  async answered({ answered: command, ...after }) {
    if (!answer) await wait(page.matches('.showing') ? 3000 : Infinity)
    if (!answer) {
      every('.yes', button => button.classList.add('press'))
      await wait(450)
    }
    if (!answer) page.querySelector('.yes').click()
    const need = page.querySelector('.need'), height = need.offsetHeight
    // Who pressed it with the keyboard would be thrown out of the page with the button.
    if (need.contains(document.activeElement)) (asker ?? page.querySelector('.again')).focus()
    // The card becomes a line that says how it ended.
    every('.need', old => {
      const line = document.createElement('li')
      line.className = 'note'
      line.style.minHeight = `${height}px`
      line.innerHTML = `<p>${words.answered[answer]} <code translate="no">${command}</code></p>`
      old.replaceWith(line)
      if (fast) return
      line.append(old)
      animate(line.firstElementChild, { opacity: [0, 1] }, 250, 'ease-out', { delay: 130 })
      leave(old, 160)
    })
    await wait(450)
    for (const step of after[answer]) {
      await say(step)
      // A hand can hold the page back. Then nobody has won.
      if (step.over && copies[0].agent.id === step.over) return
    }
  },

  async end({ end }) {
    // It has ended by itself.
    if (!fast) {
      opened = performance.now()
      if (!query.has('at')) memory('seen')
    }
    const skip = page.querySelector('.again'), focused = skip === document.activeElement
    glide(() => {
      for (const version of versions()) version.classList.replace('showing', 'open')
      every('.again', button => button.textContent = again)
      every('.points button', button => button.disabled = false)
    })
    // A phone has no "Watch it again", the first sentence does the same.
    if (focused && !skip.offsetWidth) page.querySelector('.points button').focus()
    const winner = alone.findIndex(agent => agent.look === scheme)
    copies = copies.filter(copy => copy.agent.id === end).map(copy => ({ ...copy, place: +(copy.place > winner) }))
    stage.replaceChildren(copies[0].el)
    hang(copies[0])
    hold(copies[0].place ? length() + pull.offsetWidth : -pull.offsetWidth)
    where = () => [rest()]
    // Not after a rest of the show, because you can already ask something, and that ends the rest.
    move(rest(), 700, LARGE, 300)
    await wait(700)
  },

  // You can give it the page by hand too, before you answer.
  async over({ over: agent }) { if (copies[0].agent.id === agent) await over(1000, LARGE) },

  // Last, because a question has a `from` too.
  async from({ borders, soon, less = 0, word, ...said }) {
    arrive(message(said))
    await wait(reading(said.text, word) - less)
    if (borders) await push(borders, soon, borders.some(part => part % 1) ? 900 : 1200)
  },
}

// ---- Play

const again = page.querySelector('.again').textContent
// Who saw the show or skipped it gets the finished page next time. A browser can forbid to remember that.
const memory = value => { try { return value ? localStorage.setItem('hwyl-show', value) : localStorage.getItem('hwyl-show') } catch {} }

// `from` is a sentence of the page, counted from 0. The show begins at its part then, and everything before that has happened already.
const play = async (quick, from = -1) => {
  subject++
  const finished = page.matches('.open'), before = places(), was = [...borders, length()]
  // From the finished page the other versions come in from the edge where the strip was.
  const enter = () => {
    settle(before, 420, SMALL, 200)
    if (travels()) for (const { el, place } of copies) animate(el, { clipPath: [part(place, was), el.style.clipPath] }, 900, LARGE)
  }
  // The stage is set at once, so nothing of the finished page fades out on it.
  hasten(true)
  paint(told = setting())
  chat.ariaLive = 'off'
  chat.replaceChildren()
  page.querySelector('.windows')?.remove()
  unmeasure()
  page.classList.remove('open', 'asking')
  page.classList.add('showing')
  asker = null
  for (const el of page.querySelectorAll('.points li, .questions button')) { el.className = ''; el.ariaDisabled = null }
  for (const sentence of page.querySelectorAll('.points button')) sentence.disabled = true
  page.querySelector('.again').textContent = words.skip
  split()
  hasten(quick || from >= 0)
  const all = story(scheme)
  // The first part begins with everybody alone, because the sentence is about the way out of that.
  start = from > 0 ? all.findIndex(step => step.point === from) : from
  for (const [i, step] of all.entries()) {
    const next = all.slice(i + 1).filter(step => 'text' in step)
    // To follow the show in the performance panel of the browser, or in a test.
    performance.mark(kindOf(step))
    const going = act(step, { soon: next.slice(0, next.findIndex(step => step.borders) + 1), less: all[i + 1]?.measure === false ? LEAVE : 0 })
    if (!i && finished) enter()
    await going
    if (step.at && step.at === query.get('at')) { hasten(false); await wait(Infinity) }
    if (i !== start) continue
    // There is a moment to see where we are.
    hasten(false)
    enter()
    await wait(from ? 1300 : 2600)
  }
  hasten(false)
  silence()
  if (quick) return
  await wait(2000)
  nudge()
}

const skip = () => { land(); hasten(true); hurry() }

// The second half of a double tap does nothing, because something else can be in that place by then. A phone may count it as a first one.
let tapped = {}
const once = event => {
  const { timeStamp: at, clientX: x, clientY: y, detail } = event
  // This one was for Skip, and the show has just ended by itself.
  const late = at - opened < 400 && event.target.closest('.more')
  // The keyboard, or the show that presses "Allow" itself. That is nowhere, and the last tap still counts.
  if (!detail && !late) return
  const twice = detail > 1 || at - tapped.at < 400 && Math.hypot(x - tapped.x, y - tapped.y) < 20
  tapped = { at, x, y }
  if (!twice && !late) return
  event.preventDefault()
  event.stopImmediatePropagation()
}
page.addEventListener('click', once, true)

page.addEventListener('click', event => {
  const button = event.target.closest('button')
  if (button?.matches('.yes, .no')) { answer ??= button.matches('.yes') ? 'yes' : 'no'; hurry() }
  if (button?.matches('.questions button')) send(button)
  if (button?.matches('.back')) {
    if (button === document.activeElement) page.querySelector('.questions button').focus()
    back()
  }
  if (button?.matches('.again, .points button')) {
    if (page.matches('.showing')) { memory('seen'); return skip() }
    const focused = button === document.activeElement
    scrollTo(0, 0)
    play(false, [...page.querySelectorAll('.points button')].indexOf(button))
    // Nobody can press a sentence while the show plays. So the keyboard goes on with Skip, which a phone has only then.
    if (focused) page.querySelector('.again').focus({ preventScroll: true })
  }
})

// The command can be copied at any time. If the browser refuses, it is selected and the button says so.
const button = page.querySelector('.install button'), command = page.querySelector('.install code'), label = button.textContent
let relabel
button.addEventListener('click', async () => {
  const say = text => every('.install button', button => button.textContent = text)
  try { await navigator.clipboard.writeText(command.textContent); say(words.copied) }
  catch { getSelection().selectAllChildren(command); say(words.refused) }
  clearTimeout(relabel)
  relabel = setTimeout(say, 2000, label)
  due = true
  if (quiet === subject) silence()
})

// The real app. A picture of it takes the page from the middle to both sides, as a version does when it wins, and gives it back the same way.
const app = document.querySelector('.app'), link = page.querySelector('.real')
app.lastElementChild.insertAdjacentHTML('beforebegin', `<ol>${message(caption)}</ol>`)
const picture = (look = scheme) => app.querySelector(`.for-${look}`)
const open = async event => {
  // In a new tab the link is a link.
  if (event.metaKey || event.ctrlKey || event.shiftKey) return
  event.preventDefault()
  app.showModal()
  // It waits for the picture, but not for longer than a second.
  await Promise.race([picture().decode().catch(() => {}), new Promise(done => setTimeout(done, 1000))])
  if (app.open) app.classList.add('wide')
}
const close = async () => {
  app.classList.replace('wide', 'going')
  await Promise.allSettled(app.getAnimations().map(one => one.finished))
  app.close()
}
app.addEventListener('close', () => app.classList.remove('wide', 'going'))
app.addEventListener('cancel', event => { event.preventDefault(); close() })
// A click on the picture does not close it, because somebody may try the buttons in there.
app.addEventListener('click', once, true)
app.addEventListener('click', event => { if (event.target.matches('.app.wide, .app button')) close() })

// The copies cannot be touched, so they show what happens to the real buttons below them.
let down
for (const type of ['pointerover', 'pointerout', 'pointerdown', 'pointerup', 'pointercancel', 'focusin', 'focusout']) page.addEventListener(type, ({ target }) => {
  if (type === 'pointerdown') down = target.closest('a, button')
  if (/^pointer(out|up|cancel)$/.test(type)) down = null
  const now = [...page.querySelectorAll('a, button')].map(el => ({ hover: el.matches(':hover'), press: el === down, focus: el.matches(':focus-visible') }))
  for (const version of versions()) version.querySelectorAll('a, button').forEach((el, i) => { for (const name in now[i]) el.classList.toggle(name, now[i][name]) })
})

// Another size of the window, a turned phone, or the fonts came late: what moves lands, and everything gets its place again.
const refresh = () => {
  fit()
  land()
  every('.measure span', (number, i) => number.textContent = [innerWidth, innerHeight][i])
  // New numbers in an old message are no answer.
  chat.ariaLive = 'off'
  // Asked once, because a new text does not fit until it is measured below.
  const is = facts()
  for (const { now, text } of [...story(scheme), resized]) if (now) every(`[data-now=${now}] .text`, el => el.textContent = text(is))
  fit()
  land()
  put(where)
  if (!page.matches('.showing')) pull.style.transform = 'none'
  else if (!query.has('at') && tooSmall()) skip()
}

// A browser that is too old keeps the finished page. site.css asks for the same CSS.
if (CSS.supports('(color: light-dark(red, red)) and (width: round(1px, 1px))')) {
  // Safari can be here before the style sheets. Without them nothing has its place, and it looks as if somebody already reads the page.
  await Promise.all([...document.querySelectorAll('[rel=stylesheet]')].map(one => one.sheet ?? new Promise(done => one.onload = done)))
  // These visitors have the finished page at once.
  const quick = query.has('at') || !!memory() || matchMedia('(prefers-reduced-motion: reduce)').matches
  // The opening is seen with the right letters or not at all, and only then it is known if it fits. After 3 s the finished page
  // is there anyway (see site.css) and somebody reads it. Then the show waits for "Watch it again".
  if (!quick) await Promise.race([document.fonts.ready, page.getAnimations()[0]?.finished])
  const seen = getComputedStyle(page).visibility === 'visible'
  document.documentElement.classList.add('plays')
  for (const sentence of page.querySelectorAll('.points li')) sentence.innerHTML = `<button type="button" aria-description="${words.watch}">${sentence.innerHTML}</button>`
  // Every word of the headline can go to another line. A screen reader still reads one sentence.
  title.ariaLabel = title.textContent
  title.innerHTML = title.textContent.split(' ').map(word => `<span aria-hidden="true">${word}</span>`).join(' ')
  link.addEventListener('click', open)
  // Who comes near the link gets the picture already.
  for (const sign of ['pointerenter', 'focus']) link.addEventListener(sign, () => picture().loading = 'eager')
  width = innerWidth
  height = innerHeight
  addEventListener('resize', remeasure)
  dark.addEventListener('change', follow)
  new ResizeObserver(listen).observe(page)
  // A page that the browser kept while you were away can come back with a movement paused behind its end. So the time is set too.
  let paused = []
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) paused = document.getAnimations().map(one => [one, one.currentTime])
    for (const [one, at] of paused) {
      if (document.hidden) one.pause()
      else if (one.playState === 'paused') { one.currentTime = at; one.play() }
    }
  })
  play(quick || seen)
  document.fonts.ready.then(() => { refresh(); remember() })
}
