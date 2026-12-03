import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  In,
  IsNull,
  LessThan,
  Not,
  Repository,
  type FindOptionsOrder,
} from 'typeorm';
import type { QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity';
import {
  CINEMA_LIMITS,
  CINEMA_SUBMISSION_OPEN_STATUSES,
  type CinemaSubmissionStatus,
  type CinemaSubmissionVideoStatus,
  type CinemaVideoFailureReason,
} from './cinema.constants';
import { CinemaSubmission } from './entities/cinema-submission.entity';
import { MuxService, type AssetState } from './mux.service';

/** What a ready Mux asset tells us about a submitted film file. */
export interface SubmissionAssetReadyMeta {
  playbackId: string | null;
  durationSeconds: number | null;
  aspectRatio: string | null;
  /** Whether the asset carries a picture. Null when the event did not carry
   *  the track list: `onAssetReady` then reads it from Mux before deciding. */
  hasVideoTrack: boolean | null;
}

// An error name is the only part of a Mux failure safe to log: messages can
// carry a signed upload URL. A name outside this shape is replaced as well.
const SAFE_ERROR_NAME_PATTERN = /^[A-Za-z0-9_]{1,64}$/;

/**
 * Names a Mux failure for a log line: the error's class name, plus
 * ` status <n>` when it carries a numeric HTTP status. Never the message,
 * never a URL.
 */
export function describeMuxFailure(error: unknown): string {
  const errorName =
    error instanceof Error && SAFE_ERROR_NAME_PATTERN.test(error.name)
      ? error.name
      : error instanceof Error
        ? 'Error'
        : 'NonErrorThrown';
  const status =
    typeof error === 'object' && error !== null
      ? (error as { status?: unknown }).status
      : undefined;
  return typeof status === 'number' && Number.isFinite(status)
    ? `${errorName} status ${status}`
    : errorName;
}

const OPEN_STATUSES: CinemaSubmissionStatus[] = [
  ...CINEMA_SUBMISSION_OPEN_STATUSES,
];
const CLOSED_STATUSES: CinemaSubmissionStatus[] = ['declined', 'withdrawn'];

// Rows each sweep step reads per hourly run; the rest wait for the next run.
const SWEEP_BATCH_SIZE = 200;
// Oldest clock first, then id for a stable order. A row whose Mux call fails
// in steps 3 to 5 has its clock moved to now (`markSweepAttempt`), so it goes
// to the back and cannot starve the rows behind it.
const SWEEP_ORDER: FindOptionsOrder<CinemaSubmission> = {
  videoLastEventAt: { direction: 'ASC', nulls: 'FIRST' },
  id: 'ASC',
};

type MatchColumn = 'muxUploadId' | 'muxAssetId';
const MATCH_COLUMN_SQL: Record<MatchColumn, string> = {
  muxUploadId: '"mux_upload_id"',
  muxAssetId: '"mux_asset_id"',
};

type SubmissionChanges = QueryDeepPartialEntity<CinemaSubmission>;

function isOpenSubmissionStatus(status: CinemaSubmissionStatus): boolean {
  return OPEN_STATUSES.includes(status);
}

function isClosedSubmissionStatus(status: CinemaSubmissionStatus): boolean {
  return CLOSED_STATUSES.includes(status);
}

// True when the row's clock is at or after the cutoff (a NULL clock is stale).
function isClockAtOrAfter(clock: Date | null, cutoff: Date): boolean {
  return clock !== null && clock.getTime() >= cutoff.getTime();
}

function isNotFoundFailure(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { status?: unknown }).status === 404
  );
}

