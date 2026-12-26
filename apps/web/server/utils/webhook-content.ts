import type { AppInstance, AppWebhookDelivery } from './app-db'
import type { TelegramChatType } from './telegram-db'
import type { WebhookConnection, WebhookMessage } from './webhook-rules'
import { assertNever, type InstanceKind } from '#shared/connection'

type ChatType = NonNullable<WebhookMessage['chat']>['type']

/** A kind's name outside this app. A receiver matches on it, so never change one. */
const PUBLIC_KIND: Record<InstanceKind, string> = {
  whatsapp: 'whatsapp',
  telegram: 'telegram',
  imap: 'email',
  postgres: 'postgres',
}

/** How a payload names the connection. Read when sending, so a renamed connection shows its new name. */
export function webhookConnection(instance: AppInstance): WebhookConnection {
  const name = instance.label?.trim()
  return { id: instance.id, type: PUBLIC_KIND[instanceKind(instance)], ...(name && { name }) }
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
    case 'telegram':
      return await readTelegramContent(instance, deliveries)
    case 'imap':
      return await readMailContent(instance, deliveries)
    // Has no messages.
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
    // Deleted since it was queued: nothing to send.
    if (message?.deleted) continue
    // The id must belong to the chat it was queued for. Edits, reactions
    // and what this account sent itself are not events (#272).
    if (!message?.id || message.chatJid !== delivery.source) continue
    const payload = records.get(message.id)?.message as { reactionMessage?: unknown } | null | undefined
    if (message.fromMe || message.editOf || message.unreadable === 'encrypted-edit' || payload?.reactionMessage) continue
    // `text` describes a file ("[image]"); a receiver gets what the sender wrote.
    const text = whatsappMediaOf(payload).node ? message.caption : message.text
    const attachments = message.mediaType
      ? [{
          type: message.mediaType,
          name: message.fileName,
          mimeType: message.mimetype,
          size: message.fileSize,
          durationSeconds: message.durationSeconds,
          width: message.width,
          height: message.height,
        }]
      : []
    content.set(delivery.id, {
      plainText: plainTextOf(payload) !== undefined,
      chat: {
        id: message.chatJid,
        // An unnamed chat is labelled with an id's digits, which a receiver
        // would take for a phone number. The id says it better.
        ...(!/^[\d-]+$/.test(message.chatName) && { name: message.chatName }),
        type: chatTypeOf(message.chatJid),
      },
      message: {
        id: message.id,
        timestamp: message.timestamp,
        ...((message.authorId || message.author) && { sender: { id: message.authorId, name: message.author } }),
        ...(text && { text }),
        ...(!text && !attachments.length && { unreadable: message.unreadable ?? 'unsupported' }),
        attachments,
      },
    })
  }
  return content
}

function chatTypeOf(jid: string): ChatType {
  if (jid.endsWith('@g.us')) return 'group'
  return jid.endsWith('@newsletter') ? 'channel' : 'direct'
}

async function readTelegramContent(
  instance: AppInstance,
  deliveries: AppWebhookDelivery[],
): Promise<Map<string, WebhookMessage>> {
  const messages = await readTelegramMessagesById(
    instance,
    deliveries.map(delivery => ({ chatId: delivery.source, messageId: delivery.message_id })),
  )
  const content = new Map<string, WebhookMessage>()
  for (const delivery of deliveries) {
    const message = messages.get(telegramMessageKey(delivery.source, delivery.message_id))
    // Deleted since it was queued: nothing to send.
    if (!message || message.fromMe || message.service) continue
    const type = telegramChatTypeOf(message.chatType)
    const name = message.chatTitle ?? (message.chatUsername && `@${message.chatUsername}`)
    const senderId = type === 'direct' ? undefined : message.senderId
    // Only a file that can be downloaded has a `mediaType`: a poll, a location
    // or a self-destructing photo has none.
    const attachments = message.mediaType
      ? [{
          type: message.mediaType === 'photo' ? 'image' : message.mediaType,
          name: message.fileName,
          mimeType: message.mimetype,
          size: message.fileSize,
          durationSeconds: message.durationSeconds,
          width: message.width,
          height: message.height,
        }]
      : []
    content.set(delivery.id, {
      // A link's preview counts as media in Telegram, not to anyone reading it.
      plainText: Boolean(message.text) && (!message.media || message.media === 'webPage'),
      chat: { id: message.chatId, ...(name && { name }), type },
      message: {
        id: String(message.id),
        timestamp: message.timestamp,
        ...((senderId || message.author) && { sender: { id: senderId, name: message.author } }),
        ...(message.text && { text: message.text }),
        ...(!message.text && !attachments.length && { unreadable: 'unsupported' }),
        attachments,
      },
    })
  }
  return content
}

function telegramChatTypeOf(type: TelegramChatType): ChatType {
  switch (type) {
    case 'private':
    case 'bot':
      return 'direct'
    case 'group':
    case 'supergroup':
      return 'group'
    case 'channel':
      return 'channel'
    default:
      return assertNever(type)
  }
}

/**
 * An email's headers, never its body: bodies are private, often large, and
 * only on the mail server. `message.id` is what `read-email` takes.
 */
async function readMailContent(
  instance: AppInstance,
  deliveries: AppWebhookDelivery[],
): Promise<Map<string, WebhookMessage>> {
  const emails = await readInboundMail(instance, deliveries.map(delivery => ({
    folderPath: delivery.source,
    messageId: delivery.message_id,
    receivedAt: delivery.occurred_at,
  })))
  const content = new Map<string, WebhookMessage>()
  for (const delivery of deliveries) {
    const email = emails.get(delivery.message_id)
    // Deleted, or moved where nothing is synced, since it was queued.
    if (!email) continue
    const [from] = email.from
    content.set(delivery.id, {
      // "Text only" is about chats.
      plainText: true,
      message: {
        id: encodeEmailId(email),
        timestamp: email.receivedAt,
        ...(from && { sender: { id: from.address, name: from.name } }),
        // A picture shown inside the text is mostly a signature's logo.
        attachments: email.attachments.filter(file => !(file.inline && file.mimeType.startsWith('image/'))).map(file => ({
          type: attachmentTypeOf(file.mimeType),
          name: file.filename,
          mimeType: file.mimeType,
          size: file.size,
        })),
      },
      email: { folder: email.folderPath, subject: email.subject, to: email.to, cc: email.cc },
    })
  }
  return content
}

function attachmentTypeOf(mimeType: string): string {
  const [family = ''] = mimeType.toLowerCase().split('/')
  return ['image', 'video', 'audio'].includes(family) ? family : 'document'
}
