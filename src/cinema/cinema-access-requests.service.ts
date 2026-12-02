import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { isUUID } from 'class-validator';
import { DataSource, In, Repository } from 'typeorm';
import { MemberRef, toMemberRef } from '../common/member-ref';
import { ModAuditService } from '../moderation/mod-audit.service';
import { Profile } from '../users/entities/profile.entity';
import {
  AdminCinemaAccessRequestPage,
  CinemaAccessGrantResponse,
  CinemaAccessRequestRow,
  CinemaAccessRequestState,
  decodeCinemaAccessRequestCursor,
  encodeCinemaAccessRequestCursor,
  toAdminCinemaAccessRequest,
} from './cinema-access-response';
import { CinemaAccessService } from './cinema-access.service';
import {
  CINEMA_AUDIT_ACTIONS,
  CINEMA_LIMITS,
  cinemaError,
} from './cinema.constants';

/**
 * The rows Waiting shows: the member is active and holds no grant. A grant
 * deletes the row in its own transaction, so the second rule only covers a
 * request filed in the moment a grant committed.
 */
const WAITING_REQUEST_FILTER_SQL = `"member"."status" = 'active'
  AND NOT EXISTS (SELECT 1 FROM "cinema_access_grants" "grant" WHERE "grant"."user_id" = "request"."user_id")`;

/**
 * Files one request. `$1` the member. The insert skips a member who holds a
 * grant by the time it runs, so a grant that commits after the access check
 * leaves no request behind to resurface after a later revoke. An empty result
 * means a grant or a request exists.
 */
export const CINEMA_REQUEST_ACCESS_INSERT_SQL = `INSERT INTO "cinema_access_requests" ("user_id")
  SELECT $1::uuid
  WHERE NOT EXISTS (SELECT 1 FROM "cinema_access_grants" WHERE "user_id" = $1::uuid)
  ON CONFLICT ("user_id") DO NOTHING
  RETURNING "created_at"`;

/** `$1` cursor createdAt, `$2` cursor id, `$3` limit (page size + 1). */
export const CINEMA_WAITING_PAGE_SQL = `SELECT "request"."id", "request"."user_id", "request"."created_at", "request"."is_from_invite"
  FROM "cinema_access_requests" "request"
  INNER JOIN "users" "member" ON "member"."id" = "request"."user_id"
 WHERE ${WAITING_REQUEST_FILTER_SQL}
   AND ($1::timestamptz IS NULL OR ("request"."created_at", "request"."id") > ($1::timestamptz, $2::uuid))
 ORDER BY "request"."created_at" ASC, "request"."id" ASC
 LIMIT $3`;

export const CINEMA_WAITING_COUNT_SQL = `SELECT COUNT(*)::int AS "total_count"
  FROM "cinema_access_requests" "request"
  INNER JOIN "users" "member" ON "member"."id" = "request"."user_id"
 WHERE ${WAITING_REQUEST_FILTER_SQL}`;

/**
 * Cinema access requests, copied from `StudioAccessRequestsService`. A member
 * asks for Cinema access once (`cinema_access_requests` keeps one row per
 * member) and may cancel; staff read the waiting list oldest first and grant
 * or dismiss. A grant goes through `CinemaAccessService.grant`, which deletes
 * the request in the grant transaction and tells the member once the grant is
 * new. A dismiss deletes the row quietly: no notification and no message
 * reach the member.
 */
