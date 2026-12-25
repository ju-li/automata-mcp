// Checks for what teleproto does with missed updates, run against the real
// client (apps/telegram-bridge/src/client.ts) with a fake Telegram behind it, so
// a teleproto bump that changes it fails here.
//
//   pnpm test:telegram-updates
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
const CHANNEL = 777
const CHAT = '-1000000000777'
/** Our stored pts for the channel, and where Telegram's now stands. */
const STORED = 50
const SERVER = 60

const channel = new Api.Channel({ id: long(CHANNEL), title: 'c', accessHash: long(9), photo: new Api.ChatPhotoEmpty(), date: 1, megagroup: true })
const message = id => new Api.Message({ id, peerId: new Api.PeerChannel({ channelId: long(CHANNEL) }), date: Math.floor(Date.now() / 1000), message: 'm' })
const newMessage = (id, pts) => new Api.UpdateNewChannelMessage({ message: message(id), pts, ptsCount: 1 })
const deletion = (id, pts) => new Api.UpdateDeleteChannelMessages({ channelId: long(CHANNEL), messages: [id], pts, ptsCount: 1 })
const updates = list => new Api.Updates({ updates: list, users: [], chats: [channel], date: 1, seq: 0 })
const dialog = (pts, topMessage) => new Api.Dialog({
  peer: new Api.PeerChannel({ channelId: long(CHANNEL) }), topMessage, pts,
  readInboxMaxId: 0, readOutboxMaxId: 0, unreadCount: 0, unreadMentionsCount: 0, unreadReactionsCount: 0,
  unreadPollVotesCount: 0, notifySettings: new Api.PeerNotifySettings({}),
})
const tooLongAnswer = (pts, top) => new Api.updates.ChannelDifferenceTooLong({
  final: true, timeout: 30, dialog: dialog(pts, top), messages: [message(top)], chats: [channel], users: [],
})

/** Messages 51–54 and the deletion of 40, for whoever asks from the stored pts. */
function channelDifference(pts) {
  if (pts >= SERVER) return new Api.updates.ChannelDifferenceEmpty({ final: true, pts, timeout: 30 })
  if (pts < STORED) return tooLongAnswer(SERVER, 54)
  return new Api.updates.ChannelDifference({
    final: true, pts: SERVER, timeout: 30, newMessages: [51, 52, 53, 54].map(message),
    otherUpdates: [deletion(40, SERVER)], chats: [channel], users: [],
  })
}

const realInvoke = TelegramClient.prototype.invoke
const open = []
after(() => {
  TelegramClient.prototype.invoke = realInvoke
  for (const { client, sync } of open) {
    sync.stop()
    client.updateManager.stop()
  }
})

/** A syncer on a client built as the bridge builds it. `commonOther`: the common difference's other updates. */
function start({ commonOther = [], difference = channelDifference }) {
  TelegramClient.prototype.invoke = async function (request) {
    if (request instanceof Api.updates.GetDifference) {
      return new Api.updates.Difference({
        newMessages: [], newEncryptedMessages: [], otherUpdates: commonOther, chats: [channel], users: [],
        state: new Api.updates.State({ pts: 11, qts: 1, date: 2, seq: 1, unreadCount: 0 }),
      })
    }
    if (request instanceof Api.updates.GetChannelDifference) return difference(request.pts)
    throw new Error(`unexpected ${request.className}`)
  }
  const manager = Object.create(SessionManager.prototype)
  manager.config = { telegram: { apiId: 1, apiHash: 'x' }, testServers: true }
  const client = manager.newClient(new sessions.StringSession(''))
  client._selfInputPeer = new Api.InputPeerUser({ userId: long(1), accessHash: long(5) })
  client._sender = { isConnected: () => true, userDisconnected: false }

  const sync = new SessionSync(client, () => {}, 'session', '1', {})
  const log = []
  let pts = STORED
  const setPts = (value, exact) => { pts = exact ? value : Math.max(pts, value) }
  sync.store = {
    writeBatch: async (batch) => {
      log.push(...(batch.messages ?? []).map(row => `+${row.message_id}`))
      for (const value of batch.channelPts?.values() ?? []) setPts(value, false)
    },
    tombstoneInChat: async (chatId, ids) => { log.push(...ids.map(id => `-${id}`)) },
    setChannelPts: async (chatId, value, exact) => { setPts(value, exact) },
    channelForCatchUp: async chatId => ({ chat_id: chatId, access_hash: '9', channel_pts: pts }),
    setGap: async (chatId) => { log.push(`gap ${chatId}`) },
    maxMessageId: async () => null,
    upsertUsers: async () => {},
    refreshKnownChats: async () => {},
  }
  client.updateManager.refreshFromState({ pts: 10, qts: 1, date: 1, seq: 1 })
  sync.attach()
  client.updateManager.start()
  open.push({ client, sync })
  return { client, log, pts: () => pts }
}

async function until(done, what) {
  for (const end = Date.now() + 5_000; !done();) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

const tooLong = () => new Api.UpdateChannelTooLong({ channelId: long(CHANNEL), pts: SERVER })

test('a channel too long in the common difference is fetched from our pts, though teleproto never saw it', async () => {
  const { client, log, pts } = start({ commonOther: [tooLong()] })
  await client.updateManager.catchUp()
  await until(() => pts() === SERVER, 'the channel to be caught up')
  for (const entry of ['+51', '+52', '+53', '+54', '-40']) assert.ok(log.includes(entry), `${entry} in ${log}`)
  assert.ok(!log.some(entry => entry.startsWith('gap')))
})

test('a channel Telegram will not replay gets a gap recorded', async () => {
  const { client, log } = start({ difference: from => from >= 900 ? channelDifference(from) : tooLongAnswer(900, 800) })
  client.updateManager.onUpdates(updates([newMessage(50, STORED)]))
  // A live gap: teleproto asks for the difference itself and is told too long.
  client.updateManager.onUpdates(updates([newMessage(70, 70)]))
  await until(() => log.includes(`gap ${CHAT}`), 'the gap')
})

test('the first updates after a connect are applied in the order they came', async () => {
  const { client, log } = start({})
  client.updateManager.onUpdates(updates([newMessage(51, 51), deletion(51, 52), newMessage(52, 53)]))
  await until(() => log.length === 3, 'three updates')
  assert.deepEqual(log, ['+51', '-51', '+52'])
})
