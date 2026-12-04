import { HttpException } from '@nestjs/common';
import { EntityManager, In } from 'typeorm';
import { CINEMA_ACCESS } from '../cinema/cinema-access.feature';
import { STUDIO_ACCESS } from '../studio/studio-access.feature';
import { Profile } from '../users/entities/profile.entity';
import { FeatureAccess, WaitingRequestRow } from './feature-access';
import {
  FeatureAccessHolder,
  FeatureAccessRequestQueue,
  FeatureAccessRequestQueueDependencies,
} from './feature-access-request-queue';
import { FeatureAccessGrantResponse } from './feature-grant-ledger';

const STAFF_ID = 'ac000000-0000-4000-8000-000000000001';
const MEMBER_ID = 'ac000000-0000-4000-8000-000000000002';
const REQUEST_ID = 'ac100000-0000-4000-8000-000000000001';
const REQUESTED_AT = new Date('2026-12-03T09:00:00.123Z');
const GRANT_RESPONSE: FeatureAccessGrantResponse = {
  userId: MEMBER_ID,
  grantedAt: '2026-12-03T10:00:00.000Z',
  grantedBy: { id: STAFF_ID, displayName: 'Rita Lobo' },
};

interface QueueCase {
  feature: string;
  featureAccess: FeatureAccess<string, WaitingRequestRow, unknown>;
  hasPriorityColumn: boolean;
  isDismissAudited: boolean;
}

const QUEUE_CASES: QueueCase[] = [
  {
    feature: 'studio',
    featureAccess: STUDIO_ACCESS,
    hasPriorityColumn: true,
    isDismissAudited: true,
  },
  {
    feature: 'cinema',
    featureAccess: CINEMA_ACCESS,
    hasPriorityColumn: false,
    isDismissAudited: true,
  },
];

function requestRow(index: number, isPriority: boolean): WaitingRequestRow {
  const suffix = String(index).padStart(12, '0');
  return {
    id: `ac200000-0000-4000-8000-${suffix}`,
    user_id: `ac300000-0000-4000-8000-${suffix}`,
    created_at: new Date(REQUESTED_AT.getTime() + index * 1000),
    is_from_invite: false,
    wants_to_release: isPriority,
  };
}

async function refusalOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof HttpException) {
      const body = error.getResponse() as { code?: string };
      return [error.getStatus(), body.code];
    }
    throw error;
  }
  return 'resolved';
}

