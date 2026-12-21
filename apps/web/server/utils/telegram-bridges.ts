import {
  describeDeploymentBackends,
  findDeploymentBackend,
  newSessionBackend,
  parseDeploymentBackends,
  type DeploymentBackend,
} from './deployment-backends.ts'

/**
 * Which Telegram bridges belong to this deployment: `NUXT_TELEGRAM_URL` and any
 * in `NUXT_TELEGRAM_EXTRA_BRIDGES`. The rules are deployment-backends.ts's,
 * shared with Evolution servers; this file names them for bridges. No Nuxt
 * imports, so test/telegram-bridges.test.mjs can load it into plain Node.
 * `deploymentTelegramBridges()` in telegram.ts feeds it runtimeConfig.
 */

export type DeploymentTelegramBridge = DeploymentBackend

export const PRIMARY_TELEGRAM_BRIDGE = 'default'

export function parseTelegramBridges(
  primary: { url: string, adminKey: string, databaseUrl: string },
  extraRaw: string,
): DeploymentTelegramBridge[] {
  return parseDeploymentBackends(primary, extraRaw, {
    extraSetting: 'NUXT_TELEGRAM_EXTRA_BRIDGES',
    primarySetting: 'NUXT_TELEGRAM_URL',
    noun: 'bridge',
  })
}

/**
 * The shared reader pool's key for this bridge's database: the primary keeps
 * `tg:default`, an extra bridge gets `tg:default:<name>`. One key per database
 * matters — the pool cache treats a different URL under one key as a rotated
 * secret and would rebuild the pool on every alternating read.
 */
export function telegramBridgePoolKey(bridge: DeploymentTelegramBridge): string {
  return bridge.name === PRIMARY_TELEGRAM_BRIDGE ? 'tg:default' : `tg:default:${bridge.name}`
}

/** The setting that holds this bridge's reader URL, for error messages. */
export function telegramBridgeDatabaseSetting(bridge: DeploymentTelegramBridge | undefined): string {
  return !bridge || bridge.name === PRIMARY_TELEGRAM_BRIDGE
    ? 'NUXT_TELEGRAM_DATABASE_URL'
    : `"databaseUrl" of bridge "${bridge.name}" in NUXT_TELEGRAM_EXTRA_BRIDGES`
}

/** The bridge a connection's `base_url` names, or undefined (bring-your-own). */
export function findTelegramBridge(
  bridges: readonly DeploymentTelegramBridge[],
  baseUrl: string | undefined,
): DeploymentTelegramBridge | undefined {
  return findDeploymentBackend(bridges, baseUrl)
}

/** Where new connections are created. Undefined only when there is no bridge at all. */
export function newSessionTelegramBridge(
  bridges: readonly DeploymentTelegramBridge[],
): DeploymentTelegramBridge | undefined {
  return newSessionBackend(bridges)
}

/** One line for the boot log: names and hosts, never keys or database URLs. */
export function describeTelegramBridges(bridges: readonly DeploymentTelegramBridge[]): string {
  return describeDeploymentBackends(bridges)
}
