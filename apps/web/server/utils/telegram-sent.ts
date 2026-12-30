/**
 * A send as the Telegram bridge answers it. Pure and import-free so the test
 * loads it directly (apps/web/test/telegram-sent.test.mjs).
 */
export type BridgeSent = {
  chatId: string
  /** Null when Telegram took the message but the bridge couldn't learn its id. */
  messageId: number | null
  date: string
  /** On a reply: the message it answers, once Telegram confirmed it as one. */
  replyTo?: number
  /** The group `replyTo` is in, on a private reply to a group message. */
  replyToChat?: string
  /** What Telegram did not confirm (the id, or the reply). It was sent all the same. */
  note?: string
}

/** Name a missing message id, so a model doesn't read it as a failure and send again. */
export function withSentNote(sent: BridgeSent): BridgeSent {
  if (typeof sent.messageId === 'number') return sent
  return {
    ...sent,
    messageId: null,
    note: 'Sent, but Telegram did not confirm the message id. Do not send it again.',
  }
}

/** `withSentNote` for a reply: also names a reply Telegram did not confirm as one. */
export function withReplyNote(sent: BridgeSent): BridgeSent {
  const noted = withSentNote(sent)
  if (noted.note || noted.replyTo) return noted
  return {
    ...noted,
    note: 'The message was sent, but Telegram did not confirm it as a reply, so it may show as an ordinary message. Do not resend it.',
  }
}
