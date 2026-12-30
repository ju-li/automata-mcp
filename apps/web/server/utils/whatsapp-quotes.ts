/**
 * Quoted replies ("swipe to reply") on WhatsApp, read and sent. Imports
 * nothing, so `pnpm test:quotes` loads it into plain Node.
 */

/** A stored message as Evolution's `quoted` send option takes it. */
export interface QuotedMessage {
  key: { id: string, remoteJid: string, fromMe: boolean, participant?: string }
  message: unknown
}

/**
 * The `id` of the message this one replies to, from its `contextInfo`, or
 * undefined.
 *
 * `contextInfo.remoteJid` is there only when the quoted message is in another
 * chat: a status someone answered, or a group message answered in private.
 * That id is in no page of this chat, so it is left out rather than handed over
 * as one the caller could look for here.
 */
export function replyTargetOf(contextInfo: unknown, chatJids: readonly string[]): string | undefined {
  if (!contextInfo || typeof contextInfo !== 'object') return undefined
  const { stanzaId, remoteJid } = contextInfo as Record<string, unknown>
  if (typeof stanzaId !== 'string' || !stanzaId) return undefined
  if (typeof remoteJid === 'string' && remoteJid && !chatJids.includes(remoteJid)) return undefined
  return stanzaId
}

/**
 * The group message this one answers from another chat (WhatsApp's "Reply
 * privately"), or undefined. A status someone answered is not one: no tool here
 * reads statuses.
 */
export function privateReplyTargetOf(contextInfo: unknown): { id: string, groupJid: string } | undefined {
  if (!contextInfo || typeof contextInfo !== 'object') return undefined
  const { stanzaId, remoteJid } = contextInfo as Record<string, unknown>
  if (typeof stanzaId !== 'string' || !stanzaId) return undefined
  if (typeof remoteJid !== 'string' || !remoteJid.endsWith('@g.us')) return undefined
  return { id: stanzaId, groupJid: remoteJid }
}

/**
 * The stored message to quote in `chatJid`, whole, or why it can't be.
 *
 * **The message goes along, never its key alone.** Given a key, Evolution loads
 * the row and quotes it as stored, which is wrong for two kinds of row:
 * - a person's messages can be stored under their phone number while the reply
 *   goes to their LID (or the reverse). Baileys then marks the quote as coming
 *   from another chat, and phones drop it. So `remoteJid` is the chat replied in;
 * - about half of received group messages (history imports) have no
 *   `participant`, and Baileys falls back to the group's own id as the author.
 *   So the caller passes the sender it recovered (`senderOf`), and a group
 *   message whose sender is unknown is refused.
 * It also can't go missing: Evolution sends without the quote, and says
 * nothing, when its own lookup finds no row.
 */
export function quotedMessageOf(
  chatJid: string,
  stored: { id: string, fromMe: boolean, sender?: string, message: unknown },
): { quoted: QuotedMessage } | { refused: string } {
  const inGroup = chatJid.endsWith('@g.us')
  if (inGroup && !stored.fromMe && !stored.sender) {
    return { refused: 'WhatsApp did not record who sent that message, so it cannot be quoted. Nothing was sent: send without `replyToMessageId` instead.' }
  }
  return {
    quoted: {
      key: {
        id: stored.id,
        remoteJid: chatJid,
        fromMe: stored.fromMe,
        ...(inGroup && !stored.fromMe && { participant: stored.sender }),
      },
      message: stored.message,
    },
  }
}
