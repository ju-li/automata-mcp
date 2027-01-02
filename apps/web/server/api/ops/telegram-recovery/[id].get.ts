/** How far the connection's recovery is, or how its last one ended. Operator only. */
export default defineEventHandler(async (event) => {
  requireOperator(event)
  return await telegramRecovery(event, 'GET')
})
