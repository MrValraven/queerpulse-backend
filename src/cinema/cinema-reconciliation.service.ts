import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import {
  DataSource,
  IsNull,
  LessThan,
  Not,
  Repository,
  type FindOptionsOrder,
} from 'typeorm';
import { reportBackgroundError } from '../common/report-background-error';
import { CinemaCaptionAttachService } from './cinema-caption-attach.service';
import { revokeRemovedTitlePlayback } from './cinema-playback-revocation';
import {
  CinemaSubmissionVideoService,
  describeMuxFailure,
} from './cinema-submission-video.service';
import { cinemaError } from './cinema.constants';
import { CinemaService } from './cinema.service';
import { CinemaTitle, TitleStatus } from './entities/cinema-title.entity';
import { MuxService } from './mux.service';

// A title mid-ingest that hasn't moved in this long gets polled against the
// Mux API. Covers lost/undelivered webhooks without any queue infrastructure.
const STUCK_AFTER_MS = 15 * 60 * 1000;

const FAILED_UPLOAD_STATUSES = new Set(['errored', 'cancelled', 'timed_out']);

/**
 * Postgres advisory-lock key for the hourly sweep (CNT-16).
 *
 * `@Cron` fires in EVERY app replica, so without a lock a two-replica deploy
 * polls Mux twice per stuck title every hour and two workers `save()` the same
 * row concurrently. The transitions themselves are idempotent, but
 * `lastIngestEventAt`/`errorMessage` can still lose an update. One
 * `pg_try_advisory_lock` makes the sweep single-flight across the whole
 * cluster with no queue infrastructure: whoever wins runs it, everybody else
 * returns immediately.
 *
 * Advisory locks live in a single global namespace shared by every session on
 * the database, so this constant must stay unique across the codebase. It is
 * currently the only advisory lock in `src/`. Chosen arbitrarily but
 * memorably; do not reuse it for another job.
 */
const RECONCILE_ADVISORY_LOCK_KEY = 793640001;

// Withdrawn titles released per hourly run; the rest wait for the next run.
const WITHDRAWN_TITLE_SWEEP_BATCH_SIZE = 200;

// Taken down titles whose Mux playback id is revoked per hourly run.
const REMOVED_TITLE_PLAYBACK_SWEEP_BATCH_SIZE = 200;

// Oldest updated_at first, then id for a stable order. A title whose release
// fails has updated_at moved to now (`markWithdrawnReleaseAttempt`), so it
// goes to the back and permanently failing titles cannot starve the rest.
const WITHDRAWN_TITLE_SWEEP_ORDER: FindOptionsOrder<CinemaTitle> = {
  updatedAt: { direction: 'ASC', nulls: 'FIRST' },
  id: 'ASC',
};

@Injectable()
export class CinemaReconciliationService {
  private readonly logger = new Logger(CinemaReconciliationService.name);

  constructor(
    @InjectRepository(CinemaTitle)
    private readonly titles: Repository<CinemaTitle>,
    private readonly cinema: CinemaService,
    private readonly mux: MuxService,
    private readonly captions: CinemaCaptionAttachService,
    private readonly config: ConfigService,
    private readonly dataSource: DataSource,
    private readonly submissionVideo: CinemaSubmissionVideoService,
  ) {}

  /**
   * Hourly stuck-ingest sweep, held to ONE replica by a Postgres advisory lock
   * (CNT-16). The caption track sweep, the submission film file sweep, the
   * withdrawn title asset sweep and the taken down title playback sweep run
   * after it under the same lock, each in its own catch.
   *
   * The lock is taken on a DEDICATED `QueryRunner`, not through the repository:
   * `pg_advisory_lock` is session-scoped, and a pooled query gives no guarantee
   * that the unlock lands on the same connection that took it. The runner is
   * held for the duration of the sweep and released in `finally`, so a crash
   * mid-sweep frees the lock when the connection drops rather than wedging the
   * job forever.
   */
  @Cron(CronExpression.EVERY_HOUR)
  async reconcile(): Promise<void> {
    try {
      if (!this.config.get<string>('mux.tokenId')) {
        return; // Mux not configured, so there is nothing to reconcile against
      }

      const lockRunner = this.dataSource.createQueryRunner();
      await lockRunner.connect();
      try {
        // `QueryRunner.query` is untyped (unlike `DataSource.query<T>`) and
        // takes no type argument, so the rows are typed by an assertion.
        const lockRows = (await lockRunner.query(
          'SELECT pg_try_advisory_lock($1) AS locked',
          [RECONCILE_ADVISORY_LOCK_KEY],
        )) as { locked: boolean }[];
        if (lockRows[0]?.locked !== true) {
          // Another replica is already sweeping. Nothing to log at warn level:
          // this is the expected outcome on every replica but one.
          this.logger.debug(
            'Cinema reconciliation skipped: another replica holds the sweep lock',
          );
          return;
        }
        try {
          await this.sweepStuckTitlesCaught();
          await this.sweepPendingCaptionTracks();
          await this.sweepSubmissionVideos();
          await this.sweepWithdrawnTitleAssets();
          await this.sweepRemovedTitlePlayback();
        } finally {
          await lockRunner.query('SELECT pg_advisory_unlock($1)', [
            RECONCILE_ADVISORY_LOCK_KEY,
          ]);
        }
      } finally {
        await lockRunner.release();
      }
    } catch (error) {
      reportBackgroundError(this.logger, 'cinema-reconciliation-sweep', error, {
        logErrorClassOnly: true,
      });
    }
  }

