import { isUUID } from 'class-validator';
import { DataSource, In, Repository } from 'typeorm';
import { MemberRef, toMemberRef } from '../common/member-ref';
import { ModAuditService } from '../moderation/mod-audit.service';
import { Profile } from '../users/entities/profile.entity';
import {
  FeatureAccess,
  WaitingRequestPosition,
  WaitingRequestRow,
} from './feature-access';
import { FeatureAccessGrantResponse } from './feature-grant-ledger';

/** The grant side the queue reads and grants through (the feature's access service). */
export interface FeatureAccessHolder {
  hasAccess(userId: string): Promise<boolean>;
  grant(actorId: string, memberId: string): Promise<FeatureAccessGrantResponse>;
}

export interface FeatureAccessRequestQueueDependencies {
  dataSource: Pick<DataSource, 'query' | 'transaction'>;
  profiles: Pick<Repository<Profile>, 'find'>;
  access: FeatureAccessHolder;
  /** Required when the feature audits dismissals; null for a quiet dismiss. */
  modAudit: Pick<ModAuditService, 'writeAuditLog'> | null;
}

/** The caller's own waiting request. `isPriority` reads false for a feature with no priority column. */
export interface FeatureAccessOwnRequest {
  isPriority: boolean;
  requestedAt: string;
}

export interface FeatureAccessWaitingPage<Item> {
  items: Item[];
  nextCursor: string | null;
  /** Every waiting row under the page filter. */
  totalCount: number;
  /** The waiting rows with the priority column set; 0 without one. */
  priorityCount: number;
}

interface DismissalAudit {
  action: string;
  modAudit: Pick<ModAuditService, 'writeAuditLog'>;
}

/**
 * A feature's access requests. A member asks once (the requests table keeps
 * one row per member) and may cancel; staff read the waiting list (priority
 * rows first when the feature has a priority column, then oldest) and grant
 * or dismiss. A grant goes through the feature's access service, which
 * deletes the request in the grant transaction and tells the member once the
 * grant is new. A dismiss reaches the member through no notification and no
 * message.
 */
export class FeatureAccessRequestQueue<
  Feature extends string,
  Row extends WaitingRequestRow,
  Item,
