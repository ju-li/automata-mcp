/**
 * Getting back channel messages a restart lost (the bridge's `sync/recovery.ts`):
 * which numbers are asked for, what is stored, and when it stops. The real store,
 * syncer, session manager and routes, with a fake Telegram.
 *
 *   pnpm test:telegram-recovery
 *
 * Needs TEST_DATABASE_URL, a role that may CREATE DATABASE; skipped without it.
 */
import { after, afterEach, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createRequire, registerHooks } from 'node:module'
import postgres from 'postgres'
import { connect, ensureBridgeSchema, migrate } from '../../telegram-bridge/src/db.ts'
import { createBridgeServer } from '../../telegram-bridge/src/http.ts'
import { SessionManager } from '../../telegram-bridge/src/sessions.ts'
import { newProgress, recover } from '../../telegram-bridge/src/sync/recovery.ts'
import { SyncStore } from '../../telegram-bridge/src/sync/store.ts'
import { recoveryFailure, SessionSync } from '../../telegram-bridge/src/sync/syncer.ts'

// The app's utils name files the way Nuxt resolves them.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('#shared/')) return next(new URL(`../shared/${specifier.slice(8)}.ts`, import.meta.url).href, context)
    if (/^\.\.?\//.test(specifier) && !/\.[a-z]+$/.test(specifier)) return next(`${specifier}.ts`, context)
    return next(specifier, context)
  },
})

const url = process.env.TEST_DATABASE_URL
const options = { skip: url ? false : 'TEST_DATABASE_URL is not set' }

// teleproto is the bridge's dependency, not the web app's.
const { Api, helpers } = createRequire(new URL('../../telegram-bridge/package.json', import.meta.url))('teleproto')
const { RPCMessageToError } = createRequire(new URL('../../telegram-bridge/package.json', import.meta.url))('teleproto/errors')
/** What teleproto throws for this answer. */
const refusal = (errorMessage, errorCode) => RPCMessageToError({ errorMessage, errorCode }, new Api.help.GetConfig())
const long = value => helpers.returnBigInt(String(value))
const chatOf = channel => String(-1000000000000 - channel)
const range = (from, to) => Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => from + i)

const ADMIN_KEY = 'a'.repeat(24)
const HOUR = 3_600_000
/** The restart: ten days ago, to the second as Telegram's dates are. */
const RESTART = new Date(Math.floor(Date.now() / 1000) * 1000 - 240 * HOUR)
const at = minutes => new Date(RESTART.getTime() + minutes * 60_000)
const PACING = { delayMs: 0, calmPollMs: 5, calmTimeoutMs: 40, retryMs: [1, 1] }

const name = `telegram_recovery_${randomUUID().slice(0, 8)}`
let admin, sql, databaseUrl, id, token, sync, telegram, manager, server, base

