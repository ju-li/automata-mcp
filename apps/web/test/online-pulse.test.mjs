/**
 * The daily online pulse: who gets it, and that an account is never left
 * online. The pulse itself runs against a fake Evolution and a real Postgres:
 * needs TEST_DATABASE_URL, a role that may CREATE DATABASE; skipped without it.
 */
import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { registerHooks } from 'node:module'
import postgres from 'postgres'
import { parseOnlinePulse, pulsesAutomatically } from '../server/utils/online-pulse-rules.ts'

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
let admin, sql, pulseOnlinePresence, pulseOnlineNow, config, org
let state, settings, failing, calls

before(async () => {
  if (!url) return
  admin = postgres(url, { max: 1, onnotice: () => {} })
  await admin.unsafe(`CREATE DATABASE ${database}`)
  const target = new URL(url)
  target.pathname = `/${database}`
  config = { databaseUrl: target.href, whatsappOnlinePulse: 'on', public: {} }
  const { APP_MIGRATIONS } = await import('../server/db/migrations.ts')
  Object.assign(globalThis, {
    APP_MIGRATIONS,
    parseOnlinePulse,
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
  ;({ pulseOnlinePresence, pulseOnlineNow } = await import('../server/utils/online-pulse.ts'))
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
  config.whatsappOnlinePulse = 'on'
  await sql`DELETE FROM app.instances`
  await sql`DELETE FROM app.organizations`
  ;[{ id: org }] = await sql`INSERT INTO app.organizations (name) VALUES ('Acme') RETURNING id`
})

const add = async (fields = {}) => {
  const [{ id }] = await sql`
    INSERT INTO app.instances ${sql({ org, kind: 'whatsapp', name: `wa-${randomUUID()}`, paired_at: new Date(), ...fields })} RETURNING id`
  return id
}
const row = async id => (await sql`
  SELECT online_since, extract(epoch FROM now() - online_pulse_at) / 3600 AS hours FROM app.instances WHERE id = ${id}`)[0]
const run = () => pulseOnlinePresence({ onlineMs: 1 })

test('the setting: off by default and for anything unreadable', () => {
  const id = randomUUID()
  assert.deepEqual(parseOnlinePulse(undefined), { mode: 'off' })
  assert.deepEqual(parseOnlinePulse(' OFF '), { mode: 'off' })
  assert.deepEqual(parseOnlinePulse('on'), { mode: 'on' })
  assert.deepEqual(parseOnlinePulse(`${id}, abcdefghij12345,${id}`), { mode: 'some', ids: [id, 'abcdefghij12345'] })
  for (const value of ['true', 'yes', ',', `${id},on`, 'all']) {
    assert.deepEqual(parseOnlinePulse(value), { mode: 'off', invalid: true }, value)
  }
})

test('the button is offered only where the daily pulse is not', () => {
  assert.equal(pulsesAutomatically({ mode: 'off' }, 'a'), false)
  assert.equal(pulsesAutomatically({ mode: 'on' }, 'a'), true)
  assert.equal(pulsesAutomatically({ mode: 'some', ids: ['a'] }, 'a'), true)
  assert.equal(pulsesAutomatically({ mode: 'some', ids: ['a'] }, 'b'), false)
})

test('by hand: works while the setting is off, once a minute, never twice at once', options, async () => {
  config.whatsappOnlinePulse = 'off'
  const id = await add()
  const press = () => pulseOnlineNow({ id }, { onlineMs: 1 })
  const both = await Promise.allSettled([press(), press()])
  assert.deepEqual(both.map(({ status }) => status).sort(), ['fulfilled', 'rejected'])
  assert.deepEqual(calls, ['available', 'unavailable'])
  await assert.rejects(press(), { statusCode: 429 })
  await sql`UPDATE app.instances SET online_pulse_at = now() - interval '2 minutes'`
  await press()
  assert.equal(calls.length, 4)
})

test('by hand: a refusal says why and does not use up the minute', options, async () => {
  const id = await add()
  const press = () => pulseOnlineNow({ id }, { onlineMs: 1 })
  state = 'connecting'
  await assert.rejects(press(), { statusCode: 409 })
  state = 'open'; settings = { alwaysOnline: true }
  await assert.rejects(press(), { statusCode: 409 })
  settings = null; failing = ['available']
  await assert.rejects(press(), { statusCode: 502 })
  failing = []
  await press()
  assert.equal((await row(id)).online_since, undefined)
})

test('online, then offline, once a day', options, async () => {
  const id = await add()
  assert.deepEqual(await run(), { pulsed: 1, skipped: 0, failed: 0 })
  assert.deepEqual(calls, ['available', 'unavailable'])
  assert.equal((await row(id)).online_since, undefined)
  await run()
  assert.equal(calls.length, 2)
  await sql`UPDATE app.instances SET online_pulse_at = now() - interval '25 hours'`
  await run()
  assert.equal(calls.length, 4)
})

test('two replicas pulse an account once', options, async () => {
  await add()
  const [a, b] = await Promise.all([run(), run()])
  assert.equal(a.pulsed + b.pulsed, 1)
  assert.deepEqual(calls, ['available', 'unavailable'])
})

test('only linked WhatsApp accounts, and only the listed ones', options, async () => {
  await add({ paired_at: null })
  await add({ logged_out_at: new Date() })
  await add({ kind: 'telegram' })
  await add()
  const listed = await add()
  config.whatsappOnlinePulse = listed
  assert.equal((await run()).pulsed, 1)
  assert.ok((await row(listed)).hours !== undefined)
  assert.equal(calls.length, 2)
})

test('off touches nothing', options, async () => {
  await add()
  config.whatsappOnlinePulse = 'off'
  await run()
  assert.deepEqual(calls, [])
})

test('not open or always online: left alone, asked again in an hour', options, async () => {
  const id = await add()
  state = 'connecting'
  assert.equal((await run()).skipped, 1)
  assert.ok(Math.abs((await row(id)).hours - 23) < 0.1)
  await sql`UPDATE app.instances SET online_pulse_at = NULL`
  state = 'open'; settings = { alwaysOnline: true }
  assert.equal((await run()).skipped, 1)
  assert.deepEqual(calls, [])
})

test('a refused "online" is still followed by "offline"', options, async () => {
  const id = await add()
  failing = ['available']
  assert.equal((await run()).failed, 1)
  assert.deepEqual(calls, ['available', 'unavailable'])
  assert.equal((await row(id)).online_since, undefined)
})

test('an account left online is taken offline by a later run, even once turned off', options, async () => {
  const id = await add()
  failing = ['unavailable']
  assert.equal((await run()).failed, 1)
  assert.ok((await row(id)).online_since)
  await sql`UPDATE app.instances SET online_since = now() - interval '5 minutes'`
  config.whatsappOnlinePulse = 'off'
  await run()
  assert.ok((await row(id)).online_since, 'still open and still refused: kept for the next run')
  failing = []; calls = []
  await run()
  assert.deepEqual(calls, ['unavailable'])
  assert.equal((await row(id)).online_since, undefined)
})

test('a socket that closed meanwhile is not online any more', options, async () => {
  const id = await add({ online_since: new Date(Date.now() - 300_000), online_pulse_at: new Date() })
  failing = ['unavailable']; state = 'close'
  await run()
  assert.equal((await row(id)).online_since, undefined)
})
