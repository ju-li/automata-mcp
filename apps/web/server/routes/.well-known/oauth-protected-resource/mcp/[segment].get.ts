/** THROWAWAY spike (#413): RFC 9728 metadata for /mcp/<connection id>. See ../mcp.get.ts. */
export default defineEventHandler((event) => {
  if (spikeCors(event)) return null
  const segment = getRouterParam(event, 'segment')
  const tokenShaped = segment !== undefined && /^(wamcp_|amcp_)/.test(segment)
  spikeLog(event, 'protected-resource', { pathKind: tokenShaped ? 'mcp/<token>' : 'mcp/<id>' })
  return protectedResourceMetadata(event, tokenShaped ? undefined : segment)
})
