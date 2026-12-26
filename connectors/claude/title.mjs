import { readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

// Claude Code keeps a file per running session, undocumented. The name is only shown, so a missing one is fine.
export function claudeTitle(session) {
  const folder = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'sessions')
  try {
    for (const name of readdirSync(folder).filter(name => name.endsWith('.json'))) {
      const running = JSON.parse(readFileSync(join(folder, name), 'utf8'))
      if (running.sessionId === session) return String(running.name ?? '').replace(/[\s\p{Cc}]+/gu, ' ').trim().slice(0, 80)
    }
  } catch {}
  return ''
}
