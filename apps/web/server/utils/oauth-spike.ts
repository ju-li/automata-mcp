import type { H3Event } from 'h3'

/**
 * THROWAWAY — OAuth discovery spike for #413. Never merge.
 *
 * Serves just enough of the OAuth discovery chain for MCP clients (ChatGPT,
 * Claude.ai, Claude Code, Cursor) to show us what they send: protected-resource
 * metadata, authorization-server metadata, a registration endpoint and an
 * authorize endpoint that only logs. No code or token is ever issued, nothing
 * is stored, and no secret is logged (no state/code_challenge values, no
 * client secrets, no Authorization header).
 *
 * The issuer is the request's own origin (forwarded host), not
 * NUXT_PUBLIC_APP_URL: a Railway PR environment inherits the base
 * environment's app URL, which would send clients to production.
 */
export function spikeOrigin(event: H3Event): string {
  return getRequestURL(event, { xForwardedHost: true, xForwardedProto: true }).origin
}

export function spikeLog(event: H3Event, label: string, fields: Record<string, unknown> = {}): void {
  const ua = getRequestHeader(event, 'user-agent') ?? ''
  console.info('[oauth-spike]', JSON.stringify({
    label,
    method: event.method,
    path: event.path.split('?')[0],
    origin: getRequestHeader(event, 'origin') ?? null,
    secFetchSite: getRequestHeader(event, 'sec-fetch-site') ?? null,
    userAgent: ua.slice(0, 200),
    ...fields,
  }))
}

/** CORS for the public OAuth endpoints: any origin, never credentials. Answers preflight. */
export function spikeCors(event: H3Event): boolean {
  setResponseHeaders(event, {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'authorization, content-type, mcp-protocol-version',
    'access-control-max-age': 600,
  })
  if (event.method === 'OPTIONS') {
    spikeLog(event, 'preflight', { requestHeaders: getRequestHeader(event, 'access-control-request-headers') ?? null })
    setResponseStatus(event, 204)
    return true
  }
  return false
}

/** A URL reduced to scheme + host + port + path: never its query or fragment. */
export function urlShape(value: unknown): string | null {
  if (typeof value !== 'string') return null
  try {
    const url = new URL(value)
    return `${url.protocol}//${url.host}${url.pathname}`.slice(0, 300)
  }
  catch {
    return `<unparseable, ${value.length} chars>`
  }
}

export function authorizationServerMetadata(issuer: string) {
  return {
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    registration_endpoint: `${issuer}/oauth/register`,
    revocation_endpoint: `${issuer}/oauth/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
    scopes_supported: [],
  }
}

/** RFC 9728 document for `/mcp` or `/mcp/<segment>`. The segment is echoed, never looked up. */
export function protectedResourceMetadata(event: H3Event, segment: string | undefined) {
  const issuer = spikeOrigin(event)
  setResponseHeader(event, 'cache-control', 'no-store')
  return {
    resource: segment ? `${issuer}/mcp/${segment}` : `${issuer}/mcp`,
    authorization_servers: [issuer],
    bearer_methods_supported: ['header'],
    scopes_supported: [],
  }
}
