import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { ModAuditService } from '../moderation/mod-audit.service';
import { writeCinemaAudit } from './cinema-audit';
import {
  loadSubmissionJoins,
  toCinemaSubmissionMine,
  type CinemaSubmissionMine,
} from './cinema-submission-response';
import {
  CinemaSubmissionVideoService,
  describeMuxFailure,
} from './cinema-submission-video.service';
import { currentCinemaTerms } from './cinema-terms';
import { stampTitleRemovedWithin } from './cinema-title-removal';
import { assertCinemaUploadKey } from './cinema-upload-access';
import {
  CINEMA_AUDIT_ACTIONS,
  CINEMA_LIMITS,
  CINEMA_SUBMISSION_OPEN_STATUSES,
  CINEMA_SUBMISSION_PERSONA_KINDS,
  CINEMA_TERMS_VERSION_CURRENT,
  cinemaError,
  type CinemaFilmDelivery,
  type CinemaSubmissionStatus,
} from './cinema.constants';
import { CinemaService } from './cinema.service';
import type {
  CinemaSubmissionVideoUploadDto,
  CreateCinemaSubmissionDto,
  UpdateCinemaSubmissionScreenerDto,
} from './dto/cinema-submission.dto';
import { CinemaOpenCall } from './entities/cinema-open-call.entity';
import { CinemaSubmission } from './entities/cinema-submission.entity';
import { CinemaTitle } from './entities/cinema-title.entity';
import { MuxService } from './mux.service';

export interface CinemaTerms {
  version: string;
  text: string;
  effectiveFrom: string;
}

/** `$1` the persona, `$2` the caller. Persona co-ownership is a
 *  `subprofile_members` row; the persona's kind decides if a film can credit it. */
export const CINEMA_PERSONA_OWNER_SQL = `SELECT "subprofiles"."kind"::text AS "kind" FROM "subprofile_members" JOIN "subprofiles" ON "subprofiles"."id" = "subprofile_members"."subprofile_id" WHERE "subprofile_members"."subprofile_id" = $1 AND "subprofile_members"."user_id" = $2 LIMIT 1`;

/** `$1` the caller. Serialises one member's concurrent submissions, so the
 *  open-submission count below cannot be raced past its cap. */
export const CINEMA_LOCK_SUBMITTER_SQL = `SELECT "id" FROM "users" WHERE "id" = $1 FOR UPDATE`;

/** `$1` the caller, `$2` the open statuses. */
export const CINEMA_OPEN_SUBMISSION_COUNT_SQL = `SELECT COUNT(*)::int AS "count" FROM "cinema_submissions" WHERE "submitter_user_id" = $1 AND "status" = ANY($2::text[])`;

const WITHDRAW_AUDIT_DETAIL = 'via=submission_withdrawn';
const NON_WITHDRAWABLE_STATUSES: readonly string[] = ['declined', 'withdrawn'];
const MY_SUBMISSIONS_CAP = 200;
const VIDEO_CONTENT_TYPE_PREFIX = 'video/';

/** The `{ uploadId, uploadUrl }` a member's uploader PUTs the film file to. */
export interface CinemaSubmissionVideoUpload {
  uploadId: string;
  uploadUrl: string;
}

/** What a withdraw releases once its transaction commits (C8.4). */
interface WithdrawOutcome {
  wasOpen: boolean;
  withdrawnTitleId: string | null;
}

/**
 * True when a Mux id moved since `before` was read: another mint, a webhook
 * or the sweep wrote the row while this request minted. Every harmful move
 * changes an id (asset_created sets the asset, expiry nulls the upload, the
 * sweep nulls the asset, another mint swaps the upload). The status is left
 * out on purpose: cancelling the earlier upload makes Mux send
 * `video.upload.cancelled`, which moves the row from awaiting_upload to
 * failed with its ids unchanged, and the mint's write resets that status and
 * reason anyway. Processing is refused separately.
 */
function hasVideoChangedSince(
  before: CinemaSubmission,
  locked: CinemaSubmission,
): boolean {
  return (
    locked.muxUploadId !== before.muxUploadId ||
    locked.muxAssetId !== before.muxAssetId ||
    locked.replacedMuxAssetId !== before.replacedMuxAssetId
  );
}

function isOpenSubmissionStatus(status: CinemaSubmissionStatus): boolean {
  return (CINEMA_SUBMISSION_OPEN_STATUSES as readonly string[]).includes(
    status,
  );
}