> {
  private readonly dismissalAudit: DismissalAudit | null;

  constructor(
    private readonly featureAccess: FeatureAccess<Feature, Row, Item>,
    private readonly dependencies: FeatureAccessRequestQueueDependencies,
  ) {
    const dismissAction = featureAccess.spec.auditActions.requestDismissed;
    if (dismissAction === null) {
      this.dismissalAudit = null;
    } else if (dependencies.modAudit === null) {
      throw new Error(
        `The ${featureAccess.spec.feature} access request queue audits every dismissal, so it needs ModAuditService`,
      );
    } else {
      this.dismissalAudit = {
        action: dismissAction,
        modAudit: dependencies.modAudit,
      };
    }
  }

  /**
   * Files the caller's request and answers when it was filed (ISO). A member
   * who holds a grant reads 409 `<feature>_access_already_granted`; a second
   * request reads 409 `<feature>_access_request_exists`. `isPriority` is
   * filed only when the feature has a priority column.
   */
  async request(userId: string, isPriority = false): Promise<string> {
    const { access, dataSource } = this.dependencies;
    if (await access.hasAccess(userId)) {
      throw this.featureAccess.refuse('access_already_granted');
    }
    const parameters: unknown[] =
      this.featureAccess.spec.requests.priorityColumn === null
        ? [userId]
        : [userId, isPriority];
    const insertedRows: { created_at: Date }[] = await dataSource.query(
      this.featureAccess.sql.requestInsert,
      parameters,
    );
    const insertedRow = insertedRows.at(0);
    if (!insertedRow) {
      // A grant that landed after the first check also empties the insert.
      throw this.featureAccess.refuse(
        (await access.hasAccess(userId))
          ? 'access_already_granted'
          : 'access_request_exists',
      );
    }
    return insertedRow.created_at.toISOString();
  }

  /** Idempotent. */
  async cancel(userId: string): Promise<void> {
    await this.dependencies.dataSource.query(
      this.featureAccess.sql.requestDeleteByMember,
      [userId],
    );
  }

  async hasPendingRequest(userId: string): Promise<boolean> {
    const rows: unknown[] = await this.dependencies.dataSource.query(
      this.featureAccess.sql.requestPending,
      [userId],
    );
    return rows.length > 0;
  }

  async findOwnRequest(
    userId: string,
  ): Promise<FeatureAccessOwnRequest | null> {
    const rows: { created_at: Date; wants_to_release?: boolean }[] =
      await this.dependencies.dataSource.query(
        this.featureAccess.sql.requestOwn,
        [userId],
      );
    const row = rows.at(0);
    if (!row) {
      return null;
    }
    const priorityColumn = this.featureAccess.spec.requests.priorityColumn;
    return {
      isPriority:
        priorityColumn === null ? false : row[priorityColumn] === true,
      requestedAt: row.created_at.toISOString(),
    };
  }

  /**
   * One page of the waiting list, `spec.requests.pageSize` rows a page. A
   * malformed cursor reads as the first page. The counts read every waiting
   * row under the same filter as the page.
   */
  async listWaiting(
    cursor: string | undefined,
  ): Promise<FeatureAccessWaitingPage<Item>> {
    const { requests } = this.featureAccess.spec;
    const position = requests.decodeCursor(cursor);
    const pageSize = requests.pageSize;
    const [rows, counts] = await Promise.all([
      this.dependencies.dataSource.query<Row[]>(
        this.featureAccess.sql.waitingPage,
        this.waitingPageParameters(position, pageSize + 1),
      ),
      this.readWaitingCounts(),
    ]);
    const pageRows = rows.slice(0, pageSize);
    const lastRow = pageRows.at(-1);
    const hasMore = rows.length > pageSize;
    const memberRefs = await this.loadMemberRefs(
      pageRows.map((row) => row.user_id),
    );
    return {
      items: pageRows.map((row) =>
        requests.toItem(row, memberRefs.get(row.user_id) ?? null),
      ),
      nextCursor:
        hasMore && lastRow
          ? requests.encodeCursor(this.positionOf(lastRow))
          : null,
      totalCount: counts.totalCount,
      priorityCount: counts.priorityCount,
    };
  }

  /** How many members wait, under the filter the page uses. */
  async countWaiting(): Promise<number> {
    const counts = await this.readWaitingCounts();
    return counts.totalCount;
  }

  /**
   * Grants the request's member through the access service, which deletes
   * the request in the grant transaction. A gone or malformed id reads 404
   * `<feature>_access_request_not_found`.
   */
  async grantRequest(
    staffUserId: string,
    requestId: string,
  ): Promise<FeatureAccessGrantResponse> {
    if (!isUUID(requestId)) {
      throw this.featureAccess.refuse('access_request_not_found');
    }
    const rows: { user_id: string }[] =
      await this.dependencies.dataSource.query(
        this.featureAccess.sql.requestFindById,
        [requestId],
      );
    const row = rows.at(0);
    if (!row) {
      throw this.featureAccess.refuse('access_request_not_found');
    }
    return this.dependencies.access.grant(staffUserId, row.user_id);
  }

  /**
   * Deletes the row, idempotently; the member hears nothing. A malformed id
   * returns at once. A feature that audits dismissals deletes inside a
   * transaction and writes an audit row naming the member only when a row
   * went; `staffUserId` is then required.
   */
  async dismiss(requestId: string, staffUserId: string | null): Promise<void> {
    if (!isUUID(requestId)) {
      return;
    }
    const { dataSource } = this.dependencies;
    const dismissalAudit = this.dismissalAudit;
    if (dismissalAudit === null) {
      await dataSource.query(this.featureAccess.sql.requestDismiss, [
        requestId,
      ]);
      return;
    }
    if (staffUserId === null) {
      throw new Error(
        `Dismissing a ${this.featureAccess.spec.feature} access request writes an audit row, so it needs the staff member`,
      );
    }
    await dataSource.transaction(async (manager) => {
      const deleteResult: unknown = await manager.query(
        this.featureAccess.sql.requestDismiss,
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
      await dismissalAudit.modAudit.writeAuditLog(
        null,
        staffUserId,
        dismissalAudit.action,
        undefined,
        undefined,
        undefined,
        manager,
        deletedRow.user_id,
      );
    });
  }

  private waitingPageParameters(
    position: WaitingRequestPosition | null,
    limit: number,
  ): unknown[] {
    const keysetParameters = [
      position?.createdAt ?? null,
      position?.id ?? null,
    ];
    return this.featureAccess.spec.requests.priorityColumn === null
      ? [...keysetParameters, limit]
      : [position?.isPriority ?? null, ...keysetParameters, limit];
  }

  private positionOf(row: Row): WaitingRequestPosition {
    const priorityColumn = this.featureAccess.spec.requests.priorityColumn;
    return {
      isPriority:
        priorityColumn === null ? null : (row[priorityColumn] ?? null),
      createdAt: row.created_at,
      id: row.id,
    };
  }

  private async readWaitingCounts(): Promise<{
    totalCount: number;
    priorityCount: number;
  }> {
    const rows: { total_count: number; artist_count?: number }[] =
      await this.dependencies.dataSource.query(
        this.featureAccess.sql.waitingCount,
      );
    const counts = rows.at(0);
    return {
      totalCount: counts?.total_count ?? 0,
      priorityCount: counts?.artist_count ?? 0,
    };
  }

  /** One profile read for the page; `toMemberRef` honours `photoVisible`. */
  private async loadMemberRefs(
    userIds: string[],
  ): Promise<Map<string, MemberRef>> {
    const memberRefs = new Map<string, MemberRef>();
    if (userIds.length === 0) {
      return memberRefs;
    }
    const profiles = await this.dependencies.profiles.find({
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
