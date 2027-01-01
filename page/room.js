import { at, button, make, mark, paint } from './dom.js'
import { addressOf, asideAt, isWorking, newsOf, reach, waitsIn } from './news.js'
import { add, addArea, empty, fill, isHeld, joined, keep, written } from './quotes.js'
import { blocks, inline, rows, unquoted } from './text.js'

const POLL_MS = 1000
const SLOW_MS = 120_000
// An answer of more rows is folded. The user's own text of more rows is no headline.
const LONG_ROWS = 24
const HEADLINE_ROWS = 3
const USER = 'user'

// This close to the end, the page goes on with what comes.
const END_PX = 80

// Later a stranger could have the port, and its font could draw a command as another one.
document.fonts.load('1em "JetBrains Mono"')

// The address is #key/chat. No chat means the page for a new one. 'hwyl open' gives a code that gets the key once.
const [secret, firstChat = ''] = location.hash.slice(1).split('/')
const key = secret.startsWith('code=') ? await trade(secret.slice(5)) : secret
const list = at('messages')
const scroll = at('scroll')
const box = at('text')
const chatArea = addArea({ scroll, list, input: box, cards: at('quotes'), onChange: () => drawTo(), other: { text: 'Ask in side chat', use: openAside } })
const asideArea = addArea({ scroll: at('aside-scroll'), list: at('aside-messages'), input: at('aside-text'), cards: at('aside-quotes'), other: { text: 'Use in chat', use: useInChat } })

let here = firstChat
// The project of the next new chat.
let folder = localStorage.getItem('folder') ?? ''
let state = { projects: [], chats: [], members: [], asks: [], tools: [], names: {}, count: 0 }
const messages = new Map()
// What is on the page: a row for each message, and a fold for each talk between agents, by the id of its first message.
const drawn = new Map()
const folds = new Map()
let sending
// Who gets the next message, by chat. In a new chat these are tools.
const chosen = new Map()
const team = new Set()
// When the user last looked at each chat, and at each side chat. On the first visit nothing counts as new.
const seen = JSON.parse(localStorage.getItem('seen') ?? '{}')
let isFirstVisit = !localStorage.getItem('seen')
// The model and level of the next agent the user starts, by tool.
const choices = JSON.parse(localStorage.getItem('choices') ?? '{}')
// The same for the side chat, when it is not that of the agent.
const asideChoices = JSON.parse(localStorage.getItem('asideChoices') ?? '{}')

async function trade(code) {
  const answer = await fetch('/api/key', { method: 'POST', body: JSON.stringify({ code }) })
  const { key = '' } = await answer.json()
  history.replaceState(null, '', addressOf(key, ''))
  return key
}

const api = (...what) => reach(location, key, ...what)

// For what starts an agent. In a folder that has none yet, the user is asked first.
async function start(path, value) {
  try {
    return await api('POST', path, value())
  } catch (error) {
    if (!error.untrusted) throw error
    if (!(await isTrusting(error.untrusted))) throw new Error('No agent was started, because you do not trust that folder.')
    await api('POST', 'trust', { path: error.untrusted })
    // The models were those of the home folder. Now the project has its say, unless the user chose one.
    offers.clear()
    return api('POST', path, value())
  }
}

// One question after the other, so that a yes counts only for the folder that is shown.
let lastQuestion = Promise.resolve()
const isTrusting = path => (lastQuestion = lastQuestion.then(() => {
  const dialog = at('trust-dialog')
  at('trust-path').textContent = path
  dialog.returnValue = ''
  dialog.showModal()
  return new Promise(resolve => dialog.addEventListener('close', () => resolve(dialog.returnValue === 'yes'), { once: true }))
}))

function showAddress() {
  const address = addressOf(key, here)
  // Browsers limit how often a page may do this.
  if (location.href !== location.origin + address) history.replaceState(null, '', address)
}

const toolOf = id => id.split('-')[0]
const titleOf = tool => state.names?.[tool] ?? tool[0].toUpperCase() + tool.slice(1)
const listed = names => new Intl.ListFormat('en').format(names)

// What a tool offers in a folder, and what it uses when nobody chooses. Asked when it is first shown.
const offers = new Map()
function offerOf(tool, cwd) {
  const id = tool + ' ' + cwd
  if (!offers.has(id)) {
    offers.set(id, { default: {}, models: [], isLoading: true })
    const ask = async () => {
      const offer = await api('GET', 'models?' + new URLSearchParams({ tool, cwd })).catch(error => ({ default: {}, models: [], trouble: error.message }))
      // Some tools need seconds.
      if (offer.isLoading) return setTimeout(ask, POLL_MS)
      offers.set(id, offer)
      redraw()
    }
    ask()
  }
  return offers.get(id)
}

// What an agent runs with: the user's choice, or else what its own settings say.
function setting(tool, cwd, choice = {}) {
  const offer = offerOf(tool, cwd)
  const model = choice.model ?? offer.default.model
  const info = offer.models.find(({ id }) => id === model)
  const effort = choice.effort ?? offer.default.effort
  return { offer, model, name: info?.name ?? model, efforts: info?.efforts ?? [], effort: info && !info.efforts.includes(effort) ? undefined : effort }
}
// The level stands on its own, so that a long name does not push it out of sight.
const describe = ({ offer, name, effort }) => make('small', { className: 'runs' }, make('span', { textContent: name ?? (offer.isLoading ? 'Loading…' : 'Choose a model') }), effort && make('span', { textContent: ', ' + effort }))
const folderHere = () => chatOf(here)?.cwd ?? folder
function choiceFor(tool) {
  const { model, effort } = setting(tool, folderHere(), choices[tool])
  return { tool, model, effort }
}

const chatOf = id => state.chats.find(chat => chat.id === id)
const teamHere = () => state.members.filter(member => member.chat === here)
const memberOf = id => state.members.find(member => member.id === id)

// "codex-2" reads "Codex 2". A name from another chat says which.
const nameFrom = (label, handle, tool) => label + handle.slice(tool.length).replace('-', ' ')
const place = chat => (chat && chat !== here && chatOf(chat) ? ` in “${chatOf(chat).title}”` : '')
function nameOf(id) {
  if (id === USER) return 'you'
  const member = memberOf(id)
  return member ? nameFrom(member.label, member.handle, member.tool) + place(member.chat) : titleOf(toolOf(id))
}

