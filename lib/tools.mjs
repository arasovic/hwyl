import * as codex from '../connectors/codex/codex.mjs'
import * as antigravity from '../connectors/antigravity/antigravity.mjs'
import { claudeTitle } from '../connectors/claude/title.mjs'
import * as grok from '../connectors/grok/grok.mjs'
import * as opencode from '../connectors/opencode/opencode.mjs'

// A runner is loaded when it is first needed: most commands never start a session.
function runner(tool) {
  const load = () => import(`../connectors/${tool}/run.mjs`)
  return { run: async options => (await load()).run(options), isInstalled: async () => (await load()).isInstalled(), models: async options => (await load()).models(options) }
}

// What Hwyl itself can do for a tool. A tool that is not here joins by polling its inbox, see docs/add-a-tool.md.
//   name                 how it is written, when a capital letter on the id is not enough
//   run(options)         starts or resumes a session that Hwyl keeps in the background
//   isInstalled()        whether the user has the tool
//   models({ cwd })      the models it offers, and the one it uses when nobody chooses
//   push(session, text)  writes a message into a session the user has open
//   sessions()           lists sessions the user can bring into a chat: { session, title, cwd, at }
//   title(session)       names a session that joined without a title
//   isApart              the sessions that the user opens are in another program, so run() cannot make a side chat from them
export const tools = {
  claude: { ...runner('claude'), title: claudeTitle },
  codex: { ...runner('codex'), push: codex.push, sessions: codex.sessions },
  pi: runner('pi'),
  copilot: runner('copilot'),
  deepseek: { ...runner('deepseek'), name: 'DeepSeek' },
  antigravity: { ...runner('antigravity'), push: antigravity.push, sessions: antigravity.sessions },
  // Hwyl starts the Grok CLI. Messages into open chats go to the Grok Build app, a program of its own.
  grok: { ...runner('grok'), isApart: true, push: grok.push, sessions: grok.sessions },
  opencode: { ...runner('opencode'), name: 'OpenCode', push: opencode.push, sessions: opencode.sessions },
}
