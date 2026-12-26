/**
 * Outgoing webhooks for email, from the mailbox sync storing a message to the
 * payload. The sync, detection and content are the real ones against a real
 * Postgres; only the IMAP connection is made up. Needs TEST_DATABASE_URL, a role
 * that may CREATE DATABASE; the database cases are skipped without it.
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

const HOUR = 3_600_000
const database = `webhooks_mail_${randomUUID().slice(0, 8)}`
let admin, sql, sync, detect, content, rules, mail, instance, org
/** path → { specialUse, uidValidity, messages: Map(uid → message) } */
let mailbox
let sent = []
let hints = []

const folder = (path, specialUse) => mailbox.set(path, { specialUse, uidValidity: 7n, messages: new Map() })
/** Put an email in a folder, as the server would hold it. */
function put(path, uid, { id = `<${path}-${uid}@example.com>`, ageMs = 0, flags = [], size = 1000 + uid, at, ...envelope } = {}) {
  const email = {
    uid, size, flags: new Set(flags), internalDate: at ?? new Date(Math.floor((Date.now() - ageMs) / 1000) * 1000),
    envelope: {
      messageId: id, subject: 'Invoice 42', date: new Date(),
      from: [{ name: 'Maria', address: 'maria@example.com' }], to: [{ name: 'Sales', address: 'sales@example.com' }], cc: [{ address: 'boss@example.com' }],
      ...envelope,
    },
    bodyStructure: {
      type: 'multipart/mixed',
      childNodes: [
        { part: '1', type: 'text/plain', size: 20 },
        { part: '2', type: 'application/pdf', size: 4000, disposition: 'attachment', dispositionParameters: { filename: 'invoice.pdf' } },
        { part: '3', type: 'image/png', size: 400, disposition: 'inline', id: '<logo>' },
      ],
    },
  }
  mailbox.get(path).messages.set(uid, email)
  return email
}

function fakeClient() {
  const client = {
    usable: true, capabilities: new Map([['X-GM-EXT-1', true]]), enabled: new Set(), mailbox: undefined,
    list: async () => [...mailbox].map(([path, { specialUse }]) => ({ path, name: path, delimiter: '/', flags: new Set(), specialUse })),
    getMailboxLock: async (path) => {
      const { messages, uidValidity } = mailbox.get(path)
      client.messages = messages
      client.mailbox = { uidValidity, uidNext: Math.max(0, ...messages.keys()) + 1, exists: messages.size }
      return { release() {} }
    },
    async* fetch(uids) { for (const uid of uids) if (client.messages.has(uid)) yield client.messages.get(uid) },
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
  const { APP_MIGRATIONS } = await import('../server/db/migrations.ts')
  Object.assign(globalThis, {
    APP_MIGRATIONS,
    useRuntimeConfig: () => ({ databaseUrl: target.href, allowPrivateTargets: true, encryptionMasterKey: key, public: {} }),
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
    openImap: async () => fakeClient(),
    closeImap: async () => {},
    probeBodySearch: async () => ({ verdict: 'supported', form: 'gmail', outcomes: [] }),
    // The fake server's SEARCH: a range, and the two date criteria the sync uses.
    boundedUidSearch: async (client, query, { low, high }) => [...client.messages.values()]
      .filter(({ uid, internalDate }) => uid >= low && uid <= high
        && (!query.since || internalDate >= query.since) && (!query.before || internalDate < query.before))
      .map(({ uid }) => uid),
  })
  const queue = await load('webhooks')
  Object.assign(globalThis, queue, { sendSoon: id => sent.push(id) })
  detect = await load('webhook-detect')
  Object.assign(globalThis, detect, { hintNewMessage: (...hint) => hints.push(hint) })
  rules = await load('webhook-rules')
  content = await load('webhook-content')
  mail = await load('imap-db')
  sync = await load('imap-sync')
  sql = await appDb()
})
const key = randomBytes(32).toString('base64')