before(async () => {
  if (!url) return
  admin = postgres(url, { max: 1, onnotice: () => {} })
  await admin`CREATE DATABASE ${admin(name)}`
  const target = new URL(url)
  target.pathname = `/${name}`
  databaseUrl = target.href
  sql = connect(databaseUrl)
  await ensureBridgeSchema(sql)
  await migrate(sql)
  const config = {
    adminKey: ADMIN_KEY, databaseUrl: target.href, telegram: { apiId: 1, apiHash: 'x' },
    backfill: { days: 3650, maxPerChat: 0, pageDelayMs: 0, includeBroadcast: false },
  }
  manager = new SessionManager(sql, config)
  server = createBridgeServer(manager, config)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${server.address().port}`
})

after(async () => {
  server?.closeAllConnections()
  server?.close()
  await sql?.end({ timeout: 5 })
  if (admin) {
    await admin`DROP DATABASE IF EXISTS ${admin(name)} WITH (FORCE)`
    await admin.end({ timeout: 5 })
  }
})

beforeEach(async () => {
  if (!url) return
  const created = await manager.create(randomUUID())
  id = created.id
  token = created.apiKey ?? created.api_key ?? created.key
  await sql`UPDATE sessions SET session_enc = 'x' WHERE id = ${id}`
  telegram = { requests: [], has: new Map(), answer: undefined }
  const client = {
    connected: true,
    removeEventHandler() {},
    async channelMessages(request) {
      const channel = Number(request.channel.channelId)
      const ids = request.id.map(item => item.id)
      telegram.requests.push({ channel, ids })
      if (telegram.answer) return telegram.answer(channel, ids)
      return messages(ids.map(n => telegram.has.get(channel)?.get(n) ?? new Api.MessageEmpty({ id: n })))
    },
  }
  sync = new SessionSync(client, sql, id, '1', { pageDelayMs: 0, days: 3650, maxPerChat: 0, includeBroadcast: false })
  sync.started = true
  const rt = manager.runtime(id)
  rt.client = client
  rt.sync = sync
  manager.connectedClient = () => client
})

afterEach(() => { sync?.stop() })

const message = (channel, n, date) => new Api.Message({
  id: n, peerId: new Api.PeerChannel({ channelId: long(channel) }), date: date.getTime() / 1000, message: `text ${n}`,
})
const messages = list => new Api.messages.Messages({ messages: list, topics: [], chats: [], users: [] })
/** Telegram still has these. */
const has = (channel, ids, date = at(-1)) => {
  telegram.has.set(channel, new Map([...(telegram.has.get(channel) ?? []), ...ids.map(n => [n, message(channel, n, date)])]))
}

/** A channel with these messages stored: `[id, date]`. */
async function channel(n, rows, fields = {}) {
  const chat = chatOf(n)
  await sql`INSERT INTO chats ${sql({
    session_id: id, chat_id: chat, type: 'supergroup', access_hash: '9', channel_pts: 700, last_message_at: new Date(), ...fields,
  })}`
  await sql`INSERT INTO messages ${sql(rows.map(([message_id, date]) => ({
    session_id: id, chat_id: chat, message_id, in_channel: true, date, text: 'kept',
  })))}`
  return chat
}

async function run({ dryRun = false, restarts = [RESTART], ...rest } = {}) {
  const progress = newProgress(restarts.length, dryRun)
  await recover({
    sessionId: id, restarts, store: new SyncStore(sql, id), days: 3650, source: dryRun ? undefined : sync,
    classify: recoveryFailure, takeRequest: () => true, processCalm: () => true,
    signal: new AbortController().signal, pacing: PACING, ...rest,
  }, progress)
  return progress
}
const stored = async chat => (await sql`
  SELECT message_id::int AS id FROM messages WHERE session_id = ${id} AND chat_id = ${chat} ORDER BY 1`).map(row => row.id)
const chatState = async chat => (await sql`SELECT channel_pts, gap_since FROM chats WHERE session_id = ${id} AND chat_id = ${chat}`)[0]

test('the messages missing around a restart are fetched, and one Telegram no longer has stays absent', options, async () => {
  const chat = await channel(1, [[10, at(-60)], [11, at(-10)], [16, at(5)], [17, at(40)]])
  has(1, [12, 13, 15])
  const progress = await run()
  assert.deepEqual(telegram.requests, [{ channel: 1, ids: [12, 13, 14, 15] }])
  assert.deepEqual(await stored(chat), [10, 11, 12, 13, 15, 16, 17])
  assert.equal(progress.stopped, 'done')
  assert.deepEqual([progress.asked, progress.recovered, progress.absent], [4, 3, 1])
  assert.deepEqual(progress.messages, { [chat]: [12, 13, 15] })
  // Live sync owns the position; an unrecovered number is not a gap.
  assert.deepEqual({ ...await chatState(chat) }, { channel_pts: 700, gap_since: null })
  // Nothing left to ask for but the deleted one.
  assert.equal((await run({ dryRun: true })).missing, 1)
})

test('a hole that does not touch a restart is left alone', options, async () => {
  await channel(1, [[1, at(-300)], [5, at(-200)], [6, at(-2)], [7, at(2)], [8, at(200)], [12, at(300)]])
  assert.equal((await run()).missing, 0)
  assert.deepEqual(telegram.requests, [])
})

test('in a quiet channel the messages on either side may be days away', options, async () => {
  const chat = await channel(1, [[1, at(-3000)], [3, at(3000)]])
  has(1, [2])
  await run()
  assert.deepEqual(await stored(chat), [1, 2, 3])
})

test('two restarts close together ask for a number once', options, async () => {
  await channel(1, [[1, at(-10)], [4, at(30)]])
  has(1, [2, 3])
  const progress = await run({ restarts: [RESTART, at(8)] })
  assert.deepEqual(telegram.requests, [{ channel: 1, ids: [2, 3] }])
  assert.equal(progress.missing, 2)
})

test('a message stored as deleted is neither asked for nor brought back', options, async () => {
  const chat = await channel(1, [[1, at(-10)], [2, at(-1)], [4, at(5)]])
  await sql`UPDATE messages SET text = NULL, deleted_at = now() WHERE session_id = ${id} AND message_id = 2`
  has(1, [2, 3])
  await run()
  assert.deepEqual(telegram.requests, [{ channel: 1, ids: [3] }])
  // Nor when a fetch names it: deleted while the run was going.
  await sync.fetchMissing(chat, '9', [2])
  const [row] = await sql`SELECT text, deleted_at FROM messages WHERE session_id = ${id} AND message_id = 2`
  assert.equal(row.text, null)
  assert.ok(row.deleted_at)
})

test('channels the account left, and what was written before it joined, are not asked for', options, async () => {
  const hole = [[1, at(-10)], [3, at(5)]]
  await channel(1, hole, { is_member: false })
  await channel(2, hole, { joined_at: at(-1) })
  await channel(3, hole, { channel_pts: null })
  await channel(4, hole, { joined_at: at(-600) })
  has(4, [2])
  await run()
  assert.deepEqual(telegram.requests, [{ channel: 4, ids: [2] }])
})

test('nothing outside the history the session may keep is asked for, or stored', options, async () => {
  const chat = await channel(1, [[1, at(-10)], [3, at(5)]])
  assert.equal((await run({ days: 7 })).missing, 0)
  assert.equal((await run({ days: 11, dryRun: true })).missing, 1)
  // The hole ends inside the window; the message itself is older.
  has(1, [2])
  sync.stop()
  sync = new SessionSync(sync.client, sql, id, '1', { pageDelayMs: 0, days: 7, maxPerChat: 0, includeBroadcast: false })
  sync.started = true
  const progress = await run()
  assert.deepEqual([progress.recovered, progress.outsideHistory, progress.absent], [0, 1, 0])
  assert.deepEqual(await stored(chat), [1, 3])
})

test('messages a webhook could still send are left for later', options, async () => {
  const recent = new Date(Date.now() - 60 * HOUR)
  await channel(1, [[1, new Date(recent.getTime() - 60_000)], [3, new Date(recent.getTime() + 60_000)]])
  assert.equal((await run({ restarts: [recent] })).missing, 0)
  assert.deepEqual(telegram.requests, [])
})

test('a message of another chat, or one not asked for, is not stored', options, async () => {
  const chat = await channel(1, [[1, at(-10)], [3, at(5)]])
  telegram.answer = () => messages([message(2, 2, at(0)), message(1, 99, at(0))])
  const progress = await run()
  assert.equal(progress.recovered, 0)
  assert.deepEqual(await stored(chat), [1, 3])
})

test('a hole too long to be a restart\'s is reported, not fetched', options, async () => {
  await channel(1, [[1, at(-10)], [600, at(5)]])
  const progress = await run()
  assert.deepEqual(progress.oversized, { holes: 1, missing: 598 })
  assert.equal(progress.missing, 0)
  assert.deepEqual(telegram.requests, [])
})

test('one request names at most 100 messages', options, async () => {
  await channel(1, [[1, at(-10)], [252, at(5)]])
  const progress = await run()
  assert.deepEqual(telegram.requests.map(request => request.ids.length), [100, 100, 50])
  assert.equal(progress.requestsNeeded, 3)
  assert.deepEqual(telegram.requests.flatMap(request => request.ids), range(2, 251))
})

test('a dry run asks Telegram nothing and changes nothing', options, async () => {
  const chat = await channel(1, [[1, at(-10)], [4, at(5)]])
  has(1, [2, 3])
  const progress = await run({ dryRun: true })
  assert.deepEqual([progress.stopped, progress.channels, progress.missing, progress.requestsNeeded], ['done', 1, 2, 1])
  assert.deepEqual(telegram.requests, [])
  assert.deepEqual(await stored(chat), [1, 4])
})

test('a wait from Telegram ends the run, and holds live requests back too', options, async () => {
  const hole = [[1, at(-10)], [3, at(5)]]
  await channel(1, hole)
  await channel(2, hole)
  telegram.answer = () => { throw refusal('FLOOD_WAIT_400', 420) }
  const progress = await run()
  assert.deepEqual([progress.stopped, progress.waitSeconds, telegram.requests.length], ['flood_wait', 400, 1])
  assert.equal(sync.calm(), false)
})

test('a refusal of the account ends the run at once', options, async () => {
  const hole = [[1, at(-10)], [3, at(5)]]
  await channel(1, hole)
  await channel(2, hole)
  for (const [message, code] of [['FROZEN_METHOD_INVALID', 420], ['AUTH_KEY_UNREGISTERED', 401]]) {
    telegram.requests = []
    telegram.answer = () => { throw refusal(message, code) }
    const progress = await run()
    assert.deepEqual([progress.stopped, progress.refusal, telegram.requests.length], ['refused', message, 1])
  }
})

test('a channel that can no longer be read is passed over', options, async () => {
  await channel(1, [[1, at(-10)], [203, at(5)]])
  await channel(2, [[1, at(-10)], [3, at(5)]])
  has(1, [2])
  telegram.answer = (n) => {
    if (n === 2) throw refusal('CHANNEL_PRIVATE', 400)
    return messages([message(1, 2, at(0))])
  }
  const progress = await run()
  assert.deepEqual([progress.stopped, progress.inaccessible, progress.recovered], ['done', 1, 1])
  assert.equal(telegram.requests.filter(request => request.channel === 2).length, 1)
})

test('a request that keeps failing records the gap and goes on', options, async () => {
  const failing = await channel(2, [[1, at(-10)], [3, at(5)]])
  const fine = await channel(1, [[1, at(-10)], [3, at(5)]])
  telegram.answer = (n) => {
    if (n === 2) throw new Error('TIMEOUT')
    return messages([message(1, 2, at(0))])
  }
  const progress = await run()
  assert.deepEqual([progress.stopped, progress.failed, progress.recovered, progress.requests], ['done', 1, 1, 4])
  assert.ok((await chatState(failing)).gap_since)
  assert.equal((await chatState(fine)).gap_since, null)
})

test('it waits for live sync, and stops when that stays busy, the allowance is used or the session ends', options, async () => {
  const chat = await channel(1, [[1, at(-10)], [3, at(5)]])
  has(1, [2])
  sync.dirty.set(chat, true)
  assert.equal((await run()).stopped, 'busy')
  sync.dirty.clear()
  assert.equal((await run({ processCalm: () => false })).stopped, 'busy')
  assert.equal((await run({ takeRequest: () => false })).stopped, 'daily_limit')
  assert.equal((await run({ signal: AbortSignal.abort() })).stopped, 'cancelled')
  assert.deepEqual(telegram.requests, [])

  // Unlinked while the answer was on its way: its chats may have been wiped.
  telegram.answer = () => {
    sync.stop()
    return messages([message(1, 2, at(0))])
  }
  assert.equal((await run()).stopped, 'disconnected')
  assert.deepEqual(await stored(chat), [1, 3])
})

const call = async (method, path, key = ADMIN_KEY, body) => {
  const response = await fetch(`${base}/sessions/${path}`, {
    method, headers: { 'authorization': `Bearer ${key}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body),
  })
  return { status: response.status, body: await response.json() }
}
const finished = async () => {
  for (;;) {
    const { body } = await call('GET', `${id}/recover`)
    if (body.finishedAt) return body
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

test('only the operator can start it, and it is a dry run unless told otherwise', options, async () => {
  const chat = await channel(1, [[1, at(-10)], [3, at(5)]])
  has(1, [2])
  const restarts = [RESTART.toISOString()]
  assert.ok(token)
  for (const method of ['POST', 'GET', 'DELETE']) {
    assert.ok([401, 403].includes((await call(method, `${id}/recover`, token, method === 'POST' ? { restarts } : undefined)).status))
  }
  const none = await call('GET', `${id}/recover`)
  assert.deepEqual([none.status, none.body.code], [404, 'not_found'])
  assert.equal((await call('POST', `${id}/recover`, ADMIN_KEY, { restarts: ['yesterday'] })).status, 400)
  assert.equal((await call('POST', `${id}/recover`, ADMIN_KEY, { restarts: [] })).status, 400)
  assert.equal((await call('POST', `${randomUUID()}/recover`, ADMIN_KEY, { restarts })).status, 404)

  assert.equal((await call('POST', `${id}/recover`, ADMIN_KEY, { restarts })).status, 202)
  assert.deepEqual((({ dryRun, missing }) => ({ dryRun, missing }))(await finished()), { dryRun: true, missing: 1 })
  assert.deepEqual(telegram.requests, [])

  assert.equal((await call('POST', `${id}/recover`, ADMIN_KEY, { restarts, dryRun: false })).status, 202)
  assert.equal((await call('POST', `${id}/recover`, ADMIN_KEY, { restarts, dryRun: false })).body.code, 'recovery_running')
  while (!(await stored(chat)).includes(2)) await new Promise(resolve => setTimeout(resolve, 10))
  // Cancelled in the pause after its request.
  assert.equal((await call('DELETE', `${id}/recover`)).status, 202)
  assert.equal((await finished()).recovered, 1)
})

test('a real run needs a linked session with its sync running', options, async () => {
  const body = { restarts: [RESTART.toISOString()], dryRun: false }
  manager.runtime(id).sync = undefined
  assert.match((await call('POST', `${id}/recover`, ADMIN_KEY, body)).body.error, /still connecting/)
  await sql`UPDATE sessions SET session_enc = NULL WHERE id = ${id}`
  assert.equal((await call('POST', `${id}/recover`, ADMIN_KEY, body)).status, 409)
})

/** The operator command, as run inside the bridge's container. */
const command = (...args) => new Promise((resolve) => {
  execFile(process.execPath, [new URL('../../telegram-bridge/src/ops/recover.ts', import.meta.url).pathname, ...args], {
    env: {
      ...process.env,
      TELEGRAM_BRIDGE_PORT: String(server.address().port), TELEGRAM_BRIDGE_ADMIN_KEY: ADMIN_KEY,
      TELEGRAM_BRIDGE_DATABASE_URL: databaseUrl, TELEGRAM_SESSION_ENCRYPTION_KEY: '0'.repeat(64),
    },
  }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, lines: stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line)), stderr }))
})

