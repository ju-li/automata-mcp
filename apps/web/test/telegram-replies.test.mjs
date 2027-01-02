/**
 * Replying to one Telegram message: `replyToMessageId` on the text, media and
 * poll tools down to the request teleproto makes, and `replyTo` back in reads.
 * The app's bridge client, the bridge's HTTP routes, session code, teleproto and
 * SQL are the real ones; only Telegram's answer is made up.
 *
 *   pnpm test:telegram-replies
 *
 * The database cases need TEST_DATABASE_URL, a role that may CREATE DATABASE;
 * skipped without it.
 */
import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createRequire, registerHooks } from 'node:module'
import postgres from 'postgres'
import { createBridgeServer } from '../../telegram-bridge/src/http.ts'
import { SessionManager } from '../../telegram-bridge/src/sessions.ts'
import { messageRow, shortMessageRow } from '../../telegram-bridge/src/sync/convert.ts'
import { SyncStore } from '../../telegram-bridge/src/sync/store.ts'
import { connect, ensureBridgeSchema, migrate } from '../../telegram-bridge/src/db.ts'
import { withReplyNote, withSentNote } from '../server/utils/telegram-sent.ts'

const url = process.env.TEST_DATABASE_URL
const options = { skip: url ? false : 'TEST_DATABASE_URL is not set' }

// teleproto is the bridge's dependency, not the web app's.
const { Api, TelegramClient, helpers, sessions } = createRequire(new URL('../../telegram-bridge/package.json', import.meta.url))('teleproto')
// ofetch is Nuxt's: the `$fetch` the app runs on.
const { createFetch } = createRequire(createRequire(import.meta.url).resolve('nuxt/package.json'))('ofetch')
const long = value => helpers.returnBigInt(value)

const T0 = 1_798_000_000
const ME = '1'
const PERSON = '42'
const OTHER = '43'
const FORUM = '-1001234567890'
const TOPIC = 5

const peerOf = chat => BigInt(chat) > 0n
  ? new Api.PeerUser({ userId: long(chat) })
  : new Api.PeerChannel({ channelId: long(chat.slice(4)) })
const message = (id, chat = PERSON, fields = {}) => new Api.Message({ id, peerId: peerOf(chat), message: `text ${id}`, date: T0 + id, ...fields })
const replied = fields => ({ replyTo: new Api.MessageReplyHeader(fields) })
const inTopic = { forumTopic: true, replyToMsgId: TOPIC }

test('a reply to a message in another chat stores no id from this one', () => {
  const foreign = replied({ replyToMsgId: 9, replyToPeerId: peerOf(OTHER) })
  assert.equal(messageRow(message(10, PERSON, foreign), ME).reply_to_id, null)
  assert.equal(messageRow(message(10, PERSON, replied({ replyToMsgId: 9 })), ME).reply_to_id, 9)
  const short = fields => shortMessageRow(new Api.UpdateShortMessage({ id: 10, userId: long(PERSON), message: 'x', date: T0, pts: 1, ptsCount: 1, ...fields }), ME)
  assert.equal(short(foreign).reply_to_id, null)
  assert.equal(short(replied({ replyToMsgId: 9 })).reply_to_id, 9)
  // It is kept beside it, with the chat it is in.
  assert.deepEqual(messageRow(message(10, PERSON, foreign), ME).reply_to_other, { chatId: OTHER, messageId: 9 })
  assert.deepEqual(short(foreign).reply_to_other, { chatId: OTHER, messageId: 9 })
  assert.equal(messageRow(message(10, PERSON, replied({ replyToMsgId: 9 })), ME).reply_to_other, null)
})

test('a reply Telegram did not confirm is said, once', () => {
  const sent = { chatId: '42', messageId: 7, date: '2026-12-29T00:00:00.000Z' }
  assert.deepEqual(withReplyNote({ ...sent, replyTo: 3 }), { ...sent, replyTo: 3 })
  assert.match(withReplyNote(sent).note, /did not confirm it as a reply.*Do not resend/)
  assert.match(withReplyNote({ ...sent, messageId: null }).note, /did not confirm the message id/)
})

