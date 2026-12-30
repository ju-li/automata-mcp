// Checks for how long an account's cached counts are served
// (server/utils/count-age.ts): briefly while the history import after linking
// may still be running, so an early zero is not read as final (#281).
//
//   pnpm test:count-age
//
// Node loads the .ts module directly (type stripping, Node >= 22.18); it imports
// nothing, for this reason.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  COUNTS_TTL_MS, IMPORT_WINDOW_MS, IMPORTING_COUNTS_TTL_MS, LARGE_ACCOUNT_MESSAGES, LARGE_COUNTS_TTL_MS, countsTtlMs,
} from '../server/utils/count-age.ts'

const PAIRED = '2026-11-17T21:13:57.000Z'
const taken = (msAfterPairing, messages) => ({ at: Date.parse(PAIRED) + msAfterPairing, stats: { messages } })

test('a zero taken as the account is linked is not served a minute and a half later', () => {
  const ttl = countsTtlMs(taken(0, 0), PAIRED)
  assert.ok(ttl < 88_000, `kept for ${ttl} ms`)
  assert.equal(ttl, IMPORTING_COUNTS_TTL_MS)
})

test('a partial count taken during the import is kept briefly too', () => {
  assert.equal(countsTtlMs(taken(90_000, 1200), PAIRED), IMPORTING_COUNTS_TTL_MS)
  assert.equal(countsTtlMs(taken(IMPORT_WINDOW_MS - 1, 1200), PAIRED), IMPORTING_COUNTS_TTL_MS)
})

test('once the import window has passed, the usual five minutes', () => {
  assert.equal(countsTtlMs(taken(IMPORT_WINDOW_MS, 3604), PAIRED), COUNTS_TTL_MS)
})

test('no messages is never kept long, however long ago the account was linked', () => {
  assert.equal(countsTtlMs(taken(30 * 24 * 60 * 60_000, 0), PAIRED), IMPORTING_COUNTS_TTL_MS)
})

test('a pairing time not stored yet, or unreadable, counts as just linked', () => {
  assert.equal(countsTtlMs(taken(0, 12), undefined), IMPORTING_COUNTS_TTL_MS)
  assert.equal(countsTtlMs(taken(0, 12), ''), IMPORTING_COUNTS_TTL_MS)
  assert.equal(countsTtlMs(taken(0, 12), 'nonsense'), IMPORTING_COUNTS_TTL_MS)
})

test('a large account keeps its hour, so an import never puts its count on the request path', () => {
  assert.equal(countsTtlMs(taken(0, LARGE_ACCOUNT_MESSAGES), PAIRED), LARGE_COUNTS_TTL_MS)
})
