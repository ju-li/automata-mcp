/**
 * Channels Telegram does not push to a session: the dialog list says how far
 * each one is, and one that is behind is fetched by its difference, wherever it
 * sits in the list. One the list leaves out is asked about by name. And what a
 * channel received while the bridge was down, fetched on reconnect whatever is
 * pushed meanwhile. The real syncer and store, with a fake Telegram.
 *
 *   pnpm test:telegram-lag
 *
 * Needs TEST_DATABASE_URL, a role that may CREATE DATABASE; skipped without it.
 */
import { after, afterEach, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import postgres from 'postgres'
import { SessionSync } from '../../telegram-bridge/src/sync/syncer.ts'
import { connect, ensureBridgeSchema, migrate } from '../../telegram-bridge/src/db.ts'

const url = process.env.TEST_DATABASE_URL
const options = { skip: url ? false : 'TEST_DATABASE_URL is not set' }

// teleproto is the bridge's dependency, not the web app's.
const { Api, helpers } = createRequire(new URL('../../telegram-bridge/package.json', import.meta.url))('teleproto')
const long = value => helpers.returnBigInt(String(value))
const chatOf = channel => String(-1000000000000 - channel)
const now = Math.floor(Date.now() / 1000)

const channelEntity = (id, fields = {}) => new Api.Channel({
  id: long(id), title: 'c', accessHash: long(9), photo: new Api.ChatPhotoEmpty(), date: 1, megagroup: true, ...fields,
})
const peerOf = id => new Api.PeerChannel({ channelId: long(id) })
const message = (peerId, id) => new Api.Message({ id, peerId, date: now, message: 'm' })
const range = (from, to) => Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => from + i)

const name = `telegram_lag_${randomUUID().slice(0, 8)}`
let admin, sql, id, sync, server

before(async () => {
  if (!url) return
  admin = postgres(url, { max: 1, onnotice: () => {} })
  await admin`CREATE DATABASE ${admin(name)}`
  const target = new URL(url)
  target.pathname = `/${name}`
  sql = connect(target.href)
  await ensureBridgeSchema(sql)
  await migrate(sql)
})

after(async () => {
  await sql?.end({ timeout: 5 })
  if (admin) {
    await admin`DROP DATABASE IF EXISTS ${admin(name)} WITH (FORCE)`
    await admin.end({ timeout: 5 })
  }
})

/** Message n of a channel is its pts n, so a channel stands at `top` in both. */
beforeEach(async () => {
  if (!url) return
  id = randomUUID()
  await sql`INSERT INTO sessions ${sql({ id, name: id, api_key_hash: id })}`
  server = {
    channels: [], // [id, top], most recent first
    groups: [],
    unlisted: new Set(), // in the account, not in its dialog list
    left: new Set(),
    forbidden: new Set(), // fail any request naming them
    peerRequests: [],
    history: (peer, minId, top) => range(minId + 1, top),
    difference: (channel, pts, top) => pts >= top
      ? new Api.updates.ChannelDifferenceEmpty({ final: true, pts, timeout: 30 })
      : new Api.updates.ChannelDifference({
          final: true, pts: top, timeout: 30, otherUpdates: [], chats: [channelEntity(channel)], users: [],
          newMessages: range(pts + 1, top).map(n => message(peerOf(channel), n)),
        }),
    asked: [],
  }
  const topOf = channel => server.channels.find(([n]) => n === channel)[1]
  const client = {
    connected: true,
    addEventHandler(handler) { server.push = handler },
    removeEventHandler() {},
    catchUp: async () => { await server.duringCatchUp?.() },
    async* iterDialogs({ limit = Infinity } = {}) {
      const list = [
        ...server.groups.map(([n, top]) => {
          const peer = new Api.PeerChat({ chatId: long(n) })
          return {
            entity: new Api.Chat({ id: long(n), title: 'g', photo: new Api.ChatPhotoEmpty(), participantsCount: 2, date: 1, version: 1 }),
            message: message(peer, top), dialog: { topMessage: top },
          }
        }),
        ...server.channels.filter(([n]) => !server.unlisted.has(n)).map(([n, top]) => ({
          entity: channelEntity(n), message: message(peerOf(n), top), dialog: { topMessage: top, pts: top },
        })),
      ]
      for (const dialog of list.slice(0, limit)) yield { ...dialog, date: now, unreadCount: 0, archived: false }
    },
    async channelDifference(request) {
      const channel = Number(request.channel.channelId)
      server.asked.push(channel)
      return server.difference(channel, request.pts, topOf(channel))
    },
    async invoke(request) {
      if (request instanceof Api.messages.GetPeerDialogs) {
        const ids = request.peers.map(peer => Number(peer.channelId))
        server.peerRequests.push(ids)
        if (ids.some(n => server.forbidden.has(n))) throw Object.assign(new Error('CHANNEL_PRIVATE'), { errorMessage: 'CHANNEL_PRIVATE' })
        return new Api.messages.PeerDialogs({
          dialogs: ids.map(n => new Api.Dialog({
            peer: peerOf(n), topMessage: topOf(n), pts: topOf(n), readInboxMaxId: 0, readOutboxMaxId: 0, unreadCount: 0,
            unreadMentionsCount: 0, unreadReactionsCount: 0, notifySettings: new Api.PeerNotifySettings({}),
          })),
          messages: [], users: [], chats: ids.map(n => channelEntity(n, { left: server.left.has(n) })),
        })
      }
      assert.ok(request instanceof Api.messages.GetHistory, request.className)
      const channel = request.peer instanceof Api.InputPeerChannel
      const n = Number(channel ? request.peer.channelId : request.peer.chatId)
      const peer = channel ? peerOf(n) : new Api.PeerChat({ chatId: long(n) })
      const top = channel ? topOf(n) : server.groups.find(([g]) => g === n)[1]
      const messages = server.history(peer, request.minId, top).map(m => message(peer, m)).reverse()
      return new Api.messages.Messages({ messages, topics: [], chats: [], users: [] })
    },
  }
  sync = new SessionSync(client, sql, id, '1', { pageDelayMs: 0, days: 3650, maxPerChat: 0, includeBroadcast: false })
  // Older history is not what these are about.
  sync.runBackfill = async () => {}
})

