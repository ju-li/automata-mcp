/**
 * The hosted offering, as the web app sees it: one switch and one client.
 *
 * Everything that sells plans — Stripe, Checkout, the webhook, seat billing —
 * lives in the separate cloud service (`apps/cloud`). The web app knows none of
 * it. It enforces limits from its own columns (entitlements.ts), records
 * account changes in the outbox (hosted-events.ts), and forwards the Billing
 * page's requests here. A self-hosted deployment sets none of this and runs
 * with no plans, no limits and no events.
 *
 * **Hosted mode** is `NUXT_CLOUD_URL` set. `NUXT_BILLING`, which phase one of
 * this split used, is still read so a hosted deployment that upgrades without
 * setting the new variables fails closed — plans stay on, Billing answers 503
 * and the startup log says what to set — rather than quietly handing every new
 * organization unlimited use.
 */

let warnedLegacy = false

function cloudUrl(): string {
  return String(useRuntimeConfig().cloudUrl ?? '').trim().replace(/\/+$/, '')
}

function legacyBillingOn(): boolean {
  const value = String(useRuntimeConfig().billing ?? '').trim().toLowerCase()
  return Boolean(value) && value !== 'off'
}

export function hostedMode(): boolean {
  if (cloudUrl()) return true
  if (legacyBillingOn()) {
    if (!warnedLegacy) {
      warnedLegacy = true
      console.error(
        '[cloud] NUXT_BILLING is set but NUXT_CLOUD_URL is not. Billing moved to the cloud service: set '
        + 'NUXT_CLOUD_URL and NUXT_CLOUD_ADMIN_KEY. Plans stay enforced meanwhile; the Billing page answers 503.',
      )
    }
    return true
  }
  return false
}

/**
 * 404 for a hosted-only route on a deployment without the hosted offering, so
 * a self-hosted install exposes nothing that even suggests plans exist.
 */
export function requireHosted(): void {
  if (!hostedMode()) throw createError({ statusCode: 404, statusMessage: 'Not found' })
}

/**
 * Whether an existing connection on a server its organization runs itself — its
 * own Evolution server or Telegram bridge — may still have its message database
 * URL set or changed. Self-hosted only.
 *
 * No new bring-your-own connection is created anywhere (`refuseNewOwnServer`,
 * #308): version 2 removes them, and every connection runs on the backends the
 * deployment is configured with. Until then a row that already names its own
 * server keeps working, which on a self-hosted install includes pointing it at
 * its database when that database moves; refusing it would read as an outage.
 *
 * On the hosted service every self-signup is an organization admin, so a
 * bring-your-own server is an address a stranger chose that this deployment
 * then dials on its own schedule: the alert sweep, the unpaired reaper and
 * webhook re-registration. That is GHSA-g2cf-mx92-xc53's whole surface, plus a
 * DNS-rebinding window `evolution.ts` documents and a message database with no
 * client-side query timeout. None existed there when it was closed, so nothing
 * on the hosted service may edit one either.
 */
export function ownServersAllowed(): boolean {
  return !hostedMode()
}

/** 422 unless `ownServersAllowed()`. Logged, since Nitro does not log a handled refusal. */
export function assertOwnServersAllowed(what: 'Evolution server' | 'Telegram bridge', org: string): void {
  if (ownServersAllowed()) return
  console.warn(`[cloud] refused a bring-your-own ${what} for org ${org}: not available on the hosted service`)
  const message = `Your own ${what} isn't available on the hosted service. Use the one provided, `
    + 'or self-host Automata to bring your own.'
  throw createError({ statusCode: 422, statusMessage: message, message })
}

/**
 * 422 for a new connection on the user's own Evolution server or Telegram
 * bridge, on every deployment (#308, deprecated before version 2 removes them).
 * Runs before the address is resolved or dialled. Logged, since Nitro does not
 * log a handled refusal.
 *
 * The create form no longer offers it; this is the control, for API clients and
 * pages loaded before the upgrade.
 */
export function refuseNewOwnServer(what: 'Evolution server' | 'Telegram bridge', org: string): never {
  console.warn(`[cloud] refused a new connection on a bring-your-own ${what} for org ${org}: no longer supported`)
  const setting = what === 'Evolution server' ? 'NUXT_EVOLUTION_URL' : 'NUXT_TELEGRAM_URL'
  const message = `New connections on your own ${what} are no longer supported, and upcoming Automata v2.0 will remove the rest. `
    + 'Leave the server out to use the one this app is configured with, or self-host Automata and set '
    + `${setting} to run every connection on a server you choose.`
  throw createError({ statusCode: 422, statusMessage: message, message })
}

/**
 * Call the cloud service as the web app, with its admin key.
 *
 * A 4xx from the service carries a message written for the person in the
 * browser (409 "already has a subscription", 503 "billing not available"), so
 * it is relayed as is. Anything else — the service down, a 5xx, a timeout — is
 * logged here, because a handled error is invisible to Nitro, and answered 503.
 */
export async function cloudFetch<T>(path: string, options: { method?: 'GET' | 'POST', body?: Record<string, unknown>, timeout?: number } = {}): Promise<T> {
  const base = cloudUrl()
  const key = String(useRuntimeConfig().cloudAdminKey ?? '').trim()
  if (!base || !key) {
    console.error('[cloud] NUXT_CLOUD_URL or NUXT_CLOUD_ADMIN_KEY is not set; the Billing page cannot reach the cloud service.')
    throw createError({ statusCode: 503, statusMessage: 'Billing is not available right now.' })
  }

  try {
    return await $fetch<T>(`${base}${path}`, {
      method: options.method ?? 'GET',
      body: options.body,
      headers: { authorization: `Bearer ${key}` },
      timeout: options.timeout ?? 15_000,
      retry: 0,
    })
  }
  catch (error) {
    const status = (error as { response?: { status?: number } }).response?.status
    const data = (error as { data?: { error?: unknown } }).data
    if (status && status >= 400 && status < 500 && typeof data?.error === 'string') {
      throw createError({ statusCode: status, statusMessage: data.error })
    }
    if (status === 503 && typeof data?.error === 'string') {
      throw createError({ statusCode: 503, statusMessage: data.error })
    }
    console.error(`[cloud] ${options.method ?? 'GET'} ${path.replace(/\/orgs\/[^/]+/, '/orgs/:id')} failed:`, (error as Error)?.message ?? error)
    throw createError({ statusCode: 503, statusMessage: 'Billing is not available right now. Try again in a moment.' })
  }
}
