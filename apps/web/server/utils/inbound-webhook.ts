import { createHash, timingSafeEqual } from 'node:crypto'
import type { H3Event } from 'h3'
import type { DiscardedBody } from './body-limit'
import { rememberBounded } from './lookup-cache'

/**
 * What the two inbound webhook routes (Evolution, the Telegram bridge) share:
 * the secret check, and reading Evolution's oversized and group deliveries.
 */

/**
 * 401 unless the delivery carries NUXT_WEBHOOK_SECRET; passes when none is
 * configured. Asked by the body middleware before a byte of the body is read,
 * and again by each route so neither depends on the middleware for it.
 */
export function assertWebhookSecret(event: H3Event): void {
  const { webhookSecret } = useRuntimeConfig()
  if (!webhookSecret) return
  const digest = (value: string) => createHash('sha256').update(value).digest()
  const presented = event.node.req.headers['x-webhook-secret']
  if (typeof presented !== 'string' || !timingSafeEqual(digest(presented), digest(String(webhookSecret)))) {
    throw createError({ statusCode: 401, statusMessage: 'Invalid webhook secret' })
  }
}

/** One log line per connection and event in this long: an account reconnecting repeats itself. */
const DISCARD_LOG_QUIET_MS = 60 * 60_000
const discardLogged = new Map<string, number>()

/**
 * Log an oversized Evolution delivery that was acknowledged unread. Evolution
 * writes `event` and `instance` ahead of `data`, so the first bytes name both;
 * they come off the network, so only the characters such names use are let
 * through. Nothing is lost by dropping it: renames are found by the paced group
 * lookups, messages by the every-minute sweep, state by the five-minute one.
 */
export function noteDiscardedDelivery({ bytes, head }: DiscardedBody, now = Date.now()): void {
  const kind = /"event"\s*:\s*"([\w.-]{1,40})"/.exec(head)?.[1] ?? 'unknown'
  const name = /"instance"\s*:\s*"([\w.-]{1,100})"/.exec(head)?.[1] ?? 'unknown'
  const key = `${kind}:${name}`
  if (now - (discardLogged.get(key) ?? -Infinity) < DISCARD_LOG_QUIET_MS) return
  rememberBounded(discardLogged, key, now, 1000)
  console.info(`[webhook] acknowledged an oversized ${kind} delivery for ${name} without reading it (${bytes} bytes)`)
}

/** Most groups read from one full list; far more than an account can be in. */
const MAX_LISTED_GROUPS = 5000
/** Most renames read from one delivery. */
const MAX_RENAMED_GROUPS = 100

export interface GroupUpdates {
  /** Groups whose subject just changed. */
  renamed: string[]
  /** Subject by group id, from complete metadata: what groups are called, not that anything changed. */
  listed: Map<string, string>
}

/**
 * What a `groups.update` delivery says about names. An entry with a `subject`
 * and no `participants` is a rename (Baileys' `Partial<GroupMetadata>[]`);
 * description, announcement and other setting changes arrive without a subject.
 * An entry with `participants` is a group's complete metadata, which Baileys
 * emits for every group at once when it fetches them all, so only a subject that
 * differs from the known one means anything (`requestListedRenames`, #503).
 *
 * Still hints: which groups are this account's, and what they are called now,
 * are decided by whatsapp-groups.ts and WhatsApp.
 */
export function groupUpdates(data: unknown): GroupUpdates {
  const renamed: string[] = []
  const listed = new Map<string, string>()
  if (!Array.isArray(data)) return { renamed, listed }
  for (const entry of data.slice(0, MAX_LISTED_GROUPS)) {
    if (!entry || typeof entry !== 'object') continue
    const { id, subject, participants } = entry as { id?: unknown, subject?: unknown, participants?: unknown }
    if (typeof id !== 'string' || typeof subject !== 'string') continue
    if (participants !== undefined) listed.set(id, subject)
    else if (renamed.length < MAX_RENAMED_GROUPS) renamed.push(id)
  }
  return { renamed, listed }
}
