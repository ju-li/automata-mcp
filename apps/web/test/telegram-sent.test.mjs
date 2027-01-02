// Checks for a Telegram send whose message id is unknown: the bridge answers
// it as sent (apps/telegram-bridge/src/sent.ts), and the app says so to the
// model (server/utils/telegram-sent.ts).
//
//   pnpm test:telegram-sent
//
// Node loads the .ts modules directly (type stripping, Node >= 22.18). The
// bridge's sync and session code runs with a stubbed Telegram client and store.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { SessionManager } from '../../telegram-bridge/src/sessions.ts'
import { SessionSync } from '../../telegram-bridge/src/sync/syncer.ts'
import { sentAnswer } from '../../telegram-bridge/src/sent.ts'
import { withSentNote } from '../server/utils/telegram-sent.ts'

test('a send with its message answers id and date, and gets no note', () => {
  const sent = sentAnswer('42', { id: 7, date: 1_766_000_000 })
  assert.deepEqual(sent, { chatId: '42', messageId: 7, date: '2025-12-17T19:33:20.000Z' })
  assert.deepEqual(withSentNote(sent), sent)
})

test('a send Telegram gave no message for is sent, id unknown', () => {
  const sent = sentAnswer('42', undefined)
  assert.equal(sent.chatId, '42')
  assert.equal(sent.messageId, null)
  assert.ok(!Number.isNaN(Date.parse(sent.date)))
})

test('an unknown id reaches the model as sent, not to be repeated', () => {
  for (const messageId of [null, undefined]) {
    const sent = withSentNote({ chatId: '42', messageId, date: '2025-12-17T19:33:20.000Z' })
    assert.equal(sent.messageId, null)
    assert.match(sent.note, /^Sent, .*Do not send it again/)
  }
})

// teleproto is the bridge's dependency, not the web app's.
const { Api } = createRequire(new URL('../../telegram-bridge/package.json', import.meta.url))('teleproto')

const now = Math.floor(Date.now() / 1000)
const peerId = new Api.PeerUser({ userId: 42 })
const message = (id, fields) => new Api.Message({ id, peerId, message: 'x', date: now, ...fields })

/** A syncer whose Telegram answers `history` and whose store records what it is told. */
function syncWith(history, meId = '1') {
  const sync = new SessionSync({ invoke: async () => history() }, () => {}, 'session', meId, {})
  const stored = []
  const gaps = []
  sync.store = {
    writeBatch: async batch => { stored.push(...batch.messages.map(row => row.message_id)) },
    setGap: async chatId => { gaps.push(chatId) },
  }
  return { sync, stored, gaps }
}
const page = messages => () => new Api.messages.Messages({ messages, users: [], chats: [], topics: [] })
const since = (now - 60) * 1000

test('the missing message is stored even below a reply, and nothing older with it', async () => {
  const { sync, stored, gaps } = syncWith(page([
    message(12), message(11, { out: true }), message(3, { out: true, date: now - 3600 }),
  ]))
  await sync.refetchSince('42', {}, since)
  assert.deepEqual(stored, [12, 11])
  assert.deepEqual(gaps, [])
})

test('a refetch that finds nothing of ours records a gap', async () => {
  const { sync, stored, gaps } = syncWith(page([message(12)]))
  await sync.refetchSince('42', {}, since)
  assert.deepEqual(stored, [12])
  assert.deepEqual(gaps, ['42'])
})

test('Saved Messages need no `out` to count as ours', async () => {
  const { sync, gaps } = syncWith(page([message(12)]), '42')
  await sync.refetchSince('42', {}, since)
  assert.deepEqual(gaps, [])
})

test('a refetch that fails records a gap and never throws', async () => {
  const { sync, gaps } = syncWith(() => { throw new Error('TIMEOUT') })
  await sync.refetchSince('42', {}, since)
  assert.deepEqual(gaps, ['42'])
})

/** `SessionManager.send` with teleproto answering `sent`; no database, no network. */
function send(sent, sync) {
  const manager = Object.create(SessionManager.prototype)
  Object.assign(manager, {
    sql: async () => [{ chat_id: '42', access_hash: '7', migrated_to: null }],
    row: async () => ({}),
    runtime: () => ({ sync }),
    connectedClient: () => ({ sendMessage: async () => sent }),
  })
  return manager.send('session', '42', 'hi')
}

test('a send with no message back answers at once and refetches the chat', async () => {
  const calls = []
  const answer = await send(undefined, {
    saveSent: async () => assert.fail('nothing to save'),
    // Never settles: the answer must not wait for it.
    refetchSince: (...args) => { calls.push(args); return new Promise(() => {}) },
  })
  assert.equal(answer.messageId, null)
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], '42')
  assert.ok(calls[0][2] <= Date.now() - 60_000)
})

