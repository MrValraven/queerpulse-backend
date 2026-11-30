import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { LessThan, Repository } from 'typeorm';
import { StorageService } from '../storage/storage.service';
import {
  CINEMA_CAPTION_PENDING_GIVE_UP_MESSAGE,
  CINEMA_LIMITS,
  cinemaError,
} from './cinema.constants';
import { CinemaCaptionTrack } from './entities/cinema-caption-track.entity';
import { CinemaTitle, TitleStatus } from './entities/cinema-title.entity';
import { MuxService, MuxTextTrackState } from './mux.service';

type AttachableTrack = Pick<
  CinemaCaptionTrack,
  'id' | 'vttKey' | 'language' | 'label' | 'isClosedCaptions'
>;

export const CINEMA_CAPTION_MUX_ERRORED_MESSAGE =
  'Mux reported this caption track as errored';
export const CINEMA_CAPTION_MUX_MISSING_MESSAGE =
  'Mux no longer lists this caption track';
export const CINEMA_CAPTION_ATTACH_REFUSED_PREFIX =
  'Mux did not accept this caption file: ';
export const CINEMA_CAPTION_SIGNING_FAILED_PREFIX =
  'The caption file could not be signed for Mux: ';

function causeOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isMuxNotFound(error: unknown): boolean {
  return (error as { status?: number } | null)?.status === 404;
}

/**
 * Attaches WebVTT caption tracks to a title's Mux asset and runs the caption
 * track state machine (`pending`, `ready`, `errored`).
 *
 * Two kinds of caller:
 * - an admin request (Task 3C2) calls `attachToAsset`, which answers 502
 *   `cinema_mux_unavailable` when Mux refuses, so the request stores nothing;
 * - the ingest webhook and the reconciliation sweep, where no member is
 *   waiting, call `attachAllForReadyAsset` and the track transitions, which
 *   never throw and record the cause on the track instead.
 *
 * Log lines name track ids and asset ids only: a caption label or object key
 * never reaches a log.
 */
@Injectable()
export class CinemaCaptionAttachService {
  private readonly logger = new Logger(CinemaCaptionAttachService.name);

  constructor(
    @InjectRepository(CinemaCaptionTrack)
    private readonly tracks: Repository<CinemaCaptionTrack>,
    private readonly mux: MuxService,
    private readonly storage: StorageService,
  ) {}

  /** A track can go to Mux right away only while the title has a ready
   *  asset; otherwise `onAssetReady` attaches it later. */
  canAttachNow(title: Pick<CinemaTitle, 'status' | 'muxAssetId'>): boolean {
    return title.status === TitleStatus.Ready && Boolean(title.muxAssetId);
  }

  /** Attaches one track and returns its Mux track id. A Mux failure answers
   *  502 `cinema_mux_unavailable`. */
  async attachToAsset(
    assetId: string,
    track: AttachableTrack,
  ): Promise<string> {
    const signedUrl = await this.signCaptionUrl(track);
    try {
      return await this.requestMuxTrack(assetId, track, signedUrl);
    } catch {
      this.logger.warn(
        `Mux refused caption track ${track.id} on asset ${assetId}`,
      );
      throw cinemaError('cinema_mux_unavailable');
    }
  }

  /** Removes a Mux text track. A failure is logged and swallowed: the track
   *  row is already gone or replaced, and Mux drops every track with its
   *  asset. */
  async detachBestEffort(
    assetId: string | null,
    muxTrackId: string | null,
    captionTrackId: string,
  ): Promise<void> {
    if (!assetId || !muxTrackId) {
      return;
    }
    try {
      await this.mux.deleteTrack(assetId, muxTrackId);
    } catch {
      this.logger.warn(
        `Failed to delete Mux track ${muxTrackId} (caption track ${captionTrackId}) on asset ${assetId}`,
      );
    }
  }

