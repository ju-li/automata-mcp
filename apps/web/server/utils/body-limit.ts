import type { H3Event } from 'h3'

/**
 * Request body size caps. Nothing upstream sets one — Nitro's node server is a
 * bare `node:http` server and the repo ships no proxy — and h3's `readRawBody`
 * buffers until `end`, after which JSON parsing costs ~21x the body in heap.
 * One anonymous login body of a few hundred MiB would take the whole process
 * (every tenant's UI, /mcp, webhooks, scheduled tasks) down with it.
 *
 * So every body is read through `readCappedBody`, which refuses an oversized
 * `Content-Length` before reading a byte and stops a chunked body the moment it
 * passes the cap. It stores its promise where h3 caches the raw body, so every
 * later reader — `readBody`, `readRawBody`, the MCP toolkit's `toWebRequest` —
 * replays the capped buffer instead of attaching its own unbounded listener.
 */

/** Default for `/api/**`: every schema there fits in a few KiB (a passkey response is the largest). */
export const API_BODY_LIMIT = 64 * 1024
/** Token create / scope edit: `chat_jids` and `table_names` are unbounded lists the picker fills. */
export const SCOPE_BODY_LIMIT = 1024 * 1024
/**
 * Evolution and bridge webhooks. Every delivery these routes act on is a few KiB
 * (a state change, a rename, one message). The exception is Evolution's
 * `groups.update` after a full group fetch, which Baileys makes whenever
 * WhatsApp marks the account's groups dirty: every group's metadata,
 * participants included, megabytes on an account in hundreds of groups. Those
 * get `LARGE_WEBHOOK_BODY_LIMIT` when there is room (`evolutionBodyLimit`), and
 * are otherwise discarded (`WEBHOOK_DISCARD_LIMIT`).
 */
export const WEBHOOK_BODY_LIMIT = 256 * 1024
/** One Evolution delivery whose sender proved the webhook secret: 900 groups of 60 members is ~5 MiB. */
export const LARGE_WEBHOOK_BODY_LIMIT = 16 * 1024 * 1024
/** All such deliveries being handled at once in this process. Parsed, one costs about its own size again. */
export const LARGE_WEBHOOK_BUDGET = 64 * 1024 * 1024
/**
 * Most of an oversized Evolution delivery that is read and thrown away so it can
 * be acknowledged. Evolution retries a 413 ten times (#503), and answering
 * before the body has arrived resets the connection, which it retries as well.
 * Bandwidth, not memory: only `DISCARDED_HEAD_BYTES` are kept.
 */
export const WEBHOOK_DISCARD_LIMIT = 64 * 1024 * 1024
/** Kept of a discarded body, to say in the log what it was. */
const DISCARDED_HEAD_BYTES = 2048
/**
 * /mcp, applied after the token authenticates. `create-email-draft` takes 100 000
 * characters of body (up to 6 bytes each once JSON-escaped), `run-query` 20 000.
 */
export const MCP_BODY_LIMIT = 2 * 1024 * 1024
/** OAuth token, registration and revocation: a few form fields or a short JSON document. */
export const OAUTH_BODY_LIMIT = 16 * 1024

const RawBodySymbol = Symbol.for('h3RawBody')
const PAYLOAD_METHODS = new Set(['PATCH', 'POST', 'PUT', 'DELETE'])

/** The cap for a non-MCP path. MCP is capped separately, after auth. */
export function bodyLimitFor(path: string): number {
  const [pathname = ''] = path.split('?')
  if (pathname.startsWith('/api/webhook/')) return WEBHOOK_BODY_LIMIT
  if (pathname.startsWith('/oauth/')) return OAUTH_BODY_LIMIT
  if (/^\/api\/instances\/[^/]+\/tokens\/?$/.test(pathname)) return SCOPE_BODY_LIMIT
  if (/^\/api\/tokens\/[^/]+\/?$/.test(pathname)) return SCOPE_BODY_LIMIT
  return API_BODY_LIMIT
}

function tooLarge(event: H3Event, limit: number) {
  // The rest of the body is never read, so the connection cannot be reused.
  event.node.res.setHeader('connection', 'close')
  return createError({
    statusCode: 413,
    statusMessage: 'Payload Too Large',
    message: `Request body is larger than ${limit} bytes`,
  })
}

