/** Delete an outgoing webhook with its delivery log. What was waiting is not sent. */
export default defineEventHandler(async (event) => {
  const { instance } = await requireManagedInstanceOfKind(event, getRouterParam(event, 'id'), 'whatsapp')
  await deleteWebhook(instance, getRouterParam(event, 'webhookId'))
  return { ok: true }
})