  // Its own catch, so a caption failure never hides or stops a title sweep.
  private async sweepPendingCaptionTracks(): Promise<void> {
    try {
      await this.captions.sweepPendingTracks();
    } catch (error) {
      reportBackgroundError(
        this.logger,
        'cinema-reconciliation-captions',
        error,
      );
    }
  }

  // Its own catch, so a failed title read never skips the sweeps after it.
  private async sweepStuckTitlesCaught(): Promise<void> {
    try {
      await this.sweepStuckTitles();
    } catch (error) {
      reportBackgroundError(
        this.logger,
        'cinema-reconciliation-stuck-titles',
        error,
        { logErrorClassOnly: true },
      );
    }
  }

  // Its own catch, so a submission sweep failure never stops the title sweeps.
  private async sweepSubmissionVideos(): Promise<void> {
    try {
      await this.submissionVideo.sweepSubmissionVideos();
    } catch (error) {
      reportBackgroundError(
        this.logger,
        'cinema-reconciliation-submission-videos',
        error,
        { logErrorClassOnly: true },
      );
    }
  }

  // C8.3 step 5: a title its filmmaker withdrew still holding a Mux asset or
  // a replacement upload, retried every run until Mux confirms the release.
  private async sweepWithdrawnTitleAssets(): Promise<void> {
    try {
      const withdrawn = await this.titles.find({
        select: { id: true },
        where: [
          {
            removedReasonCode: 'filmmaker_withdrawn',
            muxAssetId: Not(IsNull()),
          },
          {
            removedReasonCode: 'filmmaker_withdrawn',
            pendingMuxAssetId: Not(IsNull()),
          },
          {
            removedReasonCode: 'filmmaker_withdrawn',
            pendingMuxUploadId: Not(IsNull()),
          },
        ],
        order: WITHDRAWN_TITLE_SWEEP_ORDER,
        take: WITHDRAWN_TITLE_SWEEP_BATCH_SIZE,
      });
      for (const title of withdrawn) {
        try {
          const hasReleasedAssets =
            await this.cinema.releaseWithdrawnTitleAssets(title.id);
          if (!hasReleasedAssets) {
            await this.markWithdrawnReleaseAttempt(title.id);
          }
        } catch (error) {
          this.logger.warn(
            `Withdrawn title asset release failed for title ${title.id}: ${describeMuxFailure(error)}`,
          );
          await this.markWithdrawnReleaseAttempt(title.id);
        }
      }
    } catch (error) {
      reportBackgroundError(
        this.logger,
        'cinema-reconciliation-withdrawn-assets',
        error,
        { logErrorClassOnly: true },
      );
    }
  }

  // SEC-127: a taken down title still holding a Mux playback id (the take
  // down's own revocation failed, or an asset reached ready after the take
  // down and wrote one) gets it deleted at Mux, retried every run until Mux
  // confirms. A failing title has updated_at moved to now, so it goes to the
  // back of the order.
  private async sweepRemovedTitlePlayback(): Promise<void> {
    try {
      const removed = await this.titles.find({
        select: { id: true },
        where: {
          removedAt: Not(IsNull()),
          muxPlaybackId: Not(IsNull()),
          muxAssetId: Not(IsNull()),
        },
        order: WITHDRAWN_TITLE_SWEEP_ORDER,
        take: REMOVED_TITLE_PLAYBACK_SWEEP_BATCH_SIZE,
      });
      for (const title of removed) {
        try {
          await revokeRemovedTitlePlayback(this.dataSource, this.mux, title.id);
        } catch (error) {
          this.logger.warn(
            `Playback id revocation failed for taken down title ${title.id}: ${describeMuxFailure(error)}`,
          );
          await this.markWithdrawnReleaseAttempt(title.id);
        }
      }
    } catch (error) {
      reportBackgroundError(
        this.logger,
        'cinema-reconciliation-removed-playback',
        error,
        { logErrorClassOnly: true },
      );
    }
  }

