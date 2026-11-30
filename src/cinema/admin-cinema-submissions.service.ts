import { BadRequestException, Injectable, Logger } from '@nestjs/common';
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
import { allocateCinemaSlug, cinemaSlugBase } from './cinema-slug';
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

function isOpenStatus(status: CinemaSubmissionStatus): boolean {
  return OPEN_STATUSES.includes(status);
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
        let createdTitleId: string | null = null;
        if (draftKind) {
          createdTitleId = await this.createDraftTitle(
            manager,
            actor.userId,
            submission,
            draftKind,
            copiedPosterKey,
            posterCopy.isCopyFailed,
          );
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
          detail: createdTitleId ? `title=${createdTitleId}` : undefined,
        });
      });
    } catch (error) {
      await this.discardCopiedPoster(submissionId, copiedPosterKey);
      throw error;
    }
    this.emitDecided(submissionId);
    return this.get(submissionId);
  }

  async decline(
    actorId: string,
    submissionId: string,
    dto: DeclineCinemaSubmissionDto,
  ): Promise<AdminCinemaSubmission> {
    this.assertSubmissionId(submissionId);
    await this.dataSource.transaction(async (manager) => {
      const submission = await this.lockOpenSubmission(manager, submissionId);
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
    this.emitDecided(submissionId);
    return this.get(submissionId);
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
   * Nothing here sets `publishedAt`, so the title stays a draft.
   */
  private async createDraftTitle(
    manager: EntityManager,
    actorId: string,
    submission: CinemaSubmission,
    kind: 'film' | 'short',
    coverKey: string | null,
    isPosterCopyFailed: boolean,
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
        status: TitleStatus.Draft,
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
