/**
 * Which Evolution a server is, from its root answer (`GET /`, no auth).
 *
 * Automata v2.0 will work only with our fork, Automata WhatsApp Server, because the
 * app now depends on what the fork does and stock Evolution API does not (see
 * docs/whatsapp.md "Which Evolution", #308). Until then a deployment still
 * running stock Evolution API keeps working, and is told so: a startup log
 * line and a notice on each WhatsApp dashboard (`deployment-evolution-flavour.ts`).
 *
 * How the two tell apart, checked against both repositories:
 *
 *   - The fork from 3.6.11 answers `message: 'Welcome to the Automata WhatsApp
 *     Server, it is working!'`. Earlier fork releases kept stock's message.
 *   - Every fork release is 3.x (it started at 3.0.0); stock Evolution API is
 *     2.x (2.3.8 and 2.4.0 release candidates when this was written).
 *
 * So the message decides when it names the fork, the major version otherwise.
 * Anything else — no answer, no version, a shape this does not know — is
 * `unknown`, and nothing is said: a warning about a server we could not read
 * would be a guess. If stock ever ships a 3.x it reads as the fork here; the
 * message check is what keeps the current fork right in that case.
 *
 * No imports, no I/O, so `pnpm test:evolution-flavour` loads it in plain Node.
 */

export type EvolutionFlavour = 'fork' | 'stock' | 'unknown'

export interface EvolutionIdentity {
  flavour: EvolutionFlavour
  /** As the server reports it, only when it reads as a version: it is shown and logged. */
  version?: string
}

const FORK_MESSAGE = 'Automata WhatsApp Server'
const VERSION = /^(\d{1,4})\.\d{1,4}\.\d{1,4}(?:[-+][0-9A-Za-z.-]{1,20})?$/

export function identifyEvolution(root: unknown): EvolutionIdentity {
  if (typeof root !== 'object' || root === null || Array.isArray(root)) return { flavour: 'unknown' }
  const { message, version: rawVersion } = root as Record<string, unknown>

  const match = typeof rawVersion === 'string' ? VERSION.exec(rawVersion.trim()) : null
  const version = match ? rawVersion as string : undefined
  const withVersion = version ? { version: version.trim() } : {}

  if (typeof message === 'string' && message.includes(FORK_MESSAGE)) return { flavour: 'fork', ...withVersion }
  if (!match) return { flavour: 'unknown' }
  return { flavour: Number(match[1]) >= 3 ? 'fork' : 'stock', ...withVersion }
}
