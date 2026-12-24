import { parseInstanceKind } from '#shared/connection'

/**
 * Setup instructions for an AI agent: the user pastes "Fetch and follow the
 * instructions at <this URL>" into Claude Code, Codex, Cursor…, and the agent
 * adds Automata's MCP server to itself and starts the OAuth sign-in. The text
 * is built by `agentSetupPrompt()`, which carries the rules.
 *
 * Public and identical for everyone: no session, no database. The host in
 * the text is `oauthIssuer()` (from `NUXT_PUBLIC_APP_URL`), never the request's
 * Host. `?connection=<id>&kind=<kind>` (the "Connect an AI" dialog's link)
 * points the agent at that connection's URL; the id is never looked up, so the
 * answer says nothing about whether it exists. Anything malformed is refused
 * with a fixed message, never echoed: an agent executes this page.
 *
 * Only while OAuth is on: without it there is no sign-in to start, and the
 * token steps in the dialog are the way in.
 */
export default defineEventHandler((event) => {
  setResponseHeaders(event, {
    'content-type': 'text/markdown; charset=utf-8',
    'x-content-type-options': 'nosniff',
  })

  const origin = oauthIssuer()
  if (!origin) {
    setResponseStatus(event, 404)
    return 'Sign-in for AI agents is not turned on for this Automata server. Ask the user to connect from the "Connect an AI" dialog on their connection\'s page instead.\n'
  }

  const query = getQuery(event)
  // A repeated parameter arrives as an array, which neither check accepts.
  const connection = query.connection === undefined
    ? undefined
    : (typeof query.connection === 'string' && looksLikeConnectionId(query.connection) ? query.connection : null)
  const kind = query.kind === undefined ? undefined : (parseInstanceKind(query.kind) ?? null)
  if (connection === null || kind === null) {
    setResponseStatus(event, 400)
    return 'This setup link is malformed. Ask the user to copy it again from the "Connect an AI" dialog in Automata.\n'
  }

  setResponseHeader(event, 'cache-control', 'public, max-age=300')
  return agentSetupPrompt({ origin, connection, kind })
})
