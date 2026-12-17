import {
  backendHost,
  describeDeploymentBackends,
  findDeploymentBackend,
  newSessionBackend,
  parseDeploymentBackends,
  type DeploymentBackend,
} from './deployment-backends.ts'

/**
 * Which Evolution servers belong to this deployment: `NUXT_EVOLUTION_URL` and
 * any in `NUXT_EVOLUTION_EXTRA_SERVERS`. The rules are deployment-backends.ts's,
 * shared with Telegram bridges; this file names them for Evolution. No Nuxt
 * imports, so test/evolution-servers.test.mjs can load it into plain Node.
 * `deploymentEvolutionServers()` in evolution.ts feeds it runtimeConfig.
 *
 * Each server is a whole Evolution of its own — process, Redis and Postgres —
 * and a connection stays on the one it was created on: its WhatsApp session
 * lives in that server's database, so moving it would cost a new QR scan.
 */

export type DeploymentEvolutionServer = DeploymentBackend

export const PRIMARY_EVOLUTION_SERVER = 'default'

export function parseEvolutionServers(
  primary: { url: string, adminKey: string, databaseUrl: string },
  extraRaw: string,
): DeploymentEvolutionServer[] {
  return parseDeploymentBackends(primary, extraRaw, {
    extraSetting: 'NUXT_EVOLUTION_EXTRA_SERVERS',
    primarySetting: 'NUXT_EVOLUTION_URL',
    noun: 'server',
  })
}

/**
 * The shared pool's key for this server's message database: the primary keeps
 * `evo:default`, an extra server gets `evo:server:<name>`. One key per database
 * matters — the pool cache treats a different URL under one key as a rotated
 * secret and would rebuild the pool on every alternating read.
 *
 * Not `evo:default:<name>`, as Telegram's is: `evo:default:status`, `:counts`,
 * `:lids` and `:names` are the primary's own side pools, so a server given one
 * of those names would share a key with a different database.
 */
export function evolutionServerPoolKey(server: DeploymentEvolutionServer | undefined): string {
  return !server || server.name === PRIMARY_EVOLUTION_SERVER ? 'evo:default' : `evo:server:${server.name}`
}

/** The setting that holds this server's message-database URL, for error messages. */
export function evolutionServerDatabaseSetting(server: DeploymentEvolutionServer | undefined): string {
  return !server || server.name === PRIMARY_EVOLUTION_SERVER
    ? 'NUXT_EVOLUTION_DATABASE_URL'
    : `"databaseUrl" of server "${server.name}" in NUXT_EVOLUTION_EXTRA_SERVERS`
}

/**
 * What to call this server to the operator, who has to restart the right one:
 * just "the Evolution service" while there is only one, its name and host once
 * there are several. For logs and operator mail only, never a customer.
 */
export function evolutionServiceLabel(
  servers: readonly DeploymentEvolutionServer[],
  server: DeploymentEvolutionServer | undefined,
): string {
  return servers.length > 1 && server
    ? `the Evolution service "${server.name}" (${backendHost(server)})`
    : 'the Evolution service'
}

/** The server a connection's `base_url` names, or undefined (bring-your-own). */
export function findEvolutionServer(
  servers: readonly DeploymentEvolutionServer[],
  baseUrl: string | undefined,
): DeploymentEvolutionServer | undefined {
  return findDeploymentBackend(servers, baseUrl)
}

/** Where new connections are created. Undefined only when there is no server at all. */
export function newSessionEvolutionServer(
  servers: readonly DeploymentEvolutionServer[],
): DeploymentEvolutionServer | undefined {
  return newSessionBackend(servers)
}

/** One line for the boot log: names and hosts, never keys or database URLs. */
export function describeEvolutionServers(servers: readonly DeploymentEvolutionServer[]): string {
  return describeDeploymentBackends(servers)
}