/** The owner (404) and open status (409) checks C3.3 and C3.4 share; C3.3
 *  runs them before the mint and again under the row lock. */
function assertOwnOpenSubmission(
  submission: CinemaSubmission | null,
  userId: string,
): asserts submission is CinemaSubmission {
  if (!submission || submission.submitterUserId !== userId) {
    throw cinemaError('cinema_submission_not_found');
  }
  if (!isOpenSubmissionStatus(submission.status)) {
    throw cinemaError('cinema_submission_video_locked');
  }
}

/** Empty or whitespace-only optional text is stored as null. */
function nullIfBlank(value: string | null | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

/** Refuses anything but an https link. The DTO and the table's
 *  `CHK_cinema_submissions_screener_https` check say the same, so no write
 *  path stores another scheme. The link itself is never put in the error. */
function assertHttpsScreener(screenerUrl: string): void {
  let protocol: string;
  try {
    protocol = new URL(screenerUrl).protocol;
  } catch {
    throw new BadRequestException('screenerUrl must be an https link');
  }
  if (protocol !== 'https:') {
    throw new BadRequestException('screenerUrl must be an https link');
  }
}

/**
 * Member submissions: a film sent to Cinema, with the rights warranty saved
 * as `rights_confirmed_at` and the `terms_version` the member confirmed.
 * Members write no audit row for their own submission (the row is the
 * evidence); withdrawing an accepted one takes its title down and writes the
 * `cinema_title_taken_down` row. Nothing here logs a screener URL or notes,
 * and no log line, audit row or error carries a Mux id or upload URL; Mux
 * calls never run inside a database transaction.
 */
@Injectable()
export class CinemaSubmissionsService {
  private readonly logger = new Logger(CinemaSubmissionsService.name);

  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(CinemaSubmission)
    private readonly submissions: Repository<CinemaSubmission>,
    @InjectRepository(CinemaOpenCall)
    private readonly openCalls: Repository<CinemaOpenCall>,
    private readonly modAudit: ModAuditService,
    private readonly mux: MuxService,
    private readonly submissionVideo: CinemaSubmissionVideoService,
    private readonly cinema: CinemaService,
  ) {}

  getTerms(): CinemaTerms {
    const { version, text, effectiveFrom } = currentCinemaTerms();
    return { version, text, effectiveFrom };
  }

  async create(
    userId: string,
    dto: CreateCinemaSubmissionDto,
    now: Date = new Date(),
  ): Promise<CinemaSubmissionMine> {
    if (dto.rightsConfirmed !== true) {
      throw cinemaError('cinema_rights_not_confirmed');
    }
    if (dto.termsVersion !== CINEMA_TERMS_VERSION_CURRENT) {
      throw cinemaError('cinema_terms_version_outdated');
    }
    const filmDelivery: CinemaFilmDelivery = dto.filmDelivery ?? 'link';
    const screenerUrl = nullIfBlank(dto.screenerUrl);
    if (filmDelivery === 'link' && screenerUrl === null) {
      throw cinemaError('cinema_screener_url_required');
    }
    if (screenerUrl !== null) {
      assertHttpsScreener(screenerUrl);
    }
    const isUploadDelivery = filmDelivery === 'upload';
    const personaId = dto.personaId;
    if (!personaId) {
      throw cinemaError('cinema_submission_persona_required');
    }
    await this.assertPersonaOwner(personaId, userId);
    if (dto.openCallId) {
      await this.assertOpenCallAcceptsSubmissions(dto.openCallId, now);
    }
    assertCinemaUploadKey(dto.posterKey, 'cinema-poster');

    const submissionId = await this.dataSource.transaction(async (manager) => {
      await manager.query(CINEMA_LOCK_SUBMITTER_SQL, [userId]);
      const countRows = await manager.query<{ count: number | string }[]>(
        CINEMA_OPEN_SUBMISSION_COUNT_SQL,
        [userId, [...CINEMA_SUBMISSION_OPEN_STATUSES]],
      );
      const openCount = Number(countRows[0]?.count ?? 0);
      if (openCount >= CINEMA_LIMITS.openSubmissionsPerMember) {
        throw cinemaError('cinema_submission_limit');
      }
      const submission = manager.create(CinemaSubmission, {
        submitterUserId: userId,
        personaId,
        openCallId: dto.openCallId ?? null,
        status: 'received',
        title: dto.title,
        originalTitle: nullIfBlank(dto.originalTitle),
        directorName: dto.directorName,
        year: dto.year ?? null,
        runtimeMinutes: dto.runtimeMinutes,
        country: dto.country ?? null,
        language: dto.language ?? null,
        format: dto.format,
        synopsis: dto.synopsis,
        statement: nullIfBlank(dto.statement),
        contentNotes: (dto.contentNotes ?? []).map((note) => ({
          topic: note.topic,
          detail: nullIfBlank(note.detail),
          startSeconds: note.startSeconds ?? null,
          endSeconds: note.endSeconds ?? null,
        })),
        captionAvailability: dto.captionAvailability,
        captionLanguages: dto.captionLanguages ?? [],
        posterKey: dto.posterKey ?? null,
        screenerUrl,
        // C3.2: an upload submission waits for its file; the Mux upload is
        // minted later by `requestVideoUpload`.
        videoStatus: isUploadDelivery ? 'awaiting_upload' : 'none',
        videoLastEventAt: isUploadDelivery ? now : null,
        notes: nullIfBlank(dto.notes),
        rightsConfirmedAt: now,
        termsVersion: dto.termsVersion,
        decidedById: null,
        decidedAt: null,
        decisionNote: null,
        createdTitleId: null,
      });
      const saved = await manager.save(submission);
      return saved.id;
    });

    return this.readMine(submissionId, userId);
  }

  async listMine(userId: string): Promise<CinemaSubmissionMine[]> {
    const rows = await this.submissions.find({
      where: { submitterUserId: userId },
      order: { createdAt: 'DESC', id: 'DESC' },
      take: MY_SUBMISSIONS_CAP,
    });
    const joins = await loadSubmissionJoins(
      this.dataSource,
      rows.map((row) => row.id),
    );
    return rows.flatMap((row) => {
      const join = joins.get(row.id);
      return join ? [toCinemaSubmissionMine(row, join)] : [];
    });
  }

  /**
   * Withdraws one of the caller's submissions. An accepted one with a created
   * title takes that title down in the same transaction, so the film leaves
   * Cinema the moment the filmmaker withdraws permission. After the commit
   * (C8.4), an open submission's film file is released at Mux and an
   * accepted one's title assets are deleted; both are best effort and never
   * throw, and the hourly sweep retries what Mux refuses.
   */
  async withdraw(
    userId: string,
    submissionId: string,
  ): Promise<CinemaSubmissionMine> {
    const outcome = await this.dataSource.transaction(
      async (manager): Promise<WithdrawOutcome> => {
        const submission = await manager.findOne(CinemaSubmission, {
          where: { id: submissionId },
          lock: { mode: 'pessimistic_write' },
        });
        if (!submission || submission.submitterUserId !== userId) {
          throw cinemaError('cinema_submission_not_found');
        }
        if (NON_WITHDRAWABLE_STATUSES.includes(submission.status)) {
          throw cinemaError('cinema_submission_not_withdrawable');
        }
        const wasOpen = isOpenSubmissionStatus(submission.status);
        const wasAccepted = submission.status === 'accepted';
        submission.status = 'withdrawn';
        await manager.save(submission);

        if (!wasAccepted || submission.createdTitleId === null) {
          return { wasOpen, withdrawnTitleId: null };
        }
        const withdrawnOutcome: WithdrawOutcome = {
          wasOpen,
          withdrawnTitleId: submission.createdTitleId,
        };
        const title = await manager.findOne(CinemaTitle, {
          where: { id: submission.createdTitleId },
          lock: { mode: 'pessimistic_write' },
        });
        if (!title) {
          return withdrawnOutcome;
        }
        const removal = await stampTitleRemovedWithin(manager, title, {
          reasonCode: 'filmmaker_withdrawn',
          note: null,
          removedById: null,
        });
        if (removal === 'unchanged') {
          return withdrawnOutcome;
        }
        await writeCinemaAudit(this.modAudit, manager, {
          actorId: userId,
          action: CINEMA_AUDIT_ACTIONS.titleTakenDown,
          subjectId: title.id,
          reasonCode: 'filmmaker_withdrawn',
          detail: WITHDRAW_AUDIT_DETAIL,
        });
        return withdrawnOutcome;
      },
    );

    if (outcome.wasOpen) {
      await this.submissionVideo.releaseClosedSubmissionVideo(submissionId);
    } else if (outcome.withdrawnTitleId !== null) {
      await this.cinema.releaseWithdrawnTitleAssets(outcome.withdrawnTitleId);
    }
    return this.readMine(submissionId, userId);
  }

  /**
   * C3.3: mints a Mux direct upload for the film file of one of the caller's
   * open submissions. The checks read the row without a lock; the earlier
   * file's cleanup and the mint run outside any transaction; one transaction
   * then locks the row, re-checks it and records the new upload. The upload
   * URL is returned here only: it never reaches a log line, an audit row, an
   * error or any other response.
   */
  async requestVideoUpload(
    userId: string,
    submissionId: string,
    dto: CinemaSubmissionVideoUploadDto,
  ): Promise<CinemaSubmissionVideoUpload> {
    const submission = await this.submissions.findOne({
      where: { id: submissionId },
    });
    assertOwnOpenSubmission(submission, userId);
    if (!dto.contentType.toLowerCase().startsWith(VIDEO_CONTENT_TYPE_PREFIX)) {
      throw cinemaError('cinema_video_wrong_type');
    }
    if (dto.byteSize > CINEMA_LIMITS.submissionVideoMaxBytes) {
      throw cinemaError('cinema_video_too_large');
    }
    if (submission.videoStatus === 'processing') {
      throw cinemaError('cinema_upload_already_processing');
    }

    await this.clearEarlierVideo(submission);
    const upload = await this.mintSubmissionUpload(submission.id);

    try {
      await this.dataSource.transaction(async (manager) => {
        const locked = await manager.findOne(CinemaSubmission, {
          where: { id: submissionId },
          lock: { mode: 'pessimistic_write' },
        });
        assertOwnOpenSubmission(locked, userId);
        // A row whose Mux ids moved since the unlocked read (a
        // concurrent mint, a webhook, the sweep) would have an upload or
        // asset id overwritten here and billed forever: refuse, and the
        // catch below cancels this request's upload.
        if (
          locked.videoStatus === 'processing' ||
          hasVideoChangedSince(submission, locked)
        ) {
          throw cinemaError('cinema_upload_already_processing');
        }
        if (locked.videoStatus === 'ready' && locked.muxAssetId !== null) {
          // clearEarlierVideo confirmed the earlier replaced asset deleted.
          locked.replacedMuxAssetId = locked.muxAssetId;
        }
        // Every other row's asset was confirmed deleted by clearEarlierVideo,
        // so a row moved to awaiting_upload never carries a mux_asset_id.
        locked.muxAssetId = null;
        locked.muxUploadId = upload.uploadId;
        locked.muxPlaybackId = null;
        locked.videoDurationSeconds = null;
        locked.videoAspectRatio = null;
        locked.videoFailureReason = null;
        locked.videoStatus = 'awaiting_upload';
        locked.videoLastEventAt = new Date();
        await manager.save(locked);
      });
    } catch (error) {
      // The row never recorded the minted upload: cancel it so a late PUT
      // creates no asset nobody can reach, then answer the original cause.
      await this.cancelUnusedUploadBestEffort(upload.uploadId, submissionId);
      throw error;
    }
    return upload;
  }

  /**
   * C3.4: sets or replaces the screener link of one of the caller's open
   * submissions. The video columns are left as they are.
   */
  async updateScreener(
    userId: string,
    submissionId: string,
    dto: UpdateCinemaSubmissionScreenerDto,
  ): Promise<CinemaSubmissionMine> {
    await this.dataSource.transaction(async (manager) => {
      const submission = await manager.findOne(CinemaSubmission, {
        where: { id: submissionId },
        lock: { mode: 'pessimistic_write' },
      });
      assertOwnOpenSubmission(submission, userId);
      assertHttpsScreener(dto.screenerUrl);
      await manager.update(
        CinemaSubmission,
        { id: submissionId },
        { screenerUrl: dto.screenerUrl },
      );
    });
    return this.readMine(submissionId, userId);
  }

  /**
   * C3.3 step 2, before the mint and outside any transaction: cancels a
   * waiting upload and deletes any asset it already produced, deletes a ready
   * file's earlier replaced asset, and deletes the leftover asset of any
   * other row (a failed one in practice). Mux confirming a cancel or a
   * deletion includes a 404. An upload Mux will not confirm cancelled, or an
   * asset it will not delete, answers 502 `cinema_mux_unavailable` before any
   * mint: the row keeps its ids and status, so the next request or the hourly
   * sweep retries, and no id is ever overwritten or nulled while it can still
   * produce or hold an asset.
   */
  private async clearEarlierVideo(submission: CinemaSubmission): Promise<void> {
    if (
      submission.videoStatus === 'awaiting_upload' &&
      submission.muxUploadId !== null
    ) {
      const hasReleasedWaitingUpload =
        await this.submissionVideo.cancelUploadAndDeleteItsAsset(
          submission.id,
          submission.muxUploadId,
          [submission.muxAssetId, submission.replacedMuxAssetId],
        );
      if (!hasReleasedWaitingUpload) {
        throw cinemaError('cinema_mux_unavailable');
      }
    }
    if (
      submission.videoStatus === 'ready' &&
      submission.replacedMuxAssetId !== null
    ) {
      const hasDeletedReplacedAsset = await this.deleteAssetReportingSuccess(
        submission.replacedMuxAssetId,
        submission.id,
      );
      if (!hasDeletedReplacedAsset) {
        throw cinemaError('cinema_mux_unavailable');
      }
    }
    if (submission.videoStatus !== 'ready' && submission.muxAssetId !== null) {
      const hasDeletedLeftoverAsset = await this.deleteAssetReportingSuccess(
        submission.muxAssetId,
        submission.id,
      );
      if (!hasDeletedLeftoverAsset) {
        throw cinemaError('cinema_mux_unavailable');
      }
    }
  }

  /** C3.3 step 3: a 24 hour direct upload; a refusal answers 502
   *  `cinema_mux_unavailable` and logs only the failure's name and status. */
  private async mintSubmissionUpload(
    submissionId: string,
  ): Promise<CinemaSubmissionVideoUpload> {
    try {
      return await this.mux.createDirectUpload(`submission:${submissionId}`, {
        timeoutSeconds: CINEMA_LIMITS.submissionVideoUploadTimeoutSeconds,
      });
    } catch (error) {
      this.logger.warn(
        `Mux refused a direct upload for submission ${submissionId}: ${describeMuxFailure(error)}`,
      );
      throw cinemaError('cinema_mux_unavailable');
    }
  }

  private async cancelUnusedUploadBestEffort(
    uploadId: string,
    submissionId: string,
  ): Promise<void> {
    try {
      await this.mux.cancelDirectUpload(uploadId);
    } catch (error) {
      this.logger.warn(
        `Could not cancel an unused film upload of submission ${submissionId}: ${describeMuxFailure(error)}`,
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
        `Could not delete an earlier film file of submission ${submissionId} at Mux: ${describeMuxFailure(error)}`,
      );
      return false;
    }
  }

  private async assertPersonaOwner(
    personaId: string,
    userId: string,
  ): Promise<void> {
    const rows: { kind: string }[] = await this.dataSource.query(
      CINEMA_PERSONA_OWNER_SQL,
      [personaId, userId],
    );
    const [persona] = rows;
    if (!persona) {
      throw cinemaError('cinema_not_persona_owner');
    }
    if (!CINEMA_SUBMISSION_PERSONA_KINDS.includes(persona.kind)) {
      throw cinemaError('cinema_submission_persona_kind');
    }
  }

  private async assertOpenCallAcceptsSubmissions(
    openCallId: string,
    now: Date,
  ): Promise<void> {
    const openCall = await this.openCalls.findOne({
      where: { id: openCallId },
    });
    if (!openCall || openCall.status !== 'published') {
      throw cinemaError('cinema_open_call_not_found');
    }
    if (openCall.deadlineAt.getTime() <= now.getTime()) {
      throw cinemaError('cinema_open_call_closed');
    }
  }

  /** Reads one of the caller's own submissions in its member shape. */
  private async readMine(
    submissionId: string,
    userId: string,
  ): Promise<CinemaSubmissionMine> {
    const submission = await this.submissions.findOne({
      where: { id: submissionId, submitterUserId: userId },
    });
    const joins = await loadSubmissionJoins(this.dataSource, [submissionId]);
    const join = joins.get(submissionId);
    if (!submission || !join) {
      throw cinemaError('cinema_submission_not_found');
    }
    return toCinemaSubmissionMine(submission, join);
  }
}
