/**
 * The mailbox sync, for messages that enter a folder below its newest synced
 * UID. Lark numbers messages across the whole mailbox and keeps the number when
 * one changes folder, so a sent draft lands in Sent "in the past". The sync is
 * the real one against a real Postgres; only the IMAP connection is made up.
 * Needs TEST_DATABASE_URL, a role that may CREATE DATABASE; skipped without it.
 * Run: pnpm test:imap-sync
 */
import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { registerHooks } from 'node:module'
import postgres from 'postgres'

const url = process.env.TEST_DATABASE_URL
const options = { skip: url ? false : 'TEST_DATABASE_URL is not set' }

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('#shared/')) return next(new URL(`../shared/${specifier.slice(8)}.ts`, import.meta.url).href, context)
    if (specifier.startsWith('.') && !context.parentURL?.includes('/node_modules/') && !/\.[a-z]+$/.test(specifier)) return next(`${specifier}.ts`, context)
    return next(specifier, context)
  },
})

const DAY = 86_400_000
const database = `imap_sync_${randomUUID().slice(0, 8)}`
const encryptionMasterKey = randomBytes(32).toString('base64')
const config = { allowPrivateTargets: true, encryptionMasterKey, imapBackfillMax: undefined, public: {} }
let admin, sql, sync, instance
/** path → { specialUse, messages: Map(uid → message), exists? } */
let mailbox
/** Yahoo's MESSAGELIMIT: a search with a date looks at the newest this many only, and says OK. */
let messageLimit = false
/** Searches answer at most this many UIDs, whatever is asked. */
let listingCut = Infinity
/** UIDs whose headers were fetched, and searches sent, since last cleared. */
let fetched = []
let dated = []
let searches = []

function put(path, uid, ageMs = 0) {
  mailbox.get(path).messages.set(uid, {
    uid, size: 1000, flags: new Set(), internalDate: new Date(Date.now() - ageMs),
    envelope: { messageId: `<${uid}@example.com>`, subject: `Message ${uid}`, date: new Date(), from: [{ address: 'a@example.com' }], to: [], cc: [] },
    bodyStructure: { part: '1', type: 'text/plain', size: 20 },
  })
}
/** A folder change that keeps the message's UID, as Lark does it. */
function move(uid, from, to) {
  mailbox.get(to).messages.set(uid, mailbox.get(from).messages.get(uid))
  mailbox.get(from).messages.delete(uid)
}

function fakeClient() {
  const client = {
    usable: true, messageLimit, capabilities: new Map([['X-GM-EXT-1', true]]), enabled: new Set(), mailbox: undefined,
    list: async () => [...mailbox].map(([path, { specialUse }]) => ({ path, name: path, delimiter: '/', flags: new Set(), specialUse })),
    getMailboxLock: async (path) => {
      const { messages, exists } = mailbox.get(path)
      client.path = path
      client.messages = messages
      client.mailbox = { uidValidity: 7n, uidNext: Math.max(0, ...messages.keys()) + 1, exists: exists ?? messages.size }
      return { release() {} }
    },
    async* fetch(uids, query) {
      for (const uid of uids) {
        if (query.envelope) fetched.push(uid)
        if (query.internalDate && !query.envelope) dated.push(uid)
        if (client.messages.has(uid)) yield client.messages.get(uid)
      }
    },
    close() {},
  }
  return client
}

