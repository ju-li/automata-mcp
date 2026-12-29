/**
 * Show this WhatsApp account as online for a second, now: the dashboard's
 * answer to WhatsApp's "Logging out today" warning. Answers once the account
 * is offline again. See server/utils/online-pulse.ts.
 */
export default defineEventHandler(async (event) => {
  const { instance } = await requireManagedInstanceOfKind(event, getRouterParam(event, 'id'), 'whatsapp')
  await pulseOnlineNow(instance)
  return { ok: true }
})
