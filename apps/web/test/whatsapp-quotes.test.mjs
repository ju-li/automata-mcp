/**
 * Quoted replies: which message a stored reply answers, and what goes to
 * Evolution when a text, a file or a poll quotes one. The database cases run the
 * tools themselves against a real Postgres playing Evolution's, with the HTTP send
 * captured; they need TEST_DATABASE_URL, a role that may CREATE DATABASE, and
 * are skipped without it.
 *
 *   pnpm test:quotes
 */
import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { registerHooks } from 'node:module'
import postgres from 'postgres'

const url = process.env.TEST_DATABASE_URL
const options = { skip: url ? false : 'TEST_DATABASE_URL is not set' }

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('#shared/')) return next(new URL(`../shared/${specifier.slice(8)}.ts`, import.meta.url).href, context)
    if (specifier.startsWith('~~/')) return next(new URL(`../${specifier.slice(3)}.ts`, import.meta.url).href, context)
    if (specifier.startsWith('.') && !context.parentURL?.includes('/node_modules/') && !/\.[a-z]+$/.test(specifier)) return next(`${specifier}.ts`, context)
    return next(specifier, context)
  },
})

const { privateReplyTargetOf, quotedMessageOf, replyTargetOf } = await import('../server/utils/whatsapp-quotes.ts')

const GROUP = '120363000000000000@g.us'
const LID = '79972425314508@lid'
const PHONE = '12025550123@s.whatsapp.net'
const OTHER = '12025550199@s.whatsapp.net'

/* ---- pure rules ---- */

test('a reply names the message it quotes; anything else names none', () => {
  assert.equal(replyTargetOf({ stanzaId: 'A' }, [LID]), 'A')
  for (const none of [undefined, null, 'A', {}, { stanzaId: null }, { stanzaId: '' }, { stanzaId: 5 }]) {
    assert.equal(replyTargetOf(none, [LID]), undefined)
  }
})

test('a quoted message in another chat is not named', () => {
  assert.equal(replyTargetOf({ stanzaId: 'A', remoteJid: 'status@broadcast' }, [LID]), undefined)
  assert.equal(replyTargetOf({ stanzaId: 'A', remoteJid: GROUP }, [LID]), undefined)
  assert.equal(replyTargetOf({ stanzaId: 'A', remoteJid: PHONE }, [LID, PHONE]), 'A')
  assert.equal(replyTargetOf({ stanzaId: 'A', remoteJid: null }, [LID]), 'A')
})

test('only a group message counts as answered in private', () => {
  assert.deepEqual(privateReplyTargetOf({ stanzaId: 'A', remoteJid: GROUP }), { id: 'A', groupJid: GROUP })
  for (const none of [undefined, {}, { stanzaId: 'A' }, { remoteJid: GROUP }, { stanzaId: 'A', remoteJid: 'status@broadcast' }, { stanzaId: 'A', remoteJid: PHONE }]) {
    assert.equal(privateReplyTargetOf(none), undefined)
  }
})

test('a group quote credits its sender, and is refused when nobody knows who that is', () => {
  const stored = { id: 'A', fromMe: false, message: { conversation: 'q' } }
  assert.deepEqual(quotedMessageOf(GROUP, { ...stored, sender: LID }).quoted.key, { id: 'A', remoteJid: GROUP, fromMe: false, participant: LID })
  assert.match(quotedMessageOf(GROUP, stored).refused, /Nothing was sent/)
  assert.deepEqual(quotedMessageOf(GROUP, { ...stored, fromMe: true }).quoted.key, { id: 'A', remoteJid: GROUP, fromMe: true })
  assert.deepEqual(quotedMessageOf(LID, { ...stored, sender: PHONE }).quoted.key, { id: 'A', remoteJid: LID, fromMe: false })
})

/* ---- the tools, over stored rows ---- */

const database = `quotes_test_${randomUUID().slice(0, 8)}`
const instance = { id: 'c1', kind: 'whatsapp', name: 'wa', instance_id: 'evo1' }
let admin, sql, chats, tool, media, image, poll
let scope, linked, posted, answer