/**
 * The film file a filmmaker uploads with a submission (contract C8): Mux
 * webhook transitions routed here when no title matches, the hourly sweep,
 * and the release of every Mux id once a submission is declined or
 * withdrawn.
 *
 * Each transition is one conditional UPDATE on the match column, the expected
 * `video_status` and an open submission status, so a replayed or concurrent
 * event changes nothing. No Mux call runs inside a database transaction. A Mux
 * id is nulled only after Mux confirms the cancel or deletion (a 404 counts),
 * so a failure is retried by the sweep. Log lines name the submission id and
 * `describeMuxFailure`; Mux ids, messages and URLs are never logged.
 */
@Injectable()
export class CinemaSubmissionVideoService {
  private readonly logger = new Logger(CinemaSubmissionVideoService.name);

  constructor(
    @InjectRepository(CinemaSubmission)
    private readonly submissions: Repository<CinemaSubmission>,
    private readonly mux: MuxService,
  ) {}

  // --- webhook transitions (C8.1) ---

  async onUploadAssetCreated(uploadId: string, assetId: string): Promise<void> {
    if (!uploadId || !assetId) {
      return;
    }
    const submission = await this.submissions.findOne({
      where: { muxUploadId: uploadId },
    });
    if (!submission) {
      return;
    }
    if (isClosedSubmissionStatus(submission.status)) {
      // Record the new asset on the closed row first, so a deletion that
      // fails stays visible to the sweep (C8.3 step 3) and is retried.
      if (submission.muxAssetId === null) {
        await this.updateWhere(
          { muxAssetId: assetId, videoLastEventAt: () => 'now()' },
          [
            '"id" = :submissionId',
            '"mux_upload_id" = :uploadId',
            '"mux_asset_id" IS NULL',
          ],
          { submissionId: submission.id, uploadId },
        );
      }
      await this.releaseClosedSubmissionVideo(submission.id);
      return;
    }
    if (!isOpenSubmissionStatus(submission.status)) {
      return;
    }
    await this.transitionOpen('muxUploadId', uploadId, ['awaiting_upload'], {
      muxAssetId: assetId,
      videoStatus: 'processing',
    });
  }

  /** Polls a processing file's asset once and applies the result: the
   *  out-of-order heal after `asset_created`, and sweep step 2. */
  async syncAssetState(assetId: string): Promise<void> {
    if (!assetId) {
      return;
    }
    const submission = await this.submissions.findOne({
      where: { muxAssetId: assetId },
    });
    if (
      !submission ||
      !isOpenSubmissionStatus(submission.status) ||
      submission.videoStatus !== 'processing'
    ) {
      return;
    }
    const asset = await this.readAssetOrNull(assetId);
    if (asset === null) {
      // Mux no longer knows the asset (404), so it can never become ready:
      // the file fails and the id it held is gone.
      await this.transitionOpen('muxAssetId', assetId, ['processing'], {
        videoStatus: 'failed',
        videoFailureReason: 'cinema_video_processing_failed',
        muxAssetId: null,
        muxPlaybackId: null,
      });
      return;
    }
    if (asset.status === 'ready') {
      await this.onAssetReady(assetId, {
        playbackId: asset.playbackId,
        durationSeconds: asset.durationSeconds,
        aspectRatio: asset.aspectRatio,
        hasVideoTrack: asset.hasVideoTrack,
      });
    } else if (asset.status === 'errored') {
      await this.onAssetErrored(assetId);
    }
    // 'preparing' waits for the webhook or the next sweep.
  }