before(async () => {
  if (!url) return
  admin = postgres(url, { max: 1, onnotice: () => {} })
  await admin.unsafe(`CREATE DATABASE ${database}`)
  const target = new URL(url)
  target.pathname = `/${database}`
  config.databaseUrl = target.href
  const { APP_MIGRATIONS } = await import('../server/db/migrations.ts')
  Object.assign(globalThis, {
    APP_MIGRATIONS,
    useRuntimeConfig: () => config,
    createError: input => Object.assign(new Error(input.statusMessage ?? input.message), input),
    deploymentEvolutionServers: () => [],
    deploymentTelegramBridges: () => [],
    PRIMARY_BACKEND: 'default',
    instanceKind: row => row.kind,
  })
  const load = name => import(`../server/utils/${name}.ts`)
  for (const name of ['webhook-rules', 'deadline', 'net-guard', 'app-db', 'lookup-cache', 'keyed-resource', 'content-keys', 'imap-uid-search', 'imap-client', 'imap-db']) {
    Object.assign(globalThis, await load(name))
  }
  Object.assign(globalThis, {
    hintNewMessage: () => {},
    openImap: async () => fakeClient(),
    closeImap: async () => {},
    probeBodySearch: async () => ({ verdict: 'supported', form: 'gmail', outcomes: [] }),
    boundedUidSearch: async (client, query, { low, high }) => {
      searches.push({ path: client.path, low, high, since: Boolean(query.since) })
      const all = [...client.messages.values()]
      const seen = messageLimit && (query.since || query.before)
        ? all.sort((a, b) => b.internalDate - a.internalDate).slice(0, messageLimit)
        : all
      return seen
        .filter(({ uid, internalDate }) => uid >= low && uid <= high
          && (!query.since || internalDate >= query.since) && (!query.before || internalDate < query.before))
        .map(({ uid }) => uid).sort((a, b) => a - b).slice(-listingCut)
    },
  })
  sync = await load('imap-sync')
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
  config.imapBackfillMax = undefined
  messageLimit = false
  listingCut = Infinity
  mailbox = new Map([['INBOX', undefined], ['Sent', '\\Sent'], ['Drafts', '\\Drafts']]
    .map(([path, specialUse]) => [path, { specialUse, messages: new Map() }]))
  await sql`DELETE FROM app.instances`
  await sql`DELETE FROM app.organizations`
  const [{ id: org }] = await sql`INSERT INTO app.organizations (name) VALUES ('Acme') RETURNING id`
  ;[instance] = await sql`
    INSERT INTO app.instances (org, kind, name, label, imap_host, imap_port, imap_security, imap_user, imap_password)
    VALUES (${org}, 'imap', ${randomUUID()}, 'Mail', 'mail.example.com', 993, 'tls', 'a@example.com', 'x') RETURNING *`
})

/** One run, as the task does it. `full` makes it the Nth, which compares every folder. */
async function run({ full = false, runs = full ? 4 : 0 } = {}) {
  await sql`
    INSERT INTO app.mail_sync_state (instance_id, runs) VALUES (${instance.id}, ${runs})
    ON CONFLICT (instance_id) DO UPDATE SET runs = EXCLUDED.runs`
  fetched = []
  dated = []
  searches = []
  assert.equal(await sync.syncMailbox(instance), 'synced')
}
const stored = async path => (await sql`
  SELECT uid::int AS uid FROM app.mail_messages WHERE instance_id = ${instance.id} AND folder_path = ${path} ORDER BY uid`).map(row => row.uid)

test('a draft sent after a newer email was synced is listed in Sent on the next run', options, async () => {
  put('Sent', 1)
  put('Drafts', 5)
  put('Drafts', 6)
  await run()
  put('Sent', 10)
  await run()
  assert.deepEqual(await stored('Sent'), [1, 10])

  move(5, 'Drafts', 'Sent')
  move(6, 'Drafts', 'Sent')
  await run()
  assert.deepEqual(await stored('Sent'), [1, 5, 6, 10])
  assert.deepEqual(await stored('Drafts'), [])
})

test('found in the same run as new mail above the cursor', options, async () => {
  put('Sent', 1)
  put('Drafts', 5)
  put('Sent', 10)
  await run()
  move(5, 'Drafts', 'Sent')
  put('Sent', 11)
  await run()
  assert.deepEqual(await stored('Sent'), [1, 5, 10, 11])
})

test('one hidden by a deletion, or skipped before this check, is found by the full comparison', options, async () => {
  put('Sent', 1)
  put('Drafts', 5)
  put('Sent', 10)
  await run()
  move(5, 'Drafts', 'Sent')
  mailbox.get('Sent').messages.delete(1)
  await run()
  assert.deepEqual(await stored('Sent'), [1, 10])
  await run({ full: true })
  assert.deepEqual(await stored('Sent'), [5, 10])
})

test('mail past the age limit stays out, and stored mail is not fetched again', options, async () => {
  put('Sent', 1)
  put('Sent', 5, 400 * DAY)
  put('Sent', 10)
  await run()
  await run({ full: true })
  assert.deepEqual(await stored('Sent'), [1, 10])
  assert.deepEqual(fetched, [])
})

test('an unchanged folder costs no comparison between full runs', options, async () => {
  put('Sent', 1)
  put('Sent', 10)
  await run()
  await run()
  assert.deepEqual(searches.filter(search => search.path === 'Sent' && search.since && search.high >= 10), [])
})

test('the per-folder limit holds: the newest skipped mail fills what room is left', options, async () => {
  config.imapBackfillMax = 4
  for (const uid of [1, 10, 11]) put('Sent', uid)
  await run()
  for (const uid of [5, 6]) put('Sent', uid)
  await run()
  assert.deepEqual(await stored('Sent'), [1, 6, 10, 11])
})

