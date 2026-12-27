// Hwyl's plugin for the OpenCode sessions that the user opened. "hwyl setup" links it into the user's plugins. In a
// session that is in Hwyl, what is risky and every call of a tool of a server or a plugin wait for the user's OK on
// Hwyl's page. While a message from Hwyl is being answered, what OpenCode itself would ask about waits there too. When
// Hwyl cannot ask, OpenCode asks about a command, and another call goes on as OpenCode has it, or does not run while a
// message from Hwyl is being answered. A session that is not in Hwyl goes on as before.
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { askPage, isAnswering, isHwylMessage, WAIT_SECONDS } from '../../../lib/gate.mjs'
import { askedQuestion, joinedQuestion } from '../calls.mjs'

// A helper of a helper of a helper.
const DEPTH = 10
const DENIED = 'The user did not allow this on the Hwyl page. Do not look for another way.'
const UNASKED = 'Hwyl could not ask the user about this call, so it does not run. They can open Hwyl and try again. Do not look for another way.'

export default {
  id: 'hwyl',
  async setup(ctx) {
    const home = process.env.HWYL_HOME || join(homedir(), '.hwyl')
    // Calls by their id: allowed on the page, to be asked by OpenCode, and waiting for the user.
    const allowed = new Set()
    const forced = new Set()
    const waiting = new Map()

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

    // A question of a call on the page. The call takes it back when the user stops it in OpenCode.
    async function onPage(call, member, question) {
      const stop = new AbortController()
      waiting.set(call, stop)
      return askPage(home, { member, ...question }, WAIT_SECONDS, stop.signal).finally(() => waiting.delete(call))
    }

    await ctx.tool.hook('execute.before', async event => {
      const member = await memberOf(event.sessionID)
      if (!member) return
      const command = event.tool === 'shell' ? event.input?.command : undefined
      // Its answer must reach Hwyl also when the settings ask about every command: nobody may be looking at OpenCode.
      if (typeof command === 'string' && isHwylMessage(command)) return void allowed.add(event.id)
      const question = joinedQuestion(event.tool, event.input)
      if (!question) return
      const said = await onPage(event.id, member, question)
      if (said === true) return void allowed.add(event.id)
      if (said === false) throw new Error(DENIED)
      if (question.command) return void forced.add(event.id)
      if (said === 'lost' || isAnswering(home, member)) throw new Error(UNASKED)
    })

    await ctx.permission.hook('evaluate', async event => {
      const { action, resources, sessionID, source } = event
      const call = source?.id
      // The user said yes on the page, so OpenCode does not ask the same again. What their settings deny stays denied.
      if (allowed.has(call) && event.effect === 'ask') event.effect = 'allow'
      if (forced.has(call) && event.effect !== 'deny') {
        event.effect = 'ask'
        event.message = 'This session is in Hwyl, so this waits for your OK'
        return
      }
      if (event.effect !== 'ask') return
      // While it answers Hwyl, the user may not be looking at OpenCode.
      const member = await memberOf(sessionID)
      if (!member || !isAnswering(home, member)) return
      const said = await onPage(call, member, askedQuestion(action, resources))
      if (said === true) event.effect = 'allow'
      if (said === false) {
        event.effect = 'deny'
        event.message = DENIED
      }
    })

    // A call that the user stops in OpenCode takes its question off the page.
    const events = ctx.event.subscribe()[Symbol.asyncIterator]()
    ;(async () => {
      for (let next = await events.next(); !next.done; next = await events.next()) {
        const { type, data } = next.value
        if (type === 'session.tool.failed') waiting.get(data.id)?.abort()
      }
    })().catch(() => {})
    return () => void events.return?.()
  },
}
