import { randomBytes } from 'node:crypto'
import { existsSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { Box, Text } from '@earendil-works/pi-tui'

import { ASK_FIRST, isSeenSoon, isUnseen, UNSEEN } from '../../lib/gate.mjs'
import { detailOf, isRisky } from '../../lib/risky.mjs'
import { home, readJson, writeJson } from '../../lib/room.mjs'
import { card, DENY, isQuestion, outcome } from './logic.ts'

const TYPE = 'hwyl'
const POLL_MS = 1000
const ABOUT = `You are in Hwyl, a chat the user shares with their other coding agents. To ask or tell one of them something, run:
hwyl tell --to <name> <<'EOF'
<your message>
EOF
It prints the answer. Add --new-task to the first message of a task the user gave you. On a timeout run \`hwyl wait\`, do not send again. \`hwyl who\` lists who is there.`

type Message = { id: string; isUser: boolean; prompt: string; reply: Record<string, unknown> }
type Current = { message: Message; last?: Parameters<typeof outcome>[0]; idleTicks: number }

const at = (...parts: string[]) => join(home, ...parts)

export default function (pi: ExtensionAPI) {
  let joined: { ctx: ExtensionContext; id: string; joinedAt: number; timer: NodeJS.Timeout } | undefined
  let current: Current | undefined
  let isAsking = false
  // Stays on after leaving: the turn another agent asked for may still be running.
  let isGuarded = false
  let hasFollowUp = false

  const state = () => (current ? `answering ${current.message.isUser ? 'you' : card(current.message.prompt).from}` : isAsking ? 'waiting for you' : 'listening')
  const show = () => joined?.ctx.ui.setStatus(TYPE, `hwyl · ${state()}`)

  function record(message: Message, result: { status: string; text: string }) {
    const now = Date.now()
    const id = `${String(now).padStart(15, '0')}-${randomBytes(3).toString('hex')}`
    writeJson(at('messages', `${id}.json`), { ...message.reply, id, at: now, ...result })
  }

  function finish(result = outcome(current?.last)) {
    if (!current) return
    record(current.message, result)
    current = undefined
    isAsking = result.status === 'answer' && isQuestion(result.text)
    show()
  }

  function take(id: string) {
    const folder = at('inbox', id)
    const [name] = existsSync(folder) ? readdirSync(folder).filter(file => file.endsWith('.json')).sort() : []
    if (!name) return
    const message: Message = readJson(join(folder, name))
    rmSync(join(folder, name))
    return message
  }

  function refuseInbox(id: string, text: string) {
    for (let message = take(id); message; message = take(id)) record(message, { status: 'error', text })
  }

  function beat() {
    const { ctx, id, joinedAt } = joined!
    writeJson(at('members', `${id}.json`), { id, tool: 'pi', session: ctx.sessionManager.getSessionId(), title: pi.getSessionName() ?? '', cwd: ctx.cwd, joinedAt, beat: Date.now() })
  }

  function tick() {
    const { ctx, id } = joined!
    beat()
    const isIdle = ctx.isIdle() && !ctx.hasPendingMessages()
    if (current) {
      // A run that fails before it starts never settles. Two ticks, so that a slow settle is not taken for one.
      current.idleTicks = isIdle ? current.idleTicks + 1 : 0
      if (current.idleTicks > 1) finish()
      return
    }
    const message = isIdle ? take(id) : undefined
    if (!message) return
    current = { message, idleTicks: 0 }
    isGuarded = !message.isUser
    isAsking = false
    show()
    pi.sendMessage({ customType: TYPE, content: message.prompt, display: true }, { triggerTurn: true })
  }

  function enter(ctx: ExtensionContext) {
    const id = `pi-${ctx.sessionManager.getSessionId()}`
    refuseInbox(id, 'This message arrived while the session was not in Hwyl. Send it again.')
    const joinedAt = readJson(at('members', `${id}.json`))?.joinedAt ?? Date.now()
    const timer = setInterval(() => {
      try {
        tick()
      } catch (error) {
        ctx.ui.notify(`Hwyl: ${(error as Error).message}`, 'error')
      }
    }, POLL_MS)
    joined = { ctx, id, joinedAt, timer }
    beat()
    show()
  }

  function leave() {
    if (!joined) return
    const { ctx, id, timer } = joined
    clearInterval(timer)
    rmSync(at('members', `${id}.json`), { force: true })
    finish({ status: 'aborted', text: 'The session left Hwyl before it answered.' })
    refuseInbox(id, 'The session left Hwyl. Send it again when it is back.')
    ctx.ui.setStatus(TYPE, undefined)
    joined = undefined
  }

  pi.registerCommand('hwyl', {
    description: 'Bring this session into Hwyl: /hwyl [off | status]',
    handler: async (args, ctx) => {
      if (ctx.mode !== 'tui') return
      const verb = args.trim()
      if (verb === 'off') {
        leave()
        ctx.ui.notify('Hwyl: this session is out.', 'info')
      } else if (verb === 'status') {
        ctx.ui.notify(joined ? `Hwyl: ${state()} as ${joined.id}` : 'Hwyl: off', 'info')
      } else if (verb) {
        ctx.ui.notify('Usage: /hwyl [off | status]', 'warning')
      } else {
        if (!joined) enter(ctx)
        ctx.ui.notify('Hwyl: this session is in. "hwyl open" shows the chat, /hwyl off leaves.', 'info')
      }
    },
  })

  pi.registerMessageRenderer(TYPE, (message, { outputPad }, theme) => {
    const { from, text } = card(String(message.content))
    const box = new Box(outputPad, 1, line => theme.bg('customMessageBg', line))
    box.addChild(new Text(`${theme.fg('accent', theme.bold(`${from} · Hwyl`))}\n${text}`, 0, 0))
    return box
  })

  pi.on('before_agent_start', event => {
    if (joined) (event.systemPromptOptions.sections ??= {}).hwyl = ABOUT
  })

  pi.on('input', (event, ctx) => {
    if (event.source !== 'interactive') return
    // A queued follow-up takes over when its turn starts, not when it is typed.
    if (event.streamingBehavior === 'followUp' && !ctx.isIdle()) hasFollowUp = true
    else isGuarded = false
    if (!current) {
      isAsking = false
      show()
    }
  })

  pi.on('message_start', event => {
    if (!hasFollowUp || event.message.role !== 'user') return
    hasFollowUp = false
    isGuarded = false
    finish()
  })

  pi.on('message_end', event => {
    if (current && event.message.role === 'assistant') current.last = event.message
  })

  pi.on('agent_settled', event => {
    hasFollowUp = false
    if (current) finish(outcome(current.last, event.aborted))
  })

  pi.on('tool_call', async (event, ctx) => {
    if (event.toolName !== 'bash' && event.toolName !== 'powershell') return
    const command = String(event.input.command)
    if (isGuarded && isRisky(command)) return { block: true, reason: DENY }
    // Pi itself asks about no command. An agent that Hwyl started works for a message that the user wrote or allowed.
    if (process.env.HWYL_ME || !(await isUnseen(home, command))) return
    // `pi -p` has nobody to ask. An editor that runs Pi shows the question.
    if (!ctx.hasUI) return (await isSeenSoon(home)) ? undefined : { block: true, reason: ASK_FIRST }
    // Pi passes the text to the terminal as it is, where a control character could hide a part of it.
    const shown = command.replace(/(?!\n)\p{Cc}/gu, ' ')
    // It cuts off a question that is higher than the window, and the "Yes" and the "No" with it. The chat has the whole command.
    const start = shown.split('\n', 5).join('\n').slice(0, 300)
    const isSent = await ctx.ui.confirm('Send this message to another agent?', `${UNSEEN}.\n\n${detailOf(shown, start.length)}`, { signal: ctx.signal })
    if (!isSent) return { block: true, reason: 'The user said no. Do not look for another way.' }
  })

  pi.on('session_shutdown', leave)
}
