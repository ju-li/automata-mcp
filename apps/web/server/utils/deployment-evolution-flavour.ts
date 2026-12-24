import type { EvolutionIdentity } from './evolution-flavour'
import type { DeploymentEvolutionServer } from './evolution-servers'
import { identifyEvolution } from './evolution-flavour'

/**
 * Whether this deployment's Evolution servers still run stock Evolution API,
 * which upcoming Automata v2.0 will no longer support (`evolution-flavour.ts` says how it is
 * told and why).
 *
 * Deployment servers only. A connection on a server of the user's own already
 * carries its own notice (#308), and its server is not ours to tell anyone to
 * change.
 *
 * **Never on a request's path.** `stockEvolutionOf` reads what is known and, when
 * that is missing or old, starts a check in the background: the root answer can
 * take seconds (the fork asks WhatsApp for its web version on it), and a
 * dashboard must not wait on a deprecation notice. The startup plugin
 * (`evolution-flavour-check.ts`) fills it at boot. Several replicas each check
 * and each log once: a log line per process, not a decision.
 *
 * Memory only: an hour per answer, five minutes after a failed read. A server
 * whose image is switched stops being reported within the hour.
 */

const CHECKED_FOR_MS = 60 * 60 * 1000
const RETRY_UNKNOWN_MS = 5 * 60 * 1000
const ROOT_TIMEOUT_MS = 10_000

interface Known {
  identity: EvolutionIdentity
  at: number
}

const known = new Map<string, Known>()
const inFlight = new Map<string, Promise<EvolutionIdentity>>()
const reported = new Set<string>()

/** The stock version this server runs, or undefined: fork, unknown, or not read yet (a check starts). */
export function stockEvolutionOf(server: DeploymentEvolutionServer): { version?: string } | undefined {
  const entry = known.get(server.name)
  const age = entry ? Date.now() - entry.at : Infinity
  const stale = age > (entry?.identity.flavour === 'unknown' ? RETRY_UNKNOWN_MS : CHECKED_FOR_MS)
  if (stale) void checkDeploymentEvolution(server)
  if (entry?.identity.flavour !== 'stock') return undefined
  return entry.identity.version ? { version: entry.identity.version } : {}
}

/**
 * Read the server's root answer and remember what it is. Never throws: a failed
 * read is `unknown`. Logs once per server per process when it is stock.
 */
export function checkDeploymentEvolution(server: DeploymentEvolutionServer): Promise<EvolutionIdentity> {
  const running = inFlight.get(server.name)
  if (running) return running
  const check = readIdentity(server).finally(() => inFlight.delete(server.name))
  inFlight.set(server.name, check)
  return check
}

async function readIdentity(server: DeploymentEvolutionServer): Promise<EvolutionIdentity> {
  let identity: EvolutionIdentity = { flavour: 'unknown' }
  if (server.url) {
    try {
      // Our own configured server, so our own key; the root route asks for none.
      const root = await createEvolutionClient({ baseUrl: server.url, apiKey: server.adminKey })('/', { timeout: ROOT_TIMEOUT_MS })
      identity = identifyEvolution(root)
    }
    catch {
      // Starting, down, or answering something else: unknown, and asked again later.
    }
  }
  known.set(server.name, { identity, at: Date.now() })

  if (identity.flavour === 'stock' && !reported.has(server.name)) {
    reported.add(server.name)
    console.warn(
      `[evolution] the Evolution server${server.name === 'default' ? '' : ` "${server.name}"`} at ${hostOf(server.url)} runs stock `
      + `Evolution API${identity.version ? ` ${identity.version}` : ''}. Upcoming Automata v2.0 will drop support for it and work only with `
      + 'Automata WhatsApp Server, our fork: switch the image to ghcr.io/operational-intelligence-inc/automata-whatsapp-server '
      + '(the tag and digest docker-compose.yml pins). Connections keep working until then. On a large message table, follow '
      + 'docs/whatsapp.md "Moving from stock Evolution 2.3.7" first.',
    )
  }
  if (identity.flavour === 'fork') reported.delete(server.name)
  return identity
}

/** Host only: a configured URL could carry credentials. */
function hostOf(url: string): string {
  try {
    return new URL(url).host
  }
  catch {
    return 'its configured URL'
  }
}
