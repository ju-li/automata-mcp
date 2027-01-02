import type { H3Event } from 'h3'
import { z } from 'zod'

/**
 * `/api/ops/telegram-recovery/<connection id>`: the operator asking a Telegram
 * bridge to fetch the channel messages its restarts lost, for one connection.
 * The bridge does the work and sets every limit (its `sync/recovery.ts`); this
 * finds which of our bridges holds the connection and passes the request on.
 */

export const telegramRecoverySchema = z.object({
  /** When the bridge was restarted, in UTC. */
  restarts: z.array(z.iso.datetime()).min(1).max(200),
  // Asking Telegram for anything has to be said.
  dryRun: z.boolean().default(true),
})

/** The bridge's progress. Message numbers by chat (`messages`) are left out. */
export type TelegramRecovery = Record<string, unknown> & { dryRun: boolean, finishedAt?: string, stopped?: string }

export async function telegramRecovery(
  event: H3Event,
  method: 'GET' | 'POST' | 'DELETE',
  body?: z.infer<typeof telegramRecoverySchema>,
): Promise<TelegramRecovery> {
  const id = getRouterParam(event, 'id') ?? ''
  const { bridge, sessionId } = await recoverableSession(id)
  try {
    const { messages: _numbers, ...progress } = await bridge.recovery(sessionId, method, body)
    if (body) console.info(`[ops] Telegram recovery started for connection ${id}${body.dryRun ? ' (dry run)' : ''}, ${body.restarts.length} restarts`)
    return progress
  }
  catch (error) {
    refuseIfBridgeTooOld(error, 'recover messages', false)
    relayBridgeError(error, 'recover messages')
  }
}

async function recoverableSession(id: string) {
  const instance = await getRow<AppInstance>('instances', id)
  if (!instance || instanceKind(instance) !== 'telegram' || !instance.instance_id) {
    throw createError({ statusCode: 404, message: 'No Telegram connection with that id.' })
  }
  // Only a bridge we run: one a customer runs is theirs to repair.
  const credentials = deploymentBridgeAdminCredentials(deploymentBridgeOf(instance))
  if (!credentials) {
    throw createError({ statusCode: 422, message: 'This connection is not on one of this deployment\'s Telegram bridges.' })
  }
  return { bridge: createTelegramAdminBridge(credentials), sessionId: instance.instance_id }
}
