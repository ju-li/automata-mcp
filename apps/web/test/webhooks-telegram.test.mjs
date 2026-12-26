/**
 * Outgoing webhooks for Telegram, from the bridge storing a message to the
 * payload: which messages are found, that history never is, what a receiver
 * gets, and the bridge's announcements. One Postgres holds both the app's schema
 * and the bridge's, each made by its own migrations. Needs TEST_DATABASE_URL, a
 * role that may CREATE DATABASE; the database cases are skipped without it.
 */
import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { randomBytes, randomUUID } from 'node:crypto'
import { createRequire, registerHooks } from 'node:module'
import postgres from 'postgres'
import { chatRow, messageRow } from '../../telegram-bridge/src/sync/convert.ts'
import { SyncStore } from '../../telegram-bridge/src/sync/store.ts'
import { SessionSync } from '../../telegram-bridge/src/sync/syncer.ts'
import { SessionManager } from '../../telegram-bridge/src/sessions.ts'
import { connect, ensureBridgeSchema, grantReader, migrate } from '../../telegram-bridge/src/db.ts'

const url = process.env.TEST_DATABASE_URL
const options = { skip: url ? false : 'TEST_DATABASE_URL is not set' }

// teleproto is the bridge's dependency, not the web app's.
const { Api, helpers } = createRequire(new URL('../../telegram-bridge/package.json', import.meta.url))('teleproto')
const long = value => helpers.returnBigInt(value)

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('#shared/')) return next(new URL(`../shared/${specifier.slice(8)}.ts`, import.meta.url).href, context)
    if (specifier.startsWith('.') && !context.parentURL?.includes('/node_modules/') && !/\.[a-z]+$/.test(specifier)) return next(`${specifier}.ts`, context)
    return next(specifier, context)
  },
})

const HOUR = 3_600_000
const ME = '900'
const MARIA = '42'
const GROUP = '-1001234567890'
const NEWS = '-1001111111111'
const SERVICE = '777000'

const suffix = randomUUID().slice(0, 8)
const database = `webhooks_tg_${suffix}`
const role = `reader_${suffix}`
let admin, sql, bridge, store, session, detect, content, route, reader
let sent = []
let body
const ids = {}

const user = (id, firstName, fields = {}) => new Api.User({ id: long(id), firstName, accessHash: long(1), ...fields })
const channel = (id, title, fields = {}) => new Api.Channel({
  id: long(id), title, accessHash: long(1), date: seconds(-30 * 24 * HOUR), photo: new Api.ChatPhotoEmpty(), megagroup: true, ...fields,
})
const seconds = (offsetMs = 0) => Math.floor((Date.now() + offsetMs) / 1000)
function peerOf(chat) {
  return chat.startsWith('-100') ? new Api.PeerChannel({ channelId: long(chat.slice(4)) }) : new Api.PeerUser({ userId: long(chat) })
}
/** A Telegram message sent `ageMs` ago. */
const tl = (id, { chat = MARIA, from, ageMs = 0, ...fields } = {}) => new Api.Message({
  id, peerId: peerOf(chat), message: 'hi', date: seconds(-ageMs), ...(from && { fromId: peerOf(from) }), ...fields,
})

before(async () => {
  if (!url) return
  admin = postgres(url, { max: 1, onnotice: () => {} })
  await admin.unsafe(`CREATE DATABASE ${database}`)
  await admin.unsafe(`CREATE ROLE ${role} LOGIN PASSWORD 'r'`)
  const target = new URL(url)
  target.pathname = `/${database}`
  bridge = connect(target.href)
  await ensureBridgeSchema(bridge)
  await migrate(bridge)
  // The app reads as the restricted role, so a column nobody granted fails here.
  assert.equal(await grantReader(bridge, role), true)
  const readerUrl = new URL(target)
  readerUrl.username = role
  readerUrl.password = 'r'

  const { APP_MIGRATIONS } = await import('../server/db/migrations.ts')
  Object.assign(globalThis, {
    APP_MIGRATIONS,
    useRuntimeConfig: () => ({ databaseUrl: target.href, allowPrivateTargets: true, webhookSecret: '', public: {} }),
    createError: input => Object.assign(new Error(input.statusMessage ?? input.message), input),
    deploymentEvolutionServers: () => [],
    deploymentTelegramBridges: () => [],
    PRIMARY_BACKEND: 'default',
    deploymentBridgeOf: () => ({ name: 'default', databaseUrl: readerUrl.href }),
    onDeploymentBridge: () => true,
    instanceKind: row => row.kind,
    defineEventHandler: handler => handler,
    readBody: async () => body,
    evaluateConnectionHealth: async () => {},
  })
  const load = name => import(`../server/utils/${name}.ts`)
  for (const name of ['webhook-rules', 'deadline', 'net-guard', 'app-db', 'lookup-cache', 'keyed-resource', 'db-rows', 'search-terms', 'pg-pool', 'media', 'evolution-db', 'telegram-search', 'telegram-db', 'inbound-webhook']) {
    Object.assign(globalThis, await load(name))
  }
  reader = await load('telegram-db')
  const queue = await load('webhooks')
  Object.assign(globalThis, queue, { sendSoon: id => sent.push(id) })
  detect = await load('webhook-detect')
  Object.assign(globalThis, detect)
  content = await load('webhook-content')
  route = (await import('../server/api/webhook/telegram.post.ts')).default
  sql = await appDb()
})

