// Hwyl's plugin for the OpenCode sessions that the user opened. "hwyl setup" links it into the user's plugins. In a
// session that is in Hwyl, what is risky and every call of a tool of a server or a plugin wait for the user's OK on
// Hwyl's page. While a message from Hwyl is being answered, what OpenCode itself would ask about waits there too. When
// Hwyl is closed, OpenCode asks about a command, and another call goes on as OpenCode has it, or does not run while a message
// from Hwyl is being answered. When Hwyl goes away while the question about one of these waits, it does not run, because
// "opencode --auto" says yes to a question of OpenCode. What only the settings ask about is then asked in OpenCode. While no
// browser shows the page, OpenCode asks before a message to another agent, in every session. All else in a session that is not
// in Hwyl goes on as before.
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

import { isAnswering, isHwylMessage, isUnseen, UNSEEN, verdictOn, WAIT_SECONDS } from '../../../lib/gate.mjs'
import { askedQuestion, joinedQuestion, scriptedQuestion } from '../calls.mjs'

// A helper of a helper of a helper.
const DEPTH = 10
const DENIED = 'The user did not allow this on the Hwyl page. Do not look for another way.'
const UNASKED = 'Hwyl could not ask the user about this call, so it does not run. They can open Hwyl and try again. Do not look for another way.'

const home = resolve(process.env.HWYL_HOME || join(homedir(), '.hwyl'))

export default {
  // The service has an environment of its own, so the id says which folder this looks into, see push().
  id: 'hwyl:' + home,
  async setup(ctx) {
    // Calls that the user allowed on the page, and calls that wait for them. Some models count their calls anew in each
    // message, so an id alone could give another call the yes of this one.
    const allowed = new Set()
    const waiting = new Set()
    // What the calls of a message got, until its step ends.
    const inputs = new Map()
    const nameOf = (message, id) => message + ' ' + id
    // The messages of the model with a call that OpenCode has to ask about. Not the calls: what a script calls is checked under
    // the id of the script.
    const forced = new Set()

    const hasMembers = () => {
      try {
        return readdirSync(join(home, 'members')).some(name => name.startsWith('opencode-ses_'))
      } catch {
        return false
      }
    }

    // The member that is this session, or that started it as a helper.
    async function memberOf(session) {
      if (!hasMembers()) return
      for (let id = session, depth = 0; id && depth < DEPTH; depth++) {
        if (existsSync(join(home, 'members', `opencode-${id}.json`))) return 'opencode-' + id
        id = (await ctx.session.get({ sessionID: id }))?.parentID
      }
    }

    // A question of a call in this message of the model.
    async function onPage(message, member, question) {
      const call = { message, stop: new AbortController() }
      waiting.add(call)
      return verdictOn(home, member, question, WAIT_SECONDS, call.stop.signal).finally(() => waiting.delete(call))
    }

    // Why OpenCode has to ask about this command. It names each command of a call, also of one that a script makes.
    async function reasonToAsk({ action, resources, source }) {
      if (action !== 'shell') return
      if (forced.has(source?.messageID)) return 'This session is in Hwyl, so this waits for your OK'
      for (const command of resources) if (await isUnseen(home, command)) return UNSEEN
    }

    await ctx.tool.hook('execute.before', async event => {
      const member = await memberOf(event.sessionID)
      if (!member) return
      const call = nameOf(event.messageID, event.id)
      inputs.set(event.messageID, { ...inputs.get(event.messageID), [event.id]: event.input })
      const command = event.tool === 'shell' ? event.input?.command : undefined
      // Its answer must reach Hwyl also when the settings ask about every command: nobody may be looking at OpenCode.
      if (typeof command === 'string' && isHwylMessage(command)) return void allowed.add(call)
      const question = joinedQuestion(event.tool, event.input)
      if (!question) return
      const verdict = await onPage(event.messageID, member, question)
      if (verdict === 'yes') allowed.add(call)
      else if (verdict === 'app') forced.add(event.messageID)
      else if (verdict !== 'free') throw new Error(verdict === 'no' ? DENIED : UNASKED)
    })

    await ctx.permission.hook('evaluate', async event => {
      const { sessionID, source } = event
      const call = nameOf(source?.messageID, source?.id)
      // The user said yes on the page, so OpenCode does not ask the same again, except about what a script calls: that is checked
      // under the id of the script. What their settings deny stays denied.
      if (allowed.has(call) && event.effect === 'ask') event.effect = 'allow'
      // Through the API of OpenCode a script can also answer its questions, so that waits for the user as the command does.
      const scripted = event.effect === 'deny' ? undefined : scriptedQuestion(event)
      // While it answers Hwyl, the user may not be looking at OpenCode, and "opencode --auto" says yes there. So this comes first.
      const member = (scripted || event.effect === 'ask') && (await memberOf(sessionID))
      if (member && (scripted || isAnswering(home, member))) {
        const verdict = await onPage(source?.messageID, member, scripted ?? askedQuestion(event, inputs.get(source?.messageID)?.[source.id]))
        if (verdict === 'yes') event.effect = 'allow'
        else if (scripted ? verdict !== 'app' : verdict === 'no') Object.assign(event, { effect: 'deny', message: verdict === 'no' ? DENIED : UNASKED })
        else event.effect = 'ask'
      }
      // Also after an "Always" on the page, which needs nobody there.
      const reason = event.effect !== 'deny' && (await reasonToAsk(event))
      if (reason) Object.assign(event, { effect: 'ask', message: reason })
    })

    // When the user stops a turn in OpenCode, its questions go off the page. The end of a tool would not do: a call that a script
    // makes has none of its own.
    const events = ctx.event.subscribe()[Symbol.asyncIterator]()
    ;(async () => {
      for (let next = await events.next(); !next.done; next = await events.next()) {
        const { type, data } = next.value
        if (type !== 'session.step.ended' && type !== 'session.step.failed') continue
        inputs.delete(data.assistantMessageID)
        for (const { message, stop } of waiting) if (message === data.assistantMessageID) stop.abort()
      }
    })().catch(() => {})
    return () => void events.return?.()
  },
}