  // Moves a withdrawn title whose release failed (or a taken down title whose
  // playback revocation failed) to the back of its sweep order. Only
  // updated_at changes; a failure here waits for the next run.
  private async markWithdrawnReleaseAttempt(titleId: string): Promise<void> {
    try {
      await this.titles.update({ id: titleId }, { updatedAt: new Date() });
    } catch (error) {
      this.logger.warn(
        `Could not record the release attempt of withdrawn title ${titleId}: ${describeMuxFailure(error)}`,
      );
    }
  }

  private async sweepStuckTitles(): Promise<void> {
    // Cut on last_ingest_event_at, NOT updated_at: a view-count increment bumps
    // updated_at and would reset the clock on a title that is genuinely stuck
    // mid-ingest, hiding it from this sweep. Every in-flight title stamps
    // last_ingest_event_at on each transition (and when its upload is minted).
    const cutoff = new Date(Date.now() - STUCK_AFTER_MS);
    const stuck = await this.titles.find({
      where: [
        {
          status: TitleStatus.AwaitingUpload,
          lastIngestEventAt: LessThan(cutoff),
        },
        {
          status: TitleStatus.Processing,
          lastIngestEventAt: LessThan(cutoff),
        },
        {
          pendingMuxUploadId: Not(IsNull()),
          lastIngestEventAt: LessThan(cutoff),
        },
        {
          pendingMuxAssetId: Not(IsNull()),
          lastIngestEventAt: LessThan(cutoff),
        },
      ],
    });
    for (const title of stuck) {
      try {
        await this.refreshTitleState(title);
      } catch (err) {
        // One unreachable title must not abort the sweep.
        this.logger.warn(
          `Reconciliation failed for title ${title.id}: ${String(err)}`,
        );
      }
    }
  }

  /** Polls Mux for one title now (staff route). Callers read the title
   *  themselves afterwards. */
  async refreshTitle(id: string): Promise<void> {
    const title = await this.titles.findOne({ where: { id } });
    if (!title) {
      throw cinemaError('cinema_title_not_found');
    }
    await this.refreshTitleState(title);
  }

  // Polls Mux and feeds results through the same idempotent transition
  // methods the webhook uses, so there is exactly one state machine.
  private async refreshTitleState(title: CinemaTitle): Promise<void> {
    // Main upload waiting on its asset.
    if (title.muxUploadId && !title.muxAssetId) {
      const upload = await this.mux.getUpload(title.muxUploadId);
      if (upload.assetId) {
        await this.cinema.onUploadAssetCreated(
          title.muxUploadId,
          upload.assetId,
        );
        title.muxAssetId = upload.assetId; // continue into the asset check
      } else if (FAILED_UPLOAD_STATUSES.has(upload.status)) {
        await this.cinema.onUploadFailed(
          title.muxUploadId,
          `upload ${upload.status}`,
        );
        return;
      }
    }
    // Main asset not yet ready.
    if (title.muxAssetId && title.status !== TitleStatus.Ready) {
      const asset = await this.mux.getAsset(title.muxAssetId);
      if (asset.status === 'ready') {
        await this.cinema.onAssetReady(title.muxAssetId, {
          playbackId: asset.playbackId,
          durationSeconds: asset.durationSeconds,
          aspectRatio: asset.aspectRatio,
          hasVideoTrack: asset.hasVideoTrack,
        });
      } else if (asset.status === 'errored') {
        await this.cinema.onAssetErrored(
          title.muxAssetId,
          asset.errorMessage ?? 'Asset errored',
        );
      }
    }
    // Pending replacement upload waiting on its asset.
    if (title.pendingMuxUploadId && !title.pendingMuxAssetId) {
      const upload = await this.mux.getUpload(title.pendingMuxUploadId);
      if (upload.assetId) {
        await this.cinema.onUploadAssetCreated(
          title.pendingMuxUploadId,
          upload.assetId,
        );
        title.pendingMuxAssetId = upload.assetId;
      } else if (FAILED_UPLOAD_STATUSES.has(upload.status)) {
        await this.cinema.onUploadFailed(
          title.pendingMuxUploadId,
          `upload ${upload.status}`,
        );
        return;
      }
    }
    // Pending replacement asset (swap happens in onAssetReady).
    if (title.pendingMuxAssetId) {
      const asset = await this.mux.getAsset(title.pendingMuxAssetId);
      if (asset.status === 'ready') {
        await this.cinema.onAssetReady(title.pendingMuxAssetId, {
          playbackId: asset.playbackId,
          durationSeconds: asset.durationSeconds,
          aspectRatio: asset.aspectRatio,
          hasVideoTrack: asset.hasVideoTrack,
        });
      } else if (asset.status === 'errored') {
        await this.cinema.onAssetErrored(
          title.pendingMuxAssetId,
          asset.errorMessage ?? 'Asset errored',
        );
      }
    }
  }
}
