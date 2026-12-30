// Checks that a channel Telegram stops answering for, or answers wrongly, does
// not stay silent: the real teleproto client (apps/telegram-bridge/src/client.ts)
// and the real syncer, with a fake Telegram behind them. A teleproto bump that
// changes how differences are fetched fails here.
//
//   pnpm test:telegram-stalled
//
// Node loads the .ts modules directly (type stripping, Node >= 22.18). No
// network and no database: `TelegramClient.prototype.invoke` answers, and the
// store records what it is told.

import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { SessionManager } from '../../telegram-bridge/src/sessions.ts'
import { SessionSync } from '../../telegram-bridge/src/sync/syncer.ts'

// teleproto is the bridge's dependency, not the web app's.
const { Api, TelegramClient, helpers, sessions } = createRequire(new URL('../../telegram-bridge/package.json', import.meta.url))('teleproto')

const long = value => helpers.returnBigInt(String(value))
const chatOf = channel => String(-1000000000000 - channel)
const channelEntity = id => new Api.Channel({ id: long(id), title: 'c', accessHash: long(9), photo: new Api.ChatPhotoEmpty(), date: 1, megagroup: true })
const message = (channel, id) => new Api.Message({
  id, peerId: new Api.PeerChannel({ channelId: long(channel) }), date: Math.floor(Date.now() / 1000), message: 'm',
})
const empty = pts => new Api.updates.ChannelDifferenceEmpty({ final: true, pts, timeout: 30 })
const never = () => new Promise(() => {})

/** Every message of the channel up to `top`, one per pts. */
const everything = top => (channel, pts) => pts >= top
  ? empty(pts)
  : new Api.updates.ChannelDifference({
      final: true, pts: top, timeout: 30, otherUpdates: [], chats: [channelEntity(channel)], users: [],
      newMessages: Array.from({ length: top - pts }, (_, i) => message(channel, pts + 1 + i)),
    })

const realInvoke = TelegramClient.prototype.invoke
const open = []
after(() => {
  TelegramClient.prototype.invoke = realInvoke
  for (const { client, sync } of open) {
    sync.stop()
    client.updateManager.stop()
  }
})

const servers = new WeakMap()
TelegramClient.prototype.invoke = async function (request) {
  const server = servers.get(this)
  server.requests.push(request.className)
  if (request instanceof Api.updates.GetChannelDifference) return server.difference(Number(request.channel.channelId), request.pts)
  if (request instanceof Api.updates.GetDifference) return server.common()
  if (request instanceof Api.messages.GetPeerDialogs) {
    const channel = Number(request.peers[0].channelId)
    return new Api.messages.PeerDialogs({
      dialogs: [new Api.Dialog({
        peer: new Api.PeerChannel({ channelId: long(channel) }), topMessage: server.current, pts: server.current,
        readInboxMaxId: 0, readOutboxMaxId: 0, unreadCount: 0, unreadMentionsCount: 0, unreadReactionsCount: 0,
        unreadPollVotesCount: 0, notifySettings: new Api.PeerNotifySettings({}),
      })],
      messages: [], chats: [], users: [], state: new Api.updates.State({ pts: 1, qts: 1, date: 1, seq: 1, unreadCount: 0 }),
    })
  }
  if (request instanceof Api.messages.GetHistory) {
    const channel = Number(request.peer.channelId)
    const messages = []
    for (let id = server.current; id > request.minId; id--) messages.push(message(channel, id))
    return new Api.messages.ChannelMessages({ pts: server.current, count: messages.length, messages, topics: [], chats: [channelEntity(channel)], users: [] })
  }
  throw new Error(`unexpected ${request.className}`)
}

