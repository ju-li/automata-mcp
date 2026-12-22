/**
 * Plan numbers as the UI words them. **Wording only**: what an organization
 * may do is decided by the cloud service (apps/cloud plans.ts, `FREE_TIERS`)
 * and enforced from the columns it writes. Change the plan there, then here.
 */

/** Tool calls a week on the current Free plan (version 2). */
export const FREE_TOOL_CALLS_PER_WEEK = 10_000

/**
 * Pro's base price, US dollars a month. Wording only: what is charged is the
 * Stripe price the cloud service checks out with. Change it there, then here.
 */
export const PRO_PRICE_USD = 19

/**
 * Stored email text (#331), as the UI words it: what search inside emails may
 * keep per organization. Wording only — the cloud service writes the bytes
 * (`FREE_TIERS[*].mailBodyBytes`, `PRO_MAIL_BODY_BYTES`).
 */
export const FREE_MAIL_TEXT_STORAGE = '100 MB'
export const PRO_MAIL_TEXT_STORAGE = '1 GB'