test('the operator command counts by default, and recovers with --run', options, async () => {
  await sql`UPDATE sessions SET session_enc = NULL WHERE id <> ${id}`
  const chat = await channel(1, [[1, at(-10)], [3, at(5)]])
  has(1, [2])
  const restarts = ['--restarts', RESTART.toISOString()]
  assert.equal((await command(...restarts)).code, 2)

  const dry = await command(...restarts, '--all')
  assert.equal(dry.code, 0, dry.stderr)
  assert.deepEqual(dry.lines.map(line => line.session ?? 'total'), [id, 'total'])
  assert.deepEqual([dry.lines[1].dryRun, dry.lines[1].total.missing, dry.lines[1].total.recovered], [true, 1, 0])
  assert.deepEqual(telegram.requests, [])

  const real = await command(...restarts, '--sessions', id, '--run')
  assert.equal(real.code, 0, real.stderr)
  assert.deepEqual([real.lines[1].dryRun, real.lines[1].total.recovered], [false, 1])
  // Message numbers only when asked for.
  assert.equal('messages' in real.lines[0], false)
  assert.deepEqual(await stored(chat), [1, 2, 3])
})

test('the operator command stops everything when Telegram asks for a long wait', options, async () => {
  await channel(1, [[1, at(-10)], [3, at(5)]])
  telegram.answer = () => { throw refusal('FLOOD_WAIT_400', 420) }
  const result = await command('--restarts', RESTART.toISOString(), '--sessions', id, '--run')
  assert.equal(result.code, 1)
  assert.match(result.stderr, /wait 400s/)
})

