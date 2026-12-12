/**
 * THROWAWAY spike (#413): logs the token request's shape; never issues anything.
 *
 * Grants other than authorization_code / refresh_token get RFC 6749's
 * `unsupported_grant_type`, so a client that tries something first (Claude
 * sends a jwt-bearer assertion before anything else) can fall back. A JWT
 * assertion is logged by shape only: header alg/typ, claim names, iss and aud.
 * Never its subject, its other claim values or its signature.
 */
export default defineEventHandler(async (event) => {
  if (spikeCors(event)) return null
  const body = await readBody(event).catch(() => undefined) as Record<string, unknown> | undefined
  const grantType = typeof body?.grant_type === 'string' ? body.grant_type : undefined
  const clientId = typeof body?.client_id === 'string' ? body.client_id : undefined
  spikeLog(event, 'token', {
    contentType: getRequestHeader(event, 'content-type') ?? null,
    fields: body && typeof body === 'object' ? Object.keys(body).sort() : null,
    grantType: grantType ?? null,
    basicAuth: /^basic\s/i.test(getRequestHeader(event, 'authorization') ?? ''),
    clientIdKind: !clientId ? 'absent' : /^https:\/\//.test(clientId) ? 'url (CIMD)' : 'opaque (DCR)',
    clientIdUrl: clientId && /^https:\/\//.test(clientId) ? urlShape(clientId) : null,
    resource: urlShape(body?.resource),
    scope: typeof body?.scope === 'string' ? body.scope.slice(0, 200) : null,
    assertion: jwtShape(body?.assertion),
  })
  setResponseHeader(event, 'cache-control', 'no-store')
  setResponseStatus(event, 400)
  if (grantType !== 'authorization_code' && grantType !== 'refresh_token') {
    return { error: 'unsupported_grant_type', error_description: 'Only authorization_code and refresh_token are supported.' }
  }
  return { error: 'invalid_grant', error_description: 'OAuth spike: no codes are issued.' }
})

function jwtShape(value: unknown) {
  if (typeof value !== 'string') return null
  const parts = value.split('.')
  if (parts.length !== 3) return { jwt: false, length: value.length }
  const decode = (part: string): Record<string, unknown> | undefined => {
    try {
      const parsed = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
      return parsed && typeof parsed === 'object' ? parsed : undefined
    }
    catch {
      return undefined
    }
  }
  const header = decode(parts[0]!)
  const payload = decode(parts[1]!)
  const clip = (v: unknown) => (typeof v === 'string' ? v.slice(0, 200) : Array.isArray(v) ? v.slice(0, 5).map(x => String(x).slice(0, 200)) : null)
  return {
    jwt: true,
    alg: header?.alg ?? null,
    typ: header?.typ ?? null,
    claims: payload ? Object.keys(payload).sort() : null,
    iss: clip(payload?.iss),
    aud: clip(payload?.aud),
    clientIdClaim: clip(payload?.client_id),
    resourceClaim: clip(payload?.resource),
  }
}
