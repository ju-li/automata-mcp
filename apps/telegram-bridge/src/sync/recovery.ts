import type { RestartHole, SyncStore } from './store.ts'

/**
 * Getting back channel messages a restart lost.
 *
 * Until #528, an update pushed right after a restart moved a channel's stored pts
 * past everything sent while the bridge was away. Those messages were never
 * stored and no gap was recorded, so nothing looks for them. What they leave is a
 * hole in the channel's message numbers around the restart.
 *
 * So: find the holes in the database, and ask Telegram for exactly those numbers.
 * A number it answers with nothing was deleted, and stays absent. Operator only
 * (`src/ops/recover.ts`), one run per session, never started by the bridge itself.
 *
 * - `channel_pts` is never written: live sync owns it.
 * - Messages younger than MIN_AGE_MS are left alone. The app's webhooks look back
 *   72 h for messages they have not sent, so a younger one would be delivered
 *   days late, and an automation could answer it.
 * - It gives way to live sync, and stops for the account at the first flood wait
 *   teleproto does not sit out by itself (over 60 s), and at any refusal that is
 *   not about one channel.
 */

/** Holes that overlap this stretch around a restart are the restart's. */
export const BEFORE_RESTART_MS = 6 * 60_000
export const AFTER_RESTART_MS = 15 * 60_000
/** The app's webhook look-back (`SCAN_LOOKBACK_MS`, 72 h) and an hour's scan on top. */
export const MIN_AGE_MS = 73 * 3_600_000
/** A longer hole is not a restart's (an account that was away): counted, not fetched. */
export const MAX_HOLE = 500
/** Telegram's limit for one request. */
const IDS_PER_REQUEST = 100
export const REQUESTS_PER_DAY = 300

export interface Pacing {
  /** Between two requests, plus up to a third at random. */
  delayMs: number
  /** Between looks at whether live sync is calm. */
  calmPollMs: number
  /** Not calm for this long: stop, and leave it to another run. */
  calmTimeoutMs: number
  /** After a request or write that failed. */
  retryMs: readonly number[]
}

export const PACING: Pacing = { delayMs: 3_000, calmPollMs: 5_000, calmTimeoutMs: 15 * 60_000, retryMs: [10_000, 30_000] }

export type RecoveryStop =
  /** Everything was asked for (or, on a dry run, counted). */
  | 'done'
  /** REQUESTS_PER_DAY reached. */
  | 'daily_limit'
  /** Telegram asked this account to wait; see `waitSeconds`. */
  | 'flood_wait'
  /** Telegram refused the account, not one channel (frozen, signed out); see `refusal`. */
  | 'refused'
  /** Live sync, or the process, was not calm for `calmTimeoutMs`. */
  | 'busy'
  /** The connection was replaced or closed, or the account unlinked. */
  | 'disconnected'
  | 'cancelled'
  | 'failed'

export interface RecoveryProgress {
  dryRun: boolean
  startedAt: string
  finishedAt?: string
  stopped?: RecoveryStop
  waitSeconds?: number
  /** Telegram's name for why. */
  refusal?: string
  restarts: number
  /** Channels with something to ask for, and the numbers missing in them. */
  channels: number
  missing: number
  /** Holes over MAX_HOLE, and the numbers in them. Not asked for. */
  oversized: { holes: number, missing: number }
  /** Requests a whole run takes. */
  requestsNeeded: number
  requests: number
  /** Numbers asked for so far = recovered + absent + outsideHistory. */
  asked: number
  recovered: number
  /** Telegram has no such message any more. */
  absent: number
  /** Older than the history this session may keep. */
  outsideHistory: number
  /** Could not be fetched or written after retries; the chat's gap is recorded. */
  failed: number
  /** Channels Telegram no longer lets the account read. */
  inaccessible: number
  /** What was stored, by chat, so a run can be checked. Numbers only, never text. */
  messages: Record<string, number[]>
}

/** What a run needs from the session's sync (`SessionSync`). */
export interface RecoverySource {
  readonly ended: boolean
  /** Nothing of live sync is waiting. */
  calm(): boolean
  /** Fetch these messages of one channel and store them. Throws what Telegram or the database threw. */
  fetchMissing(chatId: string, accessHash: string, ids: readonly number[]): Promise<{ recovered: number[], outsideHistory: number }>
}

export type FetchFailure =
  | { kind: 'flood', seconds: number }
  /** This channel only. */
  | { kind: 'inaccessible' }
  | { kind: 'refused', message: string }
  /** Worth another try. */
  | { kind: 'other', message: string }

export interface RecoveryOptions {
  sessionId: string
  restarts: readonly Date[]
  store: Pick<SyncStore, 'restartHoles' | 'setGap'>
  /** How far back this session's history may reach. */
  days: number
  /** Absent: a dry run. Nothing is asked of Telegram and nothing is written. */
  source?: RecoverySource
  classify: (error: unknown) => FetchFailure
  /** Takes one request from today's allowance, if there is one. */
  takeRequest: () => boolean
  /** The process has not stalled lately. */
  processCalm: () => boolean
  signal: AbortSignal
  pacing?: Pacing
}

export function newProgress(restarts: number, dryRun: boolean): RecoveryProgress {
  return {
    dryRun, startedAt: new Date().toISOString(), restarts, channels: 0, missing: 0, oversized: { holes: 0, missing: 0 },
    requestsNeeded: 0, requests: 0, asked: 0, recovered: 0, absent: 0, outsideHistory: 0, failed: 0, inaccessible: 0, messages: {},
  }
}

