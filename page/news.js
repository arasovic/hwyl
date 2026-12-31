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

// What answers on this port gets the key and shows the user what to approve. A tab stays open after Hwyl closed, and then any
// program can have the port. So before each request with the key, what is there proves that it has the key too.
// This has no file of its own, because a Hwyl 0.1.1 that is still open after an update hands out only the files that it knows.
const PROOF_MS = 10_000

const bytes = text => new TextEncoder().encode(text)

// The same as proofOf() in lib/gate.mjs.
async function proofOf(port, key, text) {
  const own = await crypto.subtle.importKey('raw', bytes(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign('HMAC', own, bytes(`${port} ${text}`)))))
}

const noKey = () => Object.assign(new Error('This address has no valid key. Run: hwyl open'), { status: 401 })

// Whether the last proof was right.
let isHwyl
// Whether this page came from a Hwyl 0.1.1, which cannot prove anything. Only the first request can tell, because a later one may
// reach a stranger.
let isOld

// The first argument is the location of the page.
export async function reach({ origin, port }, key, method, path, value) {
  const text = crypto.randomUUID()
  let isRight = false
  try {
    const proof = await fetch(`${origin}/api/proof?of=${text}`, { signal: AbortSignal.timeout(PROOF_MS) })
    if (isHwyl === undefined) isOld = proof.status === 401
    // An empty key is an error for crypto.subtle.
    isRight = isOld || (!!key && (await proof.text()) === (await proofOf(port, key, text)))
    // A stranger can make the browser keep another page under this address, for the next reload. This replaces it.
    if (isRight && !isHwyl) await fetch(`${origin}/`, { cache: 'reload' })
  } finally {
    isHwyl = isRight
  }
  if (!isRight) throw noKey()
  const answer = await fetch(`${origin}/api/${path}`, { method, headers: { authorization: key }, body: value && JSON.stringify(value), cache: 'no-store' })
  if (answer.status === 401) throw noKey()
  const result = await answer.json()
  if (!answer.ok) throw Object.assign(new Error(result.error), { status: answer.status, untrusted: result.untrusted })
  return result
}

// The key is in the address so that a reload works. While Hwyl is away it is not, because a reload would hand it to a page
// of whatever has the port.
export const addressOf = (key, chat) => `/#${isHwyl === false ? '' : key}${chat && `/${chat}`}`