  async onAssetReady(
    assetId: string,
    meta: SubmissionAssetReadyMeta,
  ): Promise<void> {
    const submission = await this.findOpenSubmissionForEvent(
      'muxAssetId',
      assetId,
    );
    if (!submission || submission.videoStatus !== 'processing') {
      return;
    }
    const hasVideoTrack =
      meta.hasVideoTrack ?? (await this.readHasVideoTrackOrNull(assetId));
    if (hasVideoTrack === null) {
      // Mux no longer knows the asset (404), or sent no track list. Nothing
      // is refused on missing data: the row stays processing for sweep step 2.
      return;
    }
    if (!hasVideoTrack) {
      // An audio-only file declared as video: it would play as a black screen.
      await this.refuseReadyAsset(
        submission,
        assetId,
        'cinema_video_no_picture',
      );
      return;
    }
    const isTooLong =
      meta.durationSeconds !== null &&
      meta.durationSeconds > CINEMA_LIMITS.submissionVideoMaxDurationSeconds;
    if (isTooLong) {
      await this.refuseReadyAsset(submission, assetId, 'cinema_video_too_long');
      return;
    }
    const isClaimed = await this.transitionOpen(
      'muxAssetId',
      assetId,
      ['processing'],
      {
        videoStatus: 'ready',
        videoFailureReason: null,
        muxPlaybackId: meta.playbackId,
        videoDurationSeconds: meta.durationSeconds,
        videoAspectRatio: meta.aspectRatio,
      },
    );
    if (isClaimed && submission.replacedMuxAssetId) {
      await this.releaseReplacedAsset(
        submission.id,
        submission.replacedMuxAssetId,
      );
    }
  }

  async onAssetErrored(assetId: string): Promise<void> {
    const submission = await this.findOpenSubmissionForEvent(
      'muxAssetId',
      assetId,
    );
    if (
      !submission ||
      (submission.videoStatus !== 'awaiting_upload' &&
        submission.videoStatus !== 'processing')
    ) {
      return; // a ready file ignores a late errored event
    }
    const isClaimed = await this.transitionOpen(
      'muxAssetId',
      assetId,
      ['awaiting_upload', 'processing'],
      {
        videoStatus: 'failed',
        videoFailureReason: 'cinema_video_processing_failed',
        muxPlaybackId: null,
      },
    );
    if (!isClaimed) {
      return;
    }
    const hasDeletedAsset = await this.deleteAssetReportingSuccess(
      assetId,
      submission.id,
    );
    if (hasDeletedAsset) {
      await this.updateWhere(
        { muxAssetId: null },
        ['"id" = :submissionId', '"mux_asset_id" = :assetId'],
        { submissionId: submission.id, assetId },
      );
    }
  }

  async onUploadFailed(uploadId: string): Promise<void> {
    const submission = await this.findOpenSubmissionForEvent(
      'muxUploadId',
      uploadId,
    );
    if (!submission || submission.videoStatus !== 'awaiting_upload') {
      return;
    }
    await this.transitionOpen('muxUploadId', uploadId, ['awaiting_upload'], {
      videoStatus: 'failed',
      videoFailureReason: 'cinema_video_upload_failed',
    });
  }

  // --- release (C8.4, C8.3 step 3) ---

  /** C8.4 and C8.3 step 3: cancel the upload, delete the asset and the
   *  replaced asset, null each on success, then 'none'. Never throws. */
  async releaseClosedSubmissionVideo(submissionId: string): Promise<void> {
    try {
      const submission = await this.submissions.findOne({
        where: { id: submissionId },
      });
      if (!submission || !isClosedSubmissionStatus(submission.status)) {
        return;
      }
      let hasReleasedEveryId = true;
      if (submission.muxUploadId) {
        hasReleasedEveryId =
          (await this.releaseUpload(submission, submission.muxUploadId)) &&
          hasReleasedEveryId;
      }
      if (submission.muxAssetId) {
        const hasDeletedAsset = await this.deleteAssetReportingSuccess(
          submission.muxAssetId,
          submission.id,
        );
        if (hasDeletedAsset) {
          await this.updateWhere(
            { muxAssetId: null, muxPlaybackId: null },
            ['"id" = :submissionId', '"mux_asset_id" = :assetId'],
            { submissionId: submission.id, assetId: submission.muxAssetId },
          );
        }
        hasReleasedEveryId = hasDeletedAsset && hasReleasedEveryId;
      }
      if (submission.replacedMuxAssetId) {
        hasReleasedEveryId =
          (await this.releaseReplacedAsset(
            submission.id,
            submission.replacedMuxAssetId,
          )) && hasReleasedEveryId;
      }
      if (!hasReleasedEveryId) {
        // Ids kept for sweep step 3 (D7); the row moves to the back of it.
        await this.markSweepAttempt(submission.id);
        return;
      }
      // Only once every id is gone, read from the row itself so an id that
      // arrived meanwhile keeps the row in the sweep.
      await this.updateWhere(
        {
          videoStatus: 'none',
          videoFailureReason: null,
          muxPlaybackId: null,
          videoLastEventAt: () => 'now()',
        },
        [
          '"id" = :submissionId',
          '"status" IN (:...closedStatuses)',
          '"mux_upload_id" IS NULL',
          '"mux_asset_id" IS NULL',
          '"replaced_mux_asset_id" IS NULL',
          `"video_status" <> 'none'`,
        ],
        { submissionId: submission.id, closedStatuses: CLOSED_STATUSES },
      );
    } catch (error) {
      this.logger.warn(
        `Could not release the film file of submission ${submissionId}: ${describeMuxFailure(error)}`,
      );
    }
  }

