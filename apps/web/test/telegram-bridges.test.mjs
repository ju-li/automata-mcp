// Checks for which Telegram bridges count as this deployment's
// (server/utils/telegram-bridges.ts).
//
//   pnpm test:telegram-bridges
//
// Node loads the .ts modules directly (type stripping, Node >= 22.18); they
// import nothing from Nuxt, for this reason.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseTelegramBridges } from '../server/utils/telegram-bridges.ts'
import {
  countConnectionsByBackend,
  describeBackendLoad,
  describeDeploymentBackends,
  findDeploymentBackend,
  newSessionBackends,
  placeOnDeployment,
  rankNewSessionBackends,
} from '../server/utils/deployment-backends.ts'

// The first backend new connections would go to, before any are counted.
const newSessionBackend = bridges => rankNewSessionBackends(bridges, new Map())[0]

const ADMIN = 'a'.repeat(48)
const primary = {
  url: 'http://telegram.internal:8095',
  adminKey: 'p'.repeat(48),
  databaseUrl: 'postgresql://postgres:secret1@db1.internal:5432/telegram',
}
const tg2 = {
  name: 'tg2',
  url: 'http://telegram-2.internal:8095',
  adminKey: ADMIN,
  databaseUrl: 'postgresql://postgres:secret2@db2.internal:5432/telegram',
}
const extra = (...entries) => JSON.stringify(entries)

test('unset: the primary alone, taking new sessions (self-hosted)', () => {
  const bridges = parseTelegramBridges(primary, '')
  assert.equal(bridges.length, 1)
  assert.equal(bridges[0].name, 'default')
  assert.equal(bridges[0].newSessions, true)
  assert.equal(newSessionBackend(bridges)?.name, 'default')
})

test('whitespace only counts as unset', () => {
  assert.equal(parseTelegramBridges(primary, '  \n').length, 1)
})

test('no primary and no extras: no bridges (bring-your-own only)', () => {
  assert.deepEqual(parseTelegramBridges({ url: '', adminKey: '', databaseUrl: '' }, ''), [])
})

test('an extra without newSessions: primary keeps new sessions', () => {
  const bridges = parseTelegramBridges(primary, extra(tg2))
  assert.deepEqual(bridges.map(b => b.name), ['default', 'tg2'])
  assert.equal(newSessionBackend(bridges)?.name, 'default')
  assert.equal(bridges[1].newSessions, false)
})

test('an extra with newSessions takes them from the primary', () => {
  const bridges = parseTelegramBridges(primary, extra({ ...tg2, newSessions: true }))
  assert.equal(newSessionBackend(bridges)?.name, 'tg2')
  assert.equal(bridges[0].newSessions, false)
  assert.equal(bridges.filter(b => b.newSessions).length, 1)
})

test('newSessions: false is accepted and means not taking them', () => {
  const bridges = parseTelegramBridges(primary, extra({ ...tg2, newSessions: false }))
  assert.equal(newSessionBackend(bridges)?.name, 'default')
})

test('matching a row to its bridge by origin', () => {
  const bridges = parseTelegramBridges(primary, extra(tg2))
  assert.equal(findDeploymentBackend(bridges, 'http://telegram-2.internal:8095')?.name, 'tg2')
  assert.equal(findDeploymentBackend(bridges, 'http://TELEGRAM-2.internal:8095/')?.name, 'tg2')
  assert.equal(findDeploymentBackend(bridges, 'http://telegram.internal:8095/x')?.name, 'default')
  // A different port or host is a different bridge: bring-your-own.
  assert.equal(findDeploymentBackend(bridges, 'http://telegram-2.internal:8096'), undefined)
  assert.equal(findDeploymentBackend(bridges, 'https://telegram-2.internal:8095'), undefined)
  assert.equal(findDeploymentBackend(bridges, 'http://bridge.example.com'), undefined)
  assert.equal(findDeploymentBackend(bridges, ''), undefined)
  assert.equal(findDeploymentBackend(bridges, undefined), undefined)
})

const refuses = (raw, pattern, p = primary) =>
  assert.throws(() => parseTelegramBridges(p, raw), err => {
    assert.match(err.message, /^NUXT_TELEGRAM_EXTRA_BRIDGES: /)
    assert.match(err.message, pattern)
    // Never echo a secret back into a log.
    for (const secret of [ADMIN, primary.adminKey, 'secret1', 'secret2']) assert.ok(!err.message.includes(secret), `leaked ${secret}`)
    return true
  })