afterEach(() => { sync?.stop() })

/** One pass of the dialog list, and the catch-ups it started. Only ever run after `start()`. */
async function pass(times = 1) {
  sync.started = true
  for (let i = 0; i < times; i++) {
    await sync.reconcile()
    await sync.catchUpRun
  }
}
const stored = async chat => (await sql`
  SELECT message_id::int AS id FROM messages WHERE session_id = ${id} AND chat_id = ${chat} ORDER BY 1`).map(row => row.id)
const chatState = async (chat) => {
  const [row] = await sql`SELECT channel_pts, gap_since, updated_at FROM chats WHERE session_id = ${id} AND chat_id = ${chat}`
  return row
}

test('a group whose history comes back empty gets every message, not only the newest', options, async () => {
  server.channels = [[1, 10]]
  server.history = () => []
  await pass()
  assert.deepEqual(await stored(chatOf(1)), [10])
  server.channels = [[1, 15]]
  await pass()
  assert.deepEqual(await stored(chatOf(1)), range(10, 15))
  assert.equal((await chatState(chatOf(1))).channel_pts, 15)
  assert.equal((await chatState(chatOf(1))).gap_since, null)
})

test('a channel that is not behind is not asked about', options, async () => {
  server.channels = [[1, 10]]
  await pass(3)
  assert.deepEqual(server.asked, [])
})

test('one with updates still queued is left to them', options, async () => {
  server.channels = [[1, 10]]
  await pass()
  sync.queuedPerChannel.set(chatOf(1), 1)
  server.channels = [[1, 12]]
  await pass()
  assert.deepEqual(server.asked, [])
})

test('told "nothing new" all the same, it takes the messages from history and records a gap', options, async () => {
  server.channels = [[1, 10]]
  await pass()
  server.channels = [[1, 14]]
  server.difference = (channel, pts) => new Api.updates.ChannelDifferenceEmpty({ final: true, pts, timeout: 30 })
  await pass()
  assert.deepEqual(await stored(chatOf(1)), range(10, 14))
  assert.equal((await chatState(chatOf(1))).channel_pts, 14)
  assert.notEqual((await chatState(chatOf(1))).gap_since, null)
})

test('a basic group is still filled forward from history', options, async () => {
  server.groups = [[5, 10]]
  await pass()
  server.groups = [[5, 13]]
  await pass()
  assert.deepEqual(await stored('-5'), range(10, 13))
})

test('a channel far down the list is caught up within the hour, and unchanged ones are not rewritten', options, async () => {
  const quiet = range(1, 129).map(n => [n, 10])
  server.channels = [...quiet, [130, 10]]
  await sync.syncDialogs()
  const before = await chatState(chatOf(120))

  server.channels = [...quiet, [130, 13]]
  await pass(5)
  assert.deepEqual(await stored(chatOf(130)), [10])
  await pass()
  assert.deepEqual(await stored(chatOf(130)), range(10, 13))
  assert.deepEqual(server.asked, [130])
  assert.deepEqual(await chatState(chatOf(120)), before)
})

