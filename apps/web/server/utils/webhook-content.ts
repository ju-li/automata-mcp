import type { AppInstance, AppWebhookDelivery } from './app-db'
import type { WebhookConnection, WebhookMessage } from './webhook-rules'
import { assertNever } from '#shared/connection'

/** How a payload names the connection. Read when sending, so a renamed connection shows its new name. */
export function webhookConnection(instance: AppInstance): WebhookConnection {
  const name = instance.label?.trim()
  return { id: instance.id, type: instanceKind(instance), ...(name && { name }) }
}

/**
 * What queued events say, read when they are about to be sent: the queue holds
 * ids only, so there is no second copy of anybody's messages to protect or
 * erase, and a message deleted meanwhile is not sent.
 *
 * Keyed by delivery id. An event missing from the answer has nothing to send
 * any more. Throws when the messages could not be read, which says nothing
 * about any of them: the caller leaves them queued.
 */
export async function readWebhookContent(
  instance: AppInstance,
  deliveries: AppWebhookDelivery[],
): Promise<Map<string, WebhookMessage>> {
  const kind = instanceKind(instance)
  switch (kind) {
    case 'whatsapp':
      return await readWhatsappContent(instance, deliveries)
    // Nothing queues events for these yet (#272).
    case 'telegram':
    case 'imap':
    case 'postgres':
      return new Map()
    default:
      return assertNever(kind)
  }
}

async function readWhatsappContent(
  instance: AppInstance,
  deliveries: AppWebhookDelivery[],
): Promise<Map<string, WebhookMessage>> {
  const records = await readMessagesById(
    instance,
    [...new Set(deliveries.map(delivery => delivery.source))],
    deliveries.map(delivery => delivery.message_id),
  )
  const { messages } = await shapeAccountMessages(instance, [...records.values()])
  const byId = new Map(messages.map(message => [message.id, message]))

  const content = new Map<string, WebhookMessage>()
  for (const delivery of deliveries) {
    const message = byId.get(delivery.message_id)
    // The id must belong to the chat it was queued for. Edits, reactions
    // and what this account sent itself are not events (#272).
    if (!message?.id || message.chatJid !== delivery.source) continue
    const payload = records.get(message.id)?.message as { reactionMessage?: unknown } | null | undefined
    if (message.fromMe || message.editOf || message.unreadable === 'encrypted-edit' || payload?.reactionMessage) continue
    content.set(delivery.id, {
      plainText: plainTextOf(payload) !== undefined,
      chat: {
        id: message.chatJid,
        // An unnamed chat is labelled with an id's digits, which a receiver
        // would take for a phone number. The id says it better.
        ...(!/^[\d-]+$/.test(message.chatName) && { name: message.chatName }),
        isGroup: message.chatJid.endsWith('@g.us'),
      },
      message: {
        id: message.id,
        timestamp: message.timestamp,
        authorId: message.authorId,
        author: message.author,
        type: message.type,
        text: message.text,
        unreadable: message.unreadable,
        hasMedia: message.hasMedia === true,
        mediaType: message.mediaType,
        mimetype: message.mimetype,
        fileName: message.fileName,
        fileSize: message.fileSize,
      },
    })
  }
  return content
}
