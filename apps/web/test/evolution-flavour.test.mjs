// Checks for telling stock Evolution API from our fork by its root answer
// (server/utils/evolution-flavour.ts).
//
//   pnpm test:evolution-flavour
//
// Node loads the .ts module directly (type stripping, Node >= 22.18); it
// imports nothing from Nuxt, for this reason.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { identifyEvolution } from '../server/utils/evolution-flavour.ts'

const STOCK_MESSAGE = 'Welcome to the Evolution API, it is working!'
const FORK_MESSAGE = 'Welcome to the Automata WhatsApp Server, it is working!'

test('stock Evolution API 2.x reads as stock, with its version', () => {
  assert.deepEqual(identifyEvolution({ status: 200, message: STOCK_MESSAGE, version: '2.3.7' }), { flavour: 'stock', version: '2.3.7' })
  assert.deepEqual(identifyEvolution({ message: STOCK_MESSAGE, version: '2.4.0-rc3' }), { flavour: 'stock', version: '2.4.0-rc3' })
})

test('the fork from 3.6.11 reads as the fork by its message', () => {
  assert.deepEqual(identifyEvolution({ message: FORK_MESSAGE, version: '3.6.11' }), { flavour: 'fork', version: '3.6.11' })
  // The message decides even if a version ever looked like stock's.
  assert.deepEqual(identifyEvolution({ message: FORK_MESSAGE, version: '2.9.0' }), { flavour: 'fork', version: '2.9.0' })
  assert.deepEqual(identifyEvolution({ message: FORK_MESSAGE }), { flavour: 'fork' })
})

test('older fork releases kept stock\'s message and read as the fork by version', () => {
  assert.deepEqual(identifyEvolution({ message: STOCK_MESSAGE, version: '3.0.0' }), { flavour: 'fork', version: '3.0.0' })
  assert.deepEqual(identifyEvolution({ message: STOCK_MESSAGE, version: '3.6.10' }), { flavour: 'fork', version: '3.6.10' })
})

test('anything unreadable is unknown, never stock', () => {
  for (const root of [undefined, null, 'ok', 42, [], {}, { message: STOCK_MESSAGE }, { version: 2 }, { version: 'latest' }, { version: '' }]) {
    assert.deepEqual(identifyEvolution(root), { flavour: 'unknown' }, JSON.stringify(root))
  }
})

test('a version that is not one is neither shown nor trusted', () => {
  assert.deepEqual(identifyEvolution({ message: STOCK_MESSAGE, version: '2.3.7<script>' }), { flavour: 'unknown' })
  assert.deepEqual(identifyEvolution({ message: STOCK_MESSAGE, version: `2.3.7-${'x'.repeat(40)}` }), { flavour: 'unknown' })
  assert.deepEqual(identifyEvolution({ message: FORK_MESSAGE, version: 'v3\n' }), { flavour: 'fork' })
})