/** The app's operator routes, over the real bridge client and the bridge above. */
async function appServer(rows, settings) {
  const nuxt = createRequire(createRequire(import.meta.url).resolve('nuxt/package.json'))
  const h3 = createRequire(nuxt.resolve('nitropack/package.json'))('h3')
  const { createFetch } = nuxt('ofetch')
  const { defineEventHandler, createError, isError, getRouterParam, setResponseStatus, readBody } = h3
  Object.assign(globalThis, {
    defineEventHandler, createError, isError, getRouterParam, setResponseStatus, readBody,
    $fetch: createFetch({ fetch, Headers, AbortController }),
    useRuntimeConfig: () => ({ opsKey: OPS_KEY, ...settings }),
    httpStatusOf: error => error?.statusCode,
    getRow: async (_table, id) => rows[id],
    instanceKind: row => row.kind,
  })
  for (const file of ['deployment-backends', 'telegram-bridges', 'deadline', 'net-guard', 'lookup-cache', 'keyed-resource', 'db-rows', 'search-terms', 'pg-pool', 'media', 'evolution-db', 'telegram-search', 'telegram-db', 'telegram', 'parse-body', 'ops-auth', 'telegram-recovery']) {
    Object.assign(globalThis, await import(`../server/utils/${file}.ts`))
  }
  const router = h3.createRouter()
  for (const method of ['get', 'post', 'delete']) {
    router[method]('/api/ops/telegram-recovery/:id', (await import(`../server/api/ops/telegram-recovery/[id].${method}.ts`)).default)
  }
  const { createServer } = await import('node:http')
  const app = createServer(h3.toNodeListener(h3.createApp().use(router)))
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve))
  return app
}
const OPS_KEY = 'o'.repeat(32)

