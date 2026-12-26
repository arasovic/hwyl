export const isWorking = (state, chat) => state.members.some(member => member.chat === chat && member.pending)

// The commands that wait for the user's OK in a chat, and the agents whose last answer asks something.
export const waitsIn = (state, chat) => [
  ...state.asks.filter(ask => state.members.find(({ id }) => id === ask.member)?.chat === chat),
  ...state.members.filter(member => member.chat === chat && member.isAsking),
].map(({ id }) => id)

// Since when a chat has an answer on the side.
export const asideAt = (state, chat) => state.asides?.find(aside => aside.chat === chat)?.at

// What happened between two states that the user wants to hear of: a chat waits for them, everyone in it is done, or its side
// chat has an answer.
export function newsOf(before, after) {
  return after.chats.flatMap(chat => {
    const known = waitsIn(before, chat.id)
    const waits = waitsIn(after, chat.id)
    const fresh = waits.find(id => !known.includes(id))
    const isDone = isWorking(before, chat.id) && !isWorking(after, chat.id) && !waits.length
    const at = asideAt(after, chat.id)
    return [...(fresh ? [{ chat, waits: fresh }] : isDone ? [{ chat }] : []), ...(at && at !== asideAt(before, chat.id) ? [{ chat, isAside: true }] : [])]
  })
}
