/** End the connection's recovery after the request it is on. Operator only. */
export default defineEventHandler(async (event) => {
  requireOperator(event)
  return await telegramRecovery(event, 'DELETE')
})
