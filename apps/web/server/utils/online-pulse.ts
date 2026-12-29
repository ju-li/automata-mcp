import type { AppInstance } from './app-db'

/**
 * Every day at midnight UTC, show each linked WhatsApp account as online for a
 * second, then offline again: the `instances:online-pulse` task, also started
 * by the operator through `POST /api/ops/online-pulse`.
 *
 * WhatsApp logs linked devices out after 30 days of "inactivity" and warns on
 * the phone first ("Logging out today. Open WhatsApp for Web on this device to
 * stay logged in"), on connections in daily use too: our sessions never say
 * they are online (`alwaysOnline: false`). One second online made that warning
 * go away on a real account (2026-12-29).
 *
 * Rules, each easy to undo:
 *
 * - **Never leave an account online.** While a linked device is online,
 *   WhatsApp holds back the phone's own notifications. `online_since` is stored
 *   before going online and cleared only once offline was accepted;
 *   `finishOnlinePulses`, every ten minutes, ends what a crash, a deploy or a
 *   failed request left behind.
 * - **Ten at a time, with a pause between** (`PULSE_BATCH`), so a deployment's
 *   accounts don't all come online at once from one address.
 * - **An account set to `alwaysOnline` is left alone**: the pulse would end by
 *   taking it offline.
 * - **Claimed by a conditional UPDATE** (`online_pulse_at`), so two replicas
 *   never both pulse one account. A skip or failure gives the claim back, so
 *   running again within the hour does only those.
 * - Only `POST /instance/setPresence`, with the connection's own token; stock
 *   2.3.7 has it too. Never `connect`: an account that is not open is skipped.
 */

export const ONLINE_MS = 1_000
export const PULSE_BATCH = 10
const BATCH_PAUSE_MS = 2_000
/** Longer than a run takes on one replica, so another's claims still hold. */
const CLAIM_SECS = 60 * 60
/** Longer than a pulse still running can take (`CONNECTION_WORK_DEADLINE_MS`). */
const UNFINISHED_AFTER_SECS = 120
const REQUEST_TIMEOUT_MS = 10_000

type Presence = 'available' | 'unavailable'

/** Linked accounts not pulsed within the last hour, oldest pulse first. */
export async function dueOnlinePulses(): Promise<string[]> {
  const sql = await appDb()
  const rows = await sql<Array<{ id: string }>>`
    SELECT id FROM app.instances
    WHERE kind = 'whatsapp' AND paired_at IS NOT NULL AND logged_out_at IS NULL
      AND (online_pulse_at IS NULL OR online_pulse_at < now() - make_interval(secs => ${CLAIM_SECS}))
    ORDER BY online_pulse_at NULLS FIRST, created
  `
  return rows.map(({ id }) => id)
}

export async function pulseOnlinePresence(
  { onlineMs = ONLINE_MS, pauseMs = BATCH_PAUSE_MS }: { onlineMs?: number, pauseMs?: number } = {},
): Promise<{ pulsed: number, skipped: number, failed: number }> {
  const sql = await appDb()
  const result = { pulsed: 0, skipped: 0, failed: 0 }
  const due = await dueOnlinePulses()

  for (let start = 0; start < due.length; start += PULSE_BATCH) {
    if (start) await new Promise(resolve => setTimeout(resolve, pauseMs))
    await forEachBounded(due.slice(start, start + PULSE_BATCH), {
      concurrency: PULSE_BATCH,
      deadlineMs: CONNECTION_WORK_DEADLINE_MS,
      what: id => `online pulse for connection ${id}`,
      onError: (id, error) => {
        result.failed++
        logFailure(id, error)
      },
    }, async (id) => {
      // Re-read by the claim: it may have been unlinked, or taken by another
      // replica, since the list was made.
      const [instance] = await sql<AppInstance[]>`
        UPDATE app.instances SET online_pulse_at = now()
        WHERE id = ${id} AND paired_at IS NOT NULL AND logged_out_at IS NULL
          AND (online_pulse_at IS NULL OR online_pulse_at < now() - make_interval(secs => ${CLAIM_SECS}))
        RETURNING *
      `
      if (!instance) return
      let pulsed = false
      try {
        pulsed = await pulse(instance, onlineMs)
      }
      finally {
        if (!pulsed) await sql`UPDATE app.instances SET online_pulse_at = NULL WHERE id = ${id}`
      }
      if (pulsed) result.pulsed++
      else result.skipped++
    })
  }
  return result
}

/** Take offline whatever an interrupted pulse left online. */
export async function finishOnlinePulses(): Promise<{ finished: number, failed: number }> {
  const sql = await appDb()
  const result = { finished: 0, failed: 0 }
  const unfinished = await sql<AppInstance[]>`
    SELECT * FROM app.instances
    WHERE kind = 'whatsapp' AND online_since < now() - make_interval(secs => ${UNFINISHED_AFTER_SECS})
    ORDER BY online_since
  `
  await forEachBounded(unfinished, {
    concurrency: CONNECTION_WORK_CONCURRENCY,
    deadlineMs: CONNECTION_WORK_DEADLINE_MS,
    what: ({ id }) => `ending the online pulse of connection ${id}`,
    onError: ({ id }, error) => {
      result.failed++
      logFailure(id, error)
    },
  }, async (instance) => {
    await goOffline(instance)
    result.finished++
  })
  return result
}

/** Handled errors, so Nitro logs nothing itself. */
function logFailure(id: string, error: unknown): void {
  console.warn(`[online-pulse] connection ${id}: ${error instanceof Error ? error.message : error}`)
}

/** False when the account is not one to pulse now. */
async function pulse(instance: AppInstance, onlineMs: number): Promise<boolean> {
  if (!await isOpen(instance)) return false
  const settings = await evolutionClientForInstance(instance)<{ alwaysOnline?: boolean } | null>(
    `/settings/find/${encodeURIComponent(instance.name)}`,
    { timeout: REQUEST_TIMEOUT_MS },
  )
  if (settings?.alwaysOnline) return false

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
  return true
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
