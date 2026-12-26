import type { Register } from 'claude-code'

const COLORS: Record<string, string> = { claude: '#e0673d', codex: '#5585ee', pi: '#1fa777', user: '#82948d' }

// A prompt from Hwyl as docs/add-a-tool.md describes it: a marker line, the message, then instructions for the agent.
function card(prompt: string) {
  const found = /\[Hwyl \d+-\w+\] (?:The user|@([a-z][a-z0-9]*)[\w-]*(?: in the chat "(.*)")?) wrote to (?:you|everyone):\n\n([\s\S]*?)\n\n--- Hwyl ---\n/.exec(prompt)
  if (!found) return undefined
  const [, tool = 'user', chat, text = ''] = found
  return { name: (tool === 'user' ? 'You' : tool.slice(0, 1).toUpperCase() + tool.slice(1)) + (chat ? ' in “' + chat + '”' : ''), color: COLORS[tool] ?? '#8a8a8a', text }
}

export const register: Register = on => {
  // isExpanded is not looked at: Claude Code 2.1.358 sets it for a plugin's prompt in the normal view too.
  on('ui.render', { component: 'UserMessage' }, async ($, e, next) => {
    const { origin, text } = e.props
    const shown = origin.kind === 'plugin' && origin.name === 'hwyl' ? card(text) : undefined
    if (!shown) return next(e)
    const { Box, Text } = $.ui.resolve(e)
    return (
      <Box flexDirection="column" borderStyle="round" borderColor={shown.color} paddingX={1}>
        <Text bold color={shown.color}>{`${shown.name} · Hwyl`}</Text>
        <Text>{shown.text}</Text>
      </Box>
    )
  })
}
