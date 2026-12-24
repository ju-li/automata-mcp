import type { InstanceKind } from './connection'

/**
 * What a connection is called inside the user's AI: the MCP server name in
 * Claude Code, Codex, Cursor and Grok CLI, and the connector name in chat
 * apps. One rule for the "Connect an AI" steps (ConnectInstructions.vue) and
 * the agent setup page (server/utils/agent-setup-prompt.ts), so following
 * both leaves one server, not two.
 *
 * From the connection's own name, because one organization holds several
 * connections, often of one kind: named by kind, a second WhatsApp connection
 * collided with the first (`claude mcp add` refuses, `codex mcp add` and a
 * Cursor `mcp.json` key replace), and two servers nobody can tell apart are no
 * better for the model, which sees tools as `mcp__<server>__…`.
 *
 * Import-free (the type import is erased), so plain Node tests it.
 */

/** A server name this rule makes: `automata-` and lowercase words, 40 characters at most. */
const SERVER_NAME = /^automata(?:-[a-z0-9]+)+$/
const MAX_NAME = 40

/**
 * The connection's name as a slug: accents dropped, anything but a-z and 0-9
 * a hyphen, a leading "automata" dropped (the prefix says it already). Empty
 * when nothing is left, which names in other scripts (中文, emoji) often are.
 */
export function connectorSlug(label: string | undefined): string {
  if (!label) return ''
  const slug = label
    .normalize('NFKD')
    .replace(/[\u0300-\u036F]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/^automata(?:-|$)/, '')
  return slug.slice(0, MAX_NAME - 'automata-'.length).replace(/-+$/, '')
}

/**
 * `automata-<slug of the connection's name>`, or, when the name gives no slug
 * (or is unknown), `automata-<kind>-<first six of the id>`: unique, and no
 * user text in it.
 */
export function connectorServerName(input: { label?: string, kind?: InstanceKind, id: string }): string {
  const slug = connectorSlug(input.label)
  if (slug) return `automata-${slug}`
  const short = input.id.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 6)
  return `automata-${input.kind ? `${input.kind}-` : ''}${short}`
}

/** Whether `value` is a name `connectorServerName` could have made. The setup page's check on its `name` parameter. */
export function isConnectorServerName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_NAME && SERVER_NAME.test(value)
}

/** The display name in chat apps' connector lists, where any text is fine: "Automata – Sales WhatsApp". */
export function connectorDisplayName(label: string | undefined): string | undefined {
  const name = label?.trim()
  return name ? `Automata – ${name}` : undefined
}
