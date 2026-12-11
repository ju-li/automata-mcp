/**
 * THROWAWAY spike (#413): logs which parameters a client sends to the
 * authorization endpoint and shows a page saying so. Never redirects (the
 * redirect URI is unvalidated here) and never issues a code. `state` and the
 * PKCE challenge are logged only as present/absent and length.
 */
export default defineEventHandler((event) => {
  const query = getQuery(event)
  const str = (key: string) => (typeof query[key] === 'string' ? query[key] as string : undefined)
  const clientId = str('client_id')
  spikeLog(event, 'authorize', {
    params: Object.keys(query).sort(),
    responseType: str('response_type') ?? null,
    clientIdKind: !clientId ? 'absent' : /^https:\/\//.test(clientId) ? 'url (CIMD)' : 'opaque (DCR)',
    clientIdUrl: clientId && /^https:\/\//.test(clientId) ? urlShape(clientId) : null,
    redirectUri: urlShape(str('redirect_uri')),
    resource: urlShape(str('resource')),
    scope: str('scope')?.slice(0, 200) ?? null,
    state: str('state') ? { present: true, length: str('state')!.length } : { present: false },
    codeChallenge: str('code_challenge') ? { present: true, length: str('code_challenge')!.length } : { present: false },
    codeChallengeMethod: str('code_challenge_method') ?? null,
    prompt: str('prompt') ?? null,
  })
  setResponseHeaders(event, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-frame-options': 'DENY',
    'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
  })
  return '<!doctype html><meta charset="utf-8"><title>Automata OAuth spike</title>'
    + '<p>OAuth spike: this sign-in request was logged for testing. Nothing was issued; you can close this tab.</p>'
})