  /**
   * Attaches a title's caption tracks to an asset that just reached ready.
   *
   * On a first ready only the tracks not yet attached to this asset go to
   * Mux. On a replacement every stored track is attached to the new asset
   * again (new Mux track id, `pending`), because the old asset and its
   * tracks are about to be deleted. A failure marks that one track `errored`
   * with the cause and moves on; this method never throws.
   *
   * `options.tracks` takes the rows from `loadTitleTracks`. The ingest
   * service loads them before it claims the asset transition, so a failed
   * load leaves the transition unclaimed for a webhook retry or the
   * reconciliation sweep. Without it, a failed load is logged and nothing is
   * attached.
   */
  async attachAllForReadyAsset(
    titleId: string,
    assetId: string,
    options: { isReplacement: boolean; tracks?: CinemaCaptionTrack[] },
  ): Promise<void> {
    let titleTracks = options.tracks;
    if (!titleTracks) {
      try {
        titleTracks = await this.loadTitleTracks(titleId);
      } catch {
        this.logger.error(
          `Could not load caption tracks for title ${titleId} (asset ${assetId})`,
        );
        return;
      }
    }
    const tracksToAttach = options.isReplacement
      ? titleTracks
      : titleTracks.filter(
          (track) => track.muxTrackId === null || track.muxAssetId !== assetId,
        );
    for (const track of tracksToAttach) {
      await this.attachForWebhook(assetId, track);
    }
  }

  /** Every caption track of a title, oldest first. Throws on a database
   *  failure. */
  loadTitleTracks(titleId: string): Promise<CinemaCaptionTrack[]> {
    return this.tracks.find({
      where: { titleId },
      order: { createdAt: 'ASC' },
    });
  }

  /** `video.asset.track.ready`: `pending` becomes `ready`. A `ready` track
   *  stays, an `errored` one stays (staff replace it), and an unknown id (an
   *  older asset's track after a swap) is ignored. */
  async onTrackReady(muxTrackId: string): Promise<void> {
    const track = await this.findByMuxTrackId(muxTrackId);
    if (!track) {
      return;
    }
    await this.applyReady(track);
  }

  /** `video.asset.track.errored`: `pending` becomes `errored` with the
   *  message. A `ready` track is never turned `errored` by a late event. */
  async onTrackErrored(muxTrackId: string, message: string): Promise<void> {
    const track = await this.findByMuxTrackId(muxTrackId);
    if (!track) {
      return;
    }
    await this.applyErrored(track, message);
  }

  /**
   * Hourly sweep for lost track webhooks: every track pending for over 30
   * minutes is checked against its asset's track list (one Mux call per
   * asset) and moved by the same transitions the webhook uses. A track still
   * preparing after 24 hours is given up as `errored`. An asset Mux answers
   * 404 for is gone, so its tracks are no longer listed; any other asset
   * failure is logged and skipped until the next sweep.
   */
  async sweepPendingTracks(now: Date = new Date()): Promise<void> {
    const sweepBefore = new Date(
      now.getTime() - CINEMA_LIMITS.captionSweepAfterMs,
    );
    const giveUpBefore = new Date(
      now.getTime() - CINEMA_LIMITS.captionGiveUpAfterMs,
    );
    const pendingTracks = await this.tracks.find({
      where: { status: 'pending', attachRequestedAt: LessThan(sweepBefore) },
    });
    const tracksByAsset = new Map<string, CinemaCaptionTrack[]>();
    for (const track of pendingTracks) {
      if (!track.muxAssetId || !track.muxTrackId) {
        continue;
      }
      const assetTracks = tracksByAsset.get(track.muxAssetId) ?? [];
      assetTracks.push(track);
      tracksByAsset.set(track.muxAssetId, assetTracks);
    }
    for (const [assetId, assetTracks] of tracksByAsset) {
      let listedTracks: MuxTextTrackState[];
      try {
        listedTracks = await this.mux.listTextTracks(assetId);
      } catch (error) {
        if (!isMuxNotFound(error)) {
          this.logger.warn(
            `Caption reconciliation skipped asset ${assetId}: Mux did not answer`,
          );
          continue;
        }
        listedTracks = [];
      }
      try {
        await this.reconcileAssetTracks(
          assetTracks,
          listedTracks,
          giveUpBefore,
        );
      } catch {
        this.logger.warn(
          `Caption reconciliation could not store track states for asset ${assetId}`,
        );
      }
    }
  }

  private async reconcileAssetTracks(
    assetTracks: CinemaCaptionTrack[],
    listedTracks: MuxTextTrackState[],
    giveUpBefore: Date,
  ): Promise<void> {
    const listedById = new Map(
      listedTracks.map((listed) => [listed.trackId, listed]),
    );
    for (const track of assetTracks) {
      const listed = track.muxTrackId
        ? listedById.get(track.muxTrackId)
        : undefined;
      if (!listed || listed.status === 'deleted') {
        await this.applyErrored(track, CINEMA_CAPTION_MUX_MISSING_MESSAGE);
      } else if (listed.status === 'ready') {
        await this.applyReady(track);
      } else if (listed.status === 'errored') {
        await this.applyErrored(track, CINEMA_CAPTION_MUX_ERRORED_MESSAGE);
      } else if (
        track.attachRequestedAt !== null &&
        track.attachRequestedAt < giveUpBefore
      ) {
        await this.applyErrored(track, CINEMA_CAPTION_PENDING_GIVE_UP_MESSAGE);
      }
    }
  }

