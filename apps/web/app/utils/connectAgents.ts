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
export const CONNECT_AGENTS = ['claude', 'grok', 'muse', 'dots', 'claudeCode', 'grokBuild', 'other'] as const
export type ConnectAgent = typeof CONNECT_AGENTS[number]

export const CONNECT_AGENT_LABELS: Record<ConnectAgent, string> = {
  claude: 'Claude',
  grok: 'Grok Bot',
  muse: 'Meta Muse',
  dots: 'OpenAI Dots',
  claudeCode: 'Claude Code',
  grokBuild: 'Grok Build / Cursor',
  other: 'Something else',
}

/**
 * Each assistant's marks (assets/agent-icons); `other` has none and gets a
 * plug icon. Grok Build and Cursor are one choice: one product now, sharing
 * one config file.
 */
export const CONNECT_AGENT_ICONS: Record<ConnectAgent, readonly string[]> = {
  claude: [claudeIcon],
  grok: [grokBotIcon],
  muse: [museIcon],
  dots: [openaiIcon],
  claudeCode: [claudeCodeIcon],
  grokBuild: [grokIcon, cursorIcon],
  other: [],
}
