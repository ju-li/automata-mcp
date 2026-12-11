/** THROWAWAY spike (#413): logs revocation calls; always 200 like RFC 7009. */
export default defineEventHandler(async (event) => {
  if (spikeCors(event)) return null
  const body = await readBody(event).catch(() => undefined) as Record<string, unknown> | undefined
  spikeLog(event, 'revoke', { fields: body && typeof body === 'object' ? Object.keys(body).sort() : null })
  return null
})
