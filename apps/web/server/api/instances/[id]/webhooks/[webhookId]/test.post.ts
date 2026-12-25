/** Post a sample event to an outgoing webhook and answer what came back. */
export default defineEventHandler(async (event) => {
  const { instance } = await requireManagedInstanceOfKind(event, getRouterParam(event, 'id'), 'whatsapp')
  return await testWebhook(instance, getRouterParam(event, 'webhookId'))
})
