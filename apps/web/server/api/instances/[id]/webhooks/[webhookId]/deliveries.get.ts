/** An outgoing webhook's newest deliveries. Ids and outcomes only: no message content is stored. */
export default defineEventHandler(async (event) => {
  const { instance } = await requireManagedInstanceOfKind(event, getRouterParam(event, 'id'), 'whatsapp')
  return { deliveries: await listWebhookDeliveries(instance, getRouterParam(event, 'webhookId')) }
})