  private async attachForWebhook(
    assetId: string,
    track: CinemaCaptionTrack,
  ): Promise<void> {
    let signedUrl: string;
    try {
      signedUrl = await this.signCaptionUrl(track);
    } catch (error) {
      await this.saveAttachFailure(
        assetId,
        track,
        `${CINEMA_CAPTION_SIGNING_FAILED_PREFIX}${causeOf(error)}`,
      );
      return;
    }
    let muxTrackId: string;
    try {
      muxTrackId = await this.requestMuxTrack(assetId, track, signedUrl);
    } catch (error) {
      await this.saveAttachFailure(
        assetId,
        track,
        `${CINEMA_CAPTION_ATTACH_REFUSED_PREFIX}${causeOf(error)}`,
      );
      return;
    }
    const isStored = await this.updateAttachedRow(track, {
      muxAssetId: assetId,
      muxTrackId,
      status: 'pending',
      errorMessage: null,
      attachRequestedAt: new Date(),
    });
    if (!isStored) {
      // Staff replaced the file or removed the track while Mux was answering,
      // so the new Mux track belongs to nothing.
      await this.detachBestEffort(assetId, muxTrackId, track.id);
    }
  }

  private async saveAttachFailure(
    assetId: string,
    track: CinemaCaptionTrack,
    message: string,
  ): Promise<void> {
    this.logger.warn(
      `Caption track ${track.id} could not be attached to asset ${assetId}`,
    );
    await this.updateAttachedRow(track, {
      muxAssetId: assetId,
      muxTrackId: null,
      status: 'errored',
      errorMessage: message,
    });
  }

  /** Writes an attach result only while the row still holds the file that
   *  was attached (same id and `vtt_key`), so a stale result never
   *  overwrites a replaced file or brings a deleted row back. Never throws;
   *  answers whether a row changed. */
  private async updateAttachedRow(
    track: CinemaCaptionTrack,
    changes: Pick<
      CinemaCaptionTrack,
      'muxAssetId' | 'muxTrackId' | 'status' | 'errorMessage'
    > &
      Partial<Pick<CinemaCaptionTrack, 'attachRequestedAt'>>,
  ): Promise<boolean> {
    try {
      const result = await this.tracks.update(
        { id: track.id, vttKey: track.vttKey },
        changes,
      );
      return result.affected === 1;
    } catch {
      this.logger.error(`Could not store caption track ${track.id}`);
      return false;
    }
  }

  // The two transitions write with a conditional update (still `pending` on
  // the same Mux track), so a stale row read earlier never overwrites a
  // newer state.
  private async applyReady(track: CinemaCaptionTrack): Promise<void> {
    if (track.status !== 'pending' || !track.muxTrackId) {
      return;
    }
    await this.tracks.update(
      { id: track.id, status: 'pending', muxTrackId: track.muxTrackId },
      { status: 'ready', errorMessage: null },
    );
  }

  private async applyErrored(
    track: CinemaCaptionTrack,
    message: string,
  ): Promise<void> {
    if (track.status !== 'pending' || !track.muxTrackId) {
      return;
    }
    await this.tracks.update(
      { id: track.id, status: 'pending', muxTrackId: track.muxTrackId },
      { status: 'errored', errorMessage: message },
    );
  }

  private async findByMuxTrackId(
    muxTrackId: string,
  ): Promise<CinemaCaptionTrack | null> {
    // An empty id in a TypeORM `where` is dropped and would match the first
    // row, so it never reaches the query.
    if (typeof muxTrackId !== 'string' || muxTrackId.length === 0) {
      return null;
    }
    return this.tracks.findOne({ where: { muxTrackId } });
  }

  private signCaptionUrl(track: AttachableTrack): Promise<string> {
    return this.storage.createPresignedCaptionDownload(
      track.vttKey,
      CINEMA_LIMITS.captionUrlTtlSeconds,
    );
  }

  private async requestMuxTrack(
    assetId: string,
    track: AttachableTrack,
    signedUrl: string,
  ): Promise<string> {
    const { trackId } = await this.mux.createTextTrack(assetId, {
      url: signedUrl,
      languageCode: track.language,
      name: track.label,
      isClosedCaptions: track.isClosedCaptions,
      passthrough: track.id,
    });
    return trackId;
  }
}
