import type { DataSource } from 'typeorm';
import { CinemaTitle } from './entities/cinema-title.entity';
import type { MuxService } from './mux.service';

export type PlaybackRevocationOutcome = 'revoked' | 'nothing_to_revoke';

/**
 * SEC-127: a taken down title must not keep a Mux playback id, or every
 * signed URL minted before the take down keeps streaming off platform until
 * its token expires (up to 12 hours).
 *
 * Locks the title row, and when the title is still removed and still holds
 * a playback id, deletes that id at Mux and clears `mux_playback_id`. The
 * Mux call runs under the row lock, so a restore waits for it and then
 * mints a fresh id; a restore that won the lock first leaves the title
 * visible, and this answers `nothing_to_revoke`.
 *
 * Throws when Mux does not confirm the deletion: the id stays stored, which
 * is the marker the hourly reconciliation sweep retries on.
 */
export async function revokeRemovedTitlePlayback(
  dataSource: DataSource,
  mux: Pick<MuxService, 'deletePlaybackId'>,
  titleId: string,
): Promise<PlaybackRevocationOutcome> {
  return dataSource.transaction(async (manager) => {
    const title = await manager.findOne(CinemaTitle, {
      where: { id: titleId },
      lock: { mode: 'pessimistic_write' },
    });
    if (
      !title ||
      title.removedAt === null ||
      title.muxPlaybackId === null ||
      title.muxAssetId === null
    ) {
      return 'nothing_to_revoke';
    }
    await mux.deletePlaybackId(title.muxAssetId, title.muxPlaybackId);
    await manager.update(
      CinemaTitle,
      { id: title.id },
      { muxPlaybackId: null },
    );
    return 'revoked';
  });
}
