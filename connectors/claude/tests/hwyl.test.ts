import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'
import type { TestBody } from 'claude-code/testing'

import { DENY, isRisky, UNSEEN } from '../hooks/register'

const DIR = '/h'
const MEMBER = `${DIR}/members/claude-s1.json`

type Answer = { replyTo: string; status: string; text: string; to: string[]; from: string }

// An in-memory file system, a session and a list of what was submitted.
const harness = (on: On, files: Record<string, string> = {}) => {
  const hooks: { onSubmit?: () => Promise<unknown>; drop?: string; session?: string; isSeen?: boolean; hasNoHwyl?: boolean; isBroken?: boolean } = {}
  const ran: string[] = []
  const clock = mock.clock(on, { now: 1_000_000 })
  mock.env(on, { HOME: '/home/a', HWYL_HOME: '/h' })
  on('session.cwd', () => ({ value: '/work/My Project' }))
  on('session.id', () => ({ value: hooks.session ?? 's1' }))
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('session.end', (_$, e) => ({ sessionId: e.sessionId }))
  on('command.register', () => ({ value: { command: 'hwyl' } }) as never)
  on('process.run', (_$, e) => {
    ran.push(e.argv.join(' '))
    if (e.argv[0] === 'hwyl' && hooks.hasNoHwyl) return { deny: 'ENOENT' }
    if (hooks.isBroken) return { value: null } as never
    const exitCode = e.argv[0] === 'hwyl' && !hooks.isSeen ? 1 : 0
    return { value: { exitCode, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('fs.write', (_$, e) => {
    files[e.path] = e.text
    return { value: undefined }
  })
  on('fs.read', (_$, e) => {
    const text = files[e.path]
    if (text === undefined) return { deny: 'ENOENT' }
    return { value: text }
  })
  on('fs.rename', (_$, e) => {
    files[e.to] = files[e.from]!
    delete files[e.from]
    return { value: undefined }
  })
  on('fs.remove', (_$, e) => {
    delete files[e.path]
    return { value: undefined }
  })
  on('fs.list', (_$, e) => {
    const names = Object.keys(files).filter(p => p.startsWith(`${e.path}/`)).map(p => p.slice(e.path!.length + 1))
    return { value: names.map(name => ({ name, kind: 'file' as const, size: 1, mtimeMs: 0, isLink: false })) }
  })
  const prompts: string[] = []
  // A person's turn starts before the submit resolves, as in a session.
  on('prompt.submit', async (_$, e) => {
    if (hooks.drop) return { drop: hooks.drop }
    prompts.push(e.text)
    await hooks.onSubmit?.()
    return { text: e.text }
  })
  on('turn.start', (_$, e) => ({ text: e.text, turnId: e.turnId }))
  on('turn.complete', (_$, e) => ({ text: e.answer }))
  on('tool.call', () => ({ result: 'ran' }) as never)
  const answers = () => Object.keys(files).filter(p => p.startsWith(`${DIR}/messages/`)).sort().map(p => JSON.parse(files[p]!) as Answer)
  const send = (id: string, from = 'codex-c1') => {
    const isUser = from === 'user'
    const who = isUser ? 'The user' : '@codex'
    const prompt = `[Hwyl ${id}] ${who} wrote to you:\n\nquestion ${id}\n\n--- Hwyl ---\nInstructions.`
    const reply = { from: 'claude-s1', name: 'Claude', handle: 'claude', title: '', to: [from], replyTo: id }
    files[`${DIR}/inbox/claude-s1/${id}.json`] = JSON.stringify({ id, isUser, prompt, reply })
  }
  return { clock, files, prompts, answers, send, hooks, ran }
}

type Engine = Parameters<TestBody>[0]
const hwyl = ($: Engine, args = '') => $.command.run({ command: 'hwyl', args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })
const start = ($: Engine, turnId: string, text: string) => $.turn.start({ turnId, text })
const end = ($: Engine, turnId: string, answer: string, reason: 'answer' | 'aborted' | 'error' = 'answer', agentId?: string) =>
  $.turn.complete({ turnId, answer, reason, isAborted: reason === 'aborted', durationMs: 1, agentId })
const bash = ($: Engine, command: string) => $.tool.call({ tool: 'Bash', command })
const type = ($: Engine, text: string, turnId?: string, wait = false) => $.prompt.submit({ text, origin: { kind: 'composer' }, turnId, wait } as never)

test('the risky command list', () => {
  for (const c of [
    'git push', 'git -C ../x push origin main', 'git -c a.b=c push', 'cd x && git --no-pager push', 'gh pr merge 4 --squash', 'gh repo delete o/r',
    'gh release create v1', 'gh api -X DELETE repos/o/r', 'npm publish', 'pnpm run deploy', 'npx wrangler deploy', 'wrangler pages deploy dist',
    'vercel deploy --prod', 'terraform destroy', 'kubectl delete pod x', 'docker push img', 'curl -s -X DELETE https://a/b', 'rm -rf build', 'git reset --hard HEAD~1',
    'npm --workspace app publish', 'npm --silent publish', 'pnpm -r publish', 'pnpm --filter app deploy', 'yarn workspace app publish', 'npm run -w app deploy', 'CI=1 vercel --prod',
    'wrangler --env prod deploy', 'wrangler r2 object delete a/b', 'docker compose push', 'docker compose -f a.yml push', 'docker build --push .',
    'kubectl --context prod apply -f a.yml', 'terraform -chdir=infra apply', 'gh -R o/r pr merge 4',
  ]) expect(isRisky(c), c).toBe(true)
  for (const c of ['git status', 'git stash push', 'git log --grep push', 'git commit -m x', 'gh pr view 4', 'gh api repos/o/r', 'npm install', 'wrangler dev', 'curl https://a/b', 'rm notes.txt',
    'npm test -- --grep deploy', 'npm run build', 'npm --silent test', 'vercel env ls', 'wrangler deployments list', 'docker compose up -d', 'docker build .', 'kubectl --context prod get pods', 'terraform plan', 'gh -R o/r pr view 4'])
    expect(isRisky(c), c).toBe(false)
})

test('nothing arrives before /hwyl', async ($, on) => {
  const { clock, prompts, send, files } = harness(on)
  send('1-a')
  await $.session.start({ cwd: '/work/My Project', surface: 'terminal', isInteractive: true })
  await clock.advance(5000)
  expect(prompts).toEqual([])
  expect(Object.keys(files)).toEqual([`${DIR}/inbox/claude-s1/1-a.json`])
})

test('join, beat, status and leave', async ($, on) => {
  const { clock, files } = harness(on)
  expect((await hwyl($, 'status')).text).toBe('This session is not in Hwyl.')
  expect((await hwyl($)).text).toBe('This session is in Hwyl. "hwyl open" shows the chat, /hwyl off leaves.')
  const member = () => JSON.parse(files[MEMBER]!) as object
  const joined = { id: 'claude-s1', tool: 'claude', session: 's1', title: '', cwd: '/work/My Project', joinedAt: 1_000_000 }
  expect(member()).toEqual({ ...joined, beat: 1_000_000 })
  await clock.advance(3000)
  expect(member()).toEqual({ ...joined, beat: 1_003_000 })
  expect((await hwyl($, 'status')).text).toBe('hwyl · listening')
  expect((await hwyl($)).text).toContain('already')
  expect((await hwyl($, 'ask codex')).text).toContain('Usage')
  expect((await hwyl($, 'off')).text).toContain('left')
  await clock.advance(3000)
  expect(files[MEMBER]).toBeUndefined()
})

test('a copy of a session is not in Hwyl', async ($, on) => {
  const { clock, prompts, send, files, hooks } = harness(on)
  await hwyl($)
  hooks.session = 's2'
  await $.session.start({ cwd: '/work/My Project', surface: 'terminal', isInteractive: true })
  send('1-a')
  await clock.advance(3000)
  expect(prompts).toEqual([])
  expect((await hwyl($, 'status')).text).toBe('This session is not in Hwyl.')
  await $.session.end({ reason: 'other', sessionId: 's2' } as never)
  expect(files[MEMBER]).toBeDefined()
  expect(files[DIR + '/inbox/claude-s1/1-a.json']).toBeDefined()
})

test('old messages are refused on join, waiting and running ones on leave', async ($, on) => {
  const { clock, prompts, send, files, answers } = harness(on)
  send('1-old')
  await hwyl($)
  send('2-a')
  await clock.advance(1000)
  send('3-b')
  await $.session.end({ reason: 'prompt_input_exit', sessionId: 's1' } as never)
  expect(prompts.length).toBe(1)
  expect(answers().map(a => [a.replyTo, a.status]).sort()).toEqual([['1-old', 'error'], ['2-a', 'error'], ['3-b', 'error']])
  expect(answers().find(a => a.replyTo === '1-old')!.text).toContain('Send it again')
  expect(Object.keys(files).filter(p => !p.includes('/messages/'))).toEqual([])
})

test('one message at a time, delivered once, answered by turn id', async ($, on) => {
  const { clock, prompts, answers, send, files } = harness(on)
  await hwyl($)
  send('1-a')
  send('2-b')
  await clock.advance(3000)
  expect(prompts.length).toBe(1)
  expect(files[`${DIR}/inbox/claude-s1/1-a.json`]).toBeUndefined()
  expect((await hwyl($, 'status')).text).toBe('hwyl · answering Codex')

  await start($, 't1', `The hwyl plugin sent a message: ${prompts[0]}`)
  await end($, 'sub', 'agent talk', 'answer', 'agent-1')
  await end($, 't1', 'first reply\nQUESTION FOR USER: go? [yes | no]')
  expect((await hwyl($, 'status')).text).toBe('hwyl · waiting for you')
  await clock.advance(3000)
  expect(prompts.length).toBe(2)
  await start($, 't2', prompts[1]!)
  await end($, 't2', '', 'aborted')
  expect((await hwyl($, 'status')).text).toBe('hwyl · listening')
  // Turns the user starts stay out of Hwyl.
  await start($, 't3', 'hello')
  await end($, 't3', 'hi')
  expect(answers().map(a => [a.replyTo, a.status, a.text.split('\n')[0], a.to[0], a.from])).toEqual([
    ['1-a', 'answer', 'first reply', 'codex-c1', 'claude-s1'],
    ['2-b', 'aborted', 'The turn was interrupted.', 'codex-c1', 'claude-s1'],
  ])
})

test('a dropped prompt is answered and the next one goes in', async ($, on) => {
  const { clock, prompts, answers, send, hooks } = harness(on)
  await hwyl($)
  hooks.drop = 'blocked'
  send('1-a')
  await clock.advance(1000)
  expect(answers().map(a => [a.replyTo, a.status, a.text])).toEqual([['1-a', 'error', 'The prompt did not enter the session: blocked']])
  hooks.drop = undefined
  send('2-b')
  await clock.advance(1000)
  expect(prompts.length).toBe(1)
})

test('an agent message turns the guard on until a person joins the turn', async ($, on) => {
  const { clock, prompts, send } = harness(on)
  await hwyl($)
  expect((await bash($, 'git push')).deny).toBeUndefined()
  send('1-a')
  await clock.advance(1000)
  await start($, 't1', prompts[0]!)
  expect((await bash($, 'git push')).deny).toBe(DENY)
  expect((await bash($, 'git status')).deny).toBeUndefined()
  // Queued for later, so not part of this turn.
  await type($, 'later', 't1', true)
  expect((await bash($, 'git push')).deny).toBe(DENY)
  await type($, 'yes push it', 't1')
  expect((await bash($, 'git push')).deny).toBeUndefined()
  await end($, 't1', 'done')
  send('2-b')
  await clock.advance(1000)
  await start($, 't2', prompts.at(-1)!)
  expect((await bash($, 'git push')).deny).toBe(DENY)
  await hwyl($, 'off')
  expect((await bash($, 'git push')).deny).toBeUndefined()
})

test('the guard stays on in background turns, and a user message from Hwyl lifts it', async ($, on) => {
  const { clock, prompts, send, hooks } = harness(on)
  await hwyl($)
  send('1-a')
  await clock.advance(1000)
  await start($, 't1', prompts[0]!)
  await end($, 't1', 'agent started')
  expect((await bash($, 'git push')).deny).toBe(DENY)
  await start($, 'b', '')
  expect((await bash($, 'git push')).deny).toBe(DENY)
  await end($, 'b', 'agent finished')
  send('2-u', 'user')
  await clock.advance(1000)
  await start($, 't2', prompts[1]!)
  expect((await bash($, 'git push')).deny).toBeUndefined()
  await end($, 't2', 'pushed')

  send('3-c')
  await clock.advance(1000)
  await start($, 't3', prompts[2]!)
  await end($, 't3', 'done')
  hooks.onSubmit = () => start($, 'p', 'push it')
  await type($, 'push it')
  expect((await bash($, 'git push')).deny).toBeUndefined()
})

test('a background turn that names what a person typed keeps the guard on', async ($, on) => {
  const { clock, prompts, send } = harness(on)
  await hwyl($)
  await start($, 't0', 'look around')
  // Goes into the turn that runs, so no turn of its own begins with it.
  await type($, 'ok', 't0')
  await end($, 't0', 'done')
  send('1-a')
  await clock.advance(1000)
  await start($, 't1', prompts.at(-1)!)
  await end($, 't1', 'agent started')
  await start($, 'b', 'The task "look at the tokens" is done')
  expect((await bash($, 'git push')).deny).toBe(DENY)
  // Two that waited come as one turn.
  await type($, 'push it now', 'b', true)
  await type($, 'push', 'b', true)
  await end($, 'b', 'done')
  await start($, 'p', 'push it now\npush')
  expect((await bash($, 'git push')).deny).toBeUndefined()
})

test('the guard also holds for a command that Claude watches, and in PowerShell', async ($, on) => {
  const { clock, prompts, send } = harness(on)
  await hwyl($)
  send('1-a')
  await clock.advance(1000)
  await start($, 't1', prompts[0]!)
  const watch = (more: object) => $.tool.call({ tool: 'Monitor', description: 'x', timeout_ms: 1000, ...more } as never)
  expect((await watch({ command: 'git push' })).deny).toBe(DENY)
  expect((await $.tool.call({ tool: 'PowerShell', command: 'git push' } as never)).deny).toBe(DENY)
  expect((await watch({ command: 'tail -f log' })).deny).toBeUndefined()
  expect((await watch({ ws: { url: 'wss://x.invalid' } })).deny).toBeUndefined()
})

test('while no browser shows the page, a message to another agent is asked about', async ($, on) => {
  const { hooks, ran } = harness(on)
  let decision = 'allow'
  on('tool.check', () => ({ decision }) as never)
  const check = (command: unknown, tool = 'Bash') => $.tool.check({ tool, input: { command } } as never)
  const tell = "hwyl tell --to codex <<'EOF'\nPlease change it\nEOF"
  for (const tool of ['Bash', 'PowerShell', 'Monitor'])
    for (const command of [tell, `cd /tmp && ${tell}`, 'hwyl --new-task tell --to pi']) {
      const { decision, reason } = await check(command, tool)
      expect([decision, reason], `${tool} ${command}`).toEqual(['ask', UNSEEN])
    }
  hooks.hasNoHwyl = true
  expect((await check(tell)).decision).toBe('ask')
  hooks.hasNoHwyl = false
  hooks.isBroken = true
  expect((await check(tell)).decision).toBe('ask')
  hooks.isBroken = false
  expect(new Set(ran)).toEqual(new Set(['hwyl seen']))
  // Your own rules still stop it.
  decision = 'deny'
  expect((await check(tell)).decision).toBe('deny')
  decision = 'allow'
  hooks.isSeen = true
  expect((await check(tell)).decision).toBe('allow')
  // Other commands do not wait for Hwyl.
  ran.length = 0
  hooks.isSeen = false
  for (const command of ['git status', "hwyl reply 1-ab <<'EOF'\nI will tell you\nEOF", 'hwyl who', undefined]) expect((await check(command)).decision, String(command)).toBe('allow')
  expect(ran).toEqual([])
})

test('a reload resumes polling and does not resend the message in flight', async ($, on) => {
  const { clock, prompts, send } = harness(on)
  await hwyl($)
  send('1-a')
  await clock.advance(1000)
  send('2-b')
  await $.session.start({ cwd: '/work/My Project', surface: 'terminal', isInteractive: true })
  await clock.advance(3000)
  expect(prompts.length).toBe(1)
})

test('the line above the prompt', async ($, on) => {
  const { clock, send } = harness(on)
  on('ui.render', { component: 'AbovePrompt' }, () => ({ type: 'Box', children: [] }))
  await hwyl($)
  send('1-u', 'user')
  await clock.advance(1000)
  const props = { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 80, scroll: { offset: 0, bodyRows: 10 }, view: {} }
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ plugin: 'hwyl', surface, component: 'AbovePrompt', props })
    expect((await ui.findAll({ type: 'Text' })).map(t => t.text)).toEqual(['hwyl · answering you'])
    await ui.unmount()
  }
})
