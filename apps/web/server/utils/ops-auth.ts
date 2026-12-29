import { createHash, timingSafeEqual } from 'node:crypto'
import type { H3Event } from 'h3'

/** Shorter than this is a password somebody made up, not a generated key. */
const MIN_KEY_LENGTH = 32

/**
 * For `/api/ops/*`: whoever runs this deployment, proven by `NUXT_OPS_KEY` as a
 * bearer token. Never a session: an organization's admin is any customer, and
 * these routes act on every organization. No key set = the routes don't exist.
 */
export function requireOperator(event: H3Event): void {
  const key = String(useRuntimeConfig(event).opsKey ?? '').trim()
  if (key.length < MIN_KEY_LENGTH) {
    if (key) console.error(`[ops] NUXT_OPS_KEY is shorter than ${MIN_KEY_LENGTH} characters, so /api/ops is off`)
    throw createError({ statusCode: 404, statusMessage: 'Not found' })
  }
  const digest = (value: string) => createHash('sha256').update(value).digest()
  const presented = /^Bearer (\S+)$/i.exec(event.node.req.headers.authorization ?? '')?.[1]
  if (!presented || !timingSafeEqual(digest(presented), digest(key))) {
    throw createError({ statusCode: 401, statusMessage: 'Invalid operator key' })
  }
}
