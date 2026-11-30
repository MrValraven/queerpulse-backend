import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager, Not } from 'typeorm';
import { isUniqueViolation } from '../common/db-errors';
import { ModAuditService } from '../moderation/mod-audit.service';
import { writeCinemaAudit } from './cinema-audit';
import { allocateCinemaSlug, cinemaSlugBase } from './cinema-slug';
import {
  CINEMA_AUDIT_ACTIONS,
  type CinemaOpenCallType,
  type CinemaPublishStatus,
  cinemaError,
} from './cinema.constants';
import type {
  CreateCinemaOpenCallDto,
  UpdateCinemaOpenCallDto,
} from './dto/admin-cinema-open-call.dto';
import { CinemaOpenCall } from './entities/cinema-open-call.entity';
import { CinemaSubmission } from './entities/cinema-submission.entity';

export interface AdminCinemaOpenCall {
  id: string;
  slug: string;
  title: string;
  callType: CinemaOpenCallType;
  brief: string;
  details: { label: string; value: string }[];
  deadlineAt: string;
  status: CinemaPublishStatus;
  /** `deadlineAt` is in the future. */
  isOpen: boolean;
  publishedAt: string | null;
  /** Every submission naming this call, whatever its status. */
  submissionCount: number;
  updatedAt: string;
}

/** `$1` is a list of open call ids. How many submissions name each call. */
export const OPEN_CALL_SUBMISSION_COUNTS_SQL = `SELECT "submission"."open_call_id" AS "open_call_id", COUNT(*)::int AS "submission_count"
  FROM "cinema_submissions" "submission"
 WHERE "submission"."open_call_id" = ANY($1::uuid[])
 GROUP BY "submission"."open_call_id"`;

const OPEN_CALL_SLUG_FALLBACK = 'open-call';

function toAdminCinemaOpenCall(
  call: CinemaOpenCall,
  submissionCount: number,
  now: Date,
): AdminCinemaOpenCall {
  return {
    id: call.id,
    slug: call.slug,
    title: call.title,
    callType: call.callType,
    brief: call.brief,
    details: call.details,
    deadlineAt: call.deadlineAt.toISOString(),
    status: call.status,
    isOpen: call.deadlineAt.getTime() > now.getTime(),
    publishedAt: call.publishedAt ? call.publishedAt.toISOString() : null,
    submissionCount,
    updatedAt: call.updatedAt.toISOString(),
  };
}

/**
 * Staff authoring of Cinema open calls. A new call is a draft; publishing
 * needs a future deadline and stamps `published_at`; unpublishing clears it
 * and keeps every submission that names the call. Only drafts can be deleted.
 * Each write locks the call row and records its audit row in the same
 * transaction.
 */