before(async () => {
  if (!url) return
  admin = postgres(url, { max: 1, onnotice: () => {} })
  await admin.unsafe(`CREATE DATABASE ${database}`)
  const target = new URL(url)
  target.pathname = `/${database}`
  sql = postgres(target.href, { max: 1, onnotice: () => {} })
  await sql.unsafe(`
    CREATE TABLE "Message" (id text PRIMARY KEY DEFAULT gen_random_uuid()::text, key jsonb NOT NULL,
      "pushName" varchar(100), "messageType" varchar(100) NOT NULL, message jsonb NOT NULL, "contextInfo" jsonb,
      "messageTimestamp" integer NOT NULL, "instanceId" text NOT NULL, status varchar(30));
  `)

  const config = { evolutionDatabaseUrl: target.href, allowPrivateTargets: true, public: {} }
  Object.assign(globalThis, {
    useRuntimeConfig: () => config,
    createError: input => Object.assign(new Error(input.statusMessage ?? input.message), input),
    deploymentEvolutionServers: () => [],
    deploymentTelegramBridges: () => [],
    evolutionPlacement: () => ({ ours: true }),
    PRIMARY_BACKEND: 'default',
    instanceKind: row => row.kind,
    lidLinks: async () => ({ available: true, unlinkedLids: 0 }),
    // As mcp-scope.ts does: the scope check first, then the linked half.
    expandChat: (allowed, _links, jid) => {
      if (allowed.length && !allowed.includes(jid)) throw createError({ statusCode: 403, message: 'out of scope' })
      return { jids: linked.includes(jid) ? linked : [jid], outOfScope: 0 }
    },
    isChatAllowed: (allowed, jid) => !allowed.length || allowed.includes(jid),
    canonicalJid: (_links, jid) => linked.includes(jid) ? LID : jid,
    linkedJidOf: (_links, jid) => linked.includes(jid) ? linked.find(other => other !== jid) : undefined,
    privateReplyOutOfScope: () => createError({ statusCode: 403, message: 'the private chat is out of scope. Nothing was sent.' }),
    useMcpAuth: () => ({ kind: 'whatsapp', instance, scope, sendDisclaimer: undefined }),
    assertNotBareLid: async () => {},
    assertNumberAllowed: async () => {},
    watchSendAck: () => {},
    useEvolutionClient: () => async (route, { body }) => {
      posted.push({ route, body })
      return answer(body)
    },
    defineKindTool: definition => definition,
  })
  const load = name => import(`../server/utils/${name}.ts`)
  for (const name of ['chat-jid', 'deadline', 'net-guard', 'lookup-cache', 'keyed-resource', 'search-terms', 'pg-pool', 'media', 'whatsapp-versions',
    'whatsapp-quotes', 'evolution-db', 'chats', 'send-disclaimer', 'send-common', 'whatsapp-mentions', 'whatsapp-actions', 'file-sniff', 'send-file', 'send-media']) {
    Object.assign(globalThis, await load(name))
  }
  chats = await load('chats')
  const toolNamed = async name => (await import(`../server/mcp/tools/whatsapp/${name}.ts`)).default
  tool = await toolNamed('send-text-message')
  media = await toolNamed('send-whatsapp-media')
  image = await toolNamed('send-whatsapp-image')
  poll = await toolNamed('send-whatsapp-poll')
})

