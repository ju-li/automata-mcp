/**
 * Midnight UTC: show every linked WhatsApp account as online for a second, so
 * WhatsApp doesn't log it out as inactive. See server/utils/online-pulse.ts.
 *
 * Safe on several replicas: each account is claimed before it is touched.
 */
export default defineTask({
  meta: {
    name: 'instances:online-pulse',
    description: 'Show every linked WhatsApp account as online for a second',
  },
  async run() {
    const result = await pulseOnlinePresence()
    console.info(`[online-pulse] done: ${result.pulsed} connection(s) shown online, ${result.skipped} skipped, ${result.failed} failed`)
    return { result }
  },
})