  /**
   * Cancels a direct upload, then deletes an asset it already produced that
   * the row does not hold (`heldAssetIds`): its `asset_created` may still be
   * on its way and would match nothing once the upload id is gone. Answers
   * whether Mux confirmed both (a 404 counts as gone). A failure is logged
   * with the submission id and `describeMuxFailure`. Never writes the row and
   * never throws.
   */
  async cancelUploadAndDeleteItsAsset(
    submissionId: string,
    uploadId: string,
    heldAssetIds: readonly (string | null)[],
  ): Promise<boolean> {
    try {
      await this.mux.cancelDirectUpload(uploadId);
      const createdAssetId = await this.readUploadAssetId(uploadId);
      if (createdAssetId && !heldAssetIds.includes(createdAssetId)) {
        await this.mux.deleteAsset(createdAssetId);
      }
      return true;
    } catch (error) {
      this.logger.warn(
        `Could not cancel the film upload of submission ${submissionId}: ${describeMuxFailure(error)}`,
      );
      return false;
    }
  }

  // --- hourly sweep (C8.3) ---

  /** C8.3 steps 1 to 4. Each row in its own try/catch. */
  async sweepSubmissionVideos(now: Date = new Date()): Promise<void> {
    await this.runSweepStep('expired uploads', () =>
      this.sweepExpiredUploads(now),
    );
    await this.runSweepStep('stuck processing', () =>
      this.sweepStuckProcessing(now),
    );
    await this.runSweepStep('closed submissions', () =>
      this.sweepClosedSubmissions(),
    );
    await this.runSweepStep('replaced files', () => this.sweepReplacedAssets());
    await this.runSweepStep('failed files', () => this.sweepFailedAssets());
  }

  private async runSweepStep(
    stepName: string,
    step: () => Promise<void>,
  ): Promise<void> {
    try {
      await step();
    } catch (error) {
      this.logger.error(
        `Submission video sweep step "${stepName}" failed: ${describeMuxFailure(error)}`,
      );
    }
  }

  private async sweepEachRow(
    rows: CinemaSubmission[],
    handleRow: (submission: CinemaSubmission) => Promise<void>,
  ): Promise<void> {
    for (const submission of rows) {
      try {
        await handleRow(submission);
      } catch (error) {
        // One unreachable row never stops the sweep.
        this.logger.warn(
          `Submission video sweep failed for submission ${submission.id}: ${describeMuxFailure(error)}`,
        );
      }
    }
  }