describe.each(QUEUE_CASES)(
  'FeatureAccessRequestQueue ($feature)',
  (queueCase) => {
    const { feature, featureAccess, hasPriorityColumn, isDismissAudited } =
      queueCase;
    let query: jest.Mock<Promise<unknown>, [string, unknown[]?]>;
    let managerQuery: jest.Mock<Promise<unknown>, [string, unknown[]?]>;
    let manager: EntityManager;
    let transaction: jest.Mock<
      Promise<unknown>,
      [(inner: EntityManager) => Promise<unknown>]
    >;
    let findProfiles: jest.Mock<Promise<Partial<Profile>[]>, [unknown]>;
    let hasAccess: jest.Mock<Promise<boolean>, [string]>;
    let grant: jest.Mock<Promise<FeatureAccessGrantResponse>, [string, string]>;
    let writeAuditLog: jest.Mock<Promise<string>, unknown[]>;
    let dependencies: FeatureAccessRequestQueueDependencies;
    let queue: FeatureAccessRequestQueue<string, WaitingRequestRow, unknown>;

    const pageCallOf = (): unknown[] | undefined =>
      query.mock.calls.find(([sql]) => sql === featureAccess.sql.waitingPage);

    beforeEach(() => {
      query = jest
        .fn<Promise<unknown>, [string, unknown[]?]>()
        .mockResolvedValue([]);
      managerQuery = jest
        .fn<Promise<unknown>, [string, unknown[]?]>()
        .mockResolvedValue([[], 0]);
      manager = { query: managerQuery } as unknown as EntityManager;
      transaction = jest.fn<
        Promise<unknown>,
        [(inner: EntityManager) => Promise<unknown>]
      >((work) => work(manager));
      findProfiles = jest
        .fn<Promise<Partial<Profile>[]>, [unknown]>()
        .mockResolvedValue([]);
      hasAccess = jest
        .fn<Promise<boolean>, [string]>()
        .mockResolvedValue(false);
      grant = jest
        .fn<Promise<FeatureAccessGrantResponse>, [string, string]>()
        .mockResolvedValue(GRANT_RESPONSE);
      writeAuditLog = jest
        .fn<Promise<string>, unknown[]>()
        .mockResolvedValue('audit-1');
      const access: FeatureAccessHolder = { hasAccess, grant };
      dependencies = {
        dataSource: {
          query,
          transaction,
        } as unknown as FeatureAccessRequestQueueDependencies['dataSource'],
        profiles: {
          find: findProfiles,
        } as unknown as FeatureAccessRequestQueueDependencies['profiles'],
        access,
        modAudit: isDismissAudited ? { writeAuditLog } : null,
      };
      queue = new FeatureAccessRequestQueue(featureAccess, dependencies);
    });

    it('files a request with the priority flag only when the feature keeps one', async () => {
      query.mockResolvedValue([{ created_at: REQUESTED_AT }]);
      expect(await queue.request(MEMBER_ID, true)).toBe(
        REQUESTED_AT.toISOString(),
      );
      expect(query.mock.calls).toEqual([
        [
          featureAccess.sql.requestInsert,
          hasPriorityColumn ? [MEMBER_ID, true] : [MEMBER_ID],
        ],
      ]);
    });

    it('refuses a grant holder before the insert', async () => {
      hasAccess.mockResolvedValue(true);
      expect(await refusalOf(queue.request(MEMBER_ID))).toEqual([
        409,
        `${feature}_access_already_granted`,
      ]);
      expect(query).not.toHaveBeenCalled();
    });

    it('reads an empty insert as a race lost to a grant, else as a second request', async () => {
      hasAccess.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      expect(await refusalOf(queue.request(MEMBER_ID))).toEqual([
        409,
        `${feature}_access_already_granted`,
      ]);
      hasAccess.mockResolvedValue(false);
      expect(await refusalOf(queue.request(MEMBER_ID))).toEqual([
        409,
        `${feature}_access_request_exists`,
      ]);
      expect(hasAccess).toHaveBeenCalledTimes(4);
    });

    it('cancels and reads the pending flag and the own request by member', async () => {
      query.mockResolvedValueOnce([]);
      query.mockResolvedValueOnce([{ '?column?': 1 }]);
      query.mockResolvedValueOnce([
        { wants_to_release: true, created_at: REQUESTED_AT },
      ]);
      await queue.cancel(MEMBER_ID);
      expect(await queue.hasPendingRequest(MEMBER_ID)).toBe(true);
      expect(await queue.findOwnRequest(MEMBER_ID)).toEqual({
        isPriority: hasPriorityColumn,
        requestedAt: REQUESTED_AT.toISOString(),
      });
      expect(await queue.findOwnRequest(MEMBER_ID)).toBeNull();
      expect(query.mock.calls.map(([sql]) => sql)).toEqual([
        featureAccess.sql.requestDeleteByMember,
        featureAccess.sql.requestPending,
        featureAccess.sql.requestOwn,
        featureAccess.sql.requestOwn,
      ]);
    });

    it('pages thirty rows, carries the priority flag in the cursor and resumes after the last row', async () => {
      const rows = Array.from({ length: 31 }, (_unused, index) =>
        requestRow(index + 1, hasPriorityColumn && index < 10),
      );
      // The count row carries `artist_count` only when the feature's count
      // SQL selects it, as it does with a priority column.
      const countRow = hasPriorityColumn
        ? { total_count: 45, artist_count: 10 }
        : { total_count: 45 };
      query.mockImplementation((sql: string) =>
        Promise.resolve(
          sql === featureAccess.sql.waitingCount ? [countRow] : rows,
        ),
      );

      const page = await queue.listWaiting(undefined);

      expect(query.mock.calls.map(([sql]) => sql)).toEqual([
        featureAccess.sql.waitingPage,
        featureAccess.sql.waitingCount,
      ]);
      expect(pageCallOf()?.[1]).toEqual(
        hasPriorityColumn ? [null, null, null, 31] : [null, null, 31],
      );
      expect([page.items.length, page.totalCount, page.priorityCount]).toEqual([
        30,
        45,
        hasPriorityColumn ? 10 : 0,
      ]);
      const thirtiethRow = rows[29];
      const resumePosition = featureAccess.spec.requests.decodeCursor(
        page.nextCursor ?? undefined,
      );
      expect(resumePosition).toEqual({
        isPriority: hasPriorityColumn ? false : null,
        createdAt: thirtiethRow?.created_at,
        id: thirtiethRow?.id,
      });
      expect(findProfiles).toHaveBeenCalledTimes(1);
      expect(findProfiles).toHaveBeenCalledWith({
        where: { userId: In(rows.slice(0, 30).map((row) => row.user_id)) },
      });

      query.mockClear();
      query.mockImplementation((sql: string) =>
        Promise.resolve(
          sql === featureAccess.sql.waitingCount
            ? [{ total_count: 45 }]
            : rows.slice(30),
        ),
      );
      const nextPage = await queue.listWaiting(page.nextCursor ?? undefined);
      expect(pageCallOf()?.[1]).toEqual(
        hasPriorityColumn
          ? [false, thirtiethRow?.created_at, thirtiethRow?.id, 31]
          : [thirtiethRow?.created_at, thirtiethRow?.id, 31],
      );
      expect([nextPage.items.length, nextPage.nextCursor]).toEqual([1, null]);
    });

    it('reads a malformed cursor as the first page and an empty list as zero counts', async () => {
      expect(await queue.listWaiting('bm9wZQ')).toEqual({
        items: [],
        nextCursor: null,
        totalCount: 0,
        priorityCount: 0,
      });
      expect(pageCallOf()?.[1]).toEqual(
        hasPriorityColumn ? [null, null, null, 31] : [null, null, 31],
      );
      expect(findProfiles).not.toHaveBeenCalled();
    });

    it('counts the waiting rows under the page filter', async () => {
      query.mockResolvedValue([{ total_count: 7 }]);
      expect(await queue.countWaiting()).toBe(7);
      expect(query).toHaveBeenCalledWith(featureAccess.sql.waitingCount);
    });

    it('grants a request through the access service and refuses a gone or malformed id', async () => {
      query.mockResolvedValueOnce([{ user_id: MEMBER_ID }]);
      expect(await queue.grantRequest(STAFF_ID, REQUEST_ID)).toEqual(
        GRANT_RESPONSE,
      );
      expect(grant).toHaveBeenCalledWith(STAFF_ID, MEMBER_ID);

      grant.mockClear();
      query.mockClear();
      query.mockResolvedValueOnce([]);
      expect(await refusalOf(queue.grantRequest(STAFF_ID, REQUEST_ID))).toEqual(
        [404, `${feature}_access_request_not_found`],
      );
      expect(
        await refusalOf(queue.grantRequest(STAFF_ID, 'not-a-uuid')),
      ).toEqual([404, `${feature}_access_request_not_found`]);
      expect(query.mock.calls).toEqual([
        [featureAccess.sql.requestFindById, [REQUEST_ID]],
      ]);
      expect(grant).not.toHaveBeenCalled();
    });

    it('returns at once for a malformed id on dismiss', async () => {
      await queue.dismiss('not-a-uuid', STAFF_ID);
      expect(query).not.toHaveBeenCalled();
      expect(transaction).not.toHaveBeenCalled();
    });

    if (isDismissAudited) {
      it('dismisses inside a transaction and audits the member only when a row went', async () => {
        managerQuery.mockResolvedValueOnce([[{ user_id: MEMBER_ID }], 1]);
        await queue.dismiss(REQUEST_ID, STAFF_ID);
        expect(managerQuery).toHaveBeenCalledWith(
          featureAccess.sql.requestDismiss,
          [REQUEST_ID],
        );
        expect(writeAuditLog).toHaveBeenCalledWith(
          null,
          STAFF_ID,
          featureAccess.spec.auditActions.requestDismissed,
          undefined,
          undefined,
          undefined,
          manager,
          MEMBER_ID,
        );

        writeAuditLog.mockClear();
        managerQuery.mockResolvedValueOnce([[], 0]);
        await queue.dismiss(REQUEST_ID, STAFF_ID);
        expect(writeAuditLog).not.toHaveBeenCalled();
        expect(query).not.toHaveBeenCalled();
        expect(grant).not.toHaveBeenCalled();
      });

      it('refuses to build without the audit service', () => {
        expect(
          () =>
            new FeatureAccessRequestQueue(featureAccess, {
              ...dependencies,
              modAudit: null,
            }),
        ).toThrow(/needs ModAuditService/);
      });

      it('refuses an audited dismiss with no staff member', async () => {
        await expect(queue.dismiss(REQUEST_ID, null)).rejects.toThrow(
          /needs the staff member/,
        );
        expect(transaction).not.toHaveBeenCalled();
      });
    } else {
      it('dismisses quietly with one delete and no transaction', async () => {
        await queue.dismiss(REQUEST_ID, null);
        await queue.dismiss(REQUEST_ID, null);
        expect(query.mock.calls).toEqual([
          [featureAccess.sql.requestDismiss, [REQUEST_ID]],
          [featureAccess.sql.requestDismiss, [REQUEST_ID]],
        ]);
        expect(transaction).not.toHaveBeenCalled();
        expect(writeAuditLog).not.toHaveBeenCalled();
        expect(grant).not.toHaveBeenCalled();
      });
    }
  },
);
