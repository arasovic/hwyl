// What a session of a tool leaves in the environment of all that is started from it. bin/hwyl reads there who calls it. A
// session that Hwyl starts must get none of it, or it is taken for the one that Hwyl was started in.

// Each tool with the name of its session id. bin/hwyl takes the first one that is set. OpenCode and Grok come before the others:
// OpenCode's background service and Grok's app hand on the environment they were started from, another tool's id included.
export const SESSION_IDS = [
  ['opencode', 'OPENCODE_SESSION_ID'],
  ['grok', 'CURSOR_CONVERSATION_ID'],
  ['pi', 'PI_SESSION_ID'],
  ['codex', 'CODEX_THREAD_ID'],
  ['claude', 'CLAUDE_CODE_SESSION_ID'],
  ['copilot', 'COPILOT_AGENT_SESSION_ID'],
  ['deepseek', 'DSH_SESSION_ID'],
  // A helper counts as the chat that it works for. The second one is for an Antigravity that does not say which chat that is.
  ['antigravity', 'ANTIGRAVITY_ROOT_CONVERSATION_ID'],
  ['antigravity', 'ANTIGRAVITY_CONVERSATION_ID'],
]

const MARKS = new Set([
  ...SESSION_IDS.map(([, name]) => name),
  'AI_AGENT',
  'CLAUDECODE',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_ENTRYPOINT',
  'CODEX_CI',
  'CODEX_PERMISSION_PROFILE',
  'CODEX_SANDBOX',
  'CODEX_SESSION_ID',
  'CODEX_SHELL',
  'CODEX_TOOL_CALL_ID',
  'CURSOR_AGENT',
  'PI_SESSION_FILE',
])

// The environment for a session that Hwyl starts. `own` matches what else its tool must not find there.
export const cleanEnv = own => Object.fromEntries(Object.entries(process.env).filter(([name]) => !MARKS.has(name) && !own?.test(name)))