after(async () => {
  if (!url) return
  await sql?.end()
  await admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`)
  await admin.end()
})

beforeEach(async () => {
  if (!url) return
  sent = []
  hints = []
  mailbox = new Map()
  folder('INBOX')
  folder('Sent', '\\Sent')
  folder('Drafts', '\\Drafts')
  folder('Clients')
  await sql`DELETE FROM app.instances`
  await sql`DELETE FROM app.organizations`
  ;[{ id: org }] = await sql`INSERT INTO app.organizations (name) VALUES ('Acme') RETURNING id`
  ;[instance] = await sql`
    INSERT INTO app.instances (org, kind, name, label, imap_host, imap_port, imap_security, imap_user, imap_password)
    VALUES (${org}, 'imap', ${randomUUID()}, 'Sales inbox', 'mail.example.com', 993, 'tls', 'sales@example.com', 'x') RETURNING *`
})

const pull = async () => {
  assert.equal(await sync.syncMailbox(instance), 'synced')
}
async function webhook(values = {}) {
  const [row] = await sql`
    INSERT INTO app.webhooks ${sql({
      instance: instance.id, url: 'https://example.com/hook', signing_secret: 'unused', sources: ['INBOX'], starts_at: new Date(Date.now() - HOUR), ...values,
    })} RETURNING id`
  return row.id
}
const queued = async id => [...await sql`SELECT * FROM app.webhook_deliveries WHERE webhook = ${id} ORDER BY occurred_at, source`]
const scan = (since = Date.now() - 72 * HOUR) => detect.scanMessages(instance, since)
async function payloads(id, options = { includeText: true }) {
  const rows = await queued(id)
  const found = await content.readWebhookContent(instance, rows)
  return rows.map(row => found.get(row.id) && rules.webhookPayload(row, content.webhookConnection(instance), found.get(row.id), options))
}

test('a new email in the chosen folder is found once; the sync announces it; history is not', options, async () => {
  put('INBOX', 1, { ageMs: 5 * HOUR })
  put('INBOX', 2, { ageMs: 200 * 24 * HOUR })
  await pull()
  const hook = await webhook()
  await scan()
  assert.deepEqual(await queued(hook), [])

  hints = []
  put('INBOX', 3)
  put('Clients', 1)
  // Moved here by its owner today, received long before the webhook.
  put('INBOX', 4, { ageMs: 30 * 24 * HOUR })
  await pull()
  assert.ok(hints.length)
  assert.ok(hints.every(([kind, name, at]) => kind === 'imap' && name === instance.id && at <= Date.now()))
  await scan()
  await scan()
  assert.deepEqual((await queued(hook)).map(row => row.message_id.split(':')[1]), ['3'])
  assert.deepEqual(sent, [hook])
})

test('a backfill of old mail announces nothing', options, async () => {
  put('INBOX', 1, { ageMs: 20 * 24 * HOUR })
  await pull()
  assert.deepEqual(hints, [])
})

test('the announcement reaches the connection by its own id', options, async () => {
  const hook = await webhook()
  put('INBOX', 1)
  await pull()
  detect.hintNewMessage('imap', instance.id, Date.now() - HOUR)
  for (const end = Date.now() + 5000; Date.now() < end && !(await queued(hook)).length;) await new Promise(r => setTimeout(r, 25))
  assert.equal((await queued(hook)).length, 1)
})

test('one event for an email in several folders; a forged Message-ID is an email of its own', options, async () => {
  const hook = await webhook({ sources: null })
  const { internalDate: at } = put('INBOX', 1, { id: '<a@x>', size: 500 })
  put('Clients', 9, { id: '<a@x>', size: 500, at })
  await pull()
  await scan()
  assert.equal((await queued(hook)).length, 1)
  put('INBOX', 2, { id: '<a@x>', size: 777 })
  put('INBOX', 3, { id: undefined })
  await pull()
  await scan()
  assert.equal((await queued(hook)).length, 3)
})

test('what the owner wrote is not received: Sent, drafts, and a reply filed under a label', options, async () => {
  const hook = await webhook({ sources: null })
  const { internalDate: at } = put('Sent', 1, { id: '<reply@x>', size: 5 })
  put('Clients', 1, { id: '<reply@x>', size: 5, at })
  put('Drafts', 1)
  put('Clients', 2, { flags: ['\\Draft'] })
  // Written to oneself: also in Sent, and received.
  put('Sent', 2, { id: '<self@x>', size: 6, at })
  put('INBOX', 1, { id: '<self@x>', size: 6, at })
  await pull()
  await scan()
  assert.deepEqual((await queued(hook)).map(row => row.source), ['INBOX'])
  assert.equal(await mail.folderWithoutInbound(instance, ['INBOX', 'Clients']), undefined)
  assert.equal(await mail.folderWithoutInbound(instance, ['INBOX', 'Sent']), 'Sent')
})

test('the payload: headers and attachment names, never the text; IDs only keeps no address', options, async () => {
  const hook = await webhook()
  put('INBOX', 1)
  await pull()
  await scan()
  const [body] = await payloads(hook)
  assert.deepEqual(body.connection, { id: instance.id, type: 'email', name: 'Sales inbox' })
  assert.equal('chat' in body, false)
  assert.deepEqual(JSON.parse(JSON.stringify(body.email)), {
    folder: 'INBOX', subject: 'Invoice 42', to: [{ name: 'Sales', address: 'sales@example.com' }], cc: [{ address: 'boss@example.com' }],
  })
  assert.deepEqual(body.message.sender, { id: 'maria@example.com', name: 'Maria' })
  assert.deepEqual(body.message.attachments, [{ type: 'document', name: 'invoice.pdf', mimeType: 'application/pdf', size: body.message.attachments[0].size }])
  assert.equal('text' in body.message, false)
  // What `read-email` takes.
  assert.deepEqual(mail.decodeEmailId(body.message.id), { folderPath: 'INBOX', uidvalidity: '7', uid: '1' })

  const [ids] = await payloads(hook, { includeText: false })
  assert.deepEqual(ids.email, { folder: 'INBOX' })
  assert.doesNotMatch(JSON.stringify(ids), /@|Maria|Invoice|invoice/)
  // Nothing readable waits in the queue.
  assert.doesNotMatch(JSON.stringify(await queued(hook)), /maria|Invoice|example\.com/i)
})

test('an email filed elsewhere while waiting is still sent; a deleted one is not', options, async () => {
  const hook = await webhook()
  const { internalDate: at } = put('INBOX', 1, { id: '<a@x>', size: 5 })
  put('INBOX', 2)
  put('INBOX', 3)
  await pull()
  await scan()
  mailbox.get('INBOX').messages.delete(1)
  mailbox.get('INBOX').messages.delete(2)
  put('Clients', 1, { id: '<a@x>', size: 5, at })
  await pull()
  const found = (await payloads(hook)).filter(Boolean)
  assert.deepEqual(found.map(body => body.email.folder).sort(), ['Clients', 'INBOX'])
})

test('a renumbered folder neither repeats an email nor answers with another one', options, async () => {
  const hook = await webhook()
  put('INBOX', 1, { ageMs: 60_000 })
  await pull()
  await scan()
  const email = mailbox.get('INBOX').messages.get(1)
  mailbox.get('INBOX').uidValidity = 8n
  mailbox.get('INBOX').messages = new Map([[5, { ...email, uid: 5 }]])
  put('INBOX', 1, { subject: 'Another' })
  await pull()
  const [body] = await payloads(hook)
  assert.equal(body.email.subject, 'Invoice 42')
  await scan()
  assert.equal((await queued(hook)).length, 2)
})

test('a different mailbox starts its webhooks from now', options, async () => {
  await pull()
  const hook = await webhook()
  put('INBOX', 1, { ageMs: 60_000 })
  ;[instance] = await sql`UPDATE app.instances SET imap_user = 'other@example.com' WHERE id = ${instance.id} RETURNING *`
  await pull()
  await scan()
  assert.deepEqual(await queued(hook), [])
})

test('more than one page, with ties in time across the boundary', options, async () => {
  const hook = await webhook({ sources: null })
  put('INBOX', 1)
  await pull()
  await sql`
    INSERT INTO app.mail_messages (instance_id, folder_path, uidvalidity, uid, received_at, headers_enc)
    SELECT m.instance_id, f, 7, n, m.received_at, m.headers_enc
    FROM app.mail_messages m, generate_series(2, 1200) n, unnest(ARRAY['INBOX', 'Clients']) f`
  assert.equal((await scan()).queued, 2399)
  assert.equal((await queued(hook)).length, 2399)
})
