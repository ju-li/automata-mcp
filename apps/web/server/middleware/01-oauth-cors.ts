/**
 * CORS preflight for OAuth's public documents. Answered only while OAuth is on;
 * otherwise falls through to whatever answered before. Grants nothing: every
 * document is public and nothing here reads a cookie. See server/utils/oauth.ts.
 */
export default defineEventHandler((event) => {
  if (event.method !== 'OPTIONS') return
  const [pathname = ''] = event.path.split('?')
  if (!pathname.startsWith('/.well-known/oauth-') && pathname !== '/.well-known/openid-configuration') return
  if (!oauthIssuer()) return
  setOAuthCors(event)
  setResponseStatus(event, 204)
  return ''
})
