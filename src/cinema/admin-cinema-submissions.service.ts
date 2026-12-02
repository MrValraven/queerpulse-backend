import {
  BadRequestException,
  HttpException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { isUUID } from 'class-validator';
import { DataSource, EntityManager } from 'typeorm';
import { normalizePage, type Paginated } from '../common/pagination';
import { ModAuditService } from '../moderation/mod-audit.service';
import { StorageService } from '../storage/storage.service';
import { User } from '../users/entities/user.entity';
import type { CurrentUserData } from '../auth/decorators/current-user.decorator';
import {
  CINEMA_AUDIT_ACTIONS,
  CINEMA_LIMITS,
  CINEMA_SUBMISSION_OPEN_STATUSES,
  cinemaError,
  type CinemaSubmissionStatus,
} from './cinema.constants';
import { writeCinemaAudit } from './cinema-audit';
import { CINEMA_SUBMISSION_DECIDED } from './cinema.events';
import type { CinemaSubmissionDecidedEvent } from './cinema.events';
import { findLinkablePersona } from './cinema-persona-checks';
import type { CinemaPlaybackSession } from './cinema-response';
import { allocateCinemaSlug, cinemaSlugBase } from './cinema-slug';
import {
  CinemaSubmissionVideoService,
  describeMuxFailure,
} from './cinema-submission-video.service';
import { MuxService } from './mux.service';
import {
  loadSubmissionJoins,
  toAdminCinemaSubmission,
  toAdminCinemaSubmissionRow,
  type AdminCinemaSubmission,
  type AdminCinemaSubmissionRow,
} from './cinema-submission-response';
import {
  AcceptCinemaSubmissionDto,
  AdminCinemaSubmissionsQuery,
  DeclineCinemaSubmissionDto,
  SetCinemaSubmissionStatusDto,
} from './dto/admin-cinema-submission.dto';
import { CinemaContentNote } from './entities/cinema-content-note.entity';
import { CinemaSubmission } from './entities/cinema-submission.entity';
import { CinemaTitleCredit } from './entities/cinema-title-credit.entity';
import {
  CinemaTitle,
  TitleKind,
  TitleStatus,
} from './entities/cinema-title.entity';

const OPEN_STATUSES: readonly CinemaSubmissionStatus[] =
  CINEMA_SUBMISSION_OPEN_STATUSES;

/** The fallback slug base when a submission title holds no usable letters. */
const DRAFT_TITLE_SLUG_FALLBACK = 'film';

/** Held for the length of a draft title transaction so two accepts that start
 *  from the same title text cannot both claim one slug. */
export const CINEMA_TITLE_SLUG_LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtext('cinema_titles_slug'))`;

/** The ready film file of a submission, handed to the draft title on accept. */
interface SubmissionVideoMove {
  muxUploadId: string | null;
  muxAssetId: string;
  muxPlaybackId: string | null;
  durationSeconds: number | null;
  aspectRatio: string | null;
}

function isOpenStatus(status: CinemaSubmissionStatus): boolean {
  return OPEN_STATUSES.includes(status);
}

/** A submission holds a film file that staff can watch and move to a title. */
function hasReadyFile(submission: CinemaSubmission): boolean {
  return (
    submission.videoStatus === 'ready' &&
    submission.muxAssetId !== null &&
    submission.muxPlaybackId !== null
  );
}

/** An upload was minted for the film file and Mux has not received it yet. */
function hasPendingUpload(submission: CinemaSubmission): boolean {
  return (
    submission.videoStatus === 'awaiting_upload' &&
    submission.muxUploadId !== null
  );
}

/** The statuses whose film file staff may watch. A declined or withdrawn
 *  submission waiting for its file's deletion is never watchable. */
function isWatchableStatus(status: CinemaSubmissionStatus): boolean {
  return isOpenStatus(status) || status === 'accepted';
}

/**
 * The accept rules for the film of a submission, in order: a file still
 * processing blocks the decision, and so does a pending upload when no
 * screener link can stand in, and so does a ready asset still waiting for
 * its playback id; a ready file needs a draft title to move to; with no
 * ready file a screener link must stand in. With a screener link a pending
 * upload is let go on accept.
 */
function assertFilmAllowsAccept(
  submission: CinemaSubmission,
  isDraftTitleRequested: boolean,
): void {
  const isStillUploading =
    hasPendingUpload(submission) && submission.screenerUrl === null;
  // A ready asset with no playback id yet can neither move to a title nor be
  // left behind on an accepted row, whatever the screener link.
  const isReadyAssetWithoutPlayback =
    submission.videoStatus === 'ready' &&
    submission.muxAssetId !== null &&
    submission.muxPlaybackId === null;
  if (
    submission.videoStatus === 'processing' ||
    isStillUploading ||
    isReadyAssetWithoutPlayback
  ) {
    throw cinemaError('cinema_submission_video_processing');
  }
  if (hasReadyFile(submission)) {
    if (!isDraftTitleRequested) {
      throw cinemaError('cinema_submission_file_needs_draft');
    }
    return;
  }
  if (submission.screenerUrl === null) {
    throw cinemaError('cinema_submission_no_film');
  }
}

/**
 * Accepting or declining a submission is a decision about its film, so the
 * staff member who sent it never makes it, whatever their role (SEC-145). An
 * `editorial` grant is held by plain members, so without this they could file
 * a film and accept it. Same rule as the writer application self-review in
 * `admin-writer-applications.service.ts`: someone else has to decide.
 */
function assertNotOwnSubmission(
  submission: CinemaSubmission,
  actorId: string,
): void {
  if (submission.submitterUserId === actorId) {
    throw cinemaError('cinema_submission_self_review');
  }
}

function videoMoveOf(submission: CinemaSubmission): SubmissionVideoMove | null {
  if (!hasReadyFile(submission) || submission.muxAssetId === null) {
    return null;
  }
  return {
    muxUploadId: submission.muxUploadId,
    muxAssetId: submission.muxAssetId,
    muxPlaybackId: submission.muxPlaybackId,
    durationSeconds: submission.videoDurationSeconds,
    aspectRatio: submission.videoAspectRatio,
  };
}

function normalizeDecisionNote(note: string | null | undefined): string | null {
  const trimmed = note?.trim();
  return trimmed ? trimmed : null;
}

/**
 * Staff side of Cinema submissions: the queue, the detail page, moving a
 * submission between the open statuses, accepting (optionally with a draft
 * title prefilled from the submission) and declining.
 *
 * Every write locks the submission row, needs an open status, and records its
 * `mod_audit_logs` row in the same transaction. `cinema.submission.decided`
 * fires after the commit. Nothing is published here, and no credit notice
 * fires because the title is a draft.
 *
 * The screener URL, the submitter's notes and the decision note never reach an
 * audit row, a log line or an exception message.
 */
@Injectable()
export class AdminCinemaSubmissionsService {
  private readonly logger = new Logger(AdminCinemaSubmissionsService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly modAudit: ModAuditService,
    private readonly storage: StorageService,
    private readonly eventEmitter: EventEmitter2,
    private readonly mux: MuxService,
    private readonly submissionVideo: CinemaSubmissionVideoService,
  ) {}

  /**
   * The queue, 20 a page. Open statuses read oldest first so staff work the
   * longest wait first; every other view (a closed status or no filter) reads
   * newest first.
   */
  async list(
    query: AdminCinemaSubmissionsQuery,
  ): Promise<Paginated<AdminCinemaSubmissionRow>> {
    const page = normalizePage(query.page);
    const pageSize = CINEMA_LIMITS.adminSubmissionsPageSize;
    const isOpenFilter =
      query.status !== undefined && isOpenStatus(query.status);
    const sortDirection = isOpenFilter ? 'ASC' : 'DESC';
    const [submissions, total] = await this.dataSource.manager.findAndCount(
      CinemaSubmission,
      {
        where: query.status ? { status: query.status } : {},
        order: { createdAt: sortDirection, id: sortDirection },
        skip: (page - 1) * pageSize,
        take: pageSize,
      },
    );
    const joins = await loadSubmissionJoins(
      this.dataSource,
      submissions.map((submission) => submission.id),
    );
    const items = submissions.flatMap((submission) => {
      const join = joins.get(submission.id);
      return join ? [toAdminCinemaSubmissionRow(submission, join)] : [];
    });
    return { items, total, page, pageSize };
  }

  async get(submissionId: string): Promise<AdminCinemaSubmission> {
    if (!isUUID(submissionId)) {
      throw cinemaError('cinema_submission_not_found');
    }
    const submission = await this.dataSource.manager.findOne(CinemaSubmission, {
      where: { id: submissionId },
    });
    if (!submission) {
      throw cinemaError('cinema_submission_not_found');
    }
    return this.toDetail(submission);
  }

  async setStatus(
    actorId: string,
    submissionId: string,
    dto: SetCinemaSubmissionStatusDto,
  ): Promise<AdminCinemaSubmission> {
    this.assertSubmissionId(submissionId);
    await this.dataSource.transaction(async (manager) => {
      const submission = await this.lockOpenSubmission(manager, submissionId);
      if (submission.status === dto.status) {
        return;
      }
      submission.status = dto.status;
      await manager.save(CinemaSubmission, submission);
      await writeCinemaAudit(this.modAudit, manager, {
        actorId,
        action: CINEMA_AUDIT_ACTIONS.submissionStatusChanged,
        subjectId: submission.id,
        detail: `status=${dto.status}`,
      });
    });
    return this.get(submissionId);
  }

  /**
   * Accepts an open submission. With `createDraftTitle` the submission's poster
   * is copied first, under the accepting staff member, so the title outlives
   * the submitter's account erasure; then one transaction makes the draft
   * title, its content notes and a director credit, links `created_title_id`
   * and audits. A failed transaction removes the copied object, best effort.
   *
   * A ready film file moves to the draft title in the same transaction, which
   * then holds the Mux ids and the submission lets go of them. A file still
   * processing, a pending upload with no screener link, a ready file with no
   * draft title and a submission with neither a ready file nor a screener
   * link each answer 409, before the poster copy and again on the locked row.
   * A pending upload beside a screener link is cancelled before the
   * transaction, with any asset it produced deleted, through the same helper
   * decline uses; Mux not confirming that answers 502 `cinema_mux_unavailable`
   * and changes nothing. The transaction then clears the released upload id
   * from the locked row, and a different pending upload found there answers
   * 409 `cinema_submission_video_processing`.
   */
  async accept(
    actor: CurrentUserData,
    submissionId: string,
    dto: AcceptCinemaSubmissionDto,
  ): Promise<AdminCinemaSubmission> {
    this.assertSubmissionId(submissionId);
    const draftKind = dto.createDraftTitle ? dto.kind : undefined;
    if (dto.createDraftTitle && !draftKind) {
      throw new BadRequestException(
        'Choose whether the draft title is a film or a short before accepting with a draft title.',
      );
    }
    const openSubmission = await this.dataSource.manager.findOne(
      CinemaSubmission,
      { where: { id: submissionId } },
    );
    if (!openSubmission) {
      throw cinemaError('cinema_submission_not_found');
    }
    if (!isOpenStatus(openSubmission.status)) {
      throw cinemaError('cinema_submission_not_open');
    }
    // Before any Mux call or poster copy: a refusal changes nothing.
    assertNotOwnSubmission(openSubmission, actor.userId);
    assertFilmAllowsAccept(openSubmission, dto.createDraftTitle);
    const releasedUploadId =
      await this.releasePendingUploadBeforeAccept(openSubmission);
    const posterCopy =
      dto.createDraftTitle && openSubmission.posterKey
        ? await this.copyPosterForDraft(
            submissionId,
            openSubmission.posterKey,
            actor.userId,
          )
        : { key: null, isCopyFailed: false };
    const copiedPosterKey = posterCopy.key;
    try {
      await this.dataSource.transaction(async (manager) => {
        const submission = await this.lockOpenSubmission(manager, submissionId);
        assertFilmAllowsAccept(submission, dto.createDraftTitle);
        // A pending upload other than the one released above (a mint that
        // landed meanwhile) could still produce an asset: refuse.
        if (
          hasPendingUpload(submission) &&
          submission.muxUploadId !== releasedUploadId
        ) {
          throw cinemaError('cinema_submission_video_processing');
        }
        // The `video.upload.cancelled` webhook of our own cancel may land
        // first and fail the row with the released id still on it (or none):
        // an accepted row never shows that stopped upload.
        const isFailedByOurCancel =
          releasedUploadId !== null &&
          submission.videoStatus === 'failed' &&
          submission.videoFailureReason === 'cinema_video_upload_failed' &&
          (submission.muxUploadId === releasedUploadId ||
            submission.muxUploadId === null);
        if (
          releasedUploadId !== null &&
          (submission.muxUploadId === releasedUploadId || isFailedByOurCancel)
        ) {
          // Accepted on the screener link: Mux confirmed the upload gone.
          submission.muxUploadId = null;
          if (
            submission.videoStatus === 'awaiting_upload' ||
            isFailedByOurCancel
          ) {
            submission.videoStatus = 'none';
            submission.videoFailureReason = null;
          }
          submission.videoLastEventAt = new Date();
        }
        const videoMove = draftKind ? videoMoveOf(submission) : null;
        let createdTitleId: string | null = null;
        if (draftKind) {
          createdTitleId = await this.createDraftTitle(
            manager,
            actor.userId,
            submission,
            draftKind,
            copiedPosterKey,
            posterCopy.isCopyFailed,
            videoMove,
          );
        }
        if (videoMove) {
          // The title owns the file now; videoStatus stays 'ready'.
          submission.muxUploadId = null;
          submission.muxAssetId = null;
          submission.muxPlaybackId = null;
        }
        submission.status = 'accepted';
        submission.decidedById = actor.userId;
        submission.decidedAt = new Date();
        submission.decisionNote = normalizeDecisionNote(dto.decisionNote);
        submission.createdTitleId = createdTitleId;
        await manager.save(CinemaSubmission, submission);
        await writeCinemaAudit(this.modAudit, manager, {
          actorId: actor.userId,
          action: CINEMA_AUDIT_ACTIONS.submissionAccepted,
          subjectId: submission.id,
          detail: createdTitleId
            ? `title=${createdTitleId}${videoMove ? '; video=moved' : ''}`
            : undefined,
        });
      });
    } catch (error) {
      await this.discardCopiedPoster(submissionId, copiedPosterKey);
      throw error;
    }
    this.emitDecided(submissionId);
    return this.get(submissionId);
  }

  /**
   * Before the accept transaction, outside it: cancels a pending upload that a
   * screener link lets the accept go past, and deletes any asset it produced.
   * Answers the released upload id, or null when nothing was pending. Mux not
   * confirming answers 502 `cinema_mux_unavailable` before any write, the
   * same rule a new upload request follows.
   */
  private async releasePendingUploadBeforeAccept(
    submission: CinemaSubmission,
  ): Promise<string | null> {
    const uploadId = submission.muxUploadId;
    if (!hasPendingUpload(submission) || uploadId === null) {
      return null;
    }
    const hasReleasedUpload =
      await this.submissionVideo.cancelUploadAndDeleteItsAsset(
        submission.id,
        uploadId,
        [submission.muxAssetId, submission.replacedMuxAssetId],
      );
    if (!hasReleasedUpload) {
      throw cinemaError('cinema_mux_unavailable');
    }
    return uploadId;
  }

  async decline(
    actorId: string,
    submissionId: string,
    dto: DeclineCinemaSubmissionDto,
  ): Promise<AdminCinemaSubmission> {
    this.assertSubmissionId(submissionId);
    await this.dataSource.transaction(async (manager) => {
      const submission = await this.lockOpenSubmission(manager, submissionId);
      assertNotOwnSubmission(submission, actorId);
      submission.status = 'declined';
      submission.decidedById = actorId;
      submission.decidedAt = new Date();
      submission.decisionNote = normalizeDecisionNote(dto.decisionNote);
      await manager.save(CinemaSubmission, submission);
      await writeCinemaAudit(this.modAudit, manager, {
        actorId,
        action: CINEMA_AUDIT_ACTIONS.submissionDeclined,
        subjectId: submission.id,
      });
    });
    // After the commit: no Mux call runs inside the transaction. The release
    // never throws, and a failure is retried by the hourly sweep.
    await this.submissionVideo.releaseClosedSubmissionVideo(submissionId);
    this.emitDecided(submissionId);
    return this.get(submissionId);
  }

  /**
   * A staff playback session for the film file of a submission. Reads no
   * progress, counts no view and writes no audit row.
   */
  async createPlaybackSession(
    submissionId: string,
  ): Promise<CinemaPlaybackSession> {
    this.assertSubmissionId(submissionId);
    const submission = await this.dataSource.manager.findOne(CinemaSubmission, {
      where: { id: submissionId },
    });
    if (!submission) {
      throw cinemaError('cinema_submission_not_found');
    }
    if (!isWatchableStatus(submission.status)) {
      throw cinemaError('cinema_submission_not_open');
    }
    const playbackId = submission.muxPlaybackId;
    if (submission.videoStatus !== 'ready' || playbackId === null) {
      throw cinemaError('cinema_submission_video_not_ready');
    }
    try {
      const tokens = await this.mux.signPlaybackTokens(
        playbackId,
        submission.videoDurationSeconds,
      );
      return {
        hlsUrl: tokens.hlsUrl,
        posterUrl: tokens.posterUrl,
        storyboardUrl: tokens.storyboardUrl,
        expiresAt: tokens.expiresAt.toISOString(),
        resumePositionSeconds: 0,
        durationSeconds: submission.videoDurationSeconds,
        captionTracks: [],
        isPreview: true,
      };
    } catch (error) {
      // A configuration failure (a missing signing key) is already an HTTP
      // error that names its cause for operators; only Mux and network
      // failures answer 502.
      if (error instanceof HttpException) {
        throw error;
      }
      this.logger.warn(
        `Mux playback signing failed for submission ${submissionId}: ${describeMuxFailure(error)}`,
      );
      throw cinemaError('cinema_mux_unavailable');
    }
  }

  private assertSubmissionId(submissionId: string): void {
    if (!isUUID(submissionId)) {
      throw cinemaError('cinema_submission_not_found');
    }
  }

  /** Locks the row for the rest of the transaction. 404 when it is gone, 409
   *  `cinema_submission_not_open` once it is decided or withdrawn. */
  private async lockOpenSubmission(
    manager: EntityManager,
    submissionId: string,
  ): Promise<CinemaSubmission> {
    const submission = await manager.findOne(CinemaSubmission, {
      where: { id: submissionId },
      lock: { mode: 'pessimistic_write' },
    });
    if (!submission) {
      throw cinemaError('cinema_submission_not_found');
    }
    if (!isOpenStatus(submission.status)) {
      throw cinemaError('cinema_submission_not_open');
    }
    return submission;
  }

  /**
   * Inserts the draft title, its content notes (in order) and one director
   * credit named `directorName`. The credit links the submission's persona
   * only while that persona is listenable today. Returns the new title id.
   * Nothing here sets `publishedAt`, so the title stays unpublished. With a
   * `videoMove` the title also takes the submission's Mux ids and duration and
   * starts `ready`; the caller clears the ids on the submission.
   */
  private async createDraftTitle(
    manager: EntityManager,
    actorId: string,
    submission: CinemaSubmission,
    kind: 'film' | 'short',
    coverKey: string | null,
    isPosterCopyFailed: boolean,
    videoMove: SubmissionVideoMove | null,
  ): Promise<string> {
    await manager.query(CINEMA_TITLE_SLUG_LOCK_SQL);
    const slug = await allocateCinemaSlug(
      cinemaSlugBase(submission.title, DRAFT_TITLE_SLUG_FALLBACK),
      (candidate) =>
        manager.exists(CinemaTitle, { where: { slug: candidate } }),
    );
    const title = await manager.save(
      CinemaTitle,
      manager.create(CinemaTitle, {
        kind: kind === 'short' ? TitleKind.Short : TitleKind.Film,
        title: submission.title,
        slug,
        status: videoMove ? TitleStatus.Ready : TitleStatus.Draft,
        ...(videoMove
          ? {
              muxUploadId: videoMove.muxUploadId,
              muxAssetId: videoMove.muxAssetId,
              muxPlaybackId: videoMove.muxPlaybackId,
              durationSeconds: videoMove.durationSeconds,
              aspectRatio: videoMove.aspectRatio,
              lastIngestEventAt: new Date(),
            }
          : {}),
        format: submission.format,
        year: submission.year,
        description: submission.synopsis,
        directorStatement: submission.statement,
        countries: submission.country ? [submission.country] : [],
        spokenLanguages: submission.language ? [submission.language] : [],
        coverImageUrl: coverKey,
        sourceSubmissionId: submission.id,
        createdBy: { id: actorId } as User,
      }),
    );
    if (submission.contentNotes.length > 0) {
      await manager.save(
        CinemaContentNote,
        submission.contentNotes.map((note, position) =>
          manager.create(CinemaContentNote, {
            titleId: title.id,
            topic: note.topic,
            detail: note.detail,
            startSeconds: note.startSeconds,
            endSeconds: note.endSeconds,
            position,
          }),
        ),
      );
    }
    const linkablePersona = submission.personaId
      ? await findLinkablePersona(manager, submission.personaId)
      : null;
    await manager.save(
      CinemaTitleCredit,
      manager.create(CinemaTitleCredit, {
        titleId: title.id,
        role: 'director',
        displayName: submission.directorName,
        personaId: linkablePersona ? linkablePersona.id : null,
        position: 0,
      }),
    );
    await writeCinemaAudit(this.modAudit, manager, {
      actorId,
      action: CINEMA_AUDIT_ACTIONS.titleCreated,
      subjectId: title.id,
      detail: isPosterCopyFailed
        ? 'via=submission_accepted; poster not copied'
        : 'via=submission_accepted',
    });
    return title.id;
  }

  /**
   * Copies the submission poster under the accepting staff member. A failed
   * copy (the object is missing from the bucket, storage is down) must not
   * block the acceptance: the draft title is made with no cover, the audit row
   * says the poster was not copied, and a warning names the cause by error
   * type and submission id only.
   */
  private async copyPosterForDraft(
    submissionId: string,
    posterKey: string,
    ownerUserId: string,
  ): Promise<{ key: string | null; isCopyFailed: boolean }> {
    try {
      const key = await this.storage.copyObjectToOwner(posterKey, ownerUserId);
      return { key, isCopyFailed: false };
    } catch (error) {
      const causeName = error instanceof Error ? error.name : 'unknown error';
      this.logger.warn(
        `Poster of submission ${submissionId} was not copied to the draft title (${causeName}); the title has no cover.`,
      );
      return { key: null, isCopyFailed: true };
    }
  }

  /** Removes the poster copy a failed accept left behind. A storage failure
   *  here only costs bucket space, so it is logged by submission id and the
   *  original error still reaches the caller. */
  private async discardCopiedPoster(
    submissionId: string,
    copiedPosterKey: string | null,
  ): Promise<void> {
    if (!copiedPosterKey) {
      return;
    }
    try {
      await this.storage.deleteObjectByReference(copiedPosterKey);
    } catch {
      this.logger.warn(
        `Could not remove the copied poster of submission ${submissionId} after a failed accept.`,
      );
    }
  }

  private emitDecided(submissionId: string): void {
    const event: CinemaSubmissionDecidedEvent = { submissionId };
    this.eventEmitter.emit(CINEMA_SUBMISSION_DECIDED, event);
  }

  private async toDetail(
    submission: CinemaSubmission,
  ): Promise<AdminCinemaSubmission> {
    const joins = await loadSubmissionJoins(this.dataSource, [submission.id]);
    const join = joins.get(submission.id);
    if (!join) {
      throw cinemaError('cinema_submission_not_found');
    }
    return toAdminCinemaSubmission(submission, join);
  }
}