/** Channels 1 to `count` are synced at 10, then `unlisted` drop out of the dialog list. */
async function dropFromList(count, unlisted) {
  server.channels = range(1, count).map(n => [n, 10])
  await sync.syncDialogs()
  server.unlisted = new Set(unlisted)
}
const moveTo = (top, ...channels) => {
  server.channels = server.channels.map(([n, was]) => [n, channels.includes(n) ? top : was])
}

test('a channel the dialog list leaves out is caught up within the hour', options, async () => {
  await dropFromList(3, [2, 3])
  moveTo(14, 2)
  await pass(5)
  assert.deepEqual(server.peerRequests, [])
  await pass()
  assert.deepEqual(server.peerRequests.map(ids => ids.toSorted()), [[2, 3]])
  assert.deepEqual(await stored(chatOf(2)), range(10, 14))
  assert.equal((await chatState(chatOf(2))).channel_pts, 14)
  assert.equal((await chatState(chatOf(2))).gap_since, null)
  assert.deepEqual(server.asked, [2])
})

test('one the account has left is marked so, not fetched, and not asked about again', options, async () => {
  await dropFromList(2, [2])
  server.left.add(2)
  moveTo(14, 2)
  await pass(12)
  assert.deepEqual(server.peerRequests, [[2]])
  assert.deepEqual(server.asked, [])
  assert.deepEqual(await stored(chatOf(2)), [10])
  const [row] = await sql`SELECT is_member FROM chats WHERE session_id = ${id} AND chat_id = ${chatOf(2)}`
  assert.equal(row.is_member, false)
})

test('one inaccessible channel does not keep the others from being caught up', options, async () => {
  await dropFromList(6, range(2, 6))
  server.forbidden.add(4)
  moveTo(13, 2, 3, 5, 6)
  await pass(6)
  for (const n of [2, 3, 5, 6]) assert.deepEqual(await stored(chatOf(n)), range(10, 13))
  assert.equal((await chatState(chatOf(4))).channel_pts, null)
  server.peerRequests = []
  await pass(6)
  assert.equal(server.peerRequests.length, 1)
  assert.ok(!server.peerRequests[0].includes(4))
})

test('they are asked about at most 100 at a time', options, async () => {
  await dropFromList(130, range(1, 130))
  await pass(6)
  assert.deepEqual(server.peerRequests.map(ids => ids.length), [100, 30])
  assert.deepEqual(server.peerRequests.flat().toSorted((a, b) => a - b), range(1, 130))
  assert.deepEqual(server.asked, [])
})

test('a list that failed half way says nothing about what it did not list', options, async () => {
  await dropFromList(2, [2])
  const whole = sync.client.iterDialogs
  await pass(5)
  sync.client.iterDialogs = async function* () {
    yield* whole({ limit: 1 })
    throw new Error('TIMEOUT')
  }
  await pass()
  assert.deepEqual(server.peerRequests, [])
})

const live = (channel, n) => new Api.UpdateNewChannelMessage({ message: message(peerOf(channel), n), pts: n, ptsCount: 1 })
/** Long enough for a queued update to be written, were it queued. */
const settle = () => new Promise(resolve => setTimeout(resolve, 200))

test('a message pushed right after a reconnect does not hide the ones sent while the bridge was down', options, async () => {
  server.channels = [[1, 10], [2, 10]]
  await sync.syncDialogs()

  // Down for 11 to 15 of both. 16 is pushed before the connection is confirmed
  // in one, and during the common catch-up in the other.
  server.channels = [[1, 16], [2, 16]]
  await sync.attach()
  server.push(live(1, 16))
  await settle()
  server.duringCatchUp = async () => {
    server.push(live(2, 16))
    await settle()
  }
  await sync.start()

  for (const n of [1, 2]) {
    assert.deepEqual(await stored(chatOf(n)), range(10, 16))
    assert.equal((await chatState(chatOf(n))).channel_pts, 16)
    assert.equal((await chatState(chatOf(n))).gap_since, null)
  }
})

test('no channel is caught up before the connection is confirmed', options, async () => {
  server.channels = [[1, 10]]
  await sync.syncDialogs()
  server.channels = [[1, 12]]
  await sync.attach()
  server.push(live(1, 12))
  await settle()
  assert.deepEqual(server.asked, [])
  await sync.start()
  assert.deepEqual(server.asked, [1])
  assert.deepEqual(await stored(chatOf(1)), range(10, 12))
})

test('a channel not tracked yet has its messages stored as they are pushed', options, async () => {
  await sync.attach()
  server.push(live(3, 5))
  await settle()
  assert.deepEqual(await stored(chatOf(3)), [5])
})

test('updates are not listened to when the tracked channels cannot be read', options, async () => {
  sync.store.channelsForCatchUp = async () => { throw new Error('TIMEOUT') }
  await assert.rejects(sync.attach(), /TIMEOUT/)
  assert.equal(server.push, undefined)
})