/** Runs to its end, keeping `progress` up to date. Never throws. */
export async function recover(options: RecoveryOptions, progress: RecoveryProgress): Promise<void> {
  try {
    progress.stopped = await run(options, progress)
  }
  catch (error) {
    progress.stopped = 'failed'
    const failure = options.classify(error)
    console.error(`[recovery] ${options.sessionId}: ${'message' in failure ? failure.message : failure.kind}`)
  }
  progress.finishedAt = new Date().toISOString()
  console.info(
    `[recovery] ${options.sessionId}: ${progress.stopped}${progress.dryRun ? ' (dry run)' : ''}; ${progress.missing} missing in `
    + `${progress.channels} channels; ${progress.requests} requests, ${progress.recovered} recovered, ${progress.absent} deleted, `
    + `${progress.failed} failed`,
  )
}

async function run(options: RecoveryOptions, progress: RecoveryProgress): Promise<RecoveryStop> {
  const { store, source, signal } = options
  const pacing = options.pacing ?? PACING
  const now = Date.now()
  const holes: RestartHole[] = []
  // One restart per query: each is a few index probes per channel, and the
  // database's statement timeout bounds every one on its own.
  for (const restart of options.restarts) {
    if (signal.aborted) return 'cancelled'
    if (source?.ended) return 'disconnected'
    holes.push(...await store.restartHoles({
      from: new Date(restart.getTime() - BEFORE_RESTART_MS),
      to: new Date(restart.getTime() + AFTER_RESTART_MS),
      notBefore: new Date(now - options.days * 86_400_000),
      notAfter: new Date(now - MIN_AGE_MS),
    }))
  }

  const channels = missingByChannel(holes, progress)
  progress.channels = channels.size
  for (const { ids } of channels.values()) {
    progress.missing += ids.length
    progress.requestsNeeded += Math.ceil(ids.length / IDS_PER_REQUEST)
  }
  if (!source) return 'done'

  for (const [chatId, { accessHash, ids }] of channels) {
    for (let at = 0; at < ids.length; at += IDS_PER_REQUEST) {
      const page = ids.slice(at, at + IDS_PER_REQUEST)
      const outcome = await ask(chatId, accessHash, page)
      if (outcome === 'inaccessible') {
        progress.inaccessible++
        break
      }
      if (outcome !== undefined) return outcome
    }
  }
  return 'done'

  /** One page, tried again after each of `retryMs`. Answers why the run is over, if it is. */
  async function ask(chatId: string, accessHash: string, page: number[]): Promise<RecoveryStop | 'inaccessible' | undefined> {
    for (let attempt = 0; ; attempt++) {
      const stop = await untilCalm()
      if (stop) return stop
      if (!options.takeRequest()) return 'daily_limit'
      progress.requests++
      try {
        const { recovered, outsideHistory } = await source!.fetchMissing(chatId, accessHash, page)
        progress.asked += page.length
        progress.recovered += recovered.length
        progress.outsideHistory += outsideHistory
        progress.absent += page.length - recovered.length - outsideHistory
        if (recovered.length > 0) (progress.messages[chatId] ??= []).push(...recovered)
        await pause(pacing.delayMs * (1 + Math.random() / 3))
        return undefined
      }
      catch (error) {
        if (source!.ended) return 'disconnected'
        const failure = options.classify(error)
        if (failure.kind === 'flood') {
          progress.waitSeconds = failure.seconds
          return 'flood_wait'
        }
        if (failure.kind === 'inaccessible') return 'inaccessible'
        if (failure.kind === 'refused') {
          progress.refusal = failure.message
          return 'refused'
        }
        const wait = pacing.retryMs[attempt]
        console.warn(`[recovery] ${options.sessionId}: could not recover ${page.length} messages of ${chatId} (${failure.message})${wait === undefined ? '; recording a gap' : ''}`)
        if (wait === undefined) {
          progress.failed += page.length
          await store.setGap(chatId)
          return undefined
        }
        await pause(wait)
      }
    }
  }

  async function untilCalm(): Promise<RecoveryStop | undefined> {
    for (const deadline = Date.now() + pacing.calmTimeoutMs; ;) {
      if (signal.aborted) return 'cancelled'
      if (source!.ended) return 'disconnected'
      if (source!.calm() && options.processCalm()) return undefined
      if (Date.now() >= deadline) return 'busy'
      await pause(pacing.calmPollMs)
    }
  }

  /** Cut short by a cancel, which the next `untilCalm` answers. */
  function pause(ms: number): Promise<void> {
    if (signal.aborted) return Promise.resolve()
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer)
        signal.removeEventListener('abort', done)
        resolve()
      }
      const timer = setTimeout(done, ms)
      timer.unref()
      signal.addEventListener('abort', done, { once: true })
    })
  }
}

/** The numbers to ask for, once each: restarts close together find the same hole. */
function missingByChannel(holes: readonly RestartHole[], progress: RecoveryProgress): Map<string, { accessHash: string, ids: number[] }> {
  const found = new Map<string, { accessHash: string, ids: Set<number>, oversized: Set<number> }>()
  for (const hole of holes) {
    const channel = found.get(hole.chat_id) ?? { accessHash: hole.access_hash, ids: new Set(), oversized: new Set() }
    found.set(hole.chat_id, channel)
    const size = hole.next_id - hole.previous_id - 1
    if (size > MAX_HOLE) {
      if (!channel.oversized.has(hole.previous_id)) {
        channel.oversized.add(hole.previous_id)
        progress.oversized.holes++
        progress.oversized.missing += size
      }
      continue
    }
    for (let id = hole.previous_id + 1; id < hole.next_id; id++) channel.ids.add(id)
  }
  const channels = new Map<string, { accessHash: string, ids: number[] }>()
  for (const [chatId, { accessHash, ids }] of found) {
    if (ids.size > 0) channels.set(chatId, { accessHash, ids: [...ids].sort((a, b) => a - b) })
  }
  return channels
}