const words = text => drawInline(inline(text))
const drawInline = parts =>
  parts.map(part => {
    if (typeof part === 'string') return part
    if (part.type === 'code') return make('code', { textContent: part.text, title: part.title ?? '' })
    if (part.type === 'link') return make('a', { href: part.target, target: '_blank', rel: 'noreferrer', textContent: part.text })
    return make(part.type, {}, ...drawInline(part.parts))
  })

const drawBlock = {
  text: ({ text }) => make('p', {}, ...words(text)),
  heading: ({ text }) => make('h4', {}, ...words(text)),
  code: ({ text }) => make('pre', { textContent: text }),
  rule: () => make('hr'),
  quote: ({ blocks }) => make('blockquote', {}, ...drawBlocks(blocks)),
  list: ({ isNumbered, start, items }) => make(isNumbered ? 'ol' : 'ul', {}, ...items.map((item, i) => make('li', isNumbered ? { value: start + i } : {}, ...drawBlocks(item)))),
  table: ({ head, rows }) => make('div', { className: 'table' }, make('table', {}, make('tr', {}, ...head.map(cell => make('th', {}, ...words(cell)))), ...rows.map(row => make('tr', {}, ...row.map(cell => make('td', {}, ...words(cell))))))),
}
const drawBlocks = list => list.map(block => drawBlock[block.type](block))
const drawText = text => make('div', { className: 'text' }, ...drawBlocks(blocks(text)))

// A long text is folded, with a button to open it.
function drawLong(text) {
  const content = drawText(text)
  if (rows(text) <= LONG_ROWS) return [content]
  const more = button('Show the rest', () => {
    const isFolded = content.classList.toggle('folded')
    more.textContent = isFolded ? 'Show the rest' : 'Show less'
    if (isFolded) content.closest('.message').scrollIntoView({ block: 'nearest' })
  }, { className: 'more' })
  content.classList.add('folded')
  return [content, more]
}

function time(ms) {
  const date = new Date(ms)
  const isToday = date.toDateString() === new Date().toDateString()
  return make('time', { dateTime: date.toISOString(), textContent: date.toLocaleString([], { ...(!isToday && { month: 'short', day: 'numeric' }), hour: '2-digit', minute: '2-digit' }) })
}

function ago(ms) {
  const minutes = Math.max(0, Math.round((Date.now() - ms) / 60_000))
  return minutes < 1 ? 'just now' : minutes < 60 ? `${minutes} min ago` : minutes < 1440 ? `${Math.round(minutes / 60)} h ago` : `${Math.round(minutes / 1440)} d ago`
}

const lasting = ms => (ms < 60_000 ? `${Math.max(0, Math.floor(ms / 1000))} s` : ms < 3_600_000 ? `${Math.floor(ms / 60_000)} min` : `${Math.floor(ms / 3_600_000)} h`)
// How long something goes on. Counted in place, because the rows are only drawn again when something changed.
function elapsed(since) {
  const element = make('time', { className: 'elapsed', textContent: lasting(Date.now() - since) })
  element.dataset.since = since
  return element
}
const countOn = () => document.querySelectorAll('.elapsed').forEach(element => (element.textContent = lasting(Date.now() - element.dataset.since)))

const PASS = /^\W*PASS\W*$/
const QUESTION = /^\W*QUESTION FOR USER:\s*(.+?)\s*(?:\[([^\]]+)\])?\W*$/m
function questionOf({ text }) {
  const [, question, choices] = QUESTION.exec(text) ?? []
  return question && { question: question.replace(/\*+$/, ''), choices: choices?.split('|').map(choice => choice.trim()).filter(Boolean) ?? [] }
}

function draw(message) {
  const row = drawRow(message)
  row.dataset.id = message.id
  if (message.from !== USER) row.dataset.from = message.from
  return row
}

function drawRow(message) {
  const { from, to, text, status } = message
  if (from === USER) {
    const target = message.everyone ? 'everyone' : listed(to.map(nameOf))
    const own = unquoted(text)
    const isHeadline = rows(own) <= HEADLINE_ROWS && !own.includes('```')
    return make('li', { className: `message me${isHeadline ? ' headline' : ''}` }, make('header', {}, `You to ${target}, `, time(message.at)), ...drawLong(text))
  }
  const tool = toolOf(from)
  const own = nameFrom(message.name ?? titleOf(tool), message.handle ?? tool, tool)
  const name = own + place(message.chat)
  if (PASS.test(text)) return make('li', { className: 'quiet', textContent: `${name} has nothing to add` })
  if (status === 'undelivered') return make('li', { className: 'quiet', textContent: `This did not reach ${name}. ${text}` })
  if (status === 'aborted') return make('li', { className: 'quiet', textContent: `${name} stopped. ${text === 'Stopped.' ? '' : text}` })
  const asked = questionOf(message)
  const head = make('header', { title: message.title ?? '' }, make('b', { textContent: own }), place(message.chat) && make('span', { textContent: place(message.chat).trim() }), to[0] !== USER && make('span', { textContent: `to ${nameOf(to[0])}` }), time(message.at))
  return make('li', { className: `message${status && status !== 'answer' ? ' bad' : ''}` }, mark(tool), make('div', {}, head, ...drawLong(asked ? text.replace(QUESTION, '') : text), asked && make('p', { className: 'question' }, ...words(asked.question))))
}

// What agents say to each other is folded into one line, which opens.
function makeFold() {
  const element = make('li', { className: 'between' })
  const talk = make('ol', { hidden: true })
  const line = button('', () => {
    talk.hidden = !talk.hidden
    line.setAttribute('aria-expanded', !talk.hidden)
  })
  line.setAttribute('aria-expanded', false)
  element.append(line, talk)
  const fill = said => {
    const people = [...new Set(said.flatMap(({ from, to }) => [from, ...to]))]
    const ms = said.at(-1).at - said[0].at
    line.replaceChildren(...people.map(id => mark(toolOf(id))), make('span', {}, `talked${ms < 60_000 ? '' : ' for ' + lasting(ms)}. `, make('u', { textContent: said.length > 1 ? `Read ${said.length} messages` : 'Read the message' })))
    line.title = listed(people.map(nameOf))
    put(talk, said.map(({ id }) => drawn.get(id)))
  }
  return { element, fill }
}

