/**
 * Ten-minute pass taking offline any WhatsApp account an interrupted online
 * pulse left online, which would mute its phone. See server/utils/online-pulse.ts.
 */
export default defineTask({
  meta: {
    name: 'instances:finish-online-pulse',
    description: 'Take accounts offline that an interrupted online pulse left online',
  },
  async run() {
    const result = await finishOnlinePulses()
    if (result.finished || result.failed) {
      console.info(`[online-pulse] ${result.finished} account(s) left online taken offline, ${result.failed} failed`)
    }
    return { result }
  },
})
