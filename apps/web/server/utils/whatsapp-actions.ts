/**
 * One Evolution send from a WhatsApp write tool, with the checks every send
 * runs (`assertSendRecipient`: LID guard, then scope), then the send
 * (`postEvolutionSend`).
 */
export async function sendWhatsApp(route: string, number: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { instance, scope } = useMcpAuth()
  await assertSendRecipient(instance, scope, number)
  return postEvolutionSend(route, number, body)
}

/**
 * The send itself, for a caller that already ran `assertSendRecipient`
 * (a file send checks the recipient before any download). Answers with
 * Evolution's raw body; tools hand callers `sendResult(...)` instead.
 * Evolution's refusal is relayed with its reason (the raw FetchError drops
 * it), and a 200 is only "queued", so the receipt is read back later (#239).
 */
export async function postEvolutionSend(
  route: string,
  number: string,
  body: Record<string, unknown>,
  timeout = 90_000,
): Promise<Record<string, unknown>> {
  const { instance } = useMcpAuth()
  let result: Record<string, unknown>
  try {
    result = await useEvolutionClient()<Record<string, unknown>>(`${route}/${encodeURIComponent(instance.name)}`, {
      method: 'POST',
      body,
      timeout,
    })
  }
  catch (error) {
    relayEvolutionSendError(error, number, instance.id)
  }
  watchSendAck(instance, result)
  return result
}

/** Text through Evolution. The caller has run `assertSendRecipient`. */
export async function sendWhatsappText(
  number: string,
  text: string,
  mentioned: readonly string[] = [],
  quoted?: QuotedMessage,
): Promise<Record<string, unknown>> {
  return postEvolutionSend('/message/sendText', number, {
    number,
    text,
    ...(mentioned.length && { mentioned }),
    ...(quoted && { quoted }),
  }, 30_000)
}

/** What Evolution's `mediaMessageSchema` accepts as `mediatype`. */
export type EvolutionMediatype = 'image' | 'video' | 'audio' | 'document'

/**
 * Media through Evolution. Bytes as base64, never a URL Evolution would
 * download from inside our network (send-file.ts). The caller has run
 * `assertSendRecipient`.
 */
export async function postWhatsappMedia(number: string, media: {
  mediatype: EvolutionMediatype
  mimetype: string
  bytes: Buffer
  fileName?: string
  caption?: string
  mentioned?: readonly string[]
  quoted?: QuotedMessage
}): Promise<Record<string, unknown>> {
  return postEvolutionSend('/message/sendMedia', number, {
    number,
    mediatype: media.mediatype,
    mimetype: media.mimetype,
    media: media.bytes.toString('base64'),
    ...(media.fileName && { fileName: media.fileName }),
    ...(media.caption && { caption: media.caption }),
    ...(media.mentioned?.length && { mentioned: media.mentioned }),
    ...(media.quoted && { quoted: media.quoted }),
    // Evolution uploads the file to WhatsApp before it answers.
  }, 120_000)
}

/** A stored message's key as Evolution's write routes take it. */
export type StoredMessageKey = { id: string, remoteJid: string, fromMe: boolean, participant?: string }

/** How many missing ids a refusal names before it says "and N more". */
const MISSING_IDS_NAMED = 10

/**
 * The stored keys of messages the token may act on, in one database read:
 * found only inside the requested chat (and the same person's other id, when
 * the token reaches it), as `download-whatsapp-media` does, so an id from
 * another chat matches nothing. Duplicate ids count once. All or nothing: if
 * any id is not in the requested chat, the call is refused naming the ids, so
 * the caller can retry without them and nothing is acted on until every id
 * resolved. `tag` names the caller in the log.
 */