// Moves only what is not in its place, so that a selection and an open fold survive.
function put(parent, rows) {
  rows.forEach((row, i) => parent.children[i] === row || parent.insertBefore(row, parent.children[i] ?? null))
  while (parent.children.length > rows.length) parent.lastChild.remove()
}

function drawMessages() {
  const rows = []
  let talk
  const endTalk = () => {
    if (!talk) return
    const [{ id }] = talk
    if (!folds.has(id)) folds.set(id, makeFold())
    folds.get(id).fill(talk)
    rows.push(folds.get(id).element)
    talk = undefined
  }
  for (const message of [...messages.values()].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    if (!drawn.has(message.id)) drawn.set(message.id, draw(message))
    if (message.from !== USER && message.to[0] !== USER) {
      talk = [...(talk ?? []), message]
      continue
    }
    endTalk()
    rows.push(drawn.get(message.id))
  }
  endTalk()
  put(list, sending ? [...rows, sending] : rows)
}

function forget() {
  for (const known of [messages, drawn, folds]) known.clear()
  list.replaceChildren()
}

// The sidebar: projects and their chats.
const isWaitingFor = chat => waitsIn(state, chat.id).length > 0
const isDone = chat => !isWorking(state, chat.id) && chat.at > (seen[chat.id] ?? 0)
const sideOf = chat => `${chat} side`
const hasDraft = chat => [...unsent.values()].some(drafts => drafts.get(chat.id)?.quotes.length || drafts.get(chat.id)?.value.trim())
const hasAnswer = chat => asideAt(state, chat.id) > (seen[sideOf(chat.id)] ?? 0)

function drawChat(chat) {
  const agents = state.members.filter(member => member.chat === chat.id)
  const asks = isWaitingFor(chat)
  const row = button('', () => go(chat.id), { className: `chat${asks ? ' asking' : ''}`, title: chat.title })
  // Elsewhere only those who work are of interest.
  row.append(make('span', { textContent: chat.title }), ...(hasDraft(chat) ? [make('em', { textContent: 'Draft' })] : []), ...agents.filter(({ pending }) => pending || chat.id === here).slice(0, 5).map(({ tool, pending }) => mark(tool, pending)))
  if (asks || isDone(chat) || hasAnswer(chat)) row.append(make('i', { title: asks ? 'Waits for you' : isDone(chat) ? 'Done' : 'The side chat has an answer' }))
  row.setAttribute('aria-current', chat.id === here)
  return row
}

function drawProjects() {
  const groups = state.projects.map(project => ({ ...project, chats: state.chats.filter(chat => chat.cwd === project.path) }))
  at('projects').replaceChildren(
    ...groups.map(({ path, name, chats }) =>
      make(
        'section',
        { className: 'project' },
        make('header', { title: path }, make('span', { textContent: name }), !chats.length && button('×', () => attempt(() => api('DELETE', 'projects', { path })), { title: 'Take this project off the list' }), button('+', () => go('', path), { title: `New chat in ${name}` })),
        ...(chats.length ? chats.map(drawChat) : [make('p', { textContent: 'No chats yet' })]),
      ),
    ),
  )
}

// What the user is asked: the OK for a command, or the question at the end of an answer.
const asksHere = () => state.asks.filter(ask => memberOf(ask.member)?.chat === here)
const questionsHere = () => teamHere().filter(({ isAsking }) => isAsking).map(({ id }) => [...messages.values()].findLast(({ from, to, replyTo }) => from === id && replyTo && to[0] === USER)).filter(message => message && questionOf(message))

function needCard(id, title, ...content) {
  return make('li', { className: 'need' }, make('p', {}, mark(toolOf(id)), make('b', { textContent: title })), ...content)
}

function askCard(ask) {
  const { id, label } = memberOf(ask.member)
  const settle = choice => attempt(() => api('POST', 'asks', { id: ask.id, choice }))
  const title = ask.title.startsWith(label) ? nameOf(id) + ask.title.slice(label.length) : `${nameOf(id)}: ${ask.title}`
  const buttons = make('div', {}, button('Allow', () => settle('yes'), { className: 'main' }), button('No', () => settle('no')))
  const detail = make('pre', { textContent: ask.detail, tabIndex: 0, hidden: !ask.detail })
  const hint = make('p', { textContent: 'This is long. Scroll to the end before you allow it.', hidden: true })
  // Only the browser knows how many rows a text takes, and that changes with the window.
  new ResizeObserver(() => (hint.hidden = detail.scrollHeight <= detail.clientHeight)).observe(detail)
  return needCard(id, title, detail, hint, buttons, ask.tool && button('Always allow ' + (ask.folders ? 'in ' + listed(ask.folders) : 'here'), () => settle('always'), { className: 'more' }))
}

function questionCard(message) {
  const { question, choices } = questionOf(message)
  const reply = () => choose([message.from])
  const buttons = choices.length ? choices.map(choice => button(choice, () => send(choice, [message.from]))) : [button('Reply', reply, { className: 'main' })]
  return needCard(message.from, `${nameOf(message.from)} asks`, make('p', {}, ...words(question)), make('div', {}, ...buttons), choices.length > 0 && button('Write an answer', reply, { className: 'more' }))
}

let needed = ''
function drawNeeds() {
  const asks = asksHere()
  const questions = questionsHere()
  // The others go on working meanwhile. That must not swap a button under the pointer.
  const now = JSON.stringify([asks, questions, teamHere().map(({ id }) => nameOf(id))])
  if (now !== needed) {
    const read = new Map([...at('asks').querySelectorAll('pre')].map(pre => [pre.textContent, pre.scrollTop]))
    at('asks').replaceChildren(...asks.map(askCard), ...questions.map(questionCard))
    // Nor may it move a long text that the user reads.
    for (const pre of at('asks').querySelectorAll('pre')) pre.scrollTop = read.get(pre.textContent) ?? 0
  }
  needed = now
  at('needs').hidden = !asks.length && !questions.length
  for (const [id, row] of drawn) row.querySelector('.question')?.classList.toggle('open', questions.some(message => message.id === id))
}

function doing({ activity, waitingFor, pending }) {
  if (waitingFor.length) return 'Waiting for ' + listed(waitingFor.map(nameOf))
  return activity ?? (pending.from === USER ? 'Thinking' : 'Answering ' + nameOf(pending.from))
}

