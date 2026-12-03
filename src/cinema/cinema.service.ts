import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, IsNull, Not, Repository } from 'typeorm';
import { ModAuditService } from '../moderation/mod-audit.service';
import { CinemaCaptionAttachService } from './cinema-caption-attach.service';
import {
  CinemaSubmissionVideoService,
  describeMuxFailure,
} from './cinema-submission-video.service';
import { CINEMA_AUDIT_ACTIONS, cinemaError } from './cinema.constants';
import { CinemaTitle, TitleStatus } from './entities/cinema-title.entity';
import { hasVideoTrackIn, MuxService } from './mux.service';

// Shape of the (already HMAC-verified) Mux webhook payloads we act on. The
// controller verifies the signature and hands the parsed event here; this
// service owns the mapping from provider payload to domain transition.
// `type`, `text_type`, `language_code` and `status` arrive on track events
// (`video.asset.track.*`), where `id` is the Mux track id. `tracks` arrives on
// asset events; a payload without it leaves the track list unknown.
export type MuxWebhookEvent = {
  type: string;
  data: {
    id: string;
    asset_id?: string;
    playback_ids?: { id: string; policy?: string }[];
    duration?: number;
    aspect_ratio?: string;
    errors?: { type?: string; messages?: string[] };
    type?: string;
    text_type?: string;
    language_code?: string;
    status?: string;
    tracks?: { type?: string }[];
  };
};

// `hasVideoTrack` is null when the event did not carry the track list. Only
// the submission path reads it (it resolves null with a Mux read); staff title
// uploads ignore it.
type ReadyMeta = {
  playbackId: string | null;
  durationSeconds: number | null;
  aspectRatio: string | null;
  hasVideoTrack: boolean | null;
};

const CAPTION_TRACK_ERRORED_FALLBACK =
  'Mux reported this caption track as errored';

/**
 * The Cinema ingest state machine: Mux direct uploads, asset transitions from
 * webhooks and reconciliation, and the caption hand-off when an asset reaches
 * ready. Member reads and staff edits live in their own services.
 */
@Injectable()
export class CinemaService {
  private readonly logger = new Logger(CinemaService.name);

  constructor(
    @InjectRepository(CinemaTitle)
    private readonly titles: Repository<CinemaTitle>,
    private readonly mux: MuxService,
    private readonly captions: CinemaCaptionAttachService,
    private readonly modAudit: ModAuditService,
    private readonly dataSource: DataSource,
    private readonly submissionVideo: CinemaSubmissionVideoService,
  ) {}

  /**
   * Mints a Mux direct upload for a title (staff route). The upload keeps
   * `cors_origin` from `MuxService.createDirectUpload`. The Mux mint and the
   * best-effort deletion of a superseded asset run before the transaction
   * opens; the title save and its audit row commit together.
   */
  async requestUpload(
    actorId: string,
    titleId: string,
  ): Promise<{ uploadId: string; uploadUrl: string }> {
    const title = await this.titles.findOne({ where: { id: titleId } });
    if (!title) {
      throw cinemaError('cinema_title_not_found');
    }
    if (title.status === TitleStatus.Processing) {
      throw cinemaError('cinema_upload_already_processing');
    }
    let upload: { uploadId: string; uploadUrl: string };
    try {
      upload = await this.mux.createDirectUpload(title.id);
    } catch {
      this.logger.warn(`Mux refused a direct upload for title ${title.id}`);
      throw cinemaError('cinema_mux_unavailable');
    }
    if (title.status === TitleStatus.Ready) {
      // Replacement: the title stays published and playable on the current
      // asset until the new one reaches ready (swap happens in onAssetReady).
      // A prior replacement attempt may have already produced a pending asset;
      // drop it at Mux before superseding it or it is billed forever.
      if (title.pendingMuxAssetId) {
        await this.deleteAssetBestEffort(title.pendingMuxAssetId, title.id);
      }
      title.pendingMuxUploadId = upload.uploadId;
      title.pendingMuxAssetId = null;
    } else {
      // draft | awaiting_upload | failed
      if (title.muxAssetId) {
        await this.deleteAssetBestEffort(title.muxAssetId, title.id);
        title.muxAssetId = null;
      }
      title.muxUploadId = upload.uploadId;
      title.muxPlaybackId = null;
      title.status = TitleStatus.AwaitingUpload;
      title.errorMessage = null;
    }
    title.lastIngestEventAt = new Date();
    await this.dataSource.transaction(async (manager) => {
      await manager.save(CinemaTitle, title);
      await this.modAudit.writeAuditLog(
        null,
        actorId,
        CINEMA_AUDIT_ACTIONS.titleUploadRequested,
        undefined,
        titleId,
        undefined,
        manager,
        null,
      );
    });
    return upload;
  }