test('the operator runs it for one connection through the app, on the bridge that holds it', options, async () => {
  const chat = await channel(1, [[1, at(-10)], [3, at(5)]])
  has(1, [2])
  const own = { kind: 'telegram', instance_id: id, base_url: base }
  const app = await appServer({
    mine: own, theirs: { ...own, base_url: 'https://bridge.example' }, wa: { ...own, kind: 'whatsapp' },
  }, {
    telegramUrl: 'http://127.0.0.1:1', telegramAdminKey: 'of the first bridge',
    telegramExtraBridges: JSON.stringify([{ name: 'second', url: base, adminKey: ADMIN_KEY, databaseUrl }]),
  })
  const ask = async (method, connection, body, key = OPS_KEY) => {
    const response = await fetch(`http://127.0.0.1:${app.address().port}/api/ops/telegram-recovery/${connection}`, {
      method, headers: { 'authorization': `Bearer ${key}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body),
    })
    return { status: response.status, body: await response.json() }
  }
  const settled = async () => {
    for (;;) {
      const { body } = await ask('GET', 'mine')
      if (body.finishedAt) return body
      await new Promise(resolve => setTimeout(resolve, 10))
    }
  }
  try {
    const body = { restarts: [RESTART.toISOString()] }
    for (const method of ['GET', 'POST', 'DELETE']) {
      assert.equal((await ask(method, 'mine', method === 'POST' ? body : undefined, 'x'.repeat(32))).status, 401)
    }
    assert.equal((await ask('GET', 'mine')).status, 404)
    assert.equal((await ask('POST', 'nobody', body)).status, 404)
    assert.equal((await ask('POST', 'wa', body)).status, 404)
    assert.equal((await ask('POST', 'theirs', body)).status, 422)
    assert.equal((await ask('POST', 'mine', {})).status, 400)

    assert.equal((await ask('POST', 'mine', body)).status, 202)
    const counted = await settled()
    assert.deepEqual([counted.dryRun, counted.missing], [true, 1])
    assert.deepEqual(telegram.requests, [])

    assert.equal((await ask('POST', 'mine', { ...body, dryRun: false })).status, 202)
    assert.equal((await ask('POST', 'mine', { ...body, dryRun: false })).status, 409)
    const done = await settled()
    assert.deepEqual([done.stopped, done.recovered], ['done', 1])
    assert.equal('messages' in done, false)
    assert.deepEqual(await stored(chat), [1, 2, 3])
  }
  finally {
    app.closeAllConnections()
    app.close()
  }
})