  // Step 1: an upload with no finished file 24 hours after it was minted.
  private async sweepExpiredUploads(now: Date): Promise<void> {
    const cutoff = new Date(
      now.getTime() - CINEMA_LIMITS.submissionVideoUploadExpiryMs,
    );
    const openAwaiting = {
      status: In(OPEN_STATUSES),
      videoStatus: 'awaiting_upload' as CinemaSubmissionVideoStatus,
    };
    const rows = await this.submissions.find({
      where: [
        { ...openAwaiting, videoLastEventAt: LessThan(cutoff) },
        { ...openAwaiting, videoLastEventAt: IsNull() },
      ],
      order: SWEEP_ORDER,
      take: SWEEP_BATCH_SIZE,
    });
    await this.sweepEachRow(rows, async (submission) => {
      if (isClockAtOrAfter(submission.videoLastEventAt, cutoff)) {
        return; // a fresh upload was minted after the read
      }
      const uploadId = submission.muxUploadId;
      if (uploadId) {
        const createdAssetId = await this.readUploadAssetId(uploadId);
        if (createdAssetId) {
          await this.onUploadAssetCreated(uploadId, createdAssetId);
          await this.syncAssetState(createdAssetId);
          return;
        }
        await this.cancelUploadBestEffort(uploadId, submission.id);
      }
      // The clock guard leaves a row alone when a fresh upload was minted
      // after this sweep read it.
      await this.updateWhere(
        {
          videoStatus: 'failed',
          videoFailureReason: 'cinema_video_upload_expired',
          muxUploadId: null,
          videoLastEventAt: () => 'now()',
        },
        [
          '"id" = :submissionId',
          `"video_status" = 'awaiting_upload'`,
          '"status" IN (:...openStatuses)',
          '("video_last_event_at" IS NULL OR "video_last_event_at" < :cutoff)',
        ],
        { submissionId: submission.id, openStatuses: OPEN_STATUSES, cutoff },
      );
    });
  }

  // Step 2: a processing file with no event for 15 minutes is polled.
  private async sweepStuckProcessing(now: Date): Promise<void> {
    const cutoff = new Date(
      now.getTime() - CINEMA_LIMITS.submissionVideoStuckAfterMs,
    );
    const openProcessing = {
      status: In(OPEN_STATUSES),
      videoStatus: 'processing' as CinemaSubmissionVideoStatus,
      muxAssetId: Not(IsNull()),
    };
    const rows = await this.submissions.find({
      where: [
        { ...openProcessing, videoLastEventAt: LessThan(cutoff) },
        { ...openProcessing, videoLastEventAt: IsNull() },
      ],
      order: SWEEP_ORDER,
      take: SWEEP_BATCH_SIZE,
    });
    await this.sweepEachRow(rows, async (submission) => {
      if (isClockAtOrAfter(submission.videoLastEventAt, cutoff)) {
        return; // an event arrived after the read
      }
      if (submission.muxAssetId) {
        await this.syncAssetState(submission.muxAssetId);
      }
    });
  }

  // Step 3: a declined or withdrawn submission still holding a Mux id.
  private async sweepClosedSubmissions(): Promise<void> {
    const closed = { status: In(CLOSED_STATUSES) };
    const rows = await this.submissions.find({
      where: [
        { ...closed, muxUploadId: Not(IsNull()) },
        { ...closed, muxAssetId: Not(IsNull()) },
        { ...closed, replacedMuxAssetId: Not(IsNull()) },
      ],
      order: SWEEP_ORDER,
      take: SWEEP_BATCH_SIZE,
    });
    await this.sweepEachRow(rows, (submission) =>
      this.releaseClosedSubmissionVideo(submission.id),
    );
  }

  // Step 4: a replaced file kept after its replacement became ready, or after
  // accept (the draft film takes `mux_asset_id` only).
  private async sweepReplacedAssets(): Promise<void> {
    const rows = await this.submissions.find({
      where: [
        {
          status: In(OPEN_STATUSES),
          videoStatus: 'ready',
          replacedMuxAssetId: Not(IsNull()),
        },
        { status: 'accepted', replacedMuxAssetId: Not(IsNull()) },
      ],
      order: SWEEP_ORDER,
      take: SWEEP_BATCH_SIZE,
    });
    await this.sweepEachRow(rows, async (submission) => {
      if (!submission.replacedMuxAssetId) {
        return;
      }
      const hasDeletedAsset = await this.releaseReplacedAsset(
        submission.id,
        submission.replacedMuxAssetId,
      );
      if (!hasDeletedAsset) {
        await this.markSweepAttempt(submission.id);
      }
    });
  }