// --- the tool, the bridge and the database -----------------------------------

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('#shared/')) return next(new URL(`../shared/${specifier.slice(8)}.ts`, import.meta.url).href, context)
    if (specifier.startsWith('~~/')) return next(new URL(`../${specifier.slice(3)}.ts`, import.meta.url).href, context)
    if (specifier.startsWith('.') && !context.parentURL?.includes('/node_modules/') && !/\.[a-z]+$/.test(specifier)) return next(`${specifier}.ts`, context)
    return next(specifier, context)
  },
})

const database = `tg_replies_${randomUUID().slice(0, 8)}`
let admin, sql, store, server, tool, media, image, poll, reader, instance
/** What the tool runs as. */
let scope, sendDisclaimer
/** Requests that reached Telegram, and what it answers. */
let requests, answer
/** Bridge routes called; `oldBridge` hides the reply routes. */
let calls, oldBridge

/** Telegram's short answer to a private send: an id and a date, nothing about the reply. */
const shortAnswer = () => new Api.UpdateShortSentMessage({ out: true, id: 100, pts: 1, ptsCount: 1, date: T0 + 100 })
/** A private file or poll is answered in full, never short; the message carries the reply it was given. */
const mediaAnswer = request => new Api.Updates({
  updates: [
    new Api.UpdateMessageID({ id: 100, randomId: request.randomId }),
    new Api.UpdateNewMessage({
      message: message(100, PERSON, { out: true, ...(request.replyTo && replied({
        replyToMsgId: request.replyTo.replyToMsgId,
        ...(request.replyTo.replyToPeerId && { replyToPeerId: peerOf(FORUM) }),
      })) }),
      pts: 1, ptsCount: 1,
    }),
  ],
  users: [], chats: [], date: T0 + 100, seq: 0,
})
/** Its full answer, as in a supergroup. */
const fullAnswer = (chat, fields) => request => new Api.Updates({
  updates: [
    new Api.UpdateMessageID({ id: 100, randomId: request.randomId }),
    new Api.UpdateNewChannelMessage({ message: message(100, chat, { out: true, ...fields }), pts: 1, ptsCount: 1 }),
  ],
  users: [], chats: [], date: T0 + 100, seq: 0,
})

const write = async (chat, ...messages) => {
  await store.writeBatch({
    chats: [{ op: 'stub', chatId: chat }],
    messages: messages.map(item => messageRow(item, ME)),
  })
  await sql`UPDATE chats SET access_hash = '7' WHERE access_hash IS NULL`
}

