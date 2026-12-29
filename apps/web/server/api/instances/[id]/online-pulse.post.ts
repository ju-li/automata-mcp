/**
 * Show this WhatsApp account as online for a few seconds, now: the dashboard's
 * answer to WhatsApp's "Logging out today" warning. Answers once the account
 * is offline again, about ten seconds. See server/utils/online-pulse.ts.
 */
export default defineEventHandler(async (event) => {
  const { instance } = await requireManagedInstanceOfKind(event, getRouterParam(event, 'id'), 'whatsapp')
  await pulseOnlineNow(instance)
  return { ok: true }
})