export async function storedMessageKeys(jid: string, messageIds: readonly string[], tag: string): Promise<StoredMessageKey[]> {
  const { instance, scope } = useMcpAuth()
  const chat = expandChat(scope, await lidLinks(instance), jid)
  const ids = [...new Set(messageIds)]
  const found = await findMessageKeysInChats(instance, chat.jids, ids, tag)

  const missing = ids.filter(id => !found.get(id)?.remoteJid)
  if (missing.length) throw messagesNotFound(missing)
  return ids.map(id => writeKey(id, found.get(id)!))
}

/**
 * The key a reaction to `messageId` goes to, found under the same rules as
 * `storedMessageKeys`: the message's own, or for the HD copy of a photo the
 * first copy's, the one WhatsApp shows (`hdPhotoOriginalOf`).
 *
 * Only the first copy's `id` comes from the payload. Chat, direction and
 * participant come from the HD copy's stored key, since both are one sender's
 * messages in one chat: `parentMessageKey` is written from the sender's side
 * (`fromMe: true` on a photo we received), and a reaction keyed with that never
 * appears either. It also keeps a sender from pointing us at another chat.
 */
export async function reactionTargetKey(jid: string, messageId: string): Promise<StoredMessageKey> {
  const { instance, scope } = useMcpAuth()
  const chat = expandChat(scope, await lidLinks(instance), jid)
  const row = await findMessageInChats(instance, chat.jids, messageId, '[reaction]')
  if (!row?.key?.remoteJid) throw messagesNotFound([messageId])
  return writeKey(hdPhotoOriginalOf(row.message) ?? messageId, row.key)
}

/**
 * The message a reply in `jid` quotes, found under the same rules as
 * `storedMessageKeys`: inside that chat only, since a quote repeats the
 * message's content to whoever reads the reply. The caller has run
 * `assertSendRecipient`.
 *
 * The HD copy of a photo is quoted as its first copy, the one WhatsApp shows,
 * unless only the HD one is stored.
 */
export async function quotedMessageIn(jid: string, messageId: string): Promise<QuotedMessage> {
  return quoteOf(jid, messageId, await quotableRow(jid, messageId))
}

/** The row `quotedMessageIn` quotes, or its refusal. */
async function quotableRow(jid: string, messageId: string) {
  // A phone number finds no stored chat (`chat-jid.ts`), and the 404 would blame the id.
  if (!CHAT_JID_PATTERN.test(jid)) {
    throw createError({
      statusCode: 400,
      message: 'To quote a message, pass the chat\'s full `jid` as `number`, exactly as read-messages, search-messages or list-chats returned it, not a bare phone number. Nothing was sent.',
    })
  }
  const { instance, scope } = useMcpAuth()
  const chat = expandChat(scope, await lidLinks(instance), jid)
  const find = (id: string) => findMessageInChats(instance, chat.jids, id, '[quote]')

  const named = await find(messageId)
  if (!named?.key) throw messagesNotFound([messageId])
  const original = hdPhotoOriginalOf(named.message)
  const first = original ? await find(original) : undefined
  const row = first?.key && !first.deleted ? first : named

  if (named.deleted) {
    throw createError({ statusCode: 422, message: 'That message was deleted for everyone, so it cannot be quoted. Nothing was sent.' })
  }
  const refusal = quoteRefusalOf(row.message, row.messageType ?? undefined)
  if (refusal) throw createError({ statusCode: 422, message: refusal })
  return row
}

function quoteOf(jid: string, messageId: string, row: Awaited<ReturnType<typeof quotableRow>>): QuotedMessage {
  const result = quotedMessageOf(jid, {
    id: row.key!.id ?? messageId,
    fromMe: Boolean(row.key!.fromMe),
    sender: senderOf(row).identity,
    message: row.message,
  })
  if ('refused' in result) throw createError({ statusCode: 422, message: result.refused })
  return result.quoted
}

