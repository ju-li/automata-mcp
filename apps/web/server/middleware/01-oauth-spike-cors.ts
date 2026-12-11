/**
 * THROWAWAY spike (#413): answers CORS preflight for the OAuth endpoints, which
 * are registered for GET/POST only. Browser-based clients (MCP Inspector, maybe
 * claude.ai) preflight /oauth/token and /oauth/register; the log shows which.
 */
export default defineEventHandler((event) => {
  if (event.method !== 'OPTIONS') return
  const path = event.path.split('?')[0]!
  if (!path.startsWith('/oauth/') && !path.startsWith('/.well-known/oauth') && path !== '/.well-known/openid-configuration') return
  spikeCors(event)
  return null
})