  /** Deletes a title's live and pending Mux assets. An unreachable Mux never
   *  blocks the caller; orphans surface in the Mux dashboard. */
  async deleteMuxAssetsBestEffort(
    title: Pick<CinemaTitle, 'id' | 'muxAssetId' | 'pendingMuxAssetId'>,
  ): Promise<void> {
    for (const assetId of [title.muxAssetId, title.pendingMuxAssetId]) {
      if (assetId) {
        await this.deleteAssetBestEffort(assetId, title.id);
      }
    }
  }

  /** C8.3 step 5 and C8.4 accepted withdraw (D6). Deletes mux_asset_id and pending_mux_asset_id through MuxService.deleteAsset;
   *  when every delete succeeded, nulls mux_asset_id, mux_playback_id, pending_mux_asset_id, pending_mux_upload_id.
   *  Answers false and changes nothing unless removed_reason_code is 'filmmaker_withdrawn'. Never throws. */
  async releaseWithdrawnTitleAssets(titleId: string): Promise<boolean> {
    try {
      const title = await this.titles.findOne({ where: { id: titleId } });
      if (!title || title.removedReasonCode !== 'filmmaker_withdrawn') {
        return false;
      }
      // An in-flight replacement upload is cancelled first: once
      // pending_mux_upload_id is nulled, its asset would match nothing.
      if (
        title.pendingMuxUploadId &&
        !(await this.releasePendingUpload(title, title.pendingMuxUploadId))
      ) {
        return false; // ids kept, so the hourly sweep retries (D7)
      }
      let hasDeletedEveryAsset = true;
      for (const assetId of [title.muxAssetId, title.pendingMuxAssetId]) {
        if (!assetId) {
          continue;
        }
        try {
          await this.mux.deleteAsset(assetId);
        } catch (error) {
          hasDeletedEveryAsset = false;
          this.logger.warn(
            `Could not delete a Mux asset of withdrawn title ${title.id}: ${describeMuxFailure(error)}`,
          );
        }
      }
      if (!hasDeletedEveryAsset) {
        return false; // ids kept, so the hourly sweep retries (D7)
      }
      // Matched on the ids just deleted, so an id written meanwhile survives
      // for the next sweep.
      const result = await this.titles.update(
        {
          id: title.id,
          removedReasonCode: 'filmmaker_withdrawn',
          muxAssetId: title.muxAssetId ?? IsNull(),
          pendingMuxAssetId: title.pendingMuxAssetId ?? IsNull(),
          pendingMuxUploadId: title.pendingMuxUploadId ?? IsNull(),
        },
        {
          muxAssetId: null,
          muxPlaybackId: null,
          pendingMuxAssetId: null,
          pendingMuxUploadId: null,
        },
      );
      return result.affected === 1;
    } catch (error) {
      this.logger.warn(
        `Could not release the Mux assets of withdrawn title ${titleId}: ${describeMuxFailure(error)}`,
      );
      return false;
    }
  }

