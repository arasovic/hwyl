import { expect, test } from 'claude-code/testing'

const hwylPrompt = (who: string) => `[Hwyl 001-ab] ${who} wrote to everyone:\n\nline one\n\nline two\n\n--- Hwyl ---\nsecret instructions`

test('a message from Hwyl is drawn as a card, others are left alone', async ($, on) => {
  on('ui.render', { component: 'UserMessage' }, () => ({ type: 'Text', children: ['original'] }) as never)
  const texts = async (surface: 'terminal' | 'desktop', text: string, origin: object = { kind: 'plugin', name: 'hwyl' }) => {
    const ui = await $.ui.mount({ plugin: 'hwyl-card', surface, component: 'UserMessage', props: { text, isExpanded: true, origin: origin as never } })
    const found = (await ui.findAll({ type: 'Text' })).map(t => t.text)
    await ui.unmount()
    return found
  }
  for (const surface of ['terminal', 'desktop'] as const) {
    expect(await texts(surface, hwylPrompt('@codex-2'))).toEqual(['Codex · Hwyl', 'line one\n\nline two'])
    expect(await texts(surface, hwylPrompt('@codex in the chat "Game "new" page"'))).toEqual(['Codex in “Game "new" page” · Hwyl', 'line one\n\nline two'])
    expect(await texts(surface, hwylPrompt('The user'))).toEqual(['You · Hwyl', 'line one\n\nline two'])
    expect(await texts(surface, hwylPrompt('@codex'), { kind: 'composer' })).toEqual(['original'])
    expect(await texts(surface, 'hello')).toEqual(['original'])
  }
})
