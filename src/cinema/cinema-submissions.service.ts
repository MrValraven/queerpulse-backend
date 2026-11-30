import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { ModAuditService } from '../moderation/mod-audit.service';
import { writeCinemaAudit } from './cinema-audit';
import {
  loadSubmissionJoins,
  toCinemaSubmissionMine,
  type CinemaSubmissionMine,
} from './cinema-submission-response';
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
} from './cinema.constants';
import type { CreateCinemaSubmissionDto } from './dto/cinema-submission.dto';
import { CinemaOpenCall } from './entities/cinema-open-call.entity';
import { CinemaSubmission } from './entities/cinema-submission.entity';
import { CinemaTitle } from './entities/cinema-title.entity';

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
 * `cinema_title_taken_down` row. Nothing here logs a screener URL or notes.
 */
@Injectable()
export class CinemaSubmissionsService {
  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(CinemaSubmission)
    private readonly submissions: Repository<CinemaSubmission>,
    @InjectRepository(CinemaOpenCall)
    private readonly openCalls: Repository<CinemaOpenCall>,
    private readonly modAudit: ModAuditService,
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
    assertHttpsScreener(dto.screenerUrl);
    if (dto.personaId) {
      await this.assertPersonaOwner(dto.personaId, userId);
    }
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
        personaId: dto.personaId ?? null,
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
        screenerUrl: dto.screenerUrl,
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
   * Cinema the moment the filmmaker withdraws permission.
   */
  async withdraw(
    userId: string,
    submissionId: string,
  ): Promise<CinemaSubmissionMine> {
    await this.dataSource.transaction(async (manager) => {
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
      const wasAccepted = submission.status === 'accepted';
      submission.status = 'withdrawn';
      await manager.save(submission);

      if (!wasAccepted || submission.createdTitleId === null) {
        return;
      }
      const title = await manager.findOne(CinemaTitle, {
        where: { id: submission.createdTitleId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!title) {
        return;
      }
      const outcome = await stampTitleRemovedWithin(manager, title, {
        reasonCode: 'filmmaker_withdrawn',
        note: null,
        removedById: null,
      });
      if (outcome === 'unchanged') {
        return;
      }
      await writeCinemaAudit(this.modAudit, manager, {
        actorId: userId,
        action: CINEMA_AUDIT_ACTIONS.titleTakenDown,
        subjectId: title.id,
        reasonCode: 'filmmaker_withdrawn',
        detail: WITHDRAW_AUDIT_DETAIL,
      });
    });

    return this.readMine(submissionId, userId);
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
