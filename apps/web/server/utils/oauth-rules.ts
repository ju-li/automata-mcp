import { createHash, timingSafeEqual } from 'node:crypto'

/**
 * The pure rules behind OAuth for MCP connectors (#413): which resource URLs,
 * redirect URIs and PKCE verifiers are acceptable. No Nuxt imports, so
 * `pnpm test:oauth` loads this file into plain Node.
 *
 * What the spike showed real clients send (comment on #413): every client
 * sends `resource` equal to the connector URL (`<issuer>/mcp/<connection id>`),
 * PKCE S256 and `state`, and no `scope`. Redirect URIs seen: fixed https
 * callbacks (ChatGPT, Claude.ai, Cursor) and `http://localhost:<random
 * port>/callback` (Claude Code, whose metadata document registers the URI
 * without a port), which is why loopback ports are not compared.
 */

/** Prefix of an OAuth access token. Accepted only in the `Authorization` header. */
export const OAUTH_ACCESS_PREFIX = 'amcp_at_'
/** Prefix of an OAuth refresh token. Never accepted at /mcp. */
export const OAUTH_REFRESH_PREFIX = 'amcp_rt_'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
/** Rows imported from PocketBase keep its 15-character ids. */
const POCKETBASE_ID = /^[a-z0-9]{15}$/

/**
 * Whether a path segment has the shape of a connection id. Only such a
 * segment is ever echoed back (metadata URLs, `resource`), so a token pasted
 * into the path, or anything else, never is.
 */
export function looksLikeConnectionId(segment: string | undefined): segment is string {
  return typeof segment === 'string' && (UUID.test(segment) || POCKETBASE_ID.test(segment))
}

/** A path segment carrying one of our credentials (`wamcp_…`, `amcp_…`). */
export function isTokenShaped(segment: string | undefined): boolean {
  return typeof segment === 'string' && (segment.startsWith('wamcp_') || segment.startsWith('amcp_'))
}

/** The issuer origin, or undefined when `appUrl` cannot be one. https, or http on loopback only. */
export function issuerFrom(appUrl: string | undefined): string | undefined {
  const raw = (appUrl ?? '').trim()
  if (!raw) return undefined
  let url: URL
  try {
    url = new URL(raw)
  }
  catch {
    return undefined
  }
  if (url.username || url.password) return undefined
  if (url.protocol === 'https:') return url.origin
  if (url.protocol === 'http:' && isLoopbackHost(url.hostname)) return url.origin
  return undefined
}

/**
 * The connector a `resource` value (RFC 8707) names, or undefined when it is
 * not one of ours. `<issuer>/mcp` names no connection (`instance` undefined);
 * `<issuer>/mcp/<connection id>` names that one.
 *
 * Normalised before comparing: host case and the default port come off through
 * the URL parser, a trailing slash is dropped. A query or fragment is refused
 * rather than ignored: no client sends one, and ignoring it would make two
 * different strings mean the same audience.
 */
export function parseResource(issuer: string, value: unknown): { resource: string, instance?: string } | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) return undefined
  let url: URL
  try {
    url = new URL(value)
  }
  catch {
    return undefined
  }
  if (url.origin !== issuer || url.username || url.password || url.search || url.hash) return undefined
  const path = url.pathname.replace(/\/+$/, '')
  if (path === '/mcp') return { resource: `${issuer}/mcp` }
  const match = /^\/mcp\/([^/]+)$/.exec(path)
  if (!match || !looksLikeConnectionId(match[1])) return undefined
  return { resource: `${issuer}/mcp/${match[1]}`, instance: match[1] }
}

/** The protected-resource metadata URL for a connector URL (RFC 9728 §3.1: path appended to the well-known prefix). */
export function protectedResourceMetadataUrl(issuer: string, instance: string | undefined): string {
  return `${issuer}/.well-known/oauth-protected-resource/mcp${instance ? `/${instance}` : ''}`
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'
}

/**
 * Schemes a redirect may never use: they run code, read local files, or are
 * not a redirect target at all. Anything else that is not http(s) is a
 * private-use scheme (RFC 8252 §7.1), which a native client claims.
 */
const REFUSED_SCHEMES = new Set([
  'javascript:', 'data:', 'file:', 'vbscript:', 'blob:', 'about:', 'filesystem:',
  'view-source:', 'ws:', 'wss:', 'ftp:', 'mailto:', 'tel:', 'sms:',
])

/**
 * Whether a client may register this redirect URI: https; http on a loopback
 * host (RFC 8252 §7.3); or a private-use scheme. Never a fragment, never
 * credentials, never one of `REFUSED_SCHEMES`.
 */
export function validRedirectUri(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) return false
  let url: URL
  try {
    url = new URL(value)
  }
  catch {
    return false
  }
  if (url.hash || value.includes('#') || url.username || url.password) return false
  if (url.protocol === 'https:') return url.hostname.length > 0
  if (url.protocol === 'http:') return isLoopbackHost(url.hostname)
  if (REFUSED_SCHEMES.has(url.protocol)) return false
  return /^[a-z][a-z0-9+.-]*:$/.test(url.protocol)
}

/**
 * Whether a redirect URI presented at authorize (or the token endpoint)
 * matches one the client registered. Exact string match, with one exception
 * (RFC 8252 §7.3): on a loopback http URI the port is not compared, since a
 * native client picks a free port per sign-in. Host, path and query still
 * must match exactly.
 */
export function redirectMatches(registered: readonly string[], presented: unknown): presented is string {
  if (!validRedirectUri(presented)) return false
  if (registered.includes(presented)) return true
  const url = new URL(presented)
  if (url.protocol !== 'http:' || !isLoopbackHost(url.hostname)) return false
  return registered.some((candidate) => {
    let reg: URL
    try {
      reg = new URL(candidate)
    }
    catch {
      return false
    }
    return reg.protocol === 'http:'
      && reg.hostname === url.hostname
      && reg.pathname === url.pathname
      && reg.search === url.search
  })
}

const PKCE_VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/
const PKCE_CHALLENGE = /^[A-Za-z0-9\-_]{43}$/

/** Whether a stored S256 challenge has the shape SHA-256 base64url gives (43 characters). */
export function validPkceChallenge(value: unknown): value is string {
  return typeof value === 'string' && PKCE_CHALLENGE.test(value)
}

/** RFC 7636 S256: BASE64URL(SHA256(verifier)) === challenge, compared in constant time. */
export function verifyPkceS256(verifier: unknown, challenge: string): boolean {
  if (typeof verifier !== 'string' || !PKCE_VERIFIER.test(verifier) || !validPkceChallenge(challenge)) return false
  const computed = Buffer.from(createHash('sha256').update(verifier).digest('base64url'))
  const expected = Buffer.from(challenge)
  return computed.length === expected.length && timingSafeEqual(computed, expected)
}