before(async () => {
  if (!url) return
  admin = postgres(url, { max: 1, onnotice: () => {} })
  await admin.unsafe(`CREATE DATABASE ${database}`)
  const target = new URL(url)
  target.pathname = `/${database}`
  sql = connect(target.href)
  await ensureBridgeSchema(sql)
  await migrate(sql)

  const client = new TelegramClient(new sessions.StringSession(''), 1, 'x', {})
  client.invoke = async (request) => {
    requests.push(request)
    return answer(request)
  }
  // Uploading a file's bytes has a connection of its own.
  client._media.savePart = async () => true
  const manager = Object.create(SessionManager.prototype)
  Object.assign(manager, {
    sql,
    connectedClient: () => client,
    runtime: () => ({ sync: { saveSent: (_chatId, _peer, message) => write(message.peerId instanceof Api.PeerUser ? PERSON : FORUM, message) } }),
  })
  const session = await manager.create('s')
  store = new SyncStore(sql, session.id)
  server = createBridgeServer(manager, { adminKey: 'admin', telegram: { apiId: 1, apiHash: 'x' } })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  instance = { id: 'c', kind: 'telegram', name: 'tg', base_url: 'default', instance_id: session.id }

  const recorded = async (target, init) => {
    const route = new URL(target).pathname.split('/').at(-1)
    calls.push({ route, body: init.body && JSON.parse(init.body) })
    const hidden = oldBridge && /-reply$|reply-target$/.test(route)
    return fetch(hidden ? `${base}/no-such-route` : target, init)
  }
  Object.assign(globalThis, {
    $fetch: createFetch({ fetch: recorded, Headers, AbortController }),
    useRuntimeConfig: () => ({ allowPrivateTargets: true, public: {} }),
    createError: input => Object.assign(new Error(input.message ?? input.statusMessage), input, { ours: true }),
    isError: error => error?.ours === true,
    httpStatusOf: error => error?.statusCode,
    deploymentEvolutionServers: () => [],
    deploymentTelegramBridges: () => [],
    deploymentBridgeOf: () => ({ name: 'default', databaseUrl: target.href }),
    onDeploymentBridge: () => true,
    instanceKind: row => row.kind,
    defineKindTool: definition => definition,
    useMcpAuth: () => ({ kind: 'telegram', instance, scope, sendDisclaimer }),
    withReplyNote,
    withSentNote,
  })
  const load = name => import(`../server/utils/${name}.ts`)
  for (const name of ['deadline', 'net-guard', 'lookup-cache', 'keyed-resource', 'db-rows', 'search-terms', 'pg-pool', 'media', 'evolution-db', 'telegram-search', 'telegram-db', 'telegram', 'telegram-poll', 'send-disclaimer', 'file-sniff', 'send-file', 'send-media']) {
    const { deploymentBridgeOf: _a, deploymentTelegramBridges: _b, onDeploymentBridge: _c, ...rest } = await load(name)
    Object.assign(globalThis, rest)
  }
  const bridge = createTelegramBridge({ baseUrl: base, apiKey: session.apiKey, sessionId: session.id, userSupplied: false })
  globalThis.useTelegramBridge = () => bridge
  reader = await load('telegram-db')
  const toolNamed = async name => (await import(`../server/mcp/tools/telegram/${name}.ts`)).default
  tool = await toolNamed('send-telegram-message')
  media = await toolNamed('send-telegram-media')
  image = await toolNamed('send-telegram-image')
  poll = await toolNamed('send-telegram-poll')
})

