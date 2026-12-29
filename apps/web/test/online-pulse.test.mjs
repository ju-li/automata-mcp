/**
 * The daily online pulse: who gets it, ten at a time, and that an account is
 * never left online; plus the operator key that starts it. The pulse itself runs against a fake Evolution and a real Postgres:
 * needs TEST_DATABASE_URL, a role that may CREATE DATABASE; skipped without it.
 */
import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { registerHooks } from 'node:module'
import postgres from 'postgres'
import { requireOperator } from '../server/utils/ops-auth.ts'

const url = process.env.TEST_DATABASE_URL
const options = { skip: url ? false : 'TEST_DATABASE_URL is not set' }

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('#shared/')) return next(new URL(`../shared/${specifier.slice(8)}.ts`, import.meta.url).href, context)
    if (specifier.startsWith('.') && !/\.[a-z]+$/.test(specifier)) return next(`${specifier}.ts`, context)
    return next(specifier, context)
  },
})

const database = `online_pulse_test_${randomUUID().slice(0, 8)}`
let admin, sql, pulseOnlinePresence, finishOnlinePulses, config, org
let state, settings, failing, calls

before(async () => {
  if (!url) return
  admin = postgres(url, { max: 1, onnotice: () => {} })
  await admin.unsafe(`CREATE DATABASE ${database}`)
  const target = new URL(url)
  target.pathname = `/${database}`
  config = { databaseUrl: target.href, public: {} }
  const { APP_MIGRATIONS } = await import('../server/db/migrations.ts')
  Object.assign(globalThis, {
    APP_MIGRATIONS,
    useRuntimeConfig: () => config,
    createError: input => Object.assign(new Error(input.statusMessage ?? input.message), input),
    httpStatusOf: error => error.statusCode,
    evolutionClientForInstance: () => async (path, request) => {
      if (path.startsWith('/instance/connectionState/')) return { instance: { state } }
      if (path.startsWith('/settings/find/')) return settings
      assert.match(path, /^\/instance\/setPresence\//)
      assert.equal(request.method, 'POST')
      calls.push(request.body.presence)
      if (failing.includes(request.body.presence)) throw createError({ statusCode: 400, statusMessage: 'refused' })
      return { presence: request.body.presence }
    },
  })
  for (const name of ['deadline', 'app-db']) Object.assign(globalThis, await import(`../server/utils/${name}.ts`))
  ;({ pulseOnlinePresence, finishOnlinePulses } = await import('../server/utils/online-pulse.ts'))
  sql = await appDb()
})

after(async () => {
  if (!url) return
  await sql?.end()
  await admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`)
  await admin.end()
})

beforeEach(async () => {
  if (!url) return
  state = 'open'; settings = null; failing = []; calls = []
  await sql`DELETE FROM app.instances`
  await sql`DELETE FROM app.organizations`
  ;[{ id: org }] = await sql`INSERT INTO app.organizations (name) VALUES ('Acme') RETURNING id`
})

const add = async (fields = {}) => {
  const [{ id }] = await sql`
    INSERT INTO app.instances ${sql({ org, kind: 'whatsapp', name: `wa-${randomUUID()}`, paired_at: new Date(), ...fields })} RETURNING id`
  return id
}
const row = async id => (await sql`SELECT online_since, online_pulse_at FROM app.instances WHERE id = ${id}`)[0]
const run = () => pulseOnlinePresence({ onlineMs: 1, pauseMs: 1 })

test('the operator key: absent or short = no route, wrong = 401', () => {
  const key = 'k'.repeat(32)
  const ask = (opsKey, authorization) => {
    globalThis.useRuntimeConfig = () => ({ opsKey })
    globalThis.createError ??= input => Object.assign(new Error(), input)
    try { requireOperator({ node: { req: { headers: { authorization } } } }) }
    finally { globalThis.useRuntimeConfig = () => config }
  }
  assert.throws(() => ask('', 'Bearer '), { statusCode: 404 })
  assert.throws(() => ask('short', 'Bearer short'), { statusCode: 404 })
  assert.throws(() => ask(key), { statusCode: 401 })
  assert.throws(() => ask(key, `Bearer ${key}x`), { statusCode: 401 })
  assert.throws(() => ask(key, key), { statusCode: 401 })
  ask(key, `Bearer ${key}`)
})

test('online, then offline; not again within the hour, again the next day', options, async () => {
  const id = await add()
  assert.deepEqual(await run(), { pulsed: 1, skipped: 0, failed: 0 })
  assert.deepEqual(calls, ['available', 'unavailable'])
  assert.equal((await row(id)).online_since, undefined)
  assert.equal((await run()).pulsed, 0)
  await sql`UPDATE app.instances SET online_pulse_at = now() - interval '23 hours 50 minutes'`
  assert.equal((await run()).pulsed, 1)
})

test('everyone in one run, never more than ten online at once', options, async () => {
  for (let i = 0; i < 23; i++) await add()
  assert.equal((await pulseOnlinePresence({ onlineMs: 20, pauseMs: 1 })).pulsed, 23)
  let online = 0
  let most = 0
  for (const presence of calls) most = Math.max(most, online += presence === 'available' ? 1 : -1)
  assert.equal(online, 0)
  assert.ok(most > 1 && most <= 10, `${most} at once`)
})

test('two replicas pulse an account once', options, async () => {
  await add()
  const [a, b] = await Promise.all([run(), run()])
  assert.equal(a.pulsed + b.pulsed, 1)
  assert.deepEqual(calls, ['available', 'unavailable'])
})

test('only linked WhatsApp accounts', options, async () => {
  await add({ paired_at: null })
  await add({ logged_out_at: new Date() })
  await add({ kind: 'telegram' })
  assert.deepEqual(await run(), { pulsed: 0, skipped: 0, failed: 0 })
  assert.deepEqual(calls, [])
})

test('not open or always online: left alone, and due again at once', options, async () => {
  const id = await add()
  state = 'connecting'
  assert.equal((await run()).skipped, 1)
  assert.equal((await row(id)).online_pulse_at, undefined)
  state = 'open'; settings = { alwaysOnline: true }
  assert.equal((await run()).skipped, 1)
  assert.deepEqual(calls, [])
  settings = null
  assert.equal((await run()).pulsed, 1)
})

test('a refused "online" is still followed by "offline"', options, async () => {
  const id = await add()
  failing = ['available']
  assert.equal((await run()).failed, 1)
  assert.deepEqual(calls, ['available', 'unavailable'])
  assert.equal((await row(id)).online_since, undefined)
})

test('an account left online is taken offline by a later pass', options, async () => {
  const id = await add()
  failing = ['unavailable']
  assert.equal((await run()).failed, 1)
  assert.ok((await row(id)).online_since)
  calls = []
  await finishOnlinePulses()
  assert.deepEqual(calls, [], 'a pulse may still be running')
  await sql`UPDATE app.instances SET online_since = now() - interval '5 minutes'`
  assert.equal((await finishOnlinePulses()).failed, 1)
  assert.ok((await row(id)).online_since, 'still refused: kept for the next pass')
  failing = []
  assert.equal((await finishOnlinePulses()).finished, 1)
  assert.equal((await row(id)).online_since, undefined)
})

test('a socket that closed meanwhile is not online any more', options, async () => {
  const id = await add({ online_since: new Date(Date.now() - 300_000) })
  failing = ['unavailable']; state = 'close'
  await finishOnlinePulses()
  assert.equal((await row(id)).online_since, undefined)
})
