import assert from 'node:assert/strict'
import { test } from 'node:test'

import { newsOf } from '../page/news.js'

const works = (id, chat) => ({ id, chat, pending: { id: 'm' } })
const rests = (id, chat, more) => ({ id, chat, ...more })
const told = (before, after) => newsOf(...[before, after].map(state => ({ chats: [{ id: 'home' }, { id: 'game' }], asks: [], ...state }))).map(({ chat, waits, isAside }) => [chat.id, waits ?? (isAside ? 'aside' : 'done')])

test('the page tells once when a chat is done, when it waits for the user, and when a side chat answered', () => {
  const both = [works('a', 'home'), works('b', 'home'), works('c', 'game')]
  const one = [rests('a', 'home'), works('b', 'home'), works('c', 'game')]
  const none = [rests('a', 'home'), rests('b', 'home'), works('c', 'game')]
  const asking = [rests('a', 'home', { isAsking: true }), works('b', 'home'), works('c', 'game')]
  const ask = { id: 'k', member: 'c' }
  for (const [what, before, after, news] of [
    ['one of two is done', { members: both }, { members: one }, []],
    ['the last one is done', { members: one }, { members: none }, [['home', 'done']]],
    ['the last one is done, and a question still waits', { members: one, asks: [{ id: 'k', member: 'b' }] }, { members: none, asks: [{ id: 'k', member: 'b' }] }, []],
    ['nothing is new', { members: none }, { members: none }, []],
    ['two chats wait', { members: both }, { members: asking, asks: [ask] }, [['home', 'a'], ['game', 'k']]],
    ['they still wait', { members: asking, asks: [ask] }, { members: asking, asks: [ask] }, []],
    ['one more question', { members: asking, asks: [ask] }, { members: asking, asks: [ask, { id: 'l', member: 'c' }] }, [['game', 'l']]],
    ['an answer on the side', { members: one, asides: [] }, { members: one, asides: [{ chat: 'home', at: 5 }] }, [['home', 'aside']]],
    ['the same answer', { members: one, asides: [{ chat: 'home', at: 5 }] }, { members: one, asides: [{ chat: 'home', at: 5 }] }, []],
    ['the next answer', { members: one, asides: [{ chat: 'home', at: 5 }] }, { members: one, asides: [{ chat: 'home', at: 6 }] }, [['home', 'aside']]],
    ['the side chat is closed', { members: one, asides: [{ chat: 'home', at: 5 }] }, { members: one, asides: [] }, []],
    // A Hwyl of before side chats does not tell of them.
    ['both at once, after an update', { members: one }, { members: none, asides: [{ chat: 'home', at: 5 }] }, [['home', 'done'], ['home', 'aside']]],
  ]) assert.deepEqual(told(before, after), news, what)
})