  // Cancels a withdrawn title's replacement upload (idempotent for one that
  // already finished), then deletes an asset it produced that the title does
  // not hold yet. Answers false, logging the cause, when Mux did not confirm.
  private async releasePendingUpload(
    title: Pick<CinemaTitle, 'id' | 'muxAssetId' | 'pendingMuxAssetId'>,
    uploadId: string,
  ): Promise<boolean> {
    try {
      await this.mux.cancelDirectUpload(uploadId);
      const createdAssetId = await this.readUploadAssetId(uploadId);
      if (
        createdAssetId &&
        createdAssetId !== title.pendingMuxAssetId &&
        createdAssetId !== title.muxAssetId
      ) {
        await this.mux.deleteAsset(createdAssetId);
      }
      return true;
    } catch (error) {
      this.logger.warn(
        `Could not cancel the replacement upload of withdrawn title ${title.id}: ${describeMuxFailure(error)}`,
      );
      return false;
    }
  }

  // An upload Mux no longer knows (404) produced nothing we can reach.
  private async readUploadAssetId(uploadId: string): Promise<string | null> {
    try {
      const upload = await this.mux.getUpload(uploadId);
      return upload.assetId;
    } catch (error) {
      if ((error as { status?: unknown } | null)?.status === 404) {
        return null;
      }
      throw error;
    }
  }

  // Dispatch an already-signature-verified Mux webhook event to the matching
  // idempotent transition below. The controller keeps HMAC verification (its
  // correct home); this owns the provider-payload mapping: duration rounding,
  // `playback_ids[0]` extraction, error-message joining, and routing each
  // event to its transition.
  //
  // The object id is the sole match key for every transition; a payload missing
  // it is rejected here and never dispatched (an undefined id in a TypeORM
  // `where` is silently dropped and would match the first row). Handlers are
  // idempotent; Mux retries and may deliver out of order.
  async handleWebhookEvent(event: MuxWebhookEvent): Promise<void> {
    if (typeof event?.data?.id !== 'string' || !event.data.id) {
      throw new BadRequestException('Malformed webhook payload');
    }
    switch (event.type) {
      case 'video.upload.asset_created':
        if (typeof event.data.asset_id === 'string' && event.data.asset_id) {
          await this.onUploadAssetCreated(event.data.id, event.data.asset_id);
          // Heal out-of-order delivery: video.asset.ready may have already
          // fired (and been dropped as "unknown") before this event linked
          // the asset id. Poll it once now instead of waiting for the cron.
          await this.syncAssetState(event.data.asset_id);
        }
        break;
      case 'video.asset.ready':
        await this.onAssetReady(event.data.id, {
          playbackId: event.data.playback_ids?.[0]?.id ?? null,
          durationSeconds:
            event.data.duration != null
              ? Math.round(event.data.duration)
              : null,
          aspectRatio: event.data.aspect_ratio ?? null,
          hasVideoTrack: Array.isArray(event.data.tracks)
            ? hasVideoTrackIn(event.data.tracks)
            : null,
        });
        break;
      case 'video.asset.errored':
        await this.onAssetErrored(
          event.data.id,
          event.data.errors?.messages?.join('; ') ?? 'Asset errored',
        );
        break;
      case 'video.upload.errored':
      case 'video.upload.cancelled':
        await this.onUploadFailed(event.data.id, event.type);
        break;
      case 'video.asset.track.ready':
        // Audio and video track events share these names; only text tracks
        // are caption tracks.
        if (event.data.type === 'text') {
          await this.captions.onTrackReady(event.data.id);
        }
        break;
      case 'video.asset.track.errored':
        if (event.data.type === 'text') {
          const messages = event.data.errors?.messages;
          await this.captions.onTrackErrored(
            event.data.id,
            messages && messages.length > 0
              ? messages.join('; ')
              : CAPTION_TRACK_ERRORED_FALLBACK,
          );
        }
        break;
      default:
        break; // acknowledge event types we don't track
    }
  }

  // --- webhook/reconciliation state transitions (idempotent; unknown ids
  // are ignored, since Mux retries and can deliver out of order) ---

  // Provider ids are the sole match key for these transitions. A missing id
  // would reach a TypeORM `where` as `undefined`, which is silently dropped,
  // matching (and mutating) the FIRST row of the table. Reject empty ids up
  // front so a malformed webhook can never touch the wrong title.
  private assertProviderId(id: string, kind: 'upload' | 'asset'): void {
    if (typeof id !== 'string' || id.length === 0) {
      throw new BadRequestException(`Missing Mux ${kind} id`);
    }
  }

