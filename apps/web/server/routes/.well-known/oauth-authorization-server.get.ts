/** THROWAWAY spike (#413): RFC 8414 metadata. See oauth-spike.ts. */
export default defineEventHandler((event) => {
  if (spikeCors(event)) return null
  spikeLog(event, 'as-metadata')
  setResponseHeader(event, 'cache-control', 'no-store')
  return authorizationServerMetadata(spikeOrigin(event))
})
