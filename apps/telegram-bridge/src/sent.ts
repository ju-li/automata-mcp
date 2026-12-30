export type SentAnswer = {
  chatId: string
  /** Null when Telegram accepted the send but its answer didn't name the message. */
  messageId: number | null
  date: string
  /** The message this one was sent as a reply to. Absent on a reply Telegram did not confirm as one. */
  replyTo?: number
  /** The chat `replyTo` is in, when not this one: a private reply to a group message. */
  replyToChat?: string
}

/**
 * What a send answers. teleproto resolves to `undefined`, without throwing,
 * when it can't find the sent message in Telegram's reply. The message is out
 * by then, so that is a send with an unknown id, never an error: a caller told
 * it failed would send it again.
 */
export function sentAnswer(chatId: string, message: { id: number, date: number } | undefined, replyTo?: number, replyToChat?: string): SentAnswer {
  return {
    chatId,
    messageId: message?.id ?? null,
    date: (message ? new Date(message.date * 1000) : new Date()).toISOString(),
    ...(replyTo && { replyTo }),
    ...(replyTo && replyToChat && { replyToChat }),
  }
}
