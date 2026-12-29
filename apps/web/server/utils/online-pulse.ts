import type { AppInstance } from './app-db'
import { assertNever } from '#shared/connection'

/**
 * Once a day, show a linked WhatsApp account as online for a few seconds, then
 * offline again. Registered as the `instances:online-pulse` task; off unless
 * `NUXT_WHATSAPP_ONLINE_PULSE` says otherwise (online-pulse-rules.ts). Where it
 * is off, a manager can do it once from the dashboard (`pulseOnlineNow`).
 *
 * WhatsApp logs linked devices out after 30 days of "inactivity" and warns on
 * the phone first ("Logging out today. Open WhatsApp for Web on this device to
 * stay logged in"). Seen on more than one connection in daily use. Our
 * sessions never say they are online (`alwaysOnline: false`), so the guess is
 * that WhatsApp counts only that as use. **Unconfirmed**, hence off by default.
 *
 * Rules, each easy to undo:
 *
 * - **Never leave an account online.** While a linked device is online,
 *   WhatsApp holds back the phone's own notifications. `online_since` is stored
 *   before going online and cleared only once offline was accepted, so a crash
 *   or a failed request is finished by a later run — also after the setting is
 *   turned off.
 * - **An account set to `alwaysOnline` is left alone**: the pulse would end by
 *   taking it offline.
 * - **Claimed by a conditional UPDATE** (`online_pulse_at`), so two replicas
 *   never both pulse one account.
 * - Only `POST /instance/setPresence`, with the connection's own token; stock
 *   2.3.7 has it too. Never `connect`: a connection that is not open is skipped
 *   and asked again in an hour.
 */

const PULSE_EVERY_HOURS = 24
/** After a skip or a failure. */
const RETRY_AFTER_HOURS = 1
export const ONLINE_MS = 10_000
/** Longer than a pulse still running can take (`CONNECTION_WORK_DEADLINE_MS`). */
const UNFINISHED_AFTER_SECS = 120
/** Per run, so the first day is spread out. The rest wait ten minutes. */
const PULSE_BATCH = 40
const REQUEST_TIMEOUT_MS = 10_000
/** Between two presses of the button. */
const MANUAL_COOLDOWN_SECS = 60

type Presence = 'available' | 'unavailable'
type PulseOutcome = 'done' | 'not_open' | 'always_online'

export async function pulseOnlinePresence(
  { onlineMs = ONLINE_MS }: { onlineMs?: number } = {},
): Promise<{ pulsed: number, skipped: number, failed: number }> {
  const sql = await appDb()
  const result = { pulsed: 0, skipped: 0, failed: 0 }

  const bounds = {
    concurrency: CONNECTION_WORK_CONCURRENCY,
    deadlineMs: CONNECTION_WORK_DEADLINE_MS,
    what: ({ id }: { id: string }) => `online pulse for connection ${id}`,
    onError: ({ id }: { id: string }, error: unknown) => {
      result.failed++
      // Handled, so Nitro logs nothing.
      console.warn(`[online-pulse] connection ${id}: ${error instanceof Error ? error.message : error}`)
    },
  }

  // Whatever the setting says now: these accounts may still be online.
  const unfinished = await sql<AppInstance[]>`
    SELECT * FROM app.instances
    WHERE kind = 'whatsapp' AND online_since < now() - make_interval(secs => ${UNFINISHED_AFTER_SECS})
    ORDER BY online_since
    LIMIT ${PULSE_BATCH}
  `
  await forEachBounded(unfinished, bounds, instance => goOffline(instance))

  const setting = parseOnlinePulse(useRuntimeConfig().whatsappOnlinePulse)
  if (setting.mode === 'off') {
    if (setting.invalid) {
      console.error('[online-pulse] NUXT_WHATSAPP_ONLINE_PULSE must be off, on, or connection ids separated by commas; read as off')
    }
    return result
  }

  const isDue = sql`
    kind = 'whatsapp'
    AND paired_at IS NOT NULL
    AND logged_out_at IS NULL
    AND online_since IS NULL
    AND (online_pulse_at IS NULL OR online_pulse_at < now() - make_interval(hours => ${PULSE_EVERY_HOURS}))
    ${setting.mode === 'some' ? sql`AND id IN ${sql(setting.ids)}` : sql``}
  `
  const due = await sql<Array<{ id: string }>>`
    SELECT id FROM app.instances WHERE ${isDue} ORDER BY online_pulse_at NULLS FIRST, created LIMIT ${PULSE_BATCH}
  `

  await forEachBounded(due, bounds, async ({ id }) => {
    const [instance] = await sql<AppInstance[]>`
      UPDATE app.instances SET online_pulse_at = now() WHERE id = ${id} AND ${isDue} RETURNING *
    `
    if (!instance) return
    try {
      if (await pulse(instance, onlineMs) === 'done') {
        result.pulsed++
        return
      }
      result.skipped++
    }
    catch (error) {
      await retrySooner(id)
      throw error
    }
    await retrySooner(id)
  })

  return result
}

