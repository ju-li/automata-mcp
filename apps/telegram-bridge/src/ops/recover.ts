import { parseArgs } from 'node:util'
import { loadConfig } from '../config.ts'
import { connect } from '../db.ts'
import { describeError } from '../http-error.ts'
import type { RecoveryProgress } from '../sync/recovery.ts'

/**
 * Operator command: recover channel messages lost at restarts, account by account.
 * Run it inside the running bridge's container; the bridge does the work, this only
 * asks it to. Ctrl-C ends the runs it started.
 *
 *   node src/ops/recover.ts --restarts 2026-12-29T16:18:49Z,2026-12-30T00:07:51Z --all
 *   node src/ops/recover.ts --restarts … --sessions <id>,<id> --run
 *
 * Without `--run` it is a dry run: database reads only, nothing asked of Telegram.
 * One JSON line per account on stdout; `--messages` adds the recovered message
 * numbers. See docs/telegram.md "Messages lost at a restart".
 */

const { values } = parseArgs({
  options: {
    restarts: { type: 'string' },
    sessions: { type: 'string' },
    all: { type: 'boolean', default: false },
    run: { type: 'boolean', default: false },
    messages: { type: 'boolean', default: false },
  },
})
const list = (value: string | undefined) => (value ?? '').split(',').map(item => item.trim()).filter(Boolean)

const AT_ONCE = 3
const POLL_MS = 2_000
/** An account told to wait this long: stop asking for anyone. */
const HALT_WAIT_S = 300

const restarts = list(values.restarts)
const named = list(values.sessions)
if (restarts.length === 0 || values.all === (named.length > 0)) {
  console.error('Usage: node src/ops/recover.ts --restarts <ISO time>,… (--all | --sessions <id>,…) [--run] [--messages]')
  process.exit(2)
}

const config = loadConfig()
const base = `http://127.0.0.1:${config.port}/sessions`

async function linkedSessions(): Promise<string[]> {
  const sql = connect(config.databaseUrl)
  try {
    return (await sql<{ id: string }[]>`SELECT id FROM sessions WHERE session_enc IS NOT NULL AND revoked_at IS NULL ORDER BY id`).map(row => row.id)
  }
  finally {
    await sql.end({ timeout: 5 })
  }
}

async function call(method: 'GET' | 'POST' | 'DELETE', id: string, body?: unknown): Promise<RecoveryProgress> {
  const response = await fetch(`${base}/${id}/recover`, {
    method,
    headers: { 'authorization': `Bearer ${config.adminKey}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  })
  const answer = await response.json() as RecoveryProgress & { error?: string }
  if (!response.ok) throw new Error(`${response.status} ${answer.error ?? ''}`)
  return answer
}

const queue = named.length > 0 ? named : await linkedSessions()
const running = new Set<string>()
const total = { accounts: 0, refused: 0, missing: 0, requestsNeeded: 0, requests: 0, recovered: 0, absent: 0, failed: 0 }
let halted: string | undefined

/** Start no more accounts, and end the ones running after the request they are on. */
function halt(reason: string): void {
  if (halted) return
  halted = reason
  for (const id of running) void call('DELETE', id).catch(() => {})
}

async function worker(): Promise<void> {
  for (let id = queue.shift(); id !== undefined && !halted; id = queue.shift()) {
    try {
      running.add(id)
      let progress = await call('POST', id, { restarts, dryRun: !values.run })
      while (!progress.finishedAt) {
        await new Promise(resolve => setTimeout(resolve, POLL_MS))
        progress = await call('GET', id)
      }
      const { messages, ...counts } = progress
      console.log(JSON.stringify({ session: id, ...counts, ...(values.messages && { messages }) }))
      total.accounts++
      for (const key of ['missing', 'requestsNeeded', 'requests', 'recovered', 'absent', 'failed'] as const) total[key] += progress[key]
      if ((progress.waitSeconds ?? 0) > HALT_WAIT_S) halt(`Telegram asked an account to wait ${progress.waitSeconds}s`)
      if (progress.stopped === 'refused') halt(`Telegram refused an account (${progress.refusal})`)
      // Unlinked, or its connection replaced: look before going on.
      if (progress.stopped === 'disconnected') halt('an account was disconnected during its run')
    }
    catch (error) {
      total.refused++
      console.log(JSON.stringify({ session: id, error: describeError(error) }))
    }
    finally {
      running.delete(id)
    }
  }
}

// Ctrl-C ends the runs already started too, and still prints the total.
process.once('SIGINT', () => halt('interrupted'))

await Promise.all(Array.from({ length: AT_ONCE }, worker))
if (halted) console.error(`Stopped early: ${halted}. ${queue.length} accounts were not started.`)
console.log(JSON.stringify({ total, dryRun: !values.run }))
process.exit(halted ? 1 : 0)
