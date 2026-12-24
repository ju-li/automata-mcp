/** A connection's outgoing webhooks. Managers only: an address can hold a secret in its path. */
export default defineEventHandler(async (event) => {
  const { instance } = await requireManagedInstanceOfKind(event, getRouterParam(event, 'id'), 'whatsapp')
  return await listWebhooks(instance)
})