@Injectable()
export class CinemaAccessRequestsService {
  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(Profile) private readonly profiles: Repository<Profile>,
    private readonly access: CinemaAccessService,
    private readonly modAudit: ModAuditService,
  ) {}

  /**
   * Files the caller's request. A member who holds a grant reads 409
   * `cinema_access_already_granted`; a second request reads 409
   * `cinema_access_request_exists`.
   */
  async requestAccess(userId: string): Promise<CinemaAccessRequestState> {
    if (await this.access.hasAccess(userId)) {
      throw cinemaError('cinema_access_already_granted');
    }
    const insertedRows: { created_at: Date }[] = await this.dataSource.query(
      CINEMA_REQUEST_ACCESS_INSERT_SQL,
      [userId],
    );
    const insertedRow = insertedRows.at(0);
    if (!insertedRow) {
      // A grant that landed after the first check also empties the insert.
      throw cinemaError(
        (await this.access.hasAccess(userId))
          ? 'cinema_access_already_granted'
          : 'cinema_access_request_exists',
      );
    }
    return {
      hasPendingRequest: true,
      requestedAt: insertedRow.created_at.toISOString(),
    };
  }

  /** `DELETE /cinema/access-requests/me`, idempotent. */
  async cancelRequest(userId: string): Promise<void> {
    await this.dataSource.query(
      `DELETE FROM "cinema_access_requests" WHERE "user_id" = $1`,
      [userId],
    );
  }

  /** Whether the caller has a request waiting, for `GET /cinema/me`. */
  async hasPendingRequest(userId: string): Promise<boolean> {
    const rows: unknown[] = await this.dataSource.query(
      `SELECT 1 FROM "cinema_access_requests" WHERE "user_id" = $1`,
      [userId],
    );
    return rows.length > 0;
  }

  /**
   * One page of Waiting, oldest first, `CINEMA_LIMITS.accessRequestsPageSize`
   * rows a page. A malformed cursor reads as the first page. `totalCount`
   * counts every waiting row under the same filter as the page.
   */
  async listWaiting(
    cursor: string | undefined,
  ): Promise<AdminCinemaAccessRequestPage> {
    const position = decodeCinemaAccessRequestCursor(cursor);
    const pageSize = CINEMA_LIMITS.accessRequestsPageSize;
    const [rows, totalCount] = await Promise.all([
      this.dataSource.query<CinemaAccessRequestRow[]>(CINEMA_WAITING_PAGE_SQL, [
        position?.createdAt ?? null,
        position?.id ?? null,
        pageSize + 1,
      ]),
      this.countWaiting(),
    ]);
    const pageRows = rows.slice(0, pageSize);
    const lastRow = pageRows.at(-1);
    const hasMore = rows.length > pageSize;
    const memberRefs = await this.loadMemberRefs(
      pageRows.map((row) => row.user_id),
    );
    return {
      items: pageRows.map((row) =>
        toAdminCinemaAccessRequest(row, memberRefs.get(row.user_id) ?? null),
      ),
      nextCursor:
        hasMore && lastRow
          ? encodeCinemaAccessRequestCursor({
              createdAt: lastRow.created_at,
              id: lastRow.id,
            })
          : null,
      totalCount,
    };
  }

  /** How many members wait for Cinema access, under the filter the page uses. */
  async countWaiting(): Promise<number> {
    const rows: { total_count: number }[] = await this.dataSource.query(
      CINEMA_WAITING_COUNT_SQL,
    );
    return rows.at(0)?.total_count ?? 0;
  }

  /**
   * Grants the request's member through `CinemaAccessService.grant`, which
   * deletes the request in the grant transaction. A gone or malformed id
   * reads 404 `cinema_access_request_not_found`.
   */
  async grantRequest(
    staffUserId: string,
    requestId: string,
  ): Promise<CinemaAccessGrantResponse> {
    if (!isUUID(requestId)) {
      throw cinemaError('cinema_access_request_not_found');
    }
    const rows: { user_id: string }[] = await this.dataSource.query(
      `SELECT "user_id" FROM "cinema_access_requests" WHERE "id" = $1`,
      [requestId],
    );
    const row = rows.at(0);
    if (!row) {
      throw cinemaError('cinema_access_request_not_found');
    }
    return this.access.grant(staffUserId, row.user_id);
  }

  /**
   * Deletes the row quietly and idempotently; the member hears nothing. An
   * audit row names the member only when a row went, in the same transaction.
   */
  async dismissRequest(staffUserId: string, requestId: string): Promise<void> {
    if (!isUUID(requestId)) {
      return;
    }
    await this.dataSource.transaction(async (manager) => {
      const deleteResult: unknown = await manager.query(
        `DELETE FROM "cinema_access_requests" WHERE "id" = $1 RETURNING "user_id"`,
        [requestId],
      );
      // The postgres driver answers a DELETE as `[rows, rowCount]`.
      const deletedRows = (
        Array.isArray(deleteResult) ? deleteResult[0] : []
      ) as { user_id: string }[] | undefined;
      const deletedRow = deletedRows?.at(0);
      if (!deletedRow) {
        return;
      }
      await this.modAudit.writeAuditLog(
        null,
        staffUserId,
        CINEMA_AUDIT_ACTIONS.accessRequestDismissed,
        undefined,
        undefined,
        undefined,
        manager,
        deletedRow.user_id,
      );
    });
  }

  /** One profile read for the page; `toMemberRef` honours `photoVisible`. */
  private async loadMemberRefs(
    userIds: string[],
  ): Promise<Map<string, MemberRef>> {
    const memberRefs = new Map<string, MemberRef>();
    if (userIds.length === 0) {
      return memberRefs;
    }
    const profiles = await this.profiles.find({
      where: { userId: In(userIds) },
    });
    for (const profile of profiles) {
      const memberRef = toMemberRef(profile);
      if (memberRef) {
        memberRefs.set(profile.userId, memberRef);
      }
    }
    return memberRefs;
  }
}