after(async () => {
  if (!url) return
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
  await closeKeyedPool('tg:default')
  await sql.end()
  await admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`)
  await admin.end()
})

beforeEach(async () => {
  requests = []
  calls = []
  answer = request => request.className === 'messages.SendMedia' ? mediaAnswer(request) : shortAnswer()
  oldBridge = false
  scope = { allChats: true, chatJids: [] }
  sendDisclaimer = undefined
  if (url) await sql`DELETE FROM messages`
})

const send = input => tool.handler({ chatId: PERSON, text: 'hi', ...input })
const read = async (chatId, extra = {}) =>
  (await reader.listTelegramMessagesPage(instance, { chatId, limit: 10, page: 1, ...extra })).messages
const refused = async (input, statusCode, message, how = send) => {
  await assert.rejects(how(input), error => error.statusCode === statusCode && message.test(error.message))
  assert.equal(requests.length, 0)
}

test('a send without the new input is what it was', options, async () => {
  await write(PERSON, message(7))
  const sent = await send({})
  assert.deepEqual(calls, [{ route: 'send', body: { chatId: PERSON, text: 'hi' } }])
  assert.equal(requests[0].replyTo, undefined)
  assert.deepEqual(sent, { chatId: PERSON, messageId: 100, date: new Date((T0 + 100) * 1000).toISOString() })
  assert.equal('replyTo' in (await read(PERSON))[0], false)
})

test('a private reply names the message to Telegram, answers replyTo and is stored as a reply', options, async () => {
  await write(PERSON, message(7))
  sendDisclaimer = 'sent by AI'
  const sent = await send({ replyToMessageId: 7 })
  assert.equal(requests.length, 1)
  assert.equal(requests[0].className, 'messages.SendMessage')
  assert.equal(requests[0].message, 'hi\n\nsent by AI')
  assert.equal(requests[0].replyTo.replyToMsgId, 7)
  assert.equal(requests[0].replyTo.topMsgId, undefined)
  assert.equal(sent.replyTo, 7)
  assert.equal(sent.disclaimerAppended, 'sent by AI')
  assert.equal('note' in sent, false)
  assert.deepEqual((await read(PERSON)).map(({ id, replyTo }) => [id, replyTo]), [[100, 7], [7, undefined]])
})

test('a reply inside a forum topic names the topic too', options, async () => {
  await write(FORUM, message(8, FORUM, replied(inTopic)))
  answer = fullAnswer(FORUM, replied({ forumTopic: true, replyToMsgId: 8, replyToTopId: TOPIC }))
  const sent = await send({ chatId: FORUM, replyToMessageId: 8 })
  assert.equal(requests[0].replyTo.replyToMsgId, 8)
  assert.equal(requests[0].replyTo.topMsgId, TOPIC)
  assert.equal(sent.replyTo, 8)
})

test('an ordinary message in a topic is not read as a reply to the topic', options, async () => {
  await write(FORUM,
    message(8, FORUM, replied(inTopic)),
    message(9, FORUM, replied({ forumTopic: true, replyToMsgId: 8, replyToTopId: TOPIC })))
  assert.deepEqual((await read(FORUM)).map(({ id, replyTo, topicId }) => [id, replyTo, topicId]), [[9, 8, TOPIC], [8, undefined, TOPIC]])
})

test('a supergroup answer without the reply is said, not assumed', options, async () => {
  await write(FORUM, message(8, FORUM, replied(inTopic)))
  // No header at all, and the one every message in a topic carries.
  for (const fields of [{}, replied(inTopic)]) {
    answer = fullAnswer(FORUM, fields)
    const sent = await send({ chatId: FORUM, replyToMessageId: 8 })
    assert.equal(sent.messageId, 100)
    assert.equal('replyTo' in sent, false)
    assert.match(sent.note, /did not confirm it as a reply/)
  }
})

test('an id from another chat, a deleted message and a chat out of scope send nothing', options, async () => {
  await write(OTHER, message(6, OTHER))
  await write(PERSON, message(7))
  await store.tombstoneCommon([7])
  await refused({ replyToMessageId: 6 }, 404, /No synced message with id 6 in this chat\. Nothing was sent/)
  await refused({ replyToMessageId: 7 }, 422, /was deleted.*Nothing was sent/)
  scope = { allChats: false, chatJids: [OTHER] }
  await refused({ replyToMessageId: 7 }, 403, /not scoped/)
})

test('an older bridge refuses the reply instead of sending it unquoted', options, async () => {
  await write(PERSON, message(7))
  oldBridge = true
  const quiet = console.error
  console.error = () => {}
  await refused({ replyToMessageId: 7 }, 503, /too old to send replies.*Nothing was sent/).finally(() => { console.error = quiet })
  assert.equal((await send({})).messageId, 100)
})

/* ---- files and polls ---- */

const PNG = { fileBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==' }
const TEXT = { fileBase64: Buffer.from('plain words').toString('base64'), fileName: 'notes.txt' }
const sendFiles = input => media.handler({ chatId: PERSON, items: [PNG], ...input })
const sendImage = input => image.handler({ chatId: PERSON, imageBase64: PNG.fileBase64, ...input })
const sendPoll = input => poll.handler({ chatId: PERSON, question: 'Lunch?', options: ['Yes', 'No'], type: 'regular', isAnonymous: true, allowsMultipleAnswers: false, ...input })

test('files and polls without the new input go out as before', options, async () => {
  const { sent } = await sendFiles({ items: [PNG] })
  await sendFiles({ items: [TEXT] })
  await sendPoll({})
  assert.deepEqual(calls.map(({ route }) => route), ['send-photo', 'send-document', 'send-poll'])
  assert.deepEqual(requests.map(({ replyTo }) => replyTo), [undefined, undefined, undefined])
  assert.equal('replyTo' in sent[0], false)
})

test('a photo, a document and a poll can each reply', options, async () => {
  await write(PERSON, message(7))
  const photo = await sendFiles({ caption: 'look', replyToMessageId: 7 })
  const document = await sendFiles({ items: [TEXT], replyToMessageId: 7 })
  const asked = await sendPoll({ replyToMessageId: 7 })
  assert.deepEqual(requests.map(request => [request.className, request.media.className, request.replyTo.replyToMsgId]), [
    ['messages.SendMedia', 'InputMediaUploadedPhoto', 7],
    ['messages.SendMedia', 'InputMediaUploadedDocument', 7],
    ['messages.SendMedia', 'InputMediaPoll', 7],
  ])
  assert.equal(requests[0].message, 'look')
  assert.deepEqual([photo.sent[0].replyTo, document.sent[0].replyTo, asked.replyTo], [7, 7, 7])
  assert.equal((await read(PERSON))[0].replyTo, 7)
})

test('of several files the first quotes, and the rest follow it into its topic', options, async () => {
  await write(FORUM, message(8, FORUM, replied(inTopic)))
  answer = request => fullAnswer(FORUM, request.replyTo.replyToMsgId === 8
    ? replied({ forumTopic: true, replyToMsgId: 8, replyToTopId: TOPIC })
    : replied(inTopic))(request)
  const { sent } = await sendFiles({ chatId: FORUM, items: [PNG, TEXT], replyToMessageId: 8 })
  assert.deepEqual(requests.map(({ replyTo }) => [replyTo.replyToMsgId, replyTo.topMsgId]), [[8, TOPIC], [TOPIC, undefined]])
  assert.deepEqual(sent.map(({ replyTo, note }) => [replyTo, note]), [[8, undefined], [undefined, undefined]])
})

test('outside a topic the later files carry no reply', options, async () => {
  await write(PERSON, message(7))
  const { sent } = await sendFiles({ items: [PNG, TEXT], replyToMessageId: 7 })
  assert.deepEqual(requests.map(({ replyTo }) => replyTo?.replyToMsgId), [7, undefined])
  assert.deepEqual(sent.map(({ replyTo, note }) => [replyTo, note]), [[7, undefined], [undefined, undefined]])
})

test('a refused file or poll reply sends nothing, and loads no file', options, async () => {
  await write(OTHER, message(6, OTHER))
  await write(PERSON, message(7))
  await store.tombstoneCommon([7])
  // A file that would itself be refused (422, another message) if it were loaded first.
  const broken = { items: [{ fileBase64: 'AAAA' }] }
  await refused({ ...broken, replyToMessageId: 6 }, 404, /No synced message with id 6/, sendFiles)
  await refused({ ...broken, replyToMessageId: 7 }, 422, /was deleted/, sendFiles)
  await refused({ replyToMessageId: 6 }, 404, /No synced message with id 6/, sendPoll)
  await refused({ replyToMessageId: 7 }, 422, /was deleted/, sendPoll)
})

test('an older bridge refuses file and poll replies, and still sends both plainly', options, async () => {
  await write(PERSON, message(7))
  oldBridge = true
  const quiet = console.error
  console.error = () => {}
  try {
    await refused({ replyToMessageId: 7 }, 503, /too old to send files as replies.*Nothing was sent/, sendFiles)
    await refused({ replyToMessageId: 7 }, 503, /too old to send polls as replies.*Nothing was sent/, sendPoll)
  }
  finally { console.error = quiet }
  await sendFiles({})
  await sendPoll({})
  assert.equal(requests.length, 2)
})

test('the older image tool replies the same way', options, async () => {
  await write(PERSON, message(7), message(9))
  await store.tombstoneCommon([9])
  await refused({ imageBase64: 'AAAA', replyToMessageId: 9 }, 422, /was deleted/, sendImage)
  oldBridge = true
  const quiet = console.error
  console.error = () => {}
  await refused({ replyToMessageId: 7 }, 503, /too old to send files as replies/, sendImage).finally(() => { console.error = quiet })
  oldBridge = false
  assert.equal('replyTo' in await sendImage({}), false)
  assert.equal((await sendImage({ replyToMessageId: 7 })).replyTo, 7)
  assert.deepEqual(requests.map(({ replyTo }) => replyTo?.replyToMsgId), [undefined, 7])
})

/* ---- reply privately ---- */

const privately = { chatId: FORUM, replyToMessageId: 8, replyPrivately: true }
const from = sender => ({ fromId: peerOf(sender) })
const groupMessage = (id, fields) => write(FORUM, message(id, FORUM, { ...replied(inTopic), ...fields }))
/** The account has seen this person, so Telegram gave it a way to reach them. */
const knows = person => sql`
  INSERT INTO users (session_id, user_id, access_hash) SELECT id, ${person}, 7 FROM sessions
  ON CONFLICT (session_id, user_id) DO UPDATE SET access_hash = 7`

test('a private reply goes to the author alone, quoting the group message', options, async () => {
  await groupMessage(8, from(PERSON))
  await knows(PERSON)
  const text = await send(privately)
  const files = await sendFiles({ ...privately, items: [PNG, TEXT] })
  const picture = await sendImage(privately)
  const asked = await sendPoll(privately)
  assert.deepEqual(requests.map(({ peer }) => [peer.className, String(peer.userId)]), Array(5).fill(['InputPeerUser', PERSON]), 'nothing goes to the group')
  assert.deepEqual(requests.map(({ replyTo }) => replyTo && [replyTo.replyToMsgId, String(replyTo.replyToPeerId.channelId), replyTo.topMsgId]),
    [[8, FORUM.slice(4), undefined], [8, FORUM.slice(4), undefined], undefined, [8, FORUM.slice(4), undefined], [8, FORUM.slice(4), undefined]])
  for (const sent of [text, files.sent[0], picture, asked]) {
    assert.deepEqual([sent.chatId, sent.replyTo, sent.replyToChat, sent.note], [PERSON, 8, FORUM, undefined])
  }
  assert.deepEqual([files.sent[1].replyTo, files.sent[1].note], [undefined, undefined])
})

test('a read names the group a private reply answers only where that group may be read', options, async () => {
  await groupMessage(8, from(PERSON))
  await knows(PERSON)
  await send(privately)
  const last = async extra => (({ replyTo, replyToChat }) => [replyTo, replyToChat])((await read(PERSON, extra))[0])
  assert.deepEqual(await last({ mayNameGroup: chat => chat === FORUM }), [8, FORUM])
  assert.deepEqual(await last({ mayNameGroup: () => false }), [undefined, undefined])
  assert.deepEqual(await last({}), [undefined, undefined])
})

test('a private reply needs both chats in the token\'s scope', options, async () => {
  await groupMessage(8, from(PERSON))
  await knows(PERSON)
  for (const how of [send, sendFiles, sendImage, sendPoll]) {
    scope = { allChats: false, chatJids: [FORUM] }
    await refused(privately, 403, /^(?!.*\b42\b).*private chat of the person.*Nothing was sent/, how)
    scope = { allChats: false, chatJids: [PERSON] }
    await refused(privately, 403, /not scoped/, how)
  }
  scope = { allChats: false, chatJids: [FORUM, PERSON] }
  assert.equal((await send(privately)).replyTo, 8)
})

test('a private reply with nobody to send to is refused', options, async () => {
  await groupMessage(8, { out: true, ...from(ME) })
  await groupMessage(9, from(FORUM))
  await groupMessage(10, from('77'))
  await write(PERSON, message(7))
  await refused(privately, 422, /wrote that message itself/)
  await refused({ ...privately, replyToMessageId: 9 }, 422, /anonymous admin/)
  await refused({ ...privately, replyToMessageId: 10 }, 422, /not given this account a way/)
  await refused({ ...privately, replyToMessageId: 11 }, 404, /No synced message with id 11/)
  await refused({ ...privately, replyToMessageId: undefined }, 400, /needs `replyToMessageId`/)
  await refused({ ...privately, chatId: PERSON, replyToMessageId: 7 }, 400, /pass the group/)
})

test('the bridge itself quotes a group message to nobody but its author', options, async () => {
  await groupMessage(8, from(PERSON))
  await write(OTHER, message(6, OTHER))
  await assert.rejects(useTelegramBridge().sendReply(OTHER, 'hi', { messageId: 8, chatId: FORUM }), error => /only be answered in private to the person/.test(error.data?.error))
  assert.equal(requests.length, 0)
})

test('an older bridge refuses a private reply', options, async () => {
  await groupMessage(8, from(PERSON))
  oldBridge = true
  const quiet = console.error
  console.error = () => {}
  try {
    for (const how of [send, sendFiles, sendImage, sendPoll]) await refused(privately, 503, /too old to reply privately.*Nothing was sent/, how)
  }
  finally { console.error = quiet }
})
