/**
 * At boot, find out whether this deployment's Evolution servers still run stock
 * Evolution API, so the log says so once and the WhatsApp dashboards can show it
 * from the first page load (`deployment-evolution-flavour.ts`).
 *
 * Evolution may still be starting (compose starts them together; its first
 * start runs migrations), so an unread server is asked again a few times, a
 * minute apart. Timers are unref'd: this never holds the process open, and a
 * failure here is never a reason not to start.
 */

const ATTEMPTS = 5
const RETRY_MS = 60_000

export default defineNitroPlugin(() => {
  let servers
  try {
    servers = deploymentEvolutionServers()
  }
  catch {
    return // evolution-db-check.ts refuses to start on this, and says why.
  }

  for (const server of servers) {
    if (!server.url) continue
    const attempt = (left: number) => {
      void checkDeploymentEvolution(server).then((identity) => {
        if (identity.flavour !== 'unknown' || left <= 1) return
        setTimeout(() => attempt(left - 1), RETRY_MS).unref?.()
      })
    }
    attempt(ATTEMPTS)
  }
})