test('refuses: bad JSON, not an array, not an object', () => {
  refuses('[{', /not valid JSON/)
  refuses('{}', /JSON array/)
  refuses('[1]', /entry 1 is not an object/)
  refuses('[[]]', /entry 1 is not an object/)
})

test('refuses: extras without a primary', () => {
  refuses(extra(tg2), /NUXT_TELEGRAM_URL/, { url: '', adminKey: '', databaseUrl: '' })
})

test('refuses: unknown field (a typo must not do nothing)', () => {
  refuses(extra({ ...tg2, newSession: true }), /unknown field "newSession"/)
})

test('refuses: bad or reserved name', () => {
  refuses(extra({ ...tg2, name: 'TG2' }), /"name"/)
  refuses(extra({ ...tg2, name: '' }), /"name"/)
  refuses(extra({ ...tg2, name: 'x'.repeat(21) }), /"name"/)
  refuses(extra({ ...tg2, name: 'default' }), /may not be "default"/)
  refuses(extra({ ...tg2, name: undefined }), /"name"/)
})

test('refuses: bad url, short admin key, bad database url, non-boolean newSessions', () => {
  refuses(extra({ ...tg2, url: 'telegram-2:8095' }), /"url"/)
  refuses(extra({ ...tg2, url: 'ftp://telegram-2.internal' }), /"url"/)
  refuses(extra({ ...tg2, adminKey: 'short' }), /"adminKey"/)
  refuses(extra({ ...tg2, databaseUrl: '' }), /"databaseUrl"/)
  refuses(extra({ ...tg2, databaseUrl: 'mysql://x@y/z' }), /"databaseUrl"/)
  refuses(extra({ ...tg2, newSessions: 'true' }), /"newSessions"/)
})

test('refuses: duplicate names, URLs or databases', () => {
  refuses(extra(tg2, { ...tg2, url: 'http://telegram-3.internal:8095', databaseUrl: 'postgresql://p:x@db3/telegram' }), /named "tg2"/)
  refuses(extra({ ...tg2, url: 'http://TELEGRAM.internal:8095/' }), /same URL/)
  refuses(extra({ ...tg2, databaseUrl: 'postgresql://other:pw@db1.internal/telegram' }), /same database/)
})

const tg3 = { ...tg2, name: 'tg3', url: 'http://telegram-3.internal:8095', adminKey: 'c'.repeat(48), databaseUrl: 'postgresql://p:x@db3/telegram' }
const tg4 = { ...tg2, name: 'tg4', url: 'http://telegram-4.internal:8095', adminKey: 'd'.repeat(48), databaseUrl: 'postgresql://p:x@db4/telegram' }

test('several extras may take new sessions; the primary then takes none', () => {
  const bridges = parseTelegramBridges(primary, extra(tg2, { ...tg3, newSessions: true }, { ...tg4, newSessions: true }))
  assert.deepEqual(newSessionBackends(bridges).map(b => b.name), ['tg3', 'tg4'])
  assert.equal(bridges[0].newSessions, false)
  assert.deepEqual(bridges.map(b => b.weight), [1, 1, 1, 1])
})

test('weight: a positive number, only beside newSessions', () => {
  const bridges = parseTelegramBridges(primary, extra({ ...tg3, newSessions: true, weight: 2.5 }))
  assert.equal(bridges[1].weight, 2.5)
  refuses(extra({ ...tg3, newSessions: true, weight: 0 }), /bridge "tg3": "weight" must be a number above 0/)
  refuses(extra({ ...tg3, newSessions: true, weight: -1 }), /"weight" must be/)
  refuses(extra({ ...tg3, newSessions: true, weight: '2' }), /"weight" must be/)
  refuses(extra({ ...tg3, newSessions: true, weight: 101 }), /at most 100/)
  // On a bridge not taking new connections it would do nothing: a typo, refused.
  refuses(extra({ ...tg3, weight: 2 }), /"weight" only applies with "newSessions": true/)
  refuses(extra({ ...tg3, newSessions: false, weight: 2 }), /"weight" only applies/)
})