// What the user can do about an open session that stays silent: its questions stand in its own app.
const UNANSWERED = {
  codex: ' If that chat is closed, open it in Codex.',
  antigravity: ' It may wait for you in Antigravity.',
  grok: ' It may wait for you in Grok Build.',
  opencode: ' It may wait for you in OpenCode.',
}

function statusOf(member) {
  const ask = state.asks.find(ask => ask.member === member.id)
  if (ask) return { text: 'Waiting for you', since: ask.at, className: 'asking' }
  if (member.pending) {
    const isSlow = !member.isHosted && Date.now() - member.pending.at > SLOW_MS
    return { text: isSlow ? `No answer yet.${UNANSWERED[member.tool] ?? ''}` : doing(member), since: member.pending.at, className: isSlow ? 'slow' : 'working' }
  }
  return member.isAsking ? { text: 'Waiting for you', className: 'asking' } : { text: 'Ready', className: '' }
}

// Who is in this chat and what they do.
function drawTeam() {
  at('team').replaceChildren(
    ...teamHere().map(member => {
      const name = nameOf(member.id)
      const { text, since, className } = statusOf(member)
      const facts = [member.isHosted ? 'Choose the model' : member.title || 'A session you have open', member.cwd]
      const who = button('', () => (member.isHosted ? openAgent({ tool: member.tool, id: member.id }) : choose([member.id])), { className: 'who', title: [name, ...facts].join('\n') })
      who.append(make('b', { textContent: name }), member.isHosted ? describe(setting(member.tool, member.cwd, member)) : make('small', { className: 'runs' }, make('span', { textContent: member.title || 'open session' })))
      const out = button('×', () => (member.isHosted && !confirm(`Take ${name} out of this chat? What it knows from here is not kept in Hwyl.`) ? undefined : attempt(() => api('DELETE', 'members', { id: member.id }))), { className: 'out', ariaLabel: `Take ${name} out of this chat`, title: `Take ${name} out of this chat` })
      const stop = member.isHosted && member.pending && button('Stop', () => attempt(() => api('POST', 'stop', { id: member.id })), { className: 'stop' })
      return make('li', { className: `member ${className}` }, mark(member.tool, member.pending), who, make('p', { title: text }, make('span', { textContent: text }), since && elapsed(since)), make('div', {}, out, stop))
    }),
  )
  at('open-side').replaceChildren(...teamHere().slice(0, 5).map(({ tool, pending }) => mark(tool, pending)))
}

function drawWorking() {
  const busy = teamHere().filter(({ id, pending }) => pending && !state.asks.some(ask => ask.member === id))
  at('working').hidden = !busy.length
  if (!busy.length) return
  const text = busy.length > 1 ? `${listed(busy.map(({ id }) => nameOf(id)))} are working` : `${nameOf(busy[0].id)}: ${statusOf(busy[0]).text}`
  at('working').replaceChildren(...busy.map(({ tool }) => mark(tool, true)), make('span', { textContent: text }))
}

// A tool to start an agent of, with what it will run with.
function agentRow(tool, onclick, isPressed) {
  const row = button('', onclick, { className: 'pick' })
  row.append(mark(tool), make('b', { textContent: titleOf(tool) }))
  if (isPressed !== undefined) row.setAttribute('aria-pressed', isPressed)
  const change = button('', () => openAgent({ tool }), { className: 'setting', title: 'Choose the model of ' + titleOf(tool) })
  change.append(describe(setting(tool, folderHere(), choices[tool])), make('u', { textContent: 'Change' }))
  return make('li', {}, row, change)
}

// The page for a new chat.
function drawStart() {
  if (!state.projects.some(({ path }) => path === folder)) folder = state.chats[0]?.cwd ?? state.projects[0]?.path ?? ''
  at('project').replaceChildren(...state.projects.map(({ path, name }) => make('option', { value: path, textContent: name, title: path, selected: path === folder })), make('option', { value: '', textContent: 'Add a project…', selected: !folder }))
  at('no-tools').hidden = state.tools.length > 0
  at('tools').replaceChildren(
    ...state.tools.map(tool => agentRow(tool, () => (team.has(tool) ? team.delete(tool) : team.add(tool), localStorage.setItem('team', JSON.stringify([...team])), drawStart(), drawTo()), team.has(tool))),
  )
}

// Who a message goes to: the names in the text, or those chosen above the box, or the one who was here first.
const people = () => (here ? teamHere() : state.tools.filter(tool => team.has(tool)).map(tool => ({ id: tool, tool, handle: tool, label: titleOf(tool) })))
function receivers() {
  const all = people()
  const text = unquoted(written(chatArea))
  const named = all.filter(({ handle }) => new RegExp(`(^|\\s)@${handle}(?![\\w/-])`, 'i').test(text))
  if (named.length) return named
  if (/(^|\s)@(everyone|all)\b/i.test(text)) return all
  const kept = all.filter(({ id }) => chosen.get(here)?.has(id))
  return kept.length ? kept : all.slice(0, 1)
}

function choose(ids) {
  chosen.set(here, new Set(ids))
  drawTo()
  box.focus()
}

// Why the last thing was not done. It stays until the user goes on.
let refusal = ''
function refuse(text) {
  refusal = text
  drawTo()
}

function drawTo() {
  const all = people()
  const now = new Set(receivers().map(({ id }) => id))
  const toggle = id => choose(now.has(id) ? [...now].filter(other => other !== id) : [...now, id])
  const chips = all.map(member => {
    const chip = paint(button('', () => toggle(member.id)), member.tool)
    chip.append(mark(member.tool), here ? nameOf(member.id) : member.label)
    chip.setAttribute('aria-pressed', now.has(member.id))
    return chip
  })
  const everyone = button('Everyone', () => choose(all.map(({ id }) => id)), { className: 'all' })
  everyone.setAttribute('aria-pressed', now.size === all.length)
  at('to').hidden = all.length < 2
  at('to').replaceChildren(...chips, everyone)
  const [match] = matches()
  at('hint').textContent = refusal || (match ? `Tab: @${match.handle}` : all.length ? '' : here ? 'Nobody is in this chat. Add an agent.' : 'Choose who works on it')
}

const typedName = () => /(?:^|\s)@([\w-]*)$/.exec(box.value.slice(0, box.selectionStart))?.[1].toLowerCase()
const matches = () => (typedName() === undefined ? [] : people().filter(({ handle }) => handle.startsWith(typedName()) && handle !== typedName()))

