/**
 * How long a WhatsApp account's cached message, chat and contact counts may be
 * served before they are counted again. Imports nothing, so
 * `pnpm test:count-age` loads it directly.
 *
 * Counts move slowly, except right after linking: the phone sends the history
 * over the next minutes, and a zero cached before it landed reads as "this
 * account has no messages" for as long as it is kept (#281). So counts taken
 * then, and any count that found no messages, are kept only briefly. Both are
 * cheap to take again: there are few rows yet, or none.
 */

export const COUNTS_TTL_MS = 5 * 60_000
/** From this many messages an account is counted only in the background (#244). */
export const LARGE_ACCOUNT_MESSAGES = 100_000
/** How old a large account's counts may get before a background recount is started. */
export const LARGE_COUNTS_TTL_MS = 60 * 60_000
/** For counts that a history import may be about to change. */
export const IMPORTING_COUNTS_TTL_MS = 15_000
/** How long after linking a history import is taken to be still running. */
export const IMPORT_WINDOW_MS = 10 * 60_000

/**
 * `pairedAt` is the connection's `paired_at`. Unset means this read is among the
 * first to see the account linked: the column is written after it.
 */
export function countsTtlMs(entry: { at: number, stats: { messages: number } }, pairedAt: string | undefined): number {
  // First: a large account is never counted on the request path, importing or not.
  if (entry.stats.messages >= LARGE_ACCOUNT_MESSAGES) return LARGE_COUNTS_TTL_MS
  if (entry.stats.messages === 0) return IMPORTING_COUNTS_TTL_MS
  const paired = pairedAt ? Date.parse(pairedAt) : Number.NaN
  // `!(… >= …)`, so an unset or unreadable time counts as just linked.
  return !(entry.at - paired >= IMPORT_WINDOW_MS) ? IMPORTING_COUNTS_TTL_MS : COUNTS_TTL_MS
}
