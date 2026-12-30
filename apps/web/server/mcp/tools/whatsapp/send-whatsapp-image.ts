import { z } from 'zod'
// Explicit, not auto-imported: read at module top level (the TDZ rule).
import { whatsappRecipientSchema, whatsappReplyPrivatelySchema, whatsappReplySchema } from '~~/server/utils/chat-jid'

/**
 * Deprecated alias of `send-whatsapp-media` (#314), kept because tokens store
 * tool names: renaming it would silently take image sends away from every
 * token that names it. Same arguments as before, plus `uploadId` and
 * the reply inputs; one photo, through the same helper as the media tool (send-media.ts).
 *
 * Same recipient rules as `send-text-message` (LID guard, then scope), then
 * the quote, before the download. Evolution receives base64 we fetched and checked, never a URL.
 */
export default defineKindTool({
  name: 'send-whatsapp-image',
  kind: 'whatsapp',
  category: 'send',
  summary: 'Sends one photo. Replaced by Send WhatsApp photos or files.',
  sends: true,
  deprecated: true,
  title: 'Send WhatsApp image (deprecated)',
  expensive: true,
  description:
    'Deprecated: use send-whatsapp-media, which also sends documents and several files. '
    + 'Send one image (JPEG or PNG, at most 5 MB) from the connected WhatsApp account, with an '
    + 'optional caption. Pass the image as `imageUrl` (a public link this server downloads), '
    + '`imageBase64`, or `uploadId` from create-upload-link — exactly one. Recipient rules are those of send-text-message: to reply in an '
    + 'existing conversation, pass its `jid` from list-chats or read-messages as `number`, exactly '
    + 'as returned; never strip an `@lid` suffix or send to its digits alone. The account must be '
    + 'in the `open` state — check with get-connection-status first. Messages cannot be unsent once '
    + 'delivered. The account owner may have set a disclaimer line that is appended to every caption '
    + 'automatically; when one was, the response names it in `disclaimerAppended`. To answer one '
    + 'particular message, pass its `id` as `replyToMessageId`; the response then carries `replyTo`. '
    + 'With `replyPrivately: true` it goes to the author of a group message in private, as in send-text-message.',
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  inputSchema: {
    number: whatsappRecipientSchema,
    ...sendImageInputSchema,
    caption: z.string().max(4096).optional().describe('Text shown under the image'),
    replyToMessageId: whatsappReplySchema,
    replyPrivately: whatsappReplyPrivatelySchema,
  },
  handler: async ({ number, imageUrl, imageBase64, uploadId, caption, replyToMessageId, replyPrivately }) => {
    const { sendDisclaimer } = useMcpAuth()

    // Recipient checks before the download: a refused recipient costs no fetch.
    const { to, quoted } = await resolveWhatsappSend(number, { replyToMessageId, replyPrivately })

    const image = await loadSendImage({ imageUrl, imageBase64, uploadId })
    const result = await sendWhatsappFile(to, image, captionWithDisclaimer(caption, sendDisclaimer), [], quoted)
    return { ...sendResult(result, sendDisclaimer), ...(quoted && quoteOutcome(result, quoted, to)) }
  },
})
