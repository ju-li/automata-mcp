// Why WhatsApp ended a linked session, from Evolution's stored close
// (server/utils/whatsapp-logout.ts).
//
//   pnpm test:whatsapp-logout
//
// Node loads the .ts module directly (type stripping, Node >= 22.18); it
// imports nothing, for this reason.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { logoutReasonOf } from '../server/utils/whatsapp-logout.ts'

// Shapes as production's "Instance"."disconnectionObject" holds them (2026-12-10).
const LOCKED = JSON.stringify({
  error: { data: { reason: '403', location: 'lla' }, isBoom: true, isServer: false, output: { statusCode: 403 }, message: 'Connection Failure' },
  date: '2026-12-09T20:11:02.000Z',
})
const REMOVED = JSON.stringify({
  error: { data: { tag: 'conflict', attrs: { type: 'device_removed' } }, isBoom: true, output: { statusCode: 401 }, message: 'Stream Errored (conflict)' },
})

test('403 reads as locked, with the edge location for the log', () => {
  const read = logoutReasonOf(403, LOCKED, '2026-12-09T20:11:02.000Z')
  assert.equal(read.reason.kind, 'locked')
  assert.equal(read.reason.code, 403)
  assert.equal(read.location, 'lla')
  assert.equal(read.reason.header, undefined)
  assert.match(read.reason.message, /new phone/)
  assert.match(read.reason.advice, /scan a QR code/)
})

test('the jsonb column may hold the object itself, not its text', () => {
  assert.equal(logoutReasonOf(403, JSON.parse(LOCKED)).reason.kind, 'locked')
})

test('WhatsApp\'s own logout text is kept, cleaned and clipped', () => {
  const stored = { error: { data: { reason: '403', logout_message_header: '  Account\u0000 locked\n', logout_message_subtext: 'x'.repeat(400) } } }
  const { reason } = logoutReasonOf(403, stored)
  assert.equal(reason.header, 'Account locked')
  assert.equal(Array.from(reason.detail).length, 300)
  assert.ok(reason.detail.endsWith('…'))
})

test('401 tells a removed device from another logout', () => {
  assert.equal(logoutReasonOf(401, REMOVED).reason.kind, 'device_removed')
  assert.equal(logoutReasonOf(401, { error: { data: { reason: '401' } } }).reason.kind, 'logged_out')
  assert.equal(logoutReasonOf(401, undefined).reason.kind, 'logged_out')
})

test('a logout we asked for needs no explaining', () => {
  // As JSON.stringify leaves a Boom: Error.message is not enumerable, so only output.payload carries it.
  const stored = JSON.stringify({
    error: { isBoom: true, isServer: false, output: { statusCode: 401, payload: { statusCode: 401, error: 'Unauthorized', message: 'Intentional Logout' }, headers: {} } },
  })
  assert.equal(logoutReasonOf(401, stored), undefined)
  assert.equal(logoutReasonOf(401, { error: { message: 'Intentional Logout' } }), undefined)
})

test('WhatsApp\'s own 401 failure is still a logout, though its payload has a message too', () => {
  // Production row, 2026-11-29: a <failure reason="401">, not ours.
  const stored = { error: { data: { reason: '401', location: 'cln' }, isBoom: true, output: { statusCode: 401, payload: { statusCode: 401, error: 'Unauthorized', message: 'Connection Failure' }, headers: {} } } }
  assert.equal(logoutReasonOf(401, stored).reason.kind, 'logged_out')
})

test('402 gives the ban\'s end only from a sane expire and a known close time', () => {
  const at = '2026-12-01T00:00:00.000Z'
  assert.equal(logoutReasonOf(402, { error: { data: { expire: 3600 } } }, at).reason.until, '2026-12-01T01:00:00.000Z')
  assert.equal(logoutReasonOf(402, { error: { data: { expire: '7200' } } }, at).reason.until, '2026-12-01T02:00:00.000Z')
  assert.equal(logoutReasonOf(402, { error: { data: { expire: -1 } } }, at).reason.until, undefined)
  assert.equal(logoutReasonOf(402, { error: { data: { expire: 10 ** 12 } } }, at).reason.until, undefined)
  assert.equal(logoutReasonOf(402, { error: { data: { expire: 3600 } } }).reason.until, undefined)
  assert.equal(logoutReasonOf(402, {}).reason.kind, 'temp_banned')
})

test('406 reads as a possible ban', () => {
  assert.equal(logoutReasonOf(406, {}).reason.kind, 'banned')
})

test('retried closes and junk describe nothing, or nothing beyond the code', () => {
  assert.equal(logoutReasonOf(428, LOCKED), undefined)
  assert.equal(logoutReasonOf(undefined, LOCKED), undefined)
  assert.equal(logoutReasonOf(403, '{not json').reason.kind, 'locked')
  assert.equal(logoutReasonOf(403, 'x'.repeat(20_000)).location, undefined)
  assert.equal(logoutReasonOf(403, { error: { data: { location: 'a b<script>' } } }).location, undefined)
})
