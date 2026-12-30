import { z } from 'zod'
// Explicit, not auto-imported: read at module top level (the TDZ rule).
import { whatsappRecipientSchema, whatsappReplyPrivatelySchema, whatsappReplySchema } from '~~/server/utils/chat-jid'

/** WhatsApp's poll question limit, which the token's disclaimer counts against. */
const MAX_QUESTION = 255

/**
 * Write tool: one poll. Same recipient rules and checks as `send-text-message`
 * (`resolveWhatsappSend`). The token's disclaimer is appended to
 * the question, the poll's only free text, and counts against its limit. Based
 * on #380 by Kush Patel.
 */
export default defineKindTool({
  name: 'send-whatsapp-poll',
  kind: 'whatsapp',
  category: 'send',
  summary: 'Sends a poll, or one quoting an earlier message.',
  sends: true,
  title: 'Send WhatsApp poll',
  description:
    'Send a poll from the connected WhatsApp account. Recipient rules are those of send-text-message: pass a '
    + 'chat\'s `jid` exactly as returned, and never strip an `@lid` suffix. Votes are end-to-end encrypted and '
    + 'cannot be read back here. The account must be in the `open` state. A poll cannot be unsent once delivered. '
    + 'The account owner may have set a disclaimer line that is appended to the question automatically and counts '
    + 'toward its 255 characters; when one was, the response names it in `disclaimerAppended`. To answer one '
    + 'particular message with the poll, pass its `id` as `replyToMessageId`; the response then carries `replyTo`. '
    + 'With `replyPrivately: true` it goes to the author of a group message in private, as in send-text-message.',
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  inputSchema: {
    number: whatsappRecipientSchema,
    question: z.string().min(1).max(MAX_QUESTION).describe('The question, at most 255 characters including any disclaimer'),
    options: z.array(z.string().min(1).max(100)).min(2).max(10).describe('2 to 10 distinct answers'),
    selectableCount: z.number().int().min(0).max(10).default(1).describe('How many answers a voter may pick; 0 means any number'),
    replyToMessageId: whatsappReplySchema,
    replyPrivately: whatsappReplyPrivatelySchema,
  },
  handler: async ({ number, question, options, selectableCount, replyToMessageId, replyPrivately }) => {
    const { sendDisclaimer } = useMcpAuth()
    const name = pollQuestionWithDisclaimer(question, sendDisclaimer, MAX_QUESTION)
    const { to, quoted } = await resolveWhatsappSend(number, { replyToMessageId, replyPrivately })
    const result = await postEvolutionSend('/message/sendPoll', to, {
      number: to,
      name,
      values: options,
      selectableCount,
      ...(quoted && { quoted }),
    })
    return { ...sendResult(result, sendDisclaimer), ...(quoted && quoteOutcome(result, quoted, to)) }
  },
})
