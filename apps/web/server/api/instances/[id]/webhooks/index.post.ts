/** Create an outgoing webhook. The only answer, with `secret.post.ts`, that carries a signing secret. */
export default defineEventHandler(async (event) => {
  const { instance, actor } = await requireManagedInstanceOfKind(event, getRouterParam(event, 'id'), 'whatsapp')
  return await createWebhook(instance, actor, await parseBody(event, webhookCreateSchema))
})
