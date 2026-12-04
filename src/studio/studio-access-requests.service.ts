import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { FeatureAccessRequestQueue } from '../feature-access-grants/feature-access-request-queue';
import { ModAuditService } from '../moderation/mod-audit.service';
import { Profile } from '../users/entities/profile.entity';
import { STUDIO_ACCESS } from './studio-access.feature';
import {
  StudioAccessGrantResponse,
  StudioAccessService,
} from './studio-access.service';
import {
  AccessRequestRow,
  AdminStudioAccessRequest,
  AdminStudioAccessRequestPage,
  StudioAccessRequestState,
} from './studio-landing-response';

/**
 * Files one request (contract 12.1). `$1` the member, `$2` wants_to_release.
 * Built by `STUDIO_ACCESS`; the insert skips a member who holds a grant by
 * the time it runs. An empty result means a grant or a request exists.
 */
export const REQUEST_ACCESS_INSERT_SQL = STUDIO_ACCESS.sql.requestInsert;

/**
 * Studio access requests (contract 12), a facade over
 * `FeatureAccessRequestQueue` (see `src/feature-access-grants`). Staff read
 * the waiting list artists first, then oldest, and grant or dismiss. A grant
 * goes through `StudioAccessService.grant` (contract 12.4). A dismiss deletes
 * the row quietly for the member (no notification and no message), and an
 * audit row names the member when a row went.
 */
@Injectable()
export class StudioAccessRequestsService {
  private readonly queue: FeatureAccessRequestQueue<
    'studio',
    AccessRequestRow,
    AdminStudioAccessRequest
  >;

  constructor(
    dataSource: DataSource,
    @InjectRepository(Profile) profiles: Repository<Profile>,
    access: StudioAccessService,
    modAudit: ModAuditService,
  ) {
    this.queue = new FeatureAccessRequestQueue(STUDIO_ACCESS, {
      dataSource,
      profiles,
      access,
      modAudit,
    });
  }

  /**
   * Contract 12.1: files the caller's request. A member who holds a grant
   * reads 409 `studio_access_already_granted`; a second request reads 409
   * `studio_access_request_exists` (to change `wantsToRelease`, the member
   * cancels and asks again).
   */
  async requestAccess(
    userId: string,
    wantsToRelease: boolean,
  ): Promise<StudioAccessRequestState> {
    const requestedAt = await this.queue.request(userId, wantsToRelease);
    return { hasPendingRequest: true, wantsToRelease, requestedAt };
  }

  /** Contract 12.1: `DELETE /studio/access-requests/me`, idempotent. */
  cancelRequest(userId: string): Promise<void> {
    return this.queue.cancel(userId);
  }

  /** Contract 12.2: the caller's waiting request for `GET /studio/me`, or null. */
  async findOwnRequest(
    userId: string,
  ): Promise<{ wantsToRelease: boolean; requestedAt: string } | null> {
    const ownRequest = await this.queue.findOwnRequest(userId);
    return ownRequest
      ? {
          wantsToRelease: ownRequest.isPriority,
          requestedAt: ownRequest.requestedAt,
        }
      : null;
  }

  /**
   * Contract 12.3: one page of Waiting for Studio, artists first, then
   * oldest, `STUDIO_LIMITS.accessRequestsPageSize` rows a page. A malformed
   * cursor reads as the first page. `totalCount` and `artistCount` count every
   * waiting row under the same filter as the page.
   */
  async listWaiting(
    cursor: string | undefined,
  ): Promise<AdminStudioAccessRequestPage> {
    const page = await this.queue.listWaiting(cursor);
    return {
      items: page.items,
      nextCursor: page.nextCursor,
      totalCount: page.totalCount,
      artistCount: page.priorityCount,
    };
  }

  /**
   * Contract 12.3: grants the request's member through
   * `StudioAccessService.grant`. An unknown request reads 404
   * `studio_access_request_not_found`.
   */
  grantRequest(
    staffUserId: string,
    requestId: string,
  ): Promise<StudioAccessGrantResponse> {
    return this.queue.grantRequest(staffUserId, requestId);
  }

  /**
   * Contract 12.3: deletes the row quietly and idempotently; the member hears
   * nothing. An audit row `studio_access_request_dismissed` names the member
   * only when a row went, in the same transaction as the delete.
   */
  dismissRequest(staffUserId: string, requestId: string): Promise<void> {
    return this.queue.dismiss(requestId, staffUserId);
  }
}
