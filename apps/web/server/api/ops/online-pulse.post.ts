/**
 * Run the online pulse for every linked WhatsApp account now. Operator only
 * (`requireOperator`).
 *
 * Answers at once: a run takes minutes, and its result is one `[online-pulse]
 * done` log line. Nitro runs a task once at a time per process, so asking twice,
 * or during the midnight run, starts nothing new.
 */
export default defineEventHandler(async (event) => {
  requireOperator(event)
  const connections = (await dueOnlinePulses()).length
  event.waitUntil(runTask('instances:online-pulse').catch((error) => {
    console.error('[online-pulse] the run asked for by the operator failed:', error)
  }))
  setResponseStatus(event, 202)
  return { started: true, connections }
})
