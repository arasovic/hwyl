export type HwylRoom = {
  dir: string
  member: { id: string; tool: 'claude'; session: string; title: string; cwd: string; joinedAt: number }
  // The one room message in flight; turnId is set once its turn starts.
  current: { id: string; isUser: boolean; reply: { to: string[]; replyTo: string }; turnId?: string } | null
  // The last answer asked the user something.
  isWaiting: boolean
}

declare module 'claude-code' {
  interface PluginState {
    hwyl: { room: HwylRoom | null; guard: boolean }
  }
}
