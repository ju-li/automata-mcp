import { randomBytes } from 'node:crypto'

/**
 * THROWAWAY spike (#413): RFC 7591 registration that logs the request's shape
 * and answers a client id so the client goes on to /oauth/authorize. Nothing
 * is stored; the id is never checked.
 */
export default defineEventHandler(async (event) => {
  if (spikeCors(event)) return null
  const body = await readBody(event).catch(() => undefined) as Record<string, unknown> | undefined
  const redirectUris = Array.isArray(body?.redirect_uris) ? body.redirect_uris : []
  spikeLog(event, 'register', {
    contentType: getRequestHeader(event, 'content-type') ?? null,
    fields: body && typeof body === 'object' ? Object.keys(body).sort() : null,
    clientName: typeof body?.client_name === 'string' ? body.client_name.slice(0, 100) : null,
    clientUri: urlShape(body?.client_uri),
    redirectUris: redirectUris.slice(0, 10).map(urlShape),
    tokenEndpointAuthMethod: body?.token_endpoint_auth_method ?? null,
    grantTypes: body?.grant_types ?? null,
    responseTypes: body?.response_types ?? null,
    scope: typeof body?.scope === 'string' ? body.scope.slice(0, 200) : null,
    softwareId: typeof body?.software_id === 'string' ? body.software_id.slice(0, 100) : null,
  })
  setResponseStatus(event, 201)
  setResponseHeader(event, 'cache-control', 'no-store')
  return {
    client_id: `oac_spike_${randomBytes(8).toString('hex')}`,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name: typeof body?.client_name === 'string' ? body.client_name.slice(0, 100) : undefined,
    redirect_uris: redirectUris.filter(uri => typeof uri === 'string'),
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
  }
})
