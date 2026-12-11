/** THROWAWAY spike (#413): logged to learn whether clients probe the OIDC alias; same document. */
export default defineEventHandler((event) => {
  if (spikeCors(event)) return null
  spikeLog(event, 'openid-configuration')
  setResponseHeader(event, 'cache-control', 'no-store')
  return authorizationServerMetadata(spikeOrigin(event))
})
