import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  isTokenShaped,
  issuerFrom,
  looksLikeConnectionId,
  parseResource,
  protectedResourceMetadataUrl,
  redirectMatches,
  validRedirectUri,
  verifyPkceS256,
} from '../server/utils/oauth-rules.ts'

const ISSUER = 'https://app.example.com'
const ID = '0d6c1c1e-8d2b-4b55-9a1f-2f0b7e3c9a10'

test('issuer: https origin, http only on loopback', () => {
  assert.equal(issuerFrom('https://App.Example.com/some/path'), 'https://app.example.com')
  assert.equal(issuerFrom('https://app.example.com:443'), 'https://app.example.com')
  assert.equal(issuerFrom('http://localhost:3000'), 'http://localhost:3000')
  assert.equal(issuerFrom('http://127.0.0.1:3000'), 'http://127.0.0.1:3000')
  assert.equal(issuerFrom('http://app.example.com'), undefined)
  assert.equal(issuerFrom('https://user:pw@app.example.com'), undefined)
  assert.equal(issuerFrom(''), undefined)
  assert.equal(issuerFrom(undefined), undefined)
  assert.equal(issuerFrom('not a url'), undefined)
})

test('connection id shape: uuid or 15-char legacy id, never a token', () => {
  assert.ok(looksLikeConnectionId(ID))
  assert.ok(looksLikeConnectionId('abc123def456ghi'))
  assert.ok(!looksLikeConnectionId(ID.toUpperCase()))
  assert.ok(!looksLikeConnectionId('wamcp_abcdef'))
  assert.ok(!looksLikeConnectionId('amcp_at_abcdef'))
  assert.ok(!looksLikeConnectionId('abc123def456gh'))
  assert.ok(!looksLikeConnectionId(undefined))
  assert.ok(isTokenShaped('wamcp_x'))
  assert.ok(isTokenShaped('amcp_at_x'))
  assert.ok(isTokenShaped('amcp_rt_x'))
  assert.ok(!isTokenShaped(ID))
})

test('resource: bare /mcp and /mcp/<id>, normalised', () => {
  assert.deepEqual(parseResource(ISSUER, `${ISSUER}/mcp`), { resource: `${ISSUER}/mcp` })
  assert.deepEqual(parseResource(ISSUER, `${ISSUER}/mcp/`), { resource: `${ISSUER}/mcp` })
  assert.deepEqual(parseResource(ISSUER, `${ISSUER}/mcp/${ID}`), { resource: `${ISSUER}/mcp/${ID}`, instance: ID })
  assert.deepEqual(parseResource(ISSUER, `https://APP.example.com:443/mcp/${ID}/`), { resource: `${ISSUER}/mcp/${ID}`, instance: ID })
})

test('resource: refused shapes', () => {
  for (const value of [
    `${ISSUER}/mcp/wamcp_secret`,
    `${ISSUER}/mcp/amcp_at_secret`,
    `${ISSUER}/mcp/${ID}/extra`,
    `${ISSUER}/mcp/${ID}?x=1`,
    `${ISSUER}/mcp/${ID}#frag`,
    `${ISSUER}/other`,
    `https://evil.example.com/mcp/${ID}`,
    `http://app.example.com/mcp/${ID}`,
    `https://u:p@app.example.com/mcp/${ID}`,
    '',
    42,
    undefined,
    `${ISSUER}/mcp/${'a'.repeat(3000)}`,
  ]) {
    assert.equal(parseResource(ISSUER, value), undefined, String(value))
  }
})

test('protected resource metadata URL', () => {
  assert.equal(protectedResourceMetadataUrl(ISSUER, ID), `${ISSUER}/.well-known/oauth-protected-resource/mcp/${ID}`)
  assert.equal(protectedResourceMetadataUrl(ISSUER, undefined), `${ISSUER}/.well-known/oauth-protected-resource/mcp`)
})

test('redirect URIs seen in the spike are valid', () => {
  for (const uri of [
    'https://chatgpt.com/connector_platform_oauth_redirect',
    'https://claude.ai/api/mcp/auth_callback',
    'http://localhost:53172/callback',
    'http://localhost/callback',
    'http://127.0.0.1/callback',
    'https://www.cursor.com/agents/mcp/oauth/callback',
    'http://localhost:8787/callback',
    'cursor://anysphere.cursor-mcp/oauth/callback',
    'http://[::1]:4000/cb',
  ]) {
    assert.ok(validRedirectUri(uri), uri)
  }
})

test('redirect URIs refused', () => {
  for (const uri of [
    'http://example.com/callback',
    'https://example.com/cb#frag',
    'https://user:pw@example.com/cb',
    'javascript:alert(1)',
    'data:text/html,hi',
    'file:///etc/passwd',
    'vbscript:x',
    'blob:https://x/y',
    'not a url',
    '',
    42,
    `https://example.com/${'a'.repeat(3000)}`,
  ]) {
    assert.ok(!validRedirectUri(uri), String(uri))
  }
})

test('redirect matching: exact, loopback port ignored, path/host/query still exact', () => {
  const claudeCode = ['http://localhost/callback', 'http://127.0.0.1/callback']
  assert.ok(redirectMatches(claudeCode, 'http://localhost:53172/callback'))
  assert.ok(redirectMatches(claudeCode, 'http://127.0.0.1:9/callback'))
  assert.ok(!redirectMatches(claudeCode, 'http://localhost:53172/other'))
  assert.ok(!redirectMatches(claudeCode, 'http://localhost:53172/callback?x=1'))
  assert.ok(!redirectMatches(claudeCode, 'http://[::1]:53172/callback'))

  const web = ['https://claude.ai/api/mcp/auth_callback']
  assert.ok(redirectMatches(web, 'https://claude.ai/api/mcp/auth_callback'))
  assert.ok(!redirectMatches(web, 'https://claude.ai:8443/api/mcp/auth_callback'))
  assert.ok(!redirectMatches(web, 'https://claude.ai/api/mcp/auth_callback/'))
  assert.ok(!redirectMatches(web, 'https://evil.example/api/mcp/auth_callback'))
  assert.ok(!redirectMatches(web, 'javascript:alert(1)'))
  // An https registration never matches http on loopback, port aside.
  assert.ok(!redirectMatches(['https://localhost/cb'], 'http://localhost:1/cb'))
})

test('PKCE S256: RFC 7636 Appendix B vector', () => {
  const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'
  const challenge = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'
  assert.ok(verifyPkceS256(verifier, challenge))
  assert.ok(!verifyPkceS256(`${verifier.slice(0, -1)}Y`, challenge))
  assert.ok(!verifyPkceS256('short', challenge))
  assert.ok(!verifyPkceS256(`${verifier}!`, challenge))
  assert.ok(!verifyPkceS256(undefined, challenge))
  assert.ok(!verifyPkceS256(verifier, 'not-a-challenge'))
})