function look() {
  if (!last) return
  if (isFirstVisit) for (const { id, at } of state.chats) seen[id] = at
  const at = !document.hidden && chatOf(here)?.at
  const side = !document.hidden && isAsideOpen() && asideAt(state, here)
  if (!isFirstVisit && (!at || seen[here] === at) && (!side || seen[sideOf(here)] === side)) return
  if (at) seen[here] = at
  if (side) seen[sideOf(here)] = side
  isFirstVisit = false
  localStorage.setItem('seen', JSON.stringify(seen))
}

const isNearEnd = ({ scrollHeight, scrollTop, clientHeight }, height = clientHeight) => scrollHeight - scrollTop - height < END_PX
// A box that grows takes room from the messages. The last one stays in sight.
for (const area of [chatArea, asideArea]) {
  let height = area.scroll.clientHeight
  new ResizeObserver(() => {
    if (isNearEnd(area.scroll, height) && !isHeld(area)) area.scroll.scrollTop = area.scroll.scrollHeight
    height = area.scroll.clientHeight
  }).observe(area.scroll)
}

let shown = ''
let last
function show(next) {
  if (next.run !== state.run) forget()
  const news = last ? newsOf(last, next) : []
  state = last = next
  news.forEach(tell)
  if (here && !chatOf(here)) return go('')
  const fresh = next.messages.filter(({ id }) => !messages.has(id))
  const isAtEnd = isNearEnd(scroll)
  for (const message of fresh) messages.set(message.id, message)
  if (fresh.length) drawMessages()
  look()
  // Redrawn only when something changed, so that focus and hover survive.
  const { messages: _, ...rest } = next
  const now = JSON.stringify([here, rest, seen, next.members.map(({ pending }) => pending && Date.now() - pending.at > SLOW_MS)])
  if (now === shown) return countOn()
  shown = now
  at('update').hidden = !state.update
  at('update').firstChild.textContent = `Hwyl ${state.update} is out`
  at('start').hidden = !!here
  for (const id of ['title', 'archive', 'open-side', 'side']) at(id).hidden = !here
  if (here && document.activeElement !== at('title')) at('title').value = chatOf(here).title
  if (!here && !team.size) for (const tool of JSON.parse(localStorage.getItem('team') ?? 'null') ?? state.tools) team.add(tool)
  drawProjects()
  drawNeeds()
  drawTeam()
  drawWorking()
  if (!here) drawStart()
  drawTo()
  drawAside()
  if (isAtEnd && !isHeld(chatArea)) scroll.scrollTop = scroll.scrollHeight
  showCount()
}

// Again, for something the server did not tell.
function redraw() {
  shown = ''
  show({ ...state, messages: [] })
  if (at('agent-dialog').open) drawAgent()
  if (at('invite-dialog').open) drawFresh()
}

// How many chats wait for the user or are done.
function showCount() {
  const count = state.chats.filter(chat => isWaitingFor(chat) || isDone(chat) || hasAnswer(chat)).length
  document.title = count ? `(${count}) Hwyl` : 'Hwyl'
}
document.addEventListener('visibilitychange', () => {
  look()
  drawProjects()
  showCount()
})

// Notifications of the system, for a chat that the user is not looking at. They need a tab with Hwyl in it.
const isBellOn = () => window.Notification?.permission === 'granted' && localStorage.getItem('bell') === 'on'
function ring(title, body, tag, onclick) {
  const card = new Notification(title, { body, tag, icon: '/icon.png' })
  card.onclick = () => (window.focus(), card.close(), onclick?.())
}

