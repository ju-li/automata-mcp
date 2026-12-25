import { Api, TelegramClient } from 'teleproto'

/**
 * teleproto's client, telling the syncer which channels Telegram gave up on.
 *
 * A common difference can answer `updateChannelTooLong` for a channel: Telegram
 * has more for it than it will list. Up to 1.229.0 teleproto dispatched that
 * update; since 1.229.1 it keeps it and fetches the channel itself — from the
 * channel's *current* pts when it saw no update for it in this process, so what
 * was missed (edits and deletions above all) is dropped without a word. We hold
 * a pts for every tracked channel (`chats.channel_pts`), so the notice is read
 * here, off the answer, and the syncer's own catch-up fetches from there.
 *
 * Rests on teleproto fetching differences through `client.invoke`;
 * `pnpm test:telegram-updates` runs the real client and fails if a bump changes that.
 */
export class BridgeClient extends TelegramClient {
  /** Called before teleproto acts on the difference that carried the notice. */
  onChannelTooLong: ((update: Api.UpdateChannelTooLong) => void) | undefined

  override async invoke<R extends Api.AnyRequest>(request: R, dcId?: number, options?: Api.ApiCallOptions): Promise<R['__response']> {
    const answer: unknown = await super.invoke(request, dcId, options)
    if (this.onChannelTooLong && (answer instanceof Api.updates.Difference || answer instanceof Api.updates.DifferenceSlice)) {
      for (const update of answer.otherUpdates) {
        if (update instanceof Api.UpdateChannelTooLong) this.onChannelTooLong(update)
      }
    }
    return answer as R['__response']
  }
}
