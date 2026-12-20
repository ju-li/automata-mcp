import claudeIcon from '~/assets/agent-icons/claude.svg?raw'
import claudeCodeIcon from '~/assets/agent-icons/claude-code.svg?raw'
import cursorIcon from '~/assets/agent-icons/cursor.svg?raw'
import grokIcon from '~/assets/agent-icons/grok.svg?raw'
import grokBotIcon from '~/assets/agent-icons/grok-bot.svg?raw'
import museIcon from '~/assets/agent-icons/muse.svg?raw'
import openaiIcon from '~/assets/agent-icons/openai.svg?raw'

/**
 * The AI assistants we write connection steps for. Order = the order the
 * "Which AI do you use?" picker lists them (by how often each is used). Steps
 * follow the getautomata.app/blog guides; ConnectInstructions renders one.
 */
export const CONNECT_AGENTS = ['claude', 'chatgpt', 'grok', 'muse', 'dots', 'claudeCode', 'cursor', 'grokCli', 'other'] as const
export type ConnectAgent = typeof CONNECT_AGENTS[number]

/**
 * How the picker groups them. `other` is in no group: the picker offers it as
 * a link under the groups.
 */
export const CONNECT_AGENT_GROUPS: readonly { title: string, agents: readonly ConnectAgent[] }[] = [
  { title: 'Chat apps', agents: ['claude', 'chatgpt'] },
  { title: 'AI agents', agents: ['grok', 'muse', 'dots'] },
  { title: 'Coding tools', agents: ['claudeCode', 'cursor', 'grokCli'] },
]

export const CONNECT_AGENT_LABELS: Record<ConnectAgent, string> = {
  claude: 'Claude',
  chatgpt: 'ChatGPT',
  grok: 'Grok Bot',
  muse: 'Meta Muse',
  dots: 'OpenAI Dots',
  claudeCode: 'Claude Code',
  cursor: 'Cursor / Grok Build',
  grokCli: 'Grok CLI',
  other: 'Something else',
}

/**
 * Stand-in for OpenAI Dots until its official mark is added: lucide's
 * `ellipsis` (ISC), so Dots does not wear ChatGPT's logo.
 */
const DOTS_PLACEHOLDER_ICON = '<svg aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg"><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/></svg>'

/**
 * Each assistant's marks (assets/agent-icons); `other` has none and gets a
 * plug icon. Cursor was renamed Grok Build, so they are one choice; Grok CLI
 * (`grok mcp add`) is a different tool.
 */
export const CONNECT_AGENT_ICONS: Record<ConnectAgent, readonly string[]> = {
  claude: [claudeIcon],
  chatgpt: [openaiIcon],
  grok: [grokBotIcon],
  muse: [museIcon],
  dots: [DOTS_PLACEHOLDER_ICON],
  claudeCode: [claudeCodeIcon],
  cursor: [cursorIcon, grokIcon],
  grokCli: [grokIcon],
  other: [],
}