after(async () => {
  if (!url) return
  await closeKeyedPool('evo:default')
  await sql.end()
  await admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`)
  await admin.end()
})

beforeEach(async () => {
  scope = []
  linked = []
  posted = []
  // Evolution answers with the row it stored: the quote sits in contextInfo.
  answer = body => ({
    key: { id: 'SENT', remoteJid: body.number, fromMe: true }, status: 'PENDING', messageTimestamp: 1_798_000_100,
    contextInfo: body.quoted
      // As Baileys does: the quote's chat is named only when it is another one.
      ? { stanzaId: body.quoted.key.id, participant: LID, ...(body.quoted.key.remoteJid !== body.number && { remoteJid: body.quoted.key.remoteJid }) }
      : {},
  })
  if (url) await sql`DELETE FROM "Message"`
})

async function store(id, { jid = LID, message = { conversation: `text of ${id}` }, contextInfo = null, key = {}, pushName = 'Maria', status = null, type = 'conversation', at = 0 } = {}) {
  await sql`INSERT INTO "Message" ${sql({
    key: sql.json({ id, remoteJid: jid, fromMe: false, ...key }), pushName, messageType: type, message: sql.json(message),
    contextInfo: contextInfo && sql.json(contextInfo), messageTimestamp: 1_798_000_000 + at, instanceId: 'evo1', status,
  })}`
}
const send = args => tool.handler({ number: LID, text: 'hello', ...args })
const refusal = (args, expected, how = send) => assert.rejects(how(args), expected).then(() => assert.equal(posted.length, 0, 'nothing may be sent'))

test('a send without a quote is what it always was', options, async () => {
  const sent = await send({})
  assert.deepEqual(posted, [{ route: '/message/sendText/wa', body: { number: LID, text: 'hello' } }])
  assert.equal('replyTo' in sent, false)
})

test('a quoted reply carries the whole message, and answers with replyTo', options, async () => {
  await store('A')
  const sent = await send({ replyToMessageId: 'A' })
  assert.deepEqual(posted[0].body, {
    number: LID, text: 'hello',
    quoted: { key: { id: 'A', remoteJid: LID, fromMe: false }, message: { conversation: 'text of A' } },
  })
  assert.equal(sent.replyTo, 'A')
  assert.equal(sent.sent, true)
})

test('a message stored under the person\'s other id is quoted as one of this chat', options, async () => {
  linked = [LID, PHONE]
  await store('A', { jid: PHONE })
  await send({ replyToMessageId: 'A' })
  assert.equal(posted[0].body.quoted.key.remoteJid, LID)
})

test('in a group the sender is credited, also when only an import\'s push name holds it', options, async () => {
  await store('live', { jid: GROUP, key: { participant: LID } })
  await store('imported', { jid: GROUP, pushName: '79972425314508' })
  await store('nobody', { jid: GROUP, pushName: null })
  await send({ number: GROUP, replyToMessageId: 'live' })
  await send({ number: GROUP, replyToMessageId: 'imported' })
  assert.deepEqual(posted.map(({ body }) => body.quoted.key.participant), [LID, LID])
  posted = []
  await refusal({ number: GROUP, replyToMessageId: 'nobody' }, { statusCode: 422, message: /who sent/ })
})

test('an id from another chat is not found, and an out-of-scope chat is refused', options, async () => {
  await store('secret', { jid: OTHER })
  await refusal({ replyToMessageId: 'secret' }, { statusCode: 404 })
  scope = [LID]
  await refusal({ number: OTHER, replyToMessageId: 'secret' }, { statusCode: 403 })
})

test('a phone number can\'t be quoted into', options, async () => {
  await store('A', { jid: PHONE })
  await refusal({ number: '12025550123', replyToMessageId: 'A' }, { statusCode: 400, message: /full `jid`/ })
})

test('what is not a quotable message is refused, never sent without the quote', options, async () => {
  await store('deleted', { status: 'DELETED' })
  await store('reaction', { message: { reactionMessage: { text: '👍' } }, type: 'reactionMessage' })
  await store('control', { message: { protocolMessage: { type: 3 } }, type: 'protocolMessage' })
  await store('edit', { message: { protocolMessage: { type: 14, key: { id: 'A' }, editedMessage: { conversation: 'new' } } }, type: 'protocolMessage' })
  await store('encrypted', { message: { secretEncryptedMessage: { secretEncType: 2 } }, type: 'secretEncryptedMessage' })
  await store('once', { message: { viewOnceMessageV2: { message: { imageMessage: {} } } }, type: 'viewOnceMessageV2' })
  await store('onceNode', { message: { imageMessage: { viewOnce: true } }, type: 'imageMessage' })
  await refusal({ replyToMessageId: 'deleted' }, { statusCode: 422, message: /deleted/ })
  await refusal({ replyToMessageId: 'reaction' }, { statusCode: 422, message: /reaction/ })
  await refusal({ replyToMessageId: 'control' }, { statusCode: 422, message: /control record/ })
  await refusal({ replyToMessageId: 'edit' }, { statusCode: 422, message: /instead: A\./ })
  await refusal({ replyToMessageId: 'encrypted' }, { statusCode: 422, message: /encrypted/ })
  await refusal({ replyToMessageId: 'once' }, { statusCode: 422, message: /view-once/ })
  await refusal({ replyToMessageId: 'onceNode' }, { statusCode: 422, message: /view-once/ })
})

test('the HD copy of a photo is quoted as its first copy, when that one is stored', options, async () => {
  const hd = parent => ({
    message: { associatedChildMessage: { message: { imageMessage: { caption: 'hd' } } }, messageContextInfo: { messageAssociation: { associationType: 10, parentMessageKey: { id: parent } } } },
    type: 'associatedChildMessage',
  })
  await store('first', { message: { imageMessage: { caption: 'sd' } }, type: 'imageMessage' })
  await store('hd', hd('first'))
  await store('alone', hd('missing'))
  assert.equal((await send({ replyToMessageId: 'hd' })).replyTo, 'first')
  assert.equal((await send({ replyToMessageId: 'alone' })).replyTo, 'alone')
})

test('a quote Evolution did not confirm is said, not assumed', options, async () => {
  await store('A')
  answer = body => ({ key: { id: 'SENT', remoteJid: body.number }, status: 'PENDING' })
  const sent = await send({ replyToMessageId: 'A' })
  assert.equal(sent.sent, true)
  assert.equal('replyTo' in sent, false)
  assert.match(sent.note, /did not confirm the quote.*Do not resend/)
})

test('read-messages gives replyTo on replies in this chat, and on nothing else', options, async () => {
  await store('A', { at: 1 })
  await store('B', { at: 2, contextInfo: { stanzaId: 'A', participant: LID, quotedMessage: { conversation: 'text of A' } } })
  await store('status', { at: 3, contextInfo: { stanzaId: 'S', remoteJid: 'status@broadcast' } })
  await store('gone', { at: 4, status: 'DELETED', contextInfo: { stanzaId: 'A' } })
  await store('nested', { at: 5, type: 'associatedChildMessage', message: { associatedChildMessage: { message: { imageMessage: { caption: 'x', contextInfo: { stanzaId: 'B' } } } } } })
  const quiet = console.error
  console.error = () => {}
  const read = await chats.listMessages(instance, [LID], { includeDeleted: true }).finally(() => { console.error = quiet })
  assert.deepEqual(read.messages.map(({ id, replyTo }) => [id, replyTo]),
    [['nested', 'B'], ['gone', undefined], ['status', undefined], ['B', 'A'], ['A', undefined]])
  assert.equal('replyTo' in read.messages.at(-1), false)
  assert.doesNotMatch(JSON.stringify(read.messages[3]), /quotedMessage/)
})

/* ---- files and polls ---- */

const PNG = { fileBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==' }
const TEXT = { fileBase64: Buffer.from('plain words').toString('base64'), fileName: 'notes.txt' }
const QUOTED_A = { key: { id: 'A', remoteJid: LID, fromMe: false }, message: { conversation: 'text of A' } }
const sendFiles = args => media.handler({ number: LID, items: [PNG], ...args })
const sendImage = args => image.handler({ number: LID, imageBase64: PNG.fileBase64, ...args })
const sendPoll = args => poll.handler({ number: LID, question: 'Lunch?', options: ['Yes', 'No'], selectableCount: 1, ...args })

test('files and polls without a quote are what they always were', options, async () => {
  const { sent } = await sendFiles({})
  const asked = await sendPoll({})
  assert.deepEqual(posted.map(({ route }) => route), ['/message/sendMedia/wa', '/message/sendPoll/wa'])
  assert.deepEqual(posted[1].body, { number: LID, name: 'Lunch?', values: ['Yes', 'No'], selectableCount: 1 })
  assert.equal(posted.some(({ body }) => 'quoted' in body), false)
  assert.equal('replyTo' in sent[0] || 'replyTo' in asked, false)
})

test('a photo, a document and a poll can each quote', options, async () => {
  await store('A')
  const photo = await sendFiles({ caption: 'look', replyToMessageId: 'A' })
  const document = await sendFiles({ items: [TEXT], replyToMessageId: 'A' })
  const asked = await sendPoll({ replyToMessageId: 'A' })
  assert.deepEqual(posted.map(({ body }) => body.quoted), [QUOTED_A, QUOTED_A, QUOTED_A])
  assert.deepEqual(posted.map(({ body }) => body.mediatype), ['image', 'document', undefined])
  assert.deepEqual([photo.sent[0].replyTo, document.sent[0].replyTo, asked.replyTo], ['A', 'A', 'A'])
})

test('of several files only the first quotes', options, async () => {
  await store('A')
  const { sent } = await sendFiles({ items: [PNG, TEXT], replyToMessageId: 'A' })
  assert.deepEqual(posted.map(({ body }) => body.quoted), [QUOTED_A, undefined])
  assert.deepEqual(sent.map(({ replyTo }) => replyTo), ['A', undefined])
  assert.doesNotMatch(JSON.stringify(sent), /confirm the quote/)
})

test('a refused file or poll quote sends nothing, and loads no file', options, async () => {
  await store('gone', { status: 'DELETED' })
  // A file that would itself be refused (422, another message) if it were loaded first.
  const broken = { items: [{ fileBase64: 'AAAA' }] }
  await refusal({ ...broken, replyToMessageId: 'nowhere' }, { statusCode: 404 }, sendFiles)
  await refusal({ ...broken, replyToMessageId: 'gone' }, { statusCode: 422, message: /deleted/ }, sendFiles)
  await refusal({ replyToMessageId: 'nowhere' }, { statusCode: 404 }, sendPoll)
  await refusal({ replyToMessageId: 'gone' }, { statusCode: 422, message: /deleted/ }, sendPoll)
  await refusal({ number: '12025550123', replyToMessageId: 'gone' }, { statusCode: 400, message: /full `jid`/ }, sendPoll)
  scope = [OTHER]
  await refusal({ replyToMessageId: 'gone' }, { statusCode: 403 }, sendPoll)
})

test('a file or poll quote Evolution did not confirm is said', options, async () => {
  await store('A')
  answer = body => ({ key: { id: 'SENT', remoteJid: body.number }, status: 'PENDING' })
  const { sent } = await sendFiles({ replyToMessageId: 'A' })
  const asked = await sendPoll({ replyToMessageId: 'A' })
  for (const one of [sent[0], asked]) {
    assert.equal('replyTo' in one, false)
    assert.match(one.note, /did not confirm the quote.*Do not resend/)
  }
})

test('the older image tool quotes the same way', options, async () => {
  await store('A')
  await store('gone', { status: 'DELETED' })
  const plain = await sendImage({})
  const quoting = await sendImage({ replyToMessageId: 'A' })
  assert.equal('quoted' in posted[0].body || 'replyTo' in plain, false)
  assert.deepEqual(posted[1].body.quoted, QUOTED_A)
  assert.equal(quoting.replyTo, 'A')
  posted = []
  await refusal({ imageBase64: 'AAAA', replyToMessageId: 'gone' }, { statusCode: 422, message: /deleted/ }, sendImage)
})

/* ---- reply privately ---- */

const privately = { number: GROUP, replyToMessageId: 'G', replyPrivately: true }
const QUOTED_G = { key: { id: 'G', remoteJid: GROUP, fromMe: false, participant: LID }, message: { conversation: 'text of G' } }

test('a private reply goes to the author alone, quoting the group message', options, async () => {
  await store('G', { jid: GROUP, key: { participant: LID } })
  const text = await send(privately)
  const files = await sendFiles({ ...privately, items: [PNG, TEXT] })
  const picture = await sendImage(privately)
  const asked = await sendPoll(privately)
  assert.deepEqual(posted.map(({ body }) => body.number), [LID, LID, LID, LID, LID], 'nothing goes to the group')
  assert.deepEqual(posted.map(({ body }) => body.quoted), [QUOTED_G, QUOTED_G, undefined, QUOTED_G, QUOTED_G])
  for (const sent of [text, files.sent[0], picture, asked]) {
    assert.deepEqual([sent.jid, sent.replyTo, sent.replyToChat], [LID, 'G', GROUP])
  }
  assert.equal('replyTo' in files.sent[1], false)
})

test('a private reply is addressed to the person, not to one of their devices', options, async () => {
  await store('G', { jid: GROUP, key: { participant: LID.replace('@', ':7@') } })
  await send(privately)
  assert.equal(posted[0].body.number, LID)
})

test('the author is answered under the id the token allows, and refused when it allows neither', options, async () => {
  await store('G', { jid: GROUP, key: { participant: LID } })
  linked = [LID, PHONE]
  scope = [GROUP, PHONE]
  await send(privately)
  assert.equal(posted[0].body.number, PHONE)
  posted = []
  const outside = error => error.statusCode === 403 && !/79972425314508|12025550123/.test(error.message)
  for (const how of [send, sendFiles, sendImage, sendPoll]) {
    scope = [GROUP]
    await refusal(privately, outside, how)
    // The private chat alone is no way to read the group.
    scope = [LID, PHONE]
    await refusal(privately, { statusCode: 403 }, how)
  }
})

test('a private reply with nobody to send to is refused', options, async () => {
  await store('mine', { jid: GROUP, key: { fromMe: true, participant: LID } })
  // A push name is what its owner typed: it may credit a quote, never pick a recipient.
  await store('imported', { jid: GROUP, pushName: '79972425314508' })
  await store('gone', { jid: GROUP, status: 'DELETED', key: { participant: LID } })
  await store('direct')
  await refusal({ ...privately, replyToMessageId: 'mine' }, { statusCode: 422, message: /wrote that message itself/ })
  await refusal({ ...privately, replyToMessageId: 'imported' }, { statusCode: 422, message: /did not record who sent/ })
  await refusal({ ...privately, replyToMessageId: 'gone' }, { statusCode: 422, message: /deleted/ })
  await refusal({ ...privately, replyToMessageId: 'nowhere' }, { statusCode: 404 })
  await refusal({ ...privately, replyToMessageId: undefined }, { statusCode: 400, message: /needs `replyToMessageId`/ })
  await refusal({ ...privately, number: LID, replyToMessageId: 'direct' }, { statusCode: 400, message: /group's full jid/ })
  await refusal({ ...privately, text: '@79972425314508 hi', mentions: [LID] }, { statusCode: 400, message: /leave one of them out/ })
})

test('a private reply whose quote names no group is said, not assumed', options, async () => {
  await store('G', { jid: GROUP, key: { participant: LID } })
  answer = body => ({ key: { id: 'SENT', remoteJid: body.number }, status: 'PENDING', contextInfo: { stanzaId: 'G' } })
  const sent = await send(privately)
  assert.equal('replyTo' in sent, false)
  assert.match(sent.note, /did not confirm the quote/)
})

test('a read names the group a private reply answers only where that group may be read', options, async () => {
  await store('A', { contextInfo: { stanzaId: 'G', remoteJid: GROUP, participant: LID } })
  const read = async query => (await chats.listMessages(instance, [LID], query)).messages.map(({ replyTo, replyToChat }) => [replyTo, replyToChat])
  assert.deepEqual(await read({ mayNameGroup: jid => jid === GROUP }), [['G', GROUP]])
  assert.deepEqual(await read({ mayNameGroup: () => false }), [[undefined, undefined]])
  assert.deepEqual(await read({}), [[undefined, undefined]])
})