  // D7 retry: a too-long, no-picture or errored file whose deletion failed
  // keeps its id on a failed row; it is never played, so it is deleted here.
  private async sweepFailedAssets(): Promise<void> {
    const rows = await this.submissions.find({
      where: {
        status: Not(In(CLOSED_STATUSES)),
        videoStatus: 'failed',
        muxAssetId: Not(IsNull()),
      },
      order: SWEEP_ORDER,
      take: SWEEP_BATCH_SIZE,
    });
    await this.sweepEachRow(rows, async (submission) => {
      const assetId = submission.muxAssetId;
      if (!assetId) {
        return;
      }
      const hasDeletedAsset = await this.deleteAssetReportingSuccess(
        assetId,
        submission.id,
      );
      if (hasDeletedAsset) {
        await this.updateWhere(
          { muxAssetId: null, muxPlaybackId: null },
          [
            '"id" = :submissionId',
            '"mux_asset_id" = :assetId',
            `"video_status" = 'failed'`,
          ],
          { submissionId: submission.id, assetId },
        );
      } else {
        await this.markSweepAttempt(submission.id);
      }
    });
  }

  // Moves a row whose release failed to the back of the sweep order. Rows
  // still uploading or processing on an open submission keep their clock,
  // since steps 1 and 2 cut on it.
  private async markSweepAttempt(submissionId: string): Promise<void> {
    await this.updateWhere(
      { videoLastEventAt: () => 'now()' },
      [
        '"id" = :submissionId',
        `NOT ("status" IN (:...openStatuses) AND "video_status" IN ('awaiting_upload','processing'))`,
      ],
      { submissionId, openStatuses: OPEN_STATUSES },
    );
  }

  // --- helpers ---

  // Finds the row an event matches. A declined or withdrawn row is released
  // and answers null; an accepted row is left alone.
  private async findOpenSubmissionForEvent(
    matchColumn: MatchColumn,
    matchValue: string,
  ): Promise<CinemaSubmission | null> {
    if (!matchValue) {
      return null; // an undefined id in a TypeORM `where` matches any row
    }
    const submission = await this.submissions.findOne({
      where:
        matchColumn === 'muxUploadId'
          ? { muxUploadId: matchValue }
          : { muxAssetId: matchValue },
    });
    if (!submission) {
      return null;
    }
    if (isClosedSubmissionStatus(submission.status)) {
      await this.releaseClosedSubmissionVideo(submission.id);
      return null;
    }
    return isOpenSubmissionStatus(submission.status) ? submission : null;
  }

  private transitionOpen(
    matchColumn: MatchColumn,
    matchValue: string,
    fromVideoStatuses: CinemaSubmissionVideoStatus[],
    changes: SubmissionChanges,
  ): Promise<boolean> {
    return this.updateWhere(
      { ...changes, videoLastEventAt: () => 'now()' },
      [
        `${MATCH_COLUMN_SQL[matchColumn]} = :matchValue`,
        '"video_status" IN (:...fromVideoStatuses)',
        '"status" IN (:...openStatuses)',
      ],
      { matchValue, fromVideoStatuses, openStatuses: OPEN_STATUSES },
    );
  }

  /** One conditional UPDATE; answers whether it changed a row. */
  private async updateWhere(
    changes: SubmissionChanges,
    conditions: string[],
    parameters: Record<string, unknown>,
  ): Promise<boolean> {
    const result = await this.submissions
      .createQueryBuilder()
      .update(CinemaSubmission)
      .set(changes)
      .where(conditions.join(' AND '), parameters)
      .execute();
    return (result.affected ?? 0) > 0;
  }