after(async () => {
  if (!url) return
  await Promise.all(['webhooks', 'webhook-scan'].map(pool => closeKeyedPool(`tg:default:${pool}`)))
  await bridge?.end()
  await sql?.end()
  await admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`)
  await admin.unsafe(`DROP ROLE IF EXISTS ${role}`)
  await admin.end()
})

beforeEach(async () => {
  if (!url) return
  sent = []
  await bridge`DELETE FROM sessions`
  await sql`DELETE FROM app.instances`
  await sql`DELETE FROM app.organizations`
  ;[{ id: session }] = await bridge`INSERT INTO sessions (name, api_key_hash) VALUES ('s', 'h') RETURNING id`
  store = new SyncStore(bridge, session)
  await store.upsertUsers([
    { user_id: MARIA, first_name: 'Maria', last_name: 'Silva', username: null, phone: null, access_hash: '1', is_bot: false },
  ])
  await store.upsertChats([user(MARIA, 'Maria', { lastName: 'Silva' }), user(SERVICE, 'Telegram'), user(ME, 'Me'), channel('1234567890', 'Orders'), channel('1111111111', 'News', { megagroup: false, broadcast: true })].map(chatRow))
  ;[{ id: ids.org }] = await sql`INSERT INTO app.organizations (name) VALUES ('Acme') RETURNING id`
  ;[ids.instance] = await sql`
    INSERT INTO app.instances (org, kind, name, label, instance_id) VALUES (${ids.org}, 'telegram', ${randomUUID()}, 'Sales', ${session}) RETURNING *`
})

const save = (...messages) => store.upsertMessages(messages.map(message => messageRow(message, ME)))
async function webhook(values = {}) {
  const [row] = await sql`
    INSERT INTO app.webhooks ${sql({
      instance: ids.instance.id, url: 'https://example.com/hook', signing_secret: 'unused', starts_at: new Date(Date.now() - 24 * 30 * HOUR), ...values,
    })} RETURNING id`
  return row.id
}
const queued = async id => (await sql`SELECT event_key FROM app.webhook_deliveries WHERE webhook = ${id} ORDER BY event_key`).map(row => row.event_key)
const scan = (since = Date.now() - 72 * HOUR) => detect.scanMessages(ids.instance, since)
const until = async (check, ms = 5000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 25))) if (await check()) return
  assert.fail('timed out')
}
/** What a receiver would get for one stored message. */
async function read(message) {
  await save(message)
  const { chat_id: source, message_id } = messageRow(message, ME)
  const map = await content.readWebhookContent(ids.instance, [{ id: 'd1', source, message_id: String(message_id) }])
  // As sent: absent and undefined are the same.
  return map.has('d1') ? JSON.parse(JSON.stringify(map.get('d1'))) : undefined
}

test('received messages are queued once; own, service and deleted ones are not', options, async () => {
  const hook = await webhook()
  await save(
    tl(1), tl(1, { chat: GROUP, from: MARIA }), tl(2, { out: true }), tl(3), tl(4, { chat: ME }),
    new Api.MessageService({ id: 5, peerId: peerOf(GROUP), date: seconds(), action: new Api.MessageActionChatDeletePhoto() }),
  )
  await store.tombstoneCommon([3])
  assert.equal((await scan()).queued, 2)
  assert.deepEqual(await queued(hook), [`${GROUP}:1`, `${MARIA}:1`], 'one id in two chats is two messages')
  assert.equal((await scan()).queued, 0)
  assert.deepEqual(sent, [hook])
})

test('only chosen chats, each webhook its own; login codes only when chosen', options, async () => {
  const all = await webhook()
  const chosen = await webhook({ sources: [GROUP] })
  const codes = await webhook({ sources: [SERVICE] })
  await save(tl(1), tl(2, { chat: SERVICE }), tl(1, { chat: GROUP }))
  await scan()
  assert.deepEqual(await queued(all), [`${GROUP}:1`, `${MARIA}:1`])
  assert.deepEqual(await queued(chosen), [`${GROUP}:1`])
  assert.deepEqual(await queued(codes), [`${SERVICE}:2`])
})

test('nothing from before the webhook, nor from before the account joined the chat', options, async () => {
  const hook = await webhook({ starts_at: new Date(Date.now() - 48 * HOUR) })
  await store.upsertChats([chatRow(channel('1234567890', 'Orders', { date: seconds(-HOUR) }))])
  // A `min` entity passing by later must not forget it.
  await store.upsertChats([chatRow(channel('1234567890', 'Orders', { min: true, date: 1 }))])
  await save(tl(1, { ageMs: 60 * HOUR }), tl(2, { ageMs: 5 * HOUR }), tl(10, { chat: GROUP, ageMs: 5 * HOUR }), tl(11, { chat: GROUP }))
  await scan()
  assert.deepEqual(await queued(hook), [`${GROUP}:11`, `${MARIA}:2`])
})

test('relinking sends what was missed, nothing twice and nothing from before the webhook', options, async () => {
  const hook = await webhook({ starts_at: new Date(Date.now() - 5 * HOUR) })
  await save(tl(1, { ageMs: 6 * HOUR }), tl(2, { ageMs: 4 * HOUR }))
  await scan()
  assert.deepEqual(await queued(hook), [`${MARIA}:2`])
  // Unlinking wipes the bridge's copy; linking again syncs it back with what was missed.
  await store.wipe()
  await store.upsertChats([chatRow(user(MARIA, 'Maria'))])
  await save(tl(1, { ageMs: 6 * HOUR }), tl(2, { ageMs: 4 * HOUR }), tl(3, { ageMs: HOUR }))
  await scan()
  assert.deepEqual(await queued(hook), [`${MARIA}:2`, `${MARIA}:3`])
})

test('more than one page, with ties in time and in id across the boundary', options, async () => {
  const hook = await webhook()
  await bridge`
    INSERT INTO messages (session_id, chat_id, message_id, in_channel, from_me, date, text)
    SELECT ${session}, chat, n, chat < 0, false, date_trunc('second', now()), 'x'
    FROM generate_series(1, 1250) n, unnest(${[MARIA, GROUP]}::bigint[]) chat`
  assert.equal((await scan()).queued, 2500)
  assert.equal((await queued(hook)).length, 2500)
})

test('a bridge without joined_at still finds messages', options, async () => {
  const hook = await webhook()
  await bridge`ALTER TABLE chats RENAME COLUMN joined_at TO later`
  try {
    globalThis.deploymentBridgeOf = (previous => () => ({ ...previous(), name: 'old' }))(globalThis.deploymentBridgeOf)
    await save(tl(1))
    await scan()
    assert.deepEqual(await queued(hook), [`${MARIA}:1`])
  }
  finally {
    await bridge`ALTER TABLE chats RENAME COLUMN later TO joined_at`
    const { databaseUrl } = globalThis.deploymentBridgeOf()
    globalThis.deploymentBridgeOf = () => ({ name: 'default', databaseUrl })
    await closeKeyedPool('tg:default:old:webhook-scan')
  }
})

test('the payload: direct, group and channel messages', options, async () => {
  const direct = await read(tl(1))
  assert.deepEqual({ ...direct, message: { ...direct.message, timestamp: 'T' } }, {
    plainText: true,
    chat: { id: MARIA, name: 'Maria Silva', type: 'direct' },
    message: { id: '1', timestamp: 'T', sender: { name: 'Maria Silva' }, text: 'hi', attachments: [] },
  })
  const group = await read(tl(1, { chat: GROUP, from: MARIA }))
  assert.deepEqual([group.chat, group.message.sender], [{ id: GROUP, name: 'Orders', type: 'group' }, { id: MARIA, name: 'Maria Silva' }])
  const post = await read(tl(1, { chat: NEWS }))
  assert.equal(post.chat.type, 'channel')
  assert.equal('sender' in post.message, false)
})

test('the payload: files, links and what cannot be shown', options, async () => {
  const photo = new Api.MessageMediaPhoto({
    photo: new Api.Photo({ id: long(1), accessHash: long(1), fileReference: Buffer.alloc(1), date: seconds(), dcId: 2, sizes: [new Api.PhotoSize({ type: 'm', w: 320, h: 240, size: 9000 })] }),
  })
  const file = await read(tl(2, { message: 'look', media: photo }))
  assert.equal(file.plainText, false)
  assert.equal(file.message.text, 'look')
  assert.deepEqual(file.message.attachments, [{ type: 'image', mimeType: 'image/jpeg', size: 9000, width: 320, height: 240 }])

  const link = await read(tl(3, { message: 'https://example.com', media: new Api.MessageMediaWebPage({ webpage: new Api.WebPageEmpty({ id: long(1) }) }) }))
  assert.equal(link.plainText, true)

  const place = await read(tl(4, { message: '', media: new Api.MessageMediaGeo({ geo: new Api.GeoPointEmpty() }) }))
  assert.equal(place.message.unreadable, 'unsupported')
  assert.equal(place.plainText, false)
})

test('a message deleted before it was sent has nothing to send', options, async () => {
  await save(tl(1))
  await store.tombstoneCommon([1])
  const map = await content.readWebhookContent(ids.instance, [{ id: 'd1', source: MARIA, message_id: '1' }])
  assert.equal(map.size, 0)
})

test('the route: an announcement leads to a read, whatever it claims', options, async () => {
  const hook = await webhook()
  await save(tl(1))
  body = { event: 'messages.new', sessionId: session, since: 'nonsense' }
  assert.deepEqual(await route({}), { ok: true })
  await until(async () => (await queued(hook)).length > 0)
  body = { event: 'messages.new', sessionId: randomUUID(), since: new Date(0).toISOString() }
  assert.deepEqual(await route({}), { ok: true })
})

test('the bridge announces what others sent, not edits, own messages or old history', options, async () => {
  const announced = []
  const sync = new SessionSync({ addEventHandler() {}, removeEventHandler() {} }, bridge, session, ME,
    { maxPerChat: 100, days: 30, includeBroadcast: false, pageDelayMs: 0 }, since => announced.push(since.getTime() / 1000))
  const news = message => new Api.UpdateNewMessage({ message, pts: 1, ptsCount: 1 })
  const edit = message => new Api.UpdateEditMessage({ message, pts: 1, ptsCount: 1 })
  const older = tl(1, { ageMs: 60_000 })
  await sync.writeBatch([news(tl(2)), news(older), edit(tl(3, { ageMs: HOUR }))])
  assert.deepEqual(announced, [older.date], 'once per batch, from the oldest')
  await sync.apply(news(tl(4, { out: true })))
  await sync.apply(edit(tl(2)))
  await sync.apply(news(tl(5, { ageMs: 100 * HOUR })))
  await sync.saveMessages([tl(6)], undefined, false)
  assert.equal(announced.length, 1)
  await sync.apply(new Api.UpdateShortMessage({ id: 7, userId: long(MARIA), message: 'x', date: seconds(), pts: 1, ptsCount: 1 }))
  assert.equal(announced.length, 2)
  assert.equal((await bridge`SELECT count(*)::int AS n FROM messages WHERE session_id = ${session}`)[0].n, 7)
})

test('the bridge posts announcements only when asked, and gathers a burst', options, async () => {
  const posts = []
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', chunk => raw += chunk)
    req.on('end', () => { posts.push({ secret: req.headers['x-webhook-secret'], ...JSON.parse(raw) }); res.end() })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const hookUrl = `http://127.0.0.1:${server.address().port}/`
  const manager = new SessionManager(bridge, { databaseUrl: url, sealKey: randomBytes(32), telegram: undefined, backfill: { maxPerChat: 1, days: 1, includeBroadcast: false, pageDelayMs: 0 } })
  const news = () => posts.filter(post => post.event === 'messages.new')
  try {
    const runtime = manager.runtime(session)
    await manager.setWebhook(session, hookUrl, { 'x-webhook-secret': 's' }, false)
    manager.announce(runtime, new Date())
    await until(async () => posts.length === 1)
    assert.equal(news().length, 0)

    await manager.setWebhook(session, hookUrl, { 'x-webhook-secret': 's' }, true)
    const [first, oldest] = [new Date(Date.now() - 1000), new Date(Date.now() - 9000)]
    manager.announce(runtime, first)
    manager.announce(runtime, new Date())
    manager.announce(runtime, oldest)
    manager.announce(runtime, new Date())
    await until(async () => news().length === 2)
    assert.deepEqual(news().map(post => post.sessionId), [session, session])
    assert.equal(news()[1].since, oldest.toISOString())
    assert.equal(news()[0].secret, 's')
    assert.deepEqual(Object.keys(news()[0]).sort(), ['event', 'secret', 'sessionId', 'since'])
  }
  finally {
    await manager.shutdown()
    server.close()
  }
})
