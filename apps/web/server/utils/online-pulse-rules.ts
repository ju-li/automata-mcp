/**
 * Which WhatsApp connections get the daily online pulse, from
 * `NUXT_WHATSAPP_ONLINE_PULSE`. No imports, so `pnpm test:online-pulse` loads
 * it directly. See online-pulse.ts.
 *
 * `off` (default), `on` (every linked connection), or connection ids separated
 * by commas, to try it on a few. Anything else is off: a typo must not make
 * every account on the server show up as online.
 */
export type OnlinePulseMode =
  | { mode: 'off', invalid?: true }
  | { mode: 'on' }
  | { mode: 'some', ids: string[] }

/** A uuid, or the 15-character id of an imported row. */
const CONNECTION_ID = /^(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[a-z0-9]{15})$/

export function parseOnlinePulse(value: unknown): OnlinePulseMode {
  const text = String(value ?? '').trim().toLowerCase()
  if (!text || text === 'off') return { mode: 'off' }
  if (text === 'on') return { mode: 'on' }
  const ids = text.split(',').map(id => id.trim()).filter(Boolean)
  if (!ids.length || !ids.every(id => CONNECTION_ID.test(id))) return { mode: 'off', invalid: true }
  return { mode: 'some', ids: [...new Set(ids)] }
}

/** Whether the daily pulse covers this connection, so nobody has to press the button. */
export function pulsesAutomatically(setting: OnlinePulseMode, id: string): boolean {
  return setting.mode === 'on' || (setting.mode === 'some' && setting.ids.includes(id))
}