  async onUploadAssetCreated(uploadId: string, assetId: string): Promise<void> {
    this.assertProviderId(uploadId, 'upload');
    this.assertProviderId(assetId, 'asset');
    const title = await this.titles.findOne({
      where: [{ muxUploadId: uploadId }, { pendingMuxUploadId: uploadId }],
    });
    if (!title) {
      // C8.1: an upload no title holds may belong to a submission.
      await this.submissionVideo.onUploadAssetCreated(uploadId, assetId);
      return;
    }
    if (title.pendingMuxUploadId === uploadId) {
      if (title.pendingMuxAssetId === assetId) {
        return; // replay
      }
      title.pendingMuxAssetId = assetId;
    } else {
      if (title.muxAssetId === assetId) {
        return; // replay
      }
      title.muxAssetId = assetId;
      if (title.status === TitleStatus.AwaitingUpload) {
        title.status = TitleStatus.Processing;
      }
    }
    title.lastIngestEventAt = new Date();
    await this.titles.save(title);
  }

  // Poll a freshly-linked asset once and apply the result. Heals the
  // out-of-order delivery where video.asset.ready arrived (and was dropped as
  // "unknown asset") before video.upload.asset_created linked the id. Without
  // it, the title would sit in Processing until the hourly reconcile cron.
  async syncAssetState(assetId: string): Promise<void> {
    this.assertProviderId(assetId, 'asset');
    const title = await this.titles.findOne({
      where: [{ muxAssetId: assetId }, { pendingMuxAssetId: assetId }],
    });
    if (!title) {
      await this.submissionVideo.syncAssetState(assetId);
      return;
    }
    // A main asset that is already Ready has nothing to heal; a pending
    // replacement still needs its own ready check even on a Ready title.
    if (title.muxAssetId === assetId && title.status === TitleStatus.Ready) {
      return;
    }
    const asset = await this.mux.getAsset(assetId);
    if (asset.status === 'ready') {
      await this.onAssetReady(assetId, {
        playbackId: asset.playbackId,
        durationSeconds: asset.durationSeconds,
        aspectRatio: asset.aspectRatio,
        hasVideoTrack: asset.hasVideoTrack,
      });
    } else if (asset.status === 'errored') {
      await this.onAssetErrored(assetId, asset.errorMessage ?? 'Asset errored');
    }
  }

  // Both ready paths claim the transition with a conditional UPDATE and act
  // only when they changed the row. A webhook and the sync poll (or two
  // replicas) can deliver the same ready at once; the loser changes nothing,
  // so caption tracks are attached once and the old asset is deleted once.
  //
  // Caption tracks are loaded before the claim: a failed load throws, which
  // leaves the transition unclaimed for Mux's webhook retry or the
  // reconciliation sweep instead of swapping assets with no tracks moved.
  async onAssetReady(assetId: string, meta: ReadyMeta): Promise<void> {
    this.assertProviderId(assetId, 'asset');
    const title = await this.titles.findOne({
      where: [{ muxAssetId: assetId }, { pendingMuxAssetId: assetId }],
    });
    if (!title) {
      await this.submissionVideo.onAssetReady(assetId, meta);
      return;
    }
    if (title.pendingMuxAssetId === assetId) {
      // Replacement swap: promote pending ids, keep publish state untouched,
      // attach every caption track to the new asset, then drop the
      // superseded asset (and its old tracks) at Mux.
      const oldAssetId = title.muxAssetId;
      const captionTracks = await this.captions.loadTitleTracks(title.id);
      const claim = await this.titles.update(
        { id: title.id, pendingMuxAssetId: assetId },
        {
          ...this.readyChanges(meta),
          muxAssetId: assetId,
          muxUploadId: title.pendingMuxUploadId,
          pendingMuxAssetId: null,
          pendingMuxUploadId: null,
        },
      );
      if (claim.affected !== 1) {
        return; // another delivery already swapped this asset in
      }
      await this.captions.attachAllForReadyAsset(title.id, assetId, {
        isReplacement: true,
        tracks: captionTracks,
      });
      if (oldAssetId) {
        await this.deleteAssetBestEffort(oldAssetId, title.id);
      }
      return;
    }
    if (title.status === TitleStatus.Ready) {
      return; // replay
    }
    const captionTracks = await this.captions.loadTitleTracks(title.id);
    const claim = await this.titles.update(
      { id: title.id, muxAssetId: assetId, status: Not(TitleStatus.Ready) },
      this.readyChanges(meta),
    );
    if (claim.affected !== 1) {
      return; // another delivery already readied this title
    }
    await this.captions.attachAllForReadyAsset(title.id, assetId, {
      isReplacement: false,
      tracks: captionTracks,
    });
  }