test('a folder too large for one answer is compared only in the windows where rows are stored', options, async () => {
  put('Sent', 60_001)
  put('Sent', 900_010)
  await run()
  // Claimed by the server from here on.
  mailbox.get('Sent').exists = 60_000
  put('Sent', 60_002)
  put('Sent', 900_005)
  // Alone in a window with no rows: the documented limit, not asked about.
  put('Sent', 500_000)
  await run({ full: true })
  assert.deepEqual(await stored('Sent'), [60_001, 60_002, 900_005, 900_010])
  assert.ok(searches.every(({ low, high }) => high - low < 50_000))
})

// ── a server that answers date searches from its newest messages only (#521) ──

const folder = async path => (await sql`
  SELECT backfill_complete AS complete, backfill_stopped AS stopped FROM app.mail_folders
  WHERE instance_id = ${instance.id} AND path = ${path}`)[0]
/** `count` messages at UIDs from `first`, the newest `newestDays` old, one every `everyDays`. */
function fill(path, first, count, everyDays, newestDays = 0) {
  for (let i = 0; i < count; i++) put(path, first + i, (newestDays + (count - 1 - i) * everyDays) * DAY)
}

test('a folder above the server\'s message limit is synced whole, not to its newest thousand', options, async () => {
  messageLimit = 1000
  fill('INBOX', 1, 50, 1, 400)
  fill('INBOX', 51, 1700, 0.2)
  for (let i = 0; i < 6; i++) await run()
  const uids = await stored('INBOX')
  assert.equal(uids.length, 1700)
  assert.equal(uids[0], 51)
  assert.deepEqual({ ...await folder('INBOX') }, { complete: false, stopped: 'days' })
})

test('a folder marked done from a cut-off search resumes by itself', options, async () => {
  messageLimit = 1000
  fill('INBOX', 1, 1700, 0.2)
  await run()
  // What the old build left behind: the newest thousand, and "complete".
  await sql`UPDATE app.mail_folders SET backfill_complete = true, backfill_stopped = NULL WHERE instance_id = ${instance.id}`
  await run()
  assert.equal((await stored('INBOX')).length, 1000)
  await run({ runs: 29 })
  assert.deepEqual({ ...await folder('INBOX') }, { complete: false, stopped: undefined })
  for (let i = 0; i < 3; i++) await run()
  assert.equal((await stored('INBOX')).length, 1700)
  assert.deepEqual({ ...await folder('INBOX') }, { complete: true, stopped: undefined })
})

test('a finished folder above the limit has no dates read between rechecks', options, async () => {
  messageLimit = 1000
  fill('INBOX', 1, 1500, 1)
  for (let i = 0; i < 3; i++) await run()
  assert.equal((await folder('INBOX')).stopped, 'days')
  await run()
  assert.deepEqual(dated, [])
})

test('exactly 10,000 recent messages is what the server shows, not the whole folder', options, async () => {
  messageLimit = 1000
  fill('INBOX', 1, 1200, 0.01)
  mailbox.get('INBOX').exists = 10_000
  for (let i = 0; i < 4; i++) await run()
  assert.equal((await stored('INBOX')).length, 1200)
  assert.deepEqual({ ...await folder('INBOX') }, { complete: false, stopped: 'server' })
})

test('mail that enters below the newest UID is found above the limit too, old mail left out', options, async () => {
  messageLimit = 10
  for (let uid = 100; uid < 120; uid++) put('Sent', uid)
  put('Sent', 1)
  await run()
  put('Sent', 50)
  put('Sent', 51, 400 * DAY)
  await run()
  const uids = await stored('Sent')
  assert.ok(uids.includes(50))
  assert.ok(!uids.includes(51))
})

test('a listing cut short deletes nothing the server still has, on any server', options, async () => {
  fill('INBOX', 1, 20, 0.1)
  await run()
  mailbox.get('INBOX').messages.delete(3)
  listingCut = 5
  await run({ full: true })
  const uids = await stored('INBOX')
  assert.equal(uids.length, 19)
  assert.ok(!uids.includes(3))
})

test('a server that searches text is `partial` once a synced folder is above its limit', options, async () => {
  const verdict = async () => (await sql`
    SELECT body_search AS verdict, body_search_form AS form FROM app.mail_sync_state WHERE instance_id = ${instance.id}`)[0]
  messageLimit = 10
  put('INBOX', 1)
  fill('Sent', 1, 5, 1)
  await run()
  assert.equal((await verdict()).verdict, 'supported')
  // Not due for another probe; the folder alone changes it, the search that works stays known.
  fill('Sent', 6, 10, 0.1)
  await run()
  await run()
  assert.deepEqual({ ...await verdict() }, { verdict: 'partial', form: 'gmail' })
})