@Injectable()
export class AdminCinemaOpenCallsService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly modAudit: ModAuditService,
  ) {}

  async list(now: Date = new Date()): Promise<AdminCinemaOpenCall[]> {
    const calls = await this.dataSource.manager.find(CinemaOpenCall, {
      order: { deadlineAt: 'DESC', id: 'ASC' },
    });
    if (calls.length === 0) {
      return [];
    }
    const countRows = await this.dataSource.query<
      { open_call_id: string; submission_count: number }[]
    >(OPEN_CALL_SUBMISSION_COUNTS_SQL, [calls.map((call) => call.id)]);
    const countsByCallId = new Map(
      countRows.map((row) => [row.open_call_id, row.submission_count]),
    );
    return calls.map((call) =>
      toAdminCinemaOpenCall(call, countsByCallId.get(call.id) ?? 0, now),
    );
  }

  create(
    actorId: string,
    dto: CreateCinemaOpenCallDto,
  ): Promise<AdminCinemaOpenCall> {
    return this.dataSource.transaction(async (manager) => {
      const slug = dto.slug
        ? await this.assertSlugFree(manager, dto.slug)
        : await allocateCinemaSlug(
            cinemaSlugBase(dto.title, OPEN_CALL_SLUG_FALLBACK),
            (candidate) =>
              manager.exists(CinemaOpenCall, { where: { slug: candidate } }),
          );
      const call = await this.saveOrSlugTaken(
        manager,
        manager.create(CinemaOpenCall, {
          slug,
          title: dto.title,
          callType: dto.callType,
          brief: dto.brief,
          details: (dto.details ?? []).map(({ label, value }) => ({
            label,
            value,
          })),
          deadlineAt: new Date(dto.deadlineAt),
          status: 'draft',
          publishedAt: null,
          createdById: actorId,
        }),
      );
      await writeCinemaAudit(this.modAudit, manager, {
        actorId,
        action: CINEMA_AUDIT_ACTIONS.openCallCreated,
        subjectId: call.id,
        detail: `slug=${call.slug}`,
      });
      return toAdminCinemaOpenCall(call, 0, new Date());
    });
  }

  update(
    actorId: string,
    openCallId: string,
    dto: UpdateCinemaOpenCallDto,
  ): Promise<AdminCinemaOpenCall> {
    return this.dataSource.transaction(async (manager) => {
      const call = await this.loadForUpdate(manager, openCallId);
      const changedFields: string[] = [];
      if (dto.title !== undefined && dto.title !== call.title) {
        call.title = dto.title;
        changedFields.push('title');
      }
      if (dto.slug !== undefined && dto.slug !== call.slug) {
        call.slug = await this.assertSlugFree(manager, dto.slug, call.id);
        changedFields.push('slug');
      }
      if (dto.callType !== undefined && dto.callType !== call.callType) {
        call.callType = dto.callType;
        changedFields.push('callType');
      }
      if (dto.brief !== undefined && dto.brief !== call.brief) {
        call.brief = dto.brief;
        changedFields.push('brief');
      }
      if (dto.details !== undefined) {
        call.details = dto.details.map(({ label, value }) => ({
          label,
          value,
        }));
        changedFields.push('details');
      }
      if (dto.deadlineAt !== undefined) {
        const deadlineAt = new Date(dto.deadlineAt);
        if (deadlineAt.getTime() !== call.deadlineAt.getTime()) {
          call.deadlineAt = deadlineAt;
          changedFields.push('deadlineAt');
        }
      }
      if (changedFields.length > 0) {
        await this.saveOrSlugTaken(manager, call);
        await writeCinemaAudit(this.modAudit, manager, {
          actorId,
          action: CINEMA_AUDIT_ACTIONS.openCallUpdated,
          subjectId: call.id,
          detail: `fields=${changedFields.join(',')}`,
        });
      }
      return this.toResponse(manager, call, new Date());
    });
  }

  publish(
    actorId: string,
    openCallId: string,
    now: Date = new Date(),
  ): Promise<AdminCinemaOpenCall> {
    return this.dataSource.transaction(async (manager) => {
      const call = await this.loadForUpdate(manager, openCallId);
      if (call.status !== 'published') {
        if (call.deadlineAt.getTime() <= now.getTime()) {
          throw cinemaError('cinema_open_call_deadline_past');
        }
        call.status = 'published';
        call.publishedAt = now;
        await manager.save(call);
        await writeCinemaAudit(this.modAudit, manager, {
          actorId,
          action: CINEMA_AUDIT_ACTIONS.openCallPublished,
          subjectId: call.id,
          detail: `slug=${call.slug}`,
        });
      }
      return this.toResponse(manager, call, now);
    });
  }

  unpublish(actorId: string, openCallId: string): Promise<AdminCinemaOpenCall> {
    return this.dataSource.transaction(async (manager) => {
      const call = await this.loadForUpdate(manager, openCallId);
      if (call.status === 'published') {
        call.status = 'draft';
        call.publishedAt = null;
        await manager.save(call);
        await writeCinemaAudit(this.modAudit, manager, {
          actorId,
          action: CINEMA_AUDIT_ACTIONS.openCallUnpublished,
          subjectId: call.id,
          detail: `slug=${call.slug}`,
        });
      }
      return this.toResponse(manager, call, new Date());
    });
  }

  async remove(actorId: string, openCallId: string): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      const call = await this.loadForUpdate(manager, openCallId);
      if (call.status === 'published') {
        throw cinemaError('cinema_open_call_not_draft');
      }
      await manager.remove(call);
      await writeCinemaAudit(this.modAudit, manager, {
        actorId,
        action: CINEMA_AUDIT_ACTIONS.openCallDeleted,
        subjectId: openCallId,
        detail: `slug=${call.slug}`,
      });
    });
  }

  private async loadForUpdate(
    manager: EntityManager,
    openCallId: string,
  ): Promise<CinemaOpenCall> {
    const call = await manager.findOne(CinemaOpenCall, {
      where: { id: openCallId },
      lock: { mode: 'pessimistic_write' },
    });
    if (!call) {
      throw cinemaError('cinema_open_call_not_found');
    }
    return call;
  }

  /** `slug` when no other open call holds it, else `cinema_slug_taken`. */
  private async assertSlugFree(
    manager: EntityManager,
    slug: string,
    ownCallId?: string,
  ): Promise<string> {
    const isTaken = await manager.exists(CinemaOpenCall, {
      where: ownCallId ? { slug, id: Not(ownCallId) } : { slug },
    });
    if (isTaken) {
      throw cinemaError('cinema_slug_taken');
    }
    return slug;
  }

  /** Two staff members choosing the same slug at once: the unique index
   *  decides and the loser gets `cinema_slug_taken`. */
  private async saveOrSlugTaken(
    manager: EntityManager,
    call: CinemaOpenCall,
  ): Promise<CinemaOpenCall> {
    try {
      return await manager.save(call);
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw cinemaError('cinema_slug_taken');
      }
      throw error;
    }
  }

  private async toResponse(
    manager: EntityManager,
    call: CinemaOpenCall,
    now: Date,
  ): Promise<AdminCinemaOpenCall> {
    const submissionCount = await manager.count(CinemaSubmission, {
      where: { openCallId: call.id },
    });
    return toAdminCinemaOpenCall(call, submissionCount, now);
  }
}
