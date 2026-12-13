import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'

/**
 * A GET to a user- or model-chosen URL, dialled at the address the host guard
 * approved. Shared by image sends (`send-image.ts`) and OAuth client metadata
 * documents (`oauth-clients.ts`); each words its own refusals.
 *
 * **Pinned.** `node:http` dials whatever `hostname` it is given, so the request
 * goes to the address `assertPublicUrl` approved, with the URL's host as SNI
 * and `Host` — no rebinding window between check and dial (the gap
 * `evolution.ts` documents for `$fetch` does not exist here). No agent, no
 * cookies, no redirects followed: a caller that follows them guards and pins
 * every hop again.
 *
 * **Bounded.** The caller's signal covers headers and body; the body is
 * counted as it arrives (`readCapped`) — `content-length` is a hint, refused
 * early when it already says too much, never trusted when it says little.
 */

/** Why a pinned fetch failed, for the caller to word. */
export class PinnedFetchError extends Error {
  constructor(
    readonly reason: 'unreachable' | 'timeout' | 'too-large' | 'cut-off',
    /** `too-large`: the size the server declared, when it declared one. */
    readonly declared?: number,
    /** `unreachable`: the socket error's code. */
    readonly code?: string,
  ) {
    super(reason)
  }
}

export interface PinnedGetOptions {
  /** The guard's label, which its 422 names. */
  label: string
  signal: AbortSignal
  headers: Record<string, string>
  /** Refuse private targets even where `NUXT_ALLOW_PRIVATE_TARGETS` allows them. */
  refusePrivate?: boolean
}

/**
 * One GET, dialled at the guard-approved address. Throws the guard's 422 for a
 * refused target, `PinnedFetchError` for a request that failed or timed out.
 */
export async function getPinned(url: URL, options: PinnedGetOptions): Promise<IncomingMessage> {
  // Guards http(s) only and refuses private and own-infrastructure addresses;
  // its 422 names the label.
  const { address } = await assertPublicUrl(url.href, options.label, { refusePrivate: options.refusePrivate })
  const host = url.hostname.replace(/^\[|\]$/g, '')
  const secure = url.protocol === 'https:'
  const request = secure ? httpsRequest : httpRequest

  return await new Promise<IncomingMessage>((resolve, reject) => {
    const req = request({
      method: 'GET',
      hostname: address,
      port: Number(url.port) || (secure ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      // Certificate checked against the name, not the address we dial.
      ...(secure && !isIP(host) && { servername: host }),
      headers: { host: url.host, 'accept-encoding': 'identity', ...options.headers },
      signal: options.signal,
      agent: false,
    }, resolve)
    req.on('error', (error) => {
      reject(options.signal.aborted
        ? new PinnedFetchError('timeout')
        : new PinnedFetchError('unreachable', undefined, (error as NodeJS.ErrnoException).code ?? error.message))
    })
    req.end()
  })
}

/** Read a response body, refusing it past `maxBytes` as it arrives. */
export async function readCapped(response: IncomingMessage, maxBytes: number, signal: AbortSignal): Promise<Buffer> {
  const declared = Number(response.headers['content-length'])
  if (Number.isFinite(declared) && declared > maxBytes) {
    response.destroy()
    throw new PinnedFetchError('too-large', declared)
  }
  const chunks: Buffer[] = []
  let size = 0
  try {
    for await (const chunk of response) {
      size += (chunk as Buffer).length
      if (size > maxBytes) {
        response.destroy()
        throw new PinnedFetchError('too-large')
      }
      chunks.push(chunk as Buffer)
    }
  }
  catch (error) {
    if (error instanceof PinnedFetchError) throw error
    throw new PinnedFetchError(signal.aborted ? 'timeout' : 'cut-off')
  }
  return Buffer.concat(chunks, size)
}
