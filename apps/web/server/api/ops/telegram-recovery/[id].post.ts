/**
 * Count (`dryRun`, the default) or fetch the channel messages a connection lost
 * when its Telegram bridge restarted. Operator only (`requireOperator`). Answers
 * once it has started; GET follows it, DELETE ends it.
 */
export default defineEventHandler(async (event) => {
  requireOperator(event)
  const progress = await telegramRecovery(event, 'POST', await parseBody(event, telegramRecoverySchema))
  setResponseStatus(event, 202)
  return progress
})
