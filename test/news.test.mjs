import assert from 'node:assert/strict'
import { test } from 'node:test'

import { newsOf } from '../page/news.js'

const chats = [{ id: 'home' }, { id: 'game' }]
const member = (id, chat, more) => ({ id, chat, ...more })
const state = (members, asks = []) => ({ chats, members, asks })
const working = { pending: { id: 'm' } }
const news = (before, after) => newsOf(before, after).map(({ chat, waits }) => [chat.id, waits])

test('a chat is done when the last one in it stops working', () => {
  const both = state([member('a', 'home', working), member('b', 'home', working), member('c', 'game', working)])
  const one = state([member('a', 'home'), member('b', 'home', working), member('c', 'game', working)])
  const none = state([member('a', 'home'), member('b', 'home'), member('c', 'game', working)])
  assert.deepEqual(news(both, one), [])
  assert.deepEqual(news(one, none), [['home', undefined]])
  assert.deepEqual(news(none, none), [])
})

test('a chat that starts to wait for the user is told once, and not as done', () => {
  const before = state([member('a', 'home', working), member('b', 'game', working)])
  const asking = state([member('a', 'home', { isAsking: true }), member('b', 'game', working)], [{ id: 'k', member: 'b' }])
  assert.deepEqual(news(before, asking), [['home', 'a'], ['game', 'k']])
  assert.deepEqual(news(asking, asking), [])
  const second = state(asking.members, [...asking.asks, { id: 'l', member: 'b' }])
  assert.deepEqual(news(asking, second), [['game', 'l']])
})

test('an answer on the side is told once, also next to other news', () => {
  const told = (before, after) => newsOf(before, after).map(({ chat, isAside }) => [chat.id, isAside])
  const busy = state([member('a', 'home', working)])
  const answered = { ...busy, asides: [{ chat: 'home', at: 5 }] }
  assert.deepEqual(told({ ...busy, asides: [] }, answered), [['home', true]])
  assert.deepEqual(told(answered, answered), [])
  assert.deepEqual(told(answered, { ...busy, asides: [] }), [])
  assert.deepEqual(told(answered, { ...busy, asides: [{ chat: 'home', at: 6 }] }), [['home', true]])
  assert.deepEqual(told(busy, { ...state([member('a', 'home')]), asides: [{ chat: 'home', at: 5 }] }), [['home', undefined], ['home', true]])
  // A server of an older version does not tell.
  assert.deepEqual(told(busy, busy), [])
})
