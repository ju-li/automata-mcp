// Checks for a Telegram send whose message id is unknown: the bridge answers
// it as sent (apps/telegram-bridge/src/sent.ts), and the app says so to the
// model (server/utils/telegram-sent.ts).
//
//   pnpm test:telegram-sent
//
// Node loads the .ts modules directly (type stripping, Node >= 22.18); they
// import nothing, for this reason.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sentAnswer } from '../../telegram-bridge/src/sent.ts'
import { withSentNote } from '../server/utils/telegram-sent.ts'

test('a send with its message answers id and date, and gets no note', () => {
  const sent = sentAnswer('42', { id: 7, date: 1_766_000_000 })
  assert.deepEqual(sent, { chatId: '42', messageId: 7, date: '2025-12-17T19:33:20.000Z' })
  assert.deepEqual(withSentNote(sent), sent)
})

test('a send Telegram gave no message for is sent, id unknown', () => {
  const sent = sentAnswer('42', undefined)
  assert.equal(sent.chatId, '42')
  assert.equal(sent.messageId, null)
  assert.ok(!Number.isNaN(Date.parse(sent.date)))
})

test('an unknown id reaches the model as sent, not to be repeated', () => {
  for (const messageId of [null, undefined]) {
    const sent = withSentNote({ chatId: '42', messageId, date: '2025-12-17T19:33:20.000Z' })
    assert.equal(sent.messageId, null)
    assert.match(sent.note, /^Sent, .*Do not send it again/)
  }
})
