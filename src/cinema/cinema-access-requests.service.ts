import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { FeatureAccessRequestQueue } from '../feature-access-grants/feature-access-request-queue';
import { ModAuditService } from '../moderation/mod-audit.service';
import { Profile } from '../users/entities/profile.entity';
import {
  AdminCinemaAccessRequest,
  AdminCinemaAccessRequestPage,
  CinemaAccessGrantResponse,
  CinemaAccessRequestRow,
  CinemaAccessRequestState,
} from './cinema-access-response';
import { CinemaAccessService } from './cinema-access.service';
import { CINEMA_ACCESS } from './cinema-access.feature';

/**
 * Files one request. `$1` the member. Built by `CINEMA_ACCESS`; the insert
 * skips a member who holds a grant by the time it runs. An empty result
 * means a grant or a request exists.
 */
export const CINEMA_REQUEST_ACCESS_INSERT_SQL = CINEMA_ACCESS.sql.requestInsert;

/** `$1` cursor createdAt, `$2` cursor id, `$3` limit (page size + 1). */
export const CINEMA_WAITING_PAGE_SQL = CINEMA_ACCESS.sql.waitingPage;

export const CINEMA_WAITING_COUNT_SQL = CINEMA_ACCESS.sql.waitingCount;

/**
 * Cinema access requests, a facade over `FeatureAccessRequestQueue` (see
 * `src/feature-access-grants`). Staff read the waiting list oldest first and
 * grant or dismiss. A grant goes through `CinemaAccessService.grant`. A
 * dismiss deletes the row quietly for the member, and an audit row names the
 * member when a row went.
 */
@Injectable()
export class CinemaAccessRequestsService {
  private readonly queue: FeatureAccessRequestQueue<
    'cinema',
    CinemaAccessRequestRow,
    AdminCinemaAccessRequest
  >;

  constructor(
    dataSource: DataSource,
    @InjectRepository(Profile) profiles: Repository<Profile>,
    access: CinemaAccessService,
    modAudit: ModAuditService,
  ) {
    this.queue = new FeatureAccessRequestQueue(CINEMA_ACCESS, {
      dataSource,
      profiles,
      access,
      modAudit,
    });
  }

  /**
   * Files the caller's request. A member who holds a grant reads 409
   * `cinema_access_already_granted`; a second request reads 409
   * `cinema_access_request_exists`.
   */
  async requestAccess(userId: string): Promise<CinemaAccessRequestState> {
    const requestedAt = await this.queue.request(userId);
    return { hasPendingRequest: true, requestedAt };
  }

  /** `DELETE /cinema/access-requests/me`, idempotent. */
  cancelRequest(userId: string): Promise<void> {
    return this.queue.cancel(userId);
  }

  /** Whether the caller has a request waiting, for `GET /cinema/me`. */
  hasPendingRequest(userId: string): Promise<boolean> {
    return this.queue.hasPendingRequest(userId);
  }

  /**
   * One page of Waiting, oldest first, `CINEMA_LIMITS.accessRequestsPageSize`
   * rows a page. A malformed cursor reads as the first page. `totalCount`
   * counts every waiting row under the same filter as the page.
   */
  async listWaiting(
    cursor: string | undefined,
  ): Promise<AdminCinemaAccessRequestPage> {
    const page = await this.queue.listWaiting(cursor);
    return {
      items: page.items,
      nextCursor: page.nextCursor,
      totalCount: page.totalCount,
    };
  }

  /** How many members wait for Cinema access, under the filter the page uses. */
  countWaiting(): Promise<number> {
    return this.queue.countWaiting();
  }

  /**
   * Grants the request's member through `CinemaAccessService.grant`. A gone
   * or malformed id reads 404 `cinema_access_request_not_found`.
   */
  grantRequest(
    staffUserId: string,
    requestId: string,
  ): Promise<CinemaAccessGrantResponse> {
    return this.queue.grantRequest(staffUserId, requestId);
  }

  /**
   * Deletes the row quietly and idempotently; the member hears nothing. An
   * audit row names the member only when a row went, in the same transaction.
   */
  dismissRequest(staffUserId: string, requestId: string): Promise<void> {
    return this.queue.dismiss(requestId, staffUserId);
  }
}
