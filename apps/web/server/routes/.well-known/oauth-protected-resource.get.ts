/** THROWAWAY spike (#413): root protected-resource metadata, logged to see who asks for it. */
export default defineEventHandler((event) => {
  if (spikeCors(event)) return null
  const issuer = spikeOrigin(event)
  spikeLog(event, 'protected-resource', { pathKind: 'root' })
  setResponseHeader(event, 'cache-control', 'no-store')
  return { resource: `${issuer}/mcp`, authorization_servers: [issuer], bearer_methods_supported: ['header'], scopes_supported: [] }
})