test('rank: fewest connections first, ties in list order, never one not taking new', () => {
  const bridges = parseTelegramBridges(primary, extra(tg2, { ...tg3, newSessions: true }, { ...tg4, newSessions: true }))
  const rank = counts => rankNewSessionBackends(bridges, new Map(Object.entries(counts))).map(b => b.name)
  assert.deepEqual(rank({}), ['tg3', 'tg4'])
  assert.deepEqual(rank({ tg3: 5, tg4: 5 }), ['tg3', 'tg4'])
  assert.deepEqual(rank({ tg3: 120, tg4: 3 }), ['tg4', 'tg3'])
  // The emptiest bridge of all is not taking new connections, so it is never offered.
  assert.deepEqual(rank({ default: 0, tg2: 0, tg3: 9, tg4: 7 }), ['tg4', 'tg3'])
})

test('rank: weight divides the count', () => {
  const bridges = parseTelegramBridges(primary, extra({ ...tg3, newSessions: true }, { ...tg4, newSessions: true, weight: 2 }))
  const rank = counts => rankNewSessionBackends(bridges, new Map(Object.entries(counts))).map(b => b.name)
  // tg4 holds twice the connections of tg3 at the same load: a tie, so list order.
  assert.deepEqual(rank({ tg3: 10, tg4: 20 }), ['tg3', 'tg4'])
  assert.deepEqual(rank({ tg3: 10, tg4: 19 }), ['tg4', 'tg3'])
  assert.equal(describeBackendLoad(rankNewSessionBackends(bridges, new Map([['tg3', 10], ['tg4', 19]])), new Map([['tg3', 10], ['tg4', 19]])),
    'tg4=19 (weight 2), tg3=10')
})

test('one bridge taking new sessions: always that one, whatever the counts', () => {
  const bridges = parseTelegramBridges(primary, extra(tg2, { ...tg3, newSessions: true }))
  assert.deepEqual(rankNewSessionBackends(bridges, new Map([['tg3', 1000]])).map(b => b.name), ['tg3'])
  assert.deepEqual(rankNewSessionBackends(parseTelegramBridges(primary, ''), new Map()).map(b => b.name), ['default'])
})

test('counts: grouped base_url rows land on the right bridge by origin', () => {
  const bridges = parseTelegramBridges(primary, extra(tg2, { ...tg3, newSessions: true }))
  const counts = countConnectionsByBackend(bridges, [
    { base_url: 'http://telegram-3.internal:8095', connections: 4 },
    // Stored with a cosmetic difference: still tg3.
    { base_url: 'http://TELEGRAM-3.internal:8095/', connections: 1 },
    // Rows from before base_url was stored are the primary's.
    { base_url: undefined, connections: 2 },
    { base_url: primary.url, connections: 3 },
    // A URL that is none of ours is not counted for anyone.
    { base_url: 'http://bridge.example.com', connections: 50 },
  ])
  assert.deepEqual(Object.fromEntries(counts), { tg3: 5, default: 5 })
})

test('the boot line names hosts, never keys or database URLs', () => {
  const line = describeDeploymentBackends(parseTelegramBridges(primary, extra({ ...tg2, newSessions: true })))
  assert.equal(line, 'default=telegram.internal:8095, tg2=telegram-2.internal:8095 [new connections]')
  for (const secret of [ADMIN, primary.adminKey, 'secret1', 'secret2', 'postgres']) assert.ok(!line.includes(secret))
  const weighted = describeDeploymentBackends(parseTelegramBridges(primary, extra(tg2, { ...tg3, newSessions: true }, { ...tg4, newSessions: true, weight: 2 })))
  assert.equal(weighted, 'default=telegram.internal:8095, tg2=telegram-2.internal:8095, tg3=telegram-3.internal:8095 [new connections], tg4=telegram-4.internal:8095 [new connections, weight 2]')
})

test('a row is placed by its admin key, then its base_url, by origin', () => {
  const bridges = parseTelegramBridges(primary, '')
  // Its own admin key: bring-your-own whatever the URL says.
  assert.deepEqual(placeOnDeployment(bridges, { admin_key: 'k', base_url: primary.url }), { ours: false, backend: undefined })
  // No base_url: the primary, as it always was.
  assert.equal(placeOnDeployment(bridges, {}).backend?.name, 'default')
  assert.equal(placeOnDeployment(bridges, { base_url: `${primary.url}/` }).ours, true)
  assert.deepEqual(placeOnDeployment(bridges, { base_url: 'http://bridge.example.com' }), { ours: false, backend: undefined })
  // Nothing configured: a row without its own key still counts as ours.
  assert.deepEqual(placeOnDeployment([], { base_url: 'http://bridge.example.com' }), { ours: true, backend: undefined })
  assert.equal(placeOnDeployment([], { admin_key: 'k' }).ours, false)
})