/**
 * One pulse a manager asked for, whatever the setting says. Settles once the
 * account is offline again. Shares the daily pulse's claim, so the two never
 * overlap and the daily one counts from here.
 */
export async function pulseOnlineNow(
  instance: AppInstance,
  { onlineMs = ONLINE_MS }: { onlineMs?: number } = {},
): Promise<void> {
  const sql = await appDb()
  const [claimed] = await sql<AppInstance[]>`
    UPDATE app.instances SET online_pulse_at = now()
    WHERE id = ${instance.id}
      AND online_since IS NULL
      AND (online_pulse_at IS NULL OR online_pulse_at < now() - make_interval(secs => ${MANUAL_COOLDOWN_SECS}))
    RETURNING *
  `
  if (!claimed) {
    throw createError({ statusCode: 429, message: 'This account was just shown as online. Wait a minute before trying again.' })
  }

  let outcome: PulseOutcome
  try {
    outcome = await pulse(claimed, onlineMs)
  }
  catch (error) {
    await retrySooner(instance.id)
    // Handled, so Nitro logs nothing.
    console.warn(`[online-pulse] connection ${instance.id}, by hand: ${error instanceof Error ? error.message : error}`)
    throw createError({ statusCode: 502, message: 'WhatsApp could not be reached for this account. Try again in a minute.' })
  }
  switch (outcome) {
    case 'done':
      return
    case 'not_open':
      await retrySooner(instance.id)
      throw createError({ statusCode: 409, message: 'This account is not connected to WhatsApp right now.' })
    case 'always_online':
      await retrySooner(instance.id)
      throw createError({ statusCode: 409, message: 'This account is already set to always be online in Evolution.' })
    default:
      return assertNever(outcome, 'online pulse outcome')
  }
}

async function pulse(instance: AppInstance, onlineMs: number): Promise<PulseOutcome> {
  if (!await isOpen(instance)) return 'not_open'
  const settings = await evolutionClientForInstance(instance)<{ alwaysOnline?: boolean } | null>(
    `/settings/find/${encodeURIComponent(instance.name)}`,
    { timeout: REQUEST_TIMEOUT_MS },
  )
  if (settings?.alwaysOnline) return 'always_online'

  const sql = await appDb()
  await sql`UPDATE app.instances SET online_since = now() WHERE id = ${instance.id}`
  try {
    await setPresence(instance, 'available')
    await new Promise(resolve => setTimeout(resolve, onlineMs))
  }
  finally {
    // Also after a failure: a request that timed out may still have gone through.
    await goOffline(instance)
  }
  return 'done'
}

/** Clears `online_since` only when the account is known not to be online any more. */
async function goOffline(instance: AppInstance): Promise<void> {
  try {
    await setPresence(instance, 'unavailable')
  }
  catch (error) {
    // Not open = not online, and every new socket announces itself offline.
    if (await isOpen(instance)) throw error
  }
  const sql = await appDb()
  await sql`UPDATE app.instances SET online_since = NULL WHERE id = ${instance.id}`
}

async function setPresence(instance: AppInstance, presence: Presence): Promise<void> {
  await evolutionClientForInstance(instance)(`/instance/setPresence/${encodeURIComponent(instance.name)}`, {
    method: 'POST',
    body: { presence },
    timeout: REQUEST_TIMEOUT_MS,
  })
}

async function isOpen(instance: AppInstance): Promise<boolean> {
  try {
    const answer = await evolutionClientForInstance(instance)<{ instance?: { state?: string } }>(
      `/instance/connectionState/${encodeURIComponent(instance.name)}`,
      { timeout: REQUEST_TIMEOUT_MS },
    )
    return answer?.instance?.state === 'open'
  }
  catch (error) {
    // Evolution no longer has the instance.
    if (httpStatusOf(error) === 404) return false
    throw error
  }
}

async function retrySooner(id: string): Promise<void> {
  const sql = await appDb()
  await sql`
    UPDATE app.instances
    SET online_pulse_at = now() - make_interval(hours => ${PULSE_EVERY_HOURS - RETRY_AFTER_HOURS})
    WHERE id = ${id}
  `
}
