/** Replace an outgoing webhook's signing secret and answer the new one, once. */
export default defineEventHandler(async (event) => {
  const { instance } = await requireManagedInstanceOfKind(event, getRouterParam(event, 'id'), 'whatsapp')
  return { secret: await rotateWebhookSecret(instance, getRouterParam(event, 'webhookId')) }
})