  /** Answers whether Mux confirmed the deletion. */
  private async releaseReplacedAsset(
    submissionId: string,
    replacedAssetId: string,
  ): Promise<boolean> {
    const hasDeletedAsset = await this.deleteAssetReportingSuccess(
      replacedAssetId,
      submissionId,
    );
    if (hasDeletedAsset) {
      await this.updateWhere(
        { replacedMuxAssetId: null },
        ['"id" = :submissionId', '"replaced_mux_asset_id" = :replacedAssetId'],
        { submissionId, replacedAssetId },
      );
    }
    return hasDeletedAsset;
  }

  // Cancels the upload and deletes what it produced, then nulls the upload id
  // once Mux confirmed both.
  private async releaseUpload(
    submission: CinemaSubmission,
    uploadId: string,
  ): Promise<boolean> {
    const hasReleasedUpload = await this.cancelUploadAndDeleteItsAsset(
      submission.id,
      uploadId,
      [submission.muxAssetId, submission.replacedMuxAssetId],
    );
    if (!hasReleasedUpload) {
      return false;
    }
    await this.updateWhere(
      { muxUploadId: null },
      ['"id" = :submissionId', '"mux_upload_id" = :uploadId'],
      { submissionId: submission.id, uploadId },
    );
    return true;
  }

  // Deletes a ready asset the submission cannot keep, then fails the file with
  // `reason`. D7: the asset id is kept when Mux does not confirm the deletion,
  // so the next upload, a decision or the sweep retries it.
  private async refuseReadyAsset(
    submission: CinemaSubmission,
    assetId: string,
    reason: CinemaVideoFailureReason,
  ): Promise<void> {
    const hasDeletedAsset = await this.deleteAssetReportingSuccess(
      assetId,
      submission.id,
    );
    await this.transitionOpen('muxAssetId', assetId, ['processing'], {
      videoStatus: 'failed',
      videoFailureReason: reason,
      muxUploadId: null,
      muxPlaybackId: null,
      ...(hasDeletedAsset ? { muxAssetId: null } : {}),
    });
  }

  // Reads the track list of a ready asset whose event did not carry it. An
  // asset Mux no longer knows (404) answers null; other failures throw, so
  // Mux retries the webhook.
  private async readHasVideoTrackOrNull(
    assetId: string,
  ): Promise<boolean | null> {
    const asset = await this.readAssetOrNull(assetId);
    return asset === null ? null : asset.hasVideoTrack;
  }

  // An asset Mux no longer knows (404) answers null.
  private async readAssetOrNull(assetId: string): Promise<AssetState | null> {
    try {
      return await this.mux.getAsset(assetId);
    } catch (error) {
      if (isNotFoundFailure(error)) {
        return null;
      }
      throw error;
    }
  }

  // An upload Mux no longer knows (404) produced nothing we can reach.
  private async readUploadAssetId(uploadId: string): Promise<string | null> {
    try {
      const upload = await this.mux.getUpload(uploadId);
      return upload.assetId;
    } catch (error) {
      if (isNotFoundFailure(error)) {
        return null;
      }
      throw error;
    }
  }

  private async cancelUploadBestEffort(
    uploadId: string,
    submissionId: string,
  ): Promise<void> {
    try {
      await this.mux.cancelDirectUpload(uploadId);
    } catch (error) {
      this.logger.warn(
        `Could not cancel the expired film upload of submission ${submissionId}: ${describeMuxFailure(error)}`,
      );
    }
  }

  private async deleteAssetReportingSuccess(
    assetId: string,
    submissionId: string,
  ): Promise<boolean> {
    try {
      await this.mux.deleteAsset(assetId);
      return true;
    } catch (error) {
      this.logger.warn(
        `Could not delete a film file of submission ${submissionId} at Mux: ${describeMuxFailure(error)}`,
      );
      return false;
    }
  }
}