/**
 * Where a send goes and what it quotes, with every recipient check run
 * (`assertSendRecipient`) before anything is downloaded or sent.
 *
 * With `replyPrivately`, `number` is the group and the answer goes to the
 * message's author, found here and never named by the caller: a group's message
 * can't be quoted to anyone but the person who wrote it. The quote keeps the
 * group as its chat, which is what makes Baileys write the
 * `contextInfo.remoteJid` a phone's own "Reply privately" carries.
 */
export async function resolveWhatsappSend(
  number: string,
  { replyToMessageId, replyPrivately }: { replyToMessageId?: string, replyPrivately?: boolean },
): Promise<{ to: string, quoted?: QuotedMessage }> {
  const { instance, scope } = useMcpAuth()
  if (!replyPrivately) {
    await assertSendRecipient(instance, scope, number)
    return { to: number, quoted: replyToMessageId ? await quotedMessageIn(number, replyToMessageId) : undefined }
  }

  if (!replyToMessageId) {
    throw createError({ statusCode: 400, message: '`replyPrivately` needs `replyToMessageId`, the group message to answer. Nothing was sent.' })
  }
  if (!GROUP_JID.test(number)) {
    throw createError({
      statusCode: 400,
      message: '`replyPrivately` answers a group message: pass the group\'s full jid (ending in @g.us) as `number`. Nothing was sent.',
    })
  }
  const row = await quotableRow(number, replyToMessageId)
  if (row.key?.fromMe) {
    throw createError({ statusCode: 422, message: 'This account wrote that message itself, so there is nobody to answer in private. Nothing was sent.' })
  }
  // Only the sender WhatsApp recorded. `senderOf` also recovers one from the
  // push name, good enough to credit a quote but not to pick a recipient: a
  // push name is whatever its owner typed.
  const author = (row.key?.participant || row.key?.participantAlt)?.replace(/:\d+@/, '@')
  if (!author || !/@(?:lid|s\.whatsapp\.net)$/.test(author)) {
    throw createError({ statusCode: 422, message: 'WhatsApp did not record who sent that message, so its author cannot be answered in private. Nothing was sent.' })
  }
  // One person, up to two ids: the LID first, as everywhere, else the one in scope.
  const links = await lidLinks(instance)
  const to = [canonicalJid(links, author), author, linkedJidOf(links, author)].find(jid => jid && isChatAllowed(scope, jid))
  if (!to) throw privateReplyOutOfScope()
  await assertSendRecipient(instance, scope, to)
  return { to, quoted: quoteOf(number, replyToMessageId, row) }
}

/**
 * What a send to `to` answers about the quote it asked for, read from the
 * message Evolution says it sent rather than assumed.
 */
export function quoteOutcome(
  sent: Record<string, unknown>,
  quoted: QuotedMessage,
  to: string,
): { replyTo: string, replyToChat?: string } | { note: string } {
  const source = quoted.key.remoteJid
  if (source !== to) {
    const answered = privateReplyTargetOf(sent.contextInfo)
    if (answered?.groupJid === source) return { replyTo: answered.id, replyToChat: source }
  }
  const replyTo = source === to ? replyTargetOf(sent.contextInfo, [source]) : undefined
  return replyTo
    ? { replyTo }
    : { note: 'The message was sent, but the WhatsApp server did not confirm the quote, so it may show as an ordinary message. Do not resend it.' }
}

function writeKey(id: string, { remoteJid, fromMe, participant }: MessageKey): StoredMessageKey {
  return { id, remoteJid: remoteJid!, fromMe: Boolean(fromMe), ...(participant && { participant }) }
}

function messagesNotFound(missing: readonly string[]) {
  const named = missing.slice(0, MISSING_IDS_NAMED).join(', ')
  const more = missing.length > MISSING_IDS_NAMED ? ` and ${missing.length - MISSING_IDS_NAMED} more` : ''
  return createError({
    statusCode: 404,
    message: `No message with id ${named}${more} in this chat. Pass message ids exactly as read-messages returned them, with the same jid. Nothing was changed.`,
  })
}