  async onAssetErrored(assetId: string, message: string): Promise<void> {
    this.assertProviderId(assetId, 'asset');
    const title = await this.titles.findOne({
      where: [{ muxAssetId: assetId }, { pendingMuxAssetId: assetId }],
    });
    if (!title) {
      await this.submissionVideo.onAssetErrored(assetId);
      return;
    }
    if (title.pendingMuxAssetId === assetId) {
      // Failed replacement: the live asset keeps serving viewers.
      title.pendingMuxAssetId = null;
      title.pendingMuxUploadId = null;
      title.errorMessage = `Replacement failed: ${message}`;
    } else if (
      title.status === TitleStatus.AwaitingUpload ||
      title.status === TitleStatus.Processing
    ) {
      title.status = TitleStatus.Failed;
      title.errorMessage = message;
    } else {
      // Late or replayed failure for a title that is already Ready or
      // published: a stale event never yanks a live title.
      this.logger.warn(
        `Ignoring asset.errored for ${title.status} title ${title.id} (asset ${assetId})`,
      );
      return;
    }
    title.lastIngestEventAt = new Date();
    await this.titles.save(title);
  }

  async onUploadFailed(uploadId: string, message: string): Promise<void> {
    this.assertProviderId(uploadId, 'upload');
    const title = await this.titles.findOne({
      where: [{ muxUploadId: uploadId }, { pendingMuxUploadId: uploadId }],
    });
    if (!title) {
      await this.submissionVideo.onUploadFailed(uploadId);
      return;
    }
    if (title.pendingMuxUploadId === uploadId) {
      title.pendingMuxUploadId = null;
      title.pendingMuxAssetId = null;
      title.errorMessage = `Replacement failed: ${message}`;
    } else if (
      title.status === TitleStatus.AwaitingUpload ||
      title.status === TitleStatus.Processing
    ) {
      title.status = TitleStatus.Failed;
      title.errorMessage = message;
    } else {
      // Late or replayed failure for a title that is already Ready or
      // published.
      this.logger.warn(
        `Ignoring upload failure for ${title.status} title ${title.id} (upload ${uploadId})`,
      );
      return;
    }
    title.lastIngestEventAt = new Date();
    await this.titles.save(title);
  }

  private readyChanges(
    meta: ReadyMeta,
  ): Pick<
    CinemaTitle,
    | 'muxPlaybackId'
    | 'durationSeconds'
    | 'aspectRatio'
    | 'status'
    | 'errorMessage'
    | 'lastIngestEventAt'
  > {
    return {
      muxPlaybackId: meta.playbackId,
      durationSeconds: meta.durationSeconds,
      aspectRatio: meta.aspectRatio,
      status: TitleStatus.Ready,
      errorMessage: null,
      lastIngestEventAt: new Date(),
    };
  }

  private async deleteAssetBestEffort(
    assetId: string,
    titleId: string,
  ): Promise<void> {
    try {
      await this.mux.deleteAsset(assetId);
    } catch (error) {
      this.logger.warn(
        `Could not delete a Mux asset of title ${titleId}: ${describeMuxFailure(error)}`,
      );
    }
  }
}