/** A store whose first `failures` writes fail; `stored` and `gaps` say what it took. */
function flakyStore(failures, { exists = false } = {}) {
  const store = {
    writes: 0, stored: [], gaps: [],
    writeBatch: async (batch) => {
      if (++store.writes <= failures) throw new Error('canceling statement due to statement timeout')
      store.stored.push(...batch.messages.map(row => row.message_id))
    },
    replyTarget: async () => exists ? { deleted: false } : undefined,
    setGap: async (chatId) => { store.gaps.push(chatId) },
  }
  return store
}

/** Let everything already due run, without moving the mocked clock. */
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)) }

/** Send message 9 through a syncer with `store`, on a clock the test moves. */
function sendStoring(t, store, history = () => assert.fail('no refetch')) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { sync } = syncWith(history)
  sync.store = store
  const sent = { sync, answer: undefined }
  sent.done = send(message(9, { out: true }), sync).then((answer) => { sent.answer = answer })
  return sent
}

test('an ordinary send answers once its message is stored', async (t) => {
  const store = flakyStore(0)
  const sent = sendStoring(t, store)
  await sent.done
  assert.equal(sent.answer.messageId, 9)
  assert.deepEqual(store.stored, [9])
})

test('a send whose write hangs is answered after three seconds, with its id', async (t) => {
  const store = flakyStore(0)
  let finish
  store.writeBatch = () => new Promise((resolve) => { finish = resolve })
  const sent = sendStoring(t, store)
  await settle()
  t.mock.timers.tick(2_999)
  await settle()
  assert.equal(sent.answer, undefined)
  t.mock.timers.tick(1)
  await sent.done
  assert.equal(sent.answer.messageId, 9)
  assert.equal(sent.answer.date, new Date(now * 1000).toISOString())
  // The write was left to finish, and nothing else is tried once it has.
  finish()
  await settle()
  t.mock.timers.tick(60_000)
  await settle()
  assert.deepEqual(store.gaps, [])
})

test('a failed write is tried again after 5 s, then 30 s', async (t) => {
  const store = flakyStore(2)
  const sent = sendStoring(t, store)
  await settle()
  t.mock.timers.tick(3_000)
  await sent.done
  assert.equal(sent.answer.messageId, 9)
  assert.equal(store.writes, 1)
  t.mock.timers.tick(2_000)
  await settle()
  assert.equal(store.writes, 2)
  t.mock.timers.tick(30_000)
  await settle()
  assert.deepEqual(store.stored, [9])
  assert.deepEqual(store.gaps, [])
})

test('a write that keeps failing ends in a refetch', async (t) => {
  const store = flakyStore(3)
  const sent = sendStoring(t, store, page([message(9, { out: true })]))
  await settle()
  t.mock.timers.tick(5_000)
  await sent.done
  await settle()
  t.mock.timers.tick(30_000)
  await settle()
  assert.equal(store.writes, 4)
  assert.deepEqual(store.stored, [9])
  assert.deepEqual(store.gaps, [])
})

test('a retry leaves a copy that a live edit already stored', async (t) => {
  const store = flakyStore(1, { exists: true })
  const sent = sendStoring(t, store)
  await settle()
  t.mock.timers.tick(5_000)
  await sent.done
  await settle()
  assert.equal(store.writes, 1)
})

test('nothing is written once sync has stopped: unlinking wiped the chats', async (t) => {
  const store = flakyStore(1)
  const sent = sendStoring(t, store)
  await settle()
  sent.sync.stopped = true
  t.mock.timers.tick(60_000)
  await sent.done
  await settle()
  t.mock.timers.tick(60_000)
  await settle()
  assert.equal(store.writes, 1)
  assert.deepEqual(store.gaps, [])
})

test('a database that stays down changes nothing: the send is still answered as sent', async (t) => {
  const unhandled = []
  const note = error => unhandled.push(error)
  process.on('unhandledRejection', note)
  const store = flakyStore(Infinity)
  store.setGap = async (chatId) => { store.gaps.push(chatId); throw new Error('connection lost') }
  const sent = sendStoring(t, store, page([message(9, { out: true })]))
  await settle()
  t.mock.timers.tick(5_000)
  await sent.done
  assert.equal(sent.answer.messageId, 9)
  await settle()
  t.mock.timers.tick(30_000)
  await settle()
  process.off('unhandledRejection', note)
  assert.deepEqual(store.gaps, ['42'])
  assert.deepEqual(unhandled, [])
})