let largeWebhookBytes = 0

/**
 * The cap for one delivery on Evolution's webhook route, called after the secret
 * check. Above `WEBHOOK_BODY_LIMIT` it is granted only when a secret is
 * configured — without one, anyone could fill the budget — and while the budget
 * has room, which is held until the response is done. Otherwise the ordinary
 * cap applies and the delivery is discarded, not refused.
 */
export function evolutionBodyLimit(event: H3Event): number {
  const { webhookSecret } = useRuntimeConfig()
  const { headers } = event.node.req
  // Without a usable length the body could be anything up to the cap.
  const size = headers['transfer-encoding'] ? LARGE_WEBHOOK_BODY_LIMIT : Number(headers['content-length'])
  if (!webhookSecret || !(size > WEBHOOK_BODY_LIMIT && size <= LARGE_WEBHOOK_BODY_LIMIT)) return WEBHOOK_BODY_LIMIT
  if (largeWebhookBytes + size > LARGE_WEBHOOK_BUDGET) return WEBHOOK_BODY_LIMIT
  largeWebhookBytes += size
  event.node.res.once('close', () => { largeWebhookBytes -= size })
  return size
}

/** A body over its limit that was read to the end and thrown away. */
export interface DiscardedBody {
  bytes: number
  /** The first bytes, as text. Unparsed and untrusted. */
  head: string
}

/**
 * Read the request body into h3's raw-body cache, holding it to `limit` bytes.
 * Throws 413 when the body is larger. A no-op for methods without a body and
 * for a body already read (it was read through here, under a cap).
 *
 * With `discardUpTo`, a body over `limit` but within that many bytes is read to
 * its end without being kept, and described in the answer instead of refused.
 * Later readers would see an empty body, so the caller must answer the request.
 */
export async function readCappedBody(
  event: H3Event,
  limit: number,
  { discardUpTo = limit }: { discardUpTo?: number } = {},
): Promise<DiscardedBody | undefined> {
  if (!PAYLOAD_METHODS.has(event.method)) return
  const req = event.node.req as typeof event.node.req & { [RawBodySymbol]?: Promise<Buffer> }
  if (req[RawBodySymbol]) {
    await req[RawBodySymbol]
    return
  }

  const declared = req.headers['content-length']
  const chunked = /\bchunked\b/i.test(String(req.headers['transfer-encoding'] ?? ''))
  if (declared !== undefined && !chunked) {
    const length = Number(declared)
    if (!Number.isSafeInteger(length) || length < 0) {
      throw createError({ statusCode: 400, statusMessage: 'Bad Request', message: 'Invalid Content-Length' })
    }
    if (length > discardUpTo) throw tooLarge(event, limit)
    // Same test h3 makes: no body at all leaves the cache empty, as before.
    if (length === 0) return
  }
  else if (!chunked) {
    return
  }

  const reading = new Promise<Buffer | DiscardedBody>((resolve, reject) => {
    let chunks: Buffer[] = []
    let size = 0
    let head: string | undefined
    const onData = (chunk: Buffer) => {
      size += chunk.length
      if (size > discardUpTo) {
        cleanup()
        chunks = []
        reject(tooLarge(event, limit))
        return
      }
      if (head !== undefined) return
      chunks.push(chunk)
      if (size > limit) {
        head = Buffer.concat(chunks).toString('utf8', 0, DISCARDED_HEAD_BYTES)
        chunks = []
      }
    }
    const onEnd = () => {
      cleanup()
      resolve(head === undefined ? Buffer.concat(chunks) : { bytes: size, head })
    }
    const onError = (error: Error) => {
      cleanup()
      reject(error)
    }
    const cleanup = () => {
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('error', onError)
    }
    req.on('data', onData).on('end', onEnd).on('error', onError)
  })
  // Set before the first await, so no other reader attaches its own listener.
  req[RawBodySymbol] = reading.then(body => Buffer.isBuffer(body) ? body : Buffer.alloc(0))
  // `reading` carries the failure to the caller; this copy must not go unhandled.
  req[RawBodySymbol].catch(() => {})
  const body = await reading
  return Buffer.isBuffer(body) ? undefined : body
}
