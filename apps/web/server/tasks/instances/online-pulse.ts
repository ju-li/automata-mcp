/**
 * Ten-minute pass showing each due WhatsApp account as online for a few
 * seconds, once a day. Off by default. See server/utils/online-pulse.ts.
 *
 * Safe on several replicas: each account is claimed before it is touched.
 */
export default defineTask({
  meta: {
    name: 'instances:online-pulse',
    description: 'Briefly show linked WhatsApp accounts as online once a day, when enabled',
  },
  async run() {
    const result = await pulseOnlinePresence()
    if (result.pulsed || result.skipped || result.failed) {
      console.info(`[online-pulse] ${result.pulsed} connection(s) shown online, ${result.skipped} skipped, ${result.failed} failed`)
    }
    return { result }
  },
})
