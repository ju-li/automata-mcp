/**
 * THROWAWAY spike (#413): RFC 9728 metadata for bare /mcp.
 *
 * Static route on purpose: @nuxtjs/mcp-toolkit 0.19 registers a 404 stub for
 * `/.well-known/oauth-protected-resource/**`, which beats a catch-all here but
 * not a static or named-param route.
 */
export default defineEventHandler((event) => {
  if (spikeCors(event)) return null
  spikeLog(event, 'protected-resource', { pathKind: 'mcp' })
  return protectedResourceMetadata(event, undefined)
})
