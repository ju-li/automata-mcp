import { assertNever } from '#shared/connection'
import { z } from 'zod'

/**
 * Create a connection.
 *
 * A discriminated union on `kind`, so each kind validates only its own fields
 * and an unknown kind is a 400 rather than a half-built row. `kind` defaults to
 * `whatsapp`: a client written before Postgres connections existed keeps
 * working unchanged.
 *
 * `server` (a user's own Evolution server or Telegram bridge) is refused on
 * every deployment (`refuseNewOwnServer` in cloud.ts, #308): bring-your-own is
 * deprecated, and version 2 removes it. It stays in the schema so that a client
 * still sending it gets that refusal: `z.object` strips unknown keys, and a
 * dropped `server` would quietly create the connection on the deployment's own
 * backend instead of the one the caller named.
 */
const body = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('whatsapp').default('whatsapp'),
    label: z.string().max(100).optional(),
    // Off by default, for everyone: recent history only unless asked for.
    fullHistory: z.boolean().default(false),
    // Refused below; see the comment above.
    server: z.unknown().optional(),
  }),
  z.object({
    kind: z.literal('postgres'),
    label: z.string().max(100).optional(),
    dsn: z.string().min(1).max(2000),
  }),
  z.object({
    kind: z.literal('telegram'),
    label: z.string().max(100).optional(),
    // Refused below, as WhatsApp's.
    server: z.unknown().optional(),
  }),
  // A mailbox. `starttls` must upgrade or it fails; `none` is plaintext, by
  // the owner's explicit choice.
  z.object({
    kind: z.literal('imap'),
    label: z.string().max(100).optional(),
    host: z.string().trim().min(1).max(253),
    port: z.number().int().min(1).max(65535),
    security: z.enum(['tls', 'starttls', 'none']),
    user: z.string().trim().min(1).max(320),
    password: z.string().min(1).max(1000),
  }),
])

export default defineEventHandler(async (event) => {
  // Any admin, and any member while the organization allows it (admins' switch
  // on the Organization page, on by default). The organization owns whatever is
  // created here — never the person — and the connection limit below is the
  // cost control. The creator is recorded in `created_by`; for a member that is
  // what makes them its manager (`managesInstance`), alongside every admin.
  const actor = await requireMembership(event)
  if (!mayCreateConnections(actor)) {
    throw createError({
      statusCode: 403,
      statusMessage: 'Your organization lets only admins add connections. Ask an admin to add one, or to allow members to.',
    })
  }
  const parsed = await parseBody(event, body)

  // Before the limit check: the refusal is the answer whatever else is wrong.
  if (parsed.kind === 'whatsapp' && parsed.server !== undefined) refuseNewOwnServer('Evolution server', actor.org.id)
  if (parsed.kind === 'telegram' && parsed.server !== undefined) refuseNewOwnServer('Telegram bridge', actor.org.id)

  // The organization's connection limit, before anything is provisioned:
  // WhatsApp and Telegram reserve a live session on a remote server before the
  // row exists, so a refusal after that would leave one running. Not held
  // across the insert — provisioning makes remote calls — so two racing
  // creates can both pass. That is harmless: only the oldest connections'
  // tokens answer over a limit (`mcpLimitRefusal`), and the org then reads as
  // over its limit.
  await assertCanAdd(await appDb(), actor.org.id, 'connection')

  let instance
  switch (parsed.kind) {
    case 'postgres':
      instance = await provisionPostgresInstance(actor, { label: parsed.label, dsn: parsed.dsn })
      break
    case 'whatsapp':
      instance = await provisionWhatsappInstance(actor, { label: parsed.label, fullHistory: parsed.fullHistory })
      break
    case 'telegram':
      instance = await provisionTelegramInstance(actor, { label: parsed.label })
      break
    case 'imap':
      instance = await provisionImapInstance(actor, parsed)
      break
    default:
      return assertNever(parsed, 'connection kind')
  }

  // A member reaches a connection only through an assignment, so the one they
  // just created is assigned to them — without it, they would have made
  // something only admins can see. Admins reach everything and hold no rows.
  // Not in the insert's transaction (provisioning made remote calls); a failure
  // here leaves a connection the admins can still see and assign, so say that
  // rather than pretend nothing was created.
  if (actor.role !== 'admin') {
    try {
      await assignInstance(actor.org.id, instance.id, actor.user.id)
    }
    catch (error) {
      console.error(`[instances] created ${instance.id} but could not assign it to its creator ${actor.user.id}:`, error)
      throw createError({
        statusCode: 503,
        statusMessage: 'The connection was created, but could not be assigned to you. Ask an admin of your organization to assign it.',
      })
    }
  }

  // The kind only: hosts, credentials and labels never go into an event.
  recordHostedEventQuietly({ type: 'connection.created', org: actor.org.id, userId: actor.user.id, payload: { id: instance.id, kind: parsed.kind } })

  return { instance: toPublicInstance(instance) }
})