async function tell({ chat, waits, isAside }) {
  if (!isBellOn() || (document.hasFocus() && chat.id === here && (!isAside || isAsideOpen()))) return
  const { asks, messages, aside } = await api('GET', `state?chat=${chat.id}`)
  const ask = asks.find(({ id }) => id === waits)
  const toUser = messages.slice(messages.findLastIndex(({ from }) => from === USER) + 1).filter(({ replyTo, to, text }) => replyTo && to[0] === USER && !PASS.test(text))
  const answer = isAside ? aside?.messages.at(-1) : waits ? messages.findLast(message => message.from === waits && questionOf(message)) : toUser.at(-1)
  // Asked again or closed meanwhile.
  if ((!ask && !answer) || answer?.from === USER) return
  // The user stopped it.
  if (answer?.status === 'aborted') return
  const name = answer && nameFrom(answer.name, answer.handle, toolOf(answer.from))
  const text = ask ? [ask.title, ask.detail].filter(Boolean).join('\n') : waits ? `${name} asks: ${questionOf(answer).question}` : `${answer.status !== 'answer' ? 'Failed' : isAside ? 'Side chat' : 'Done'}. ${name}: ${answer.text}`
  ring(chat.title, text.replace(/[*`#]/g, '').replace(/\s+/g, ' ').slice(0, 200), `${chat.id} ${isAside ? answer.at : waits ?? chat.at}`, () => go(chat.id))
}

function drawBell() {
  at('bell').hidden = !window.Notification
  at('bell').setAttribute('aria-pressed', isBellOn())
  at('bell').title = isBellOn() ? 'Notifications are on' : 'Tell me when a chat waits for me or is done'
}
at('bell').addEventListener('click', async () => {
  const isOn = isBellOn()
  const isAllowed = isOn || (await Notification.requestPermission()) === 'granted'
  localStorage.setItem('bell', isOn ? 'off' : 'on')
  at('bell-note').hidden = isOn
  // The page cannot see that the system holds a notification back.
  at('bell-note').textContent = isAllowed ? 'You get a first notification now. If you see none, allow your browser in the notification settings of your computer.' : 'Your browser blocks notifications from Hwyl. Allow them in its settings for this page.'
  drawBell()
  if (!isOn && isAllowed) ring('Notifications are on', 'Hwyl tells you here when a chat waits for you or is done, and when a side chat has an answer.', 'bell')
})
drawBell()

// What is not sent stays with its chat while another one is open.
const unsent = new Map([[chatArea, new Map()], [asideArea, new Map()]])
const NOTHING = { quotes: [], value: '' }

// Empties a box to send it. What this gives back returns everything to the chat it was written in.
function take(area) {
  const chat = here
  const drafts = unsent.get(area)
  const draft = empty(area)
  return () => (chat === here ? fill(area, draft) : drafts.set(chat, joined(draft, drafts.get(chat) ?? NOTHING)))
}

function go(chat, project) {
  keep()
  for (const [area, drafts] of unsent) {
    drafts.set(here, empty(area))
    fill(area, drafts.get(chat) ?? NOTHING)
    drafts.delete(chat)
  }
  here = chat
  if (project) folder = project
  showAddress()
  document.body.classList.remove('menu', 'side')
  sending = undefined
  opened = helperId = refusal = ''
  isAway = false
  forget()
  state = { ...state, count: 0, run: undefined }
  shown = ''
  box.focus()
  return refresh()
}

function trouble(text) {
  at('trouble').textContent = text ?? ''
  at('trouble').hidden = !text
}

let asked = 0
let used = 0
async function refresh() {
  const turn = ++asked
  const chat = here
  try {
    const next = await api('GET', `state?chat=${chat}&run=${state.run}&count=${state.count}`)
    // A slower, older answer must not undo a newer one, and one for another chat is of no use.
    if (turn < used || chat !== here) return
    used = turn
    show(next)
    trouble()
  } catch (error) {
    trouble(error.status ? error.message : 'Hwyl is closed. Run: hwyl open')
  } finally {
    showAddress()
  }
}

async function attempt(action) {
  refuse('')
  try {
    const result = await action()
    await refresh()
    return result ?? true
  } catch (error) {
    refuse(error.message)
    return false
  }
}

async function send(text, to) {
  const row = make('li', { className: 'message me headline sending' }, make('header', { textContent: 'Sending' }), drawText(text))
  sending = row
  drawMessages()
  scroll.scrollTop = scroll.scrollHeight
  const isSent = await attempt(() => api('POST', 'messages', { chat: here, text, to }))
  if (sending === row) sending = undefined
  row.remove()
  return isSent
}

async function begin(text, to) {
  if (!folder) return refuse('Choose a project first'), false
  const cwd = folder
  const tools = people().map(({ tool }) => tool)
  const chat = await attempt(() => start('chats', () => ({ cwd, team: tools.map(tool => choiceFor(tool)), to, text })))
  if (!chat) return false
  localStorage.setItem('folder', cwd)
  chosen.set(chat.id, new Set(chat.to))
  // Unless the user went to another chat meanwhile.
  if (!here) await go(chat.id)
  return true
}

box.addEventListener('input', () => refuse(''))
// Enter sends.
function sendOnEnter(event) {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return
  event.preventDefault()
  event.target.form.requestSubmit()
}
box.addEventListener('keydown', sendOnEnter)
box.addEventListener('keydown', event => {
  const [match] = matches()
  if (event.key === 'Tab' && match) {
    event.preventDefault()
    box.setRangeText(`${match.handle} `, box.selectionStart - typedName().length, box.selectionStart, 'end')
    drawTo()
  }
})

at('composer').addEventListener('submit', async event => {
  event.preventDefault()
  keep()
  const text = written(chatArea)
  const to = receivers().map(({ id }) => id)
  if (!text || !to.length) return
  // The names in a message choose who the next one goes to as well.
  chosen.set(here, new Set(to))
  const chat = here
  const putBack = take(chatArea)
  if (await (here ? send(text, to) : begin(text, to))) return
  putBack()
  drawProjects()
  if (chat !== here) refuse(`Not sent: your message in "${chatOf(chat)?.title ?? 'New chat'}". It is still there.`)
})

// The side chat: questions that the chat does not see. A copy of one of its agents answers, or a new one of another tool.
const asideRows = new Map()
// The chat whose side chat the user opened, also when nothing is asked in it yet, and who is to answer.
let opened = ''
let helperId = ''
// On a small window it covers the chat, so there is a way back that does not close it.
let isAway = false

function helpers() {
  // What another program holds cannot be copied, so there a new one answers.
  const own = teamHere().filter(({ tool, isApart }) => !isApart && state.tools.includes(tool))
  return [...own, ...state.tools.filter(tool => !own.some(member => member.tool === tool)).map(tool => ({ id: tool, tool }))]
}
const helper = () => helpers().find(({ id }) => id === helperId) ?? helpers()[0]
// A copy runs with what its agent runs with, unless the user chose something else for side chats.
const asideSetting = ({ tool, cwd = folderHere(), isHosted, model, effort }) => setting(tool, cwd, asideChoices[tool] ?? (isHosted ? { model, effort } : choices[tool]))

const isAsideOpen = () => !!here && !isAway && (!!state.aside || opened === here)
function drawAside() {
  const isOpen = isAsideOpen()
  at('aside').hidden = !isOpen
  // Without a tool that Hwyl can start there is nobody to answer on the side.
  at('open-aside').hidden = !here || isOpen || !helpers().length
  arrange()
  if (!isOpen) return
  const { who, isBusy, activity, messages = [] } = state.aside ?? {}
  helperId ||= who ?? ''
  const one = helper()
  const isAtEnd = isNearEnd(asideArea.scroll)
  const rows = messages.map(message => {
    const id = [message.at, message.id].join(' ')
    if (!asideRows.has(id)) asideRows.set(id, draw({ ...message, id }))
    return asideRows.get(id)
  })
  put(asideArea.list, rows)
  at('aside-working').hidden = !isBusy
  if (isBusy) at('aside-working').replaceChildren(mark(toolOf(who), true), make('span', { textContent: `${nameOf(who)}: ${activity ?? 'Thinking'}` }), button('Stop', () => attempt(() => api('POST', 'aside/stop', { chat: here }))))
  if (isAtEnd && !isHeld(asideArea)) asideArea.scroll.scrollTop = asideArea.scroll.scrollHeight
  if (!one) return
  at('aside-about').textContent = `${one.handle ? `A copy of ${nameOf(one.id)}` : `A new ${nameOf(one.id)}`} answers here. It knows what was said in the chat. It can read files but change nothing. The chat does not see this, and it is gone when you close it.`
  at('aside-who').hidden = helpers().length < 2
  at('aside-who').replaceChildren(
    ...helpers().map(({ id, tool }) => {
      const chip = paint(button('', () => ((helperId = id), drawAside(), asideArea.input.focus())), tool)
      chip.append(mark(tool), nameOf(id))
      chip.setAttribute('aria-pressed', id === one.id)
      return chip
    }),
  )
  const { offer, name, effort } = asideSetting(one)
  at('aside-model').textContent = [name ?? (offer.isLoading ? 'Loading…' : 'Choose a model'), effort].filter(Boolean).join(', ')
}

// With a quote, the agent who wrote that is asked.
function openAside(quote) {
  if (!helpers().length) return
  opened = here
  isAway = false
  const { from = '' } = quote ?? {}
  helperId = (helpers().find(({ id }) => id === from) ?? helpers().find(({ tool }) => tool === toolOf(from)))?.id ?? helperId
  drawAside()
  if (quote) add(asideArea, quote)
  asideArea.input.focus()
}

function useInChat(quote) {
  isAway = isCovered()
  drawAside()
  add(chatArea, quote)
  box.focus()
}

async function closeAside() {
  if ((state.aside || written(asideArea)) && !confirm('Are you sure? This side chat is not kept anywhere.')) return
  empty(asideArea)
  opened = helperId = ''
  if (!state.aside) return drawAside()
  await attempt(() => api('DELETE', 'aside', { chat: here }))
}

at('aside-composer').addEventListener('submit', async event => {
  event.preventDefault()
  keep()
  const text = written(asideArea)
  const one = helper()
  if (!text || !one) return
  if (state.aside?.isBusy) return void (at('aside-hint').textContent = 'Wait for the answer, or stop it')
  const chat = here
  const putBack = take(asideArea)
  at('aside-hint').textContent = ''
  try {
    await start('aside', () => {
      const { model, effort } = asideSetting(one)
      return { chat, who: one.id, model, effort, text }
    })
    await refresh()
    asideArea.scroll.scrollTop = asideArea.scroll.scrollHeight
  } catch (error) {
    putBack()
    drawProjects()
    if (chat === here) at('aside-hint').textContent = error.message
    else refuse(`Not sent: your side question in "${chatOf(chat)?.title}". It is still there.`)
  }
})
asideArea.input.addEventListener('keydown', sendOnEnter)
asideArea.input.addEventListener('input', () => (at('aside-hint').textContent = ''))
at('open-aside').addEventListener('click', () => openAside())
at('close-aside').addEventListener('click', closeAside)
at('leave-aside').addEventListener('click', () => ((isAway = true), drawAside()))
at('aside-model').addEventListener('click', () => {
  const { id, tool, handle } = helper()
  openAgent({ tool, id: handle && id, isAside: true })
})

at('title').addEventListener('change', () => attempt(() => api('PATCH', 'chats', { id: here, title: at('title').value })))
at('title').addEventListener('keydown', event => event.key === 'Enter' && at('title').blur())
at('archive').addEventListener('click', () => confirm('Archive this chat? Its agents stop, and it leaves the list. Hwyl deletes it after 30 days.') && attempt(() => api('DELETE', 'chats', { id: here })))
at('new').addEventListener('click', () => go(''))
// On a small window the two sides are drawers, and what needs the user stands above the box.
at('open-menu').addEventListener('click', () => document.body.classList.toggle('menu'))
at('open-side').addEventListener('click', () => document.body.classList.toggle('side'))
scroll.addEventListener('click', () => document.body.classList.remove('menu', 'side'))
// The side chat needs room too, so with it the drawers start on a wider window.
const isCovered = () => innerWidth <= 760
function arrange() {
  const hasAside = !at('aside').hidden
  const isSideDrawer = hasAside || innerWidth <= 1100
  document.body.classList.toggle('aside', hasAside)
  document.body.classList.toggle('drawer-side', isSideDrawer)
  document.body.classList.toggle('drawer-menu', isCovered() || (hasAside && innerWidth <= 1100))
  const needs = at('needs')
  if (isSideDrawer && needs.nextElementSibling !== at('composer')) at('composer').before(needs)
  if (!isSideDrawer && needs.parentElement !== at('side')) at('side').prepend(needs)
}
window.addEventListener('resize', arrange)
arrange()
for (const close of document.querySelectorAll('dialog .close')) close.addEventListener('click', () => close.closest('dialog').close())

// Adding a project.
async function addProject(find) {
  at('project-trouble').textContent = ''
  try {
    const { path } = await find()
    if (!path) return
    at('projects-dialog').close()
    await go('', path)
  } catch (error) {
    at('project-trouble').textContent = error.message
  }
}
const addPath = path => addProject(() => api('POST', 'projects', { path }))

async function openProjects() {
  at('path').value = at('project-trouble').textContent = ''
  at('pick').hidden = !state.canPick
  at('folders').textContent = 'Looking…'
  at('projects-dialog').showModal()
  const folders = await api('GET', 'folders').catch(() => [])
  at('folders').replaceChildren(
    ...folders.map(path => {
      const row = button('', () => addPath(path))
      row.append(make('span', { textContent: path.split('/').at(-1) }), make('small', { textContent: path }))
      return make('li', {}, row)
    }),
  )
  if (!folders.length) at('folders').textContent = 'None found'
}
at('add-project').addEventListener('click', openProjects)
at('pick').addEventListener('click', () => addProject(() => api('POST', 'pick')))
at('path-form').addEventListener('submit', event => (event.preventDefault(), addPath(at('path').value)))
at('project').addEventListener('change', () => {
  folder = at('project').value
  if (!folder) openProjects()
})

// The instructions for all projects, or for one. What is not saved yet stays until the page is closed.
const drafts = new Map()
let saved = ''
function drawWishes() {
  const project = at('wishes-for').value
  const isChanged = at('wishes').value.trim() !== saved
  if (isChanged) drafts.set(project, at('wishes').value)
  else drafts.delete(project)
  at('save-wishes').disabled = !isChanged
  at('wishes-note').textContent = isChanged ? 'Not saved yet' : project ? 'Added to the ones for all projects. Where they differ, these count.' : 'These count in every project.'
}

async function loadWishes() {
  const project = at('wishes-for').value
  at('wishes').disabled = true
  try {
    const { text } = await api('GET', `instructions?project=${encodeURIComponent(project)}`)
    if (project !== at('wishes-for').value) return
    saved = text
    at('wishes').value = drafts.get(project) ?? text
    at('wishes').disabled = false
    drawWishes()
  } catch (error) {
    at('wishes-note').textContent = error.message
  }
}

at('open-wishes').addEventListener('click', () => {
  at('wishes-for').replaceChildren(new Option('All projects', ''), ...state.projects.map(({ path, name }) => new Option(name, path)))
  at('wishes-dialog').showModal()
  loadWishes()
})
at('wishes-for').addEventListener('change', loadWishes)
at('wishes').addEventListener('input', drawWishes)
at('save-wishes').addEventListener('click', async () => {
  const text = at('wishes').value.trim()
  try {
    await api('PUT', 'instructions', { project: at('wishes-for').value, text })
    saved = text
    drawWishes()
    at('wishes-note').textContent = 'Saved. It counts from the next message on.'
  } catch (error) {
    at('wishes-note').textContent = error.message
  }
})

// A newer version of Hwyl.
at('update').addEventListener('click', () => {
  at('update-title').textContent = at('update').firstChild.textContent
  at('update-news').href = `https://github.com/arasovic/hwyl/releases/tag/v${state.update}`
  at('copy-update').textContent = 'Copy'
  at('update-dialog').showModal()
})
at('copy-update').addEventListener('click', async () => {
  await navigator.clipboard.writeText(at('update-command').textContent)
  at('copy-update').textContent = 'Copied'
})

// Choosing the model of an agent in this chat, or with no id of the next one that is started.
let editing
const settingNow = ({ tool, id, isAside }) => (isAside ? asideSetting(memberOf(id) ?? { tool }) : id ? setting(tool, memberOf(id).cwd, memberOf(id)) : setting(tool, folderHere(), choices[tool]))

function openAgent(agent) {
  editing = agent
  const cwd = agent.id ? memberOf(agent.id).cwd : folderHere()
  if (offerOf(agent.tool, cwd).trouble) offers.delete(agent.tool + ' ' + cwd)
  at('model-search').value = ''
  drawAgent()
  at('agent-dialog').showModal()
  at('models').querySelector('[aria-pressed=true]')?.scrollIntoView({ block: 'center' })
}

function drawAgent() {
  const { tool, id, isAside } = editing
  if (id && !memberOf(id)) return at('agent-dialog').close()
  const { offer, model, effort, efforts } = settingNow(editing)
  const wanted = at('model-search').value.toLowerCase()
  const found = offer.models.filter(({ id, name, group = '' }) => [name, id, group].join(' ').toLowerCase().includes(wanted))
  const row = info => {
    const element = button('', () => pick({ model: info.id }))
    element.append(make('span', {}, info.name, info.id === offer.default.model && make('i', { textContent: 'your default' })), make('small', { textContent: info.note ?? info.id }))
    element.setAttribute('aria-pressed', info.id === model)
    return make('li', {}, element)
  }
  at('agent-name').textContent = (id ? nameOf(id) : titleOf(tool)) + (isAside ? ' in the side chat' : '')
  at('model-search').hidden = offer.models.length < 9
  const { scrollTop } = at('models')
  at('models').replaceChildren(...[...Map.groupBy(found, ({ group }) => group)].flatMap(([group, infos]) => [...(group ? [make('li', { className: 'group', textContent: group })] : []), ...infos.map(row)]))
  at('models').scrollTop = scrollTop
  if (!found.length) at('models').textContent = offer.isLoading ? 'Looking…' : (offer.trouble ?? 'None found')
  at('effort-title').hidden = !efforts.length
  at('efforts').replaceChildren(
    ...efforts.map(level => {
      const element = button(level, () => pick({ effort: level }))
      element.setAttribute('aria-pressed', level === effort)
      return element
    }),
  )
  at('agent-note').textContent = isAside ? 'Also used for the next side chats. Another model than in the chat has to read the whole conversation again.' : id ? 'Counts from the next message on. The agent keeps the conversation.' : 'Also used for the next chats you start.'
}

async function pick(change) {
  const { tool, id, isAside } = editing
  const { offer, model, effort } = { ...settingNow(editing), ...change }
  const efforts = offer.models.find(info => info.id === model)?.efforts ?? []
  // A level the new model does not know would be an error.
  const choice = { model, effort: efforts.includes(effort) ? effort : efforts.includes('medium') ? 'medium' : efforts[0] }
  if (isAside) {
    const own = memberOf(id)
    if (own?.isHosted && own.model === choice.model && own.effort === choice.effort) delete asideChoices[tool]
    else asideChoices[tool] = choice
    localStorage.setItem('asideChoices', JSON.stringify(asideChoices))
  } else if (id) {
    try {
      await api('PATCH', 'members', { id, ...choice })
      await refresh()
    } catch (error) {
      return void (at('agent-note').textContent = error.message)
    }
  } else {
    choices[tool] = choice
    localStorage.setItem('choices', JSON.stringify(choices))
  }
  redraw()
}
at('model-search').addEventListener('input', drawAgent)

// Adding someone to this chat.
const drawFresh = () => at('fresh').replaceChildren(...state.tools.map(tool => agentRow(tool, () => bring(() => choiceFor(tool)))))
let others = []
function drawOthers() {
  const wanted = at('search').value.toLowerCase()
  const rows = others.filter(({ tool, title, cwd }) => `${tool} ${title} ${cwd}`.toLowerCase().includes(wanted))
  at('others').replaceChildren(
    ...rows.map(({ id, tool, session, title, cwd, at: used, error }) => {
      if (error) return make('li', { textContent: error })
      const row = button('', () => bring(() => ({ id, tool, session })))
      row.append(make('span', { textContent: title || 'untitled' }), make('small', { textContent: [titleOf(tool), used && ago(used), cwd].filter(Boolean).join(' · ') }))
      return make('li', {}, row)
    }),
  )
  if (!rows.length) at('others').textContent = 'None found'
}
function bring(who) {
  const chat = here
  at('invite-dialog').close()
  attempt(() => start('members', () => ({ chat, ...who() })))
}
at('invite').addEventListener('click', async () => {
  others = []
  at('search').value = ''
  at('others').textContent = 'Looking…'
  drawFresh()
  at('invite-dialog').showModal()
  try {
    others = await api('GET', `others?chat=${here}`)
    drawOthers()
  } catch (error) {
    at('others').textContent = error.message
  }
})
at('search').addEventListener('input', drawOthers)

refresh()
const clock = new Worker(new URL('tick.js', import.meta.url))
clock.onmessage = refresh
clock.postMessage(POLL_MS)