/** A client as the bridge builds it and its syncer, over `server`. Starts with message 10 of each channel stored. */
async function start(server) {
  const manager = Object.create(SessionManager.prototype)
  manager.config = { telegram: { apiId: 1, apiHash: 'x' }, testServers: true }
  const client = manager.newClient(new sessions.StringSession(''))
  client.differenceDeadlineMs = 300
  client._selfInputPeer = new Api.InputPeerUser({ userId: long(1), accessHash: long(5) })
  client._sender = { isConnected: () => true, userDisconnected: false }
  client.getInputEntity = async peer => new Api.InputPeerChannel({ channelId: peer.channelId, accessHash: long(9) })
  const state = { requests: [], current: 10, common: never, ...server }
  servers.set(client, state)

  const sync = new SessionSync(client, () => {}, 'session', '1', { pageDelayMs: 0 })
  const chats = new Map()
  const chat = id => chats.get(id) ?? chats.set(id, { stored: new Set(), pts: 0, gaps: 0 }).get(id)
  sync.store = {
    writeBatch: async (batch) => {
      for (const row of batch.messages ?? []) chat(row.chat_id).stored.add(Number(row.message_id))
      for (const [id, pts] of batch.channelPts ?? []) chat(id).pts = Math.max(chat(id).pts, pts)
    },
    setChannelPts: async (id, pts, exact) => { chat(id).pts = exact ? pts : Math.max(chat(id).pts, pts) },
    channelsForCatchUp: async () => [],
    channelForCatchUp: async id => ({ chat_id: id, access_hash: '9', channel_pts: chat(id).pts }),
    chat: async () => ({ access_hash: '9' }),
    setGap: async (id) => { chat(id).gaps++ },
    maxMessageId: async id => Math.max(...chat(id).stored),
    newestReceivedId: async id => Math.max(...chat(id).stored),
    upsertUsers: async () => {},
    refreshKnownChats: async () => {},
  }
  client.updateManager.refreshFromState({ pts: 10, qts: 1, date: 1, seq: 1 })
  await sync.attach()
  // As after `start()`, whose catch-up and dialog pass are not what these are about.
  sync.started = true
  client.updateManager.start()
  open.push({ client, sync })

  const send = (channel, id) => {
    state.current = Math.max(state.current, id)
    client.updateManager.onUpdates(new Api.Updates({
      updates: [new Api.UpdateNewChannelMessage({ message: message(channel, id), pts: id, ptsCount: 1 })],
      users: [], chats: [channelEntity(channel)], date: 1, seq: 0,
    }))
  }
  return { client, send, server: state, chat: channel => chat(chatOf(channel)) }
}

async function until(done, what) {
  for (const end = Date.now() + 15_000; !done();) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
const has = (chat, from, to) => {
  for (let id = from; id <= to; id++) if (!chat.stored.has(id)) return false
  return true
}

test('a channel difference that is never answered is asked for again', async () => {
  let asked = 0
  const { send, chat } = await start({ difference: (channel, pts) => ++asked === 1 ? never() : everything(12)(channel, pts) })
  send(1, 10)
  send(1, 12) // 11 never came
  await until(() => has(chat(1), 10, 12), 'the missing messages')
  send(1, 13)
  await until(() => has(chat(1), 10, 13), 'the next live message')
  assert.equal(chat(1).gaps, 0)
})

test('a channel told "nothing new" while Telegram is ahead gets its messages, and a gap on record', async () => {
  const { send, chat, server } = await start({ difference: (channel, pts) => empty(pts) })
  send(1, 10)
  let id = 12 // 11 never came
  send(1, id)
  const timer = setInterval(() => { send(1, ++id) }, 1_200)
  try {
    await until(() => chat(1).gaps > 0, 'the stall to be noticed')
  }
  finally {
    clearInterval(timer)
  }
  await until(() => has(chat(1), 10, id), 'everything up to the last message')
  await pause(300)
  send(1, ++id)
  await until(() => has(chat(1), 10, id), 'the next live message')
  assert.equal(chat(1).gaps, 1)
  assert.equal(chat(1).pts, id)
  assert.equal(server.requests.filter(name => name === 'messages.GetPeerDialogs').length, 1)
})

test('"nothing new" is believed when Telegram stands where we do', async () => {
  const { client, chat, server } = await start({ difference: (channel, pts) => empty(pts) })
  const request = () => new Api.updates.GetChannelDifference({
    channel: new Api.InputChannel({ channelId: long(1), accessHash: long(9) }), filter: new Api.ChannelMessagesFilterEmpty(), pts: 10, limit: 100, force: true,
  })
  for (let i = 0; i < 3; i++) assert.equal((await client.invoke(request())).pts, 10)
  assert.equal(server.requests.at(-1), 'messages.GetPeerDialogs')
  assert.equal(chat(1).gaps, 0)
})

test('our own catch-up does not wait for ever either', async () => {
  const { client } = await start({ difference: never })
  await assert.rejects(
    client.channelDifference(new Api.updates.GetChannelDifference({
      channel: new Api.InputChannel({ channelId: long(1), accessHash: long(9) }), filter: new Api.ChannelMessagesFilterEmpty(), pts: 10, limit: 100, force: true,
    })),
    /no answer to updates\.GetChannelDifference/,
  )
})

test('a common difference that is never answered is asked for again', async () => {
  let asked = 0
  const { client } = await start({
    difference: never,
    common: () => ++asked === 1 ? never() : new Api.updates.DifferenceEmpty({ date: 5, seq: 7 }),
  })
  await client.updateManager.catchUp()
  await until(() => client.updateManager.state?.seq === 7, 'the second answer')
  assert.equal(asked, 2)
})
