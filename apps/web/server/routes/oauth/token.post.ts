/** THROWAWAY spike (#413): logs the token request's shape; never issues anything. */
export default defineEventHandler(async (event) => {
  if (spikeCors(event)) return null
  const body = await readBody(event).catch(() => undefined) as Record<string, unknown> | undefined
  spikeLog(event, 'token', {
    contentType: getRequestHeader(event, 'content-type') ?? null,
    fields: body && typeof body === 'object' ? Object.keys(body).sort() : null,
    grantType: body?.grant_type ?? null,
    basicAuth: /^basic\s/i.test(getRequestHeader(event, 'authorization') ?? ''),
    resource: urlShape(body?.resource),
  })
  setResponseStatus(event, 400)
  setResponseHeader(event, 'cache-control', 'no-store')
  return { error: 'invalid_grant', error_description: 'OAuth spike: no codes are issued.' }
})
