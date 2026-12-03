import { HttpException } from '@nestjs/common';
import { DataSource, In, Repository } from 'typeorm';
import { ModAuditService } from '../moderation/mod-audit.service';
import { Profile } from '../users/entities/profile.entity';
import {
  CinemaAccessRequestRow,
  decodeCinemaAccessRequestCursor,
  encodeCinemaAccessRequestCursor,
} from './cinema-access-response';
import {
  CINEMA_REQUEST_ACCESS_INSERT_SQL,
  CINEMA_WAITING_PAGE_SQL,
  CinemaAccessRequestsService,
} from './cinema-access-requests.service';
import { CinemaAccessService } from './cinema-access.service';

const STAFF_ID = 'fa000000-0000-4000-8000-000000000001';
const MEMBER_ID = 'fa000000-0000-4000-8000-000000000002';
const REQUEST_ID = 'fa100000-0000-4000-8000-000000000001';
const REQUESTED_AT = new Date('2026-11-30T10:00:00.123Z');
const GRANT_RESPONSE = {
  userId: MEMBER_ID,
  grantedAt: '2026-11-30T11:00:00.000Z',
  grantedBy: { id: STAFF_ID, displayName: 'Rita Lobo' },
};

function requestRow(index: number): CinemaAccessRequestRow {
  const suffix = String(index).padStart(12, '0');
  return {
    id: `fa200000-0000-4000-8000-${suffix}`,
    user_id: `fa300000-0000-4000-8000-${suffix}`,
    created_at: new Date(REQUESTED_AT.getTime() + index * 1000),
    is_from_invite: false,
  };
}

async function errorCodeOf(promise: Promise<unknown>): Promise<unknown> {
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

describe('CinemaAccessRequestsService', () => {
  let query: jest.Mock;
  let transaction: jest.Mock;
  let manager: { query: jest.Mock };
  let profiles: { find: jest.Mock };
  let access: { hasAccess: jest.Mock; grant: jest.Mock };
  let modAudit: { writeAuditLog: jest.Mock };
  let service: CinemaAccessRequestsService;

  const firstCall = (): unknown[] => query.mock.calls[0] as unknown[];

  beforeEach(() => {
    query = jest.fn().mockResolvedValue([]);
    manager = { query: jest.fn().mockResolvedValue([[], 0]) };
    transaction = jest.fn((work: (inner: typeof manager) => Promise<unknown>) =>
      work(manager),
    );
    profiles = { find: jest.fn().mockResolvedValue([]) };
    access = {
      hasAccess: jest.fn().mockResolvedValue(false),
      grant: jest.fn().mockResolvedValue(GRANT_RESPONSE),
    };
    modAudit = { writeAuditLog: jest.fn().mockResolvedValue('audit-1') };
    service = new CinemaAccessRequestsService(
      { query, transaction } as unknown as DataSource,
      profiles as unknown as Repository<Profile>,
      access as unknown as CinemaAccessService,
      modAudit as unknown as ModAuditService,
    );
  });

  it('files a request with no release flag', async () => {
    query.mockResolvedValueOnce([{ created_at: REQUESTED_AT }]);
    await expect(service.requestAccess(MEMBER_ID)).resolves.toEqual({
      hasPendingRequest: true,
      requestedAt: '2026-11-30T10:00:00.123Z',
    });
    expect(query).toHaveBeenCalledWith(CINEMA_REQUEST_ACCESS_INSERT_SQL, [
      MEMBER_ID,
    ]);
    expect(CINEMA_REQUEST_ACCESS_INSERT_SQL).toContain(
      'WHERE NOT EXISTS (SELECT 1 FROM "cinema_access_grants" WHERE "user_id" = $1::uuid)',
    );
  });

  it('answers 409 cinema_access_already_granted for a grant holder', async () => {
    access.hasAccess.mockResolvedValue(true);
    expect(await errorCodeOf(service.requestAccess(MEMBER_ID))).toEqual([
      409,
      'cinema_access_already_granted',
    ]);
    expect(query).not.toHaveBeenCalled();
  });

  it('answers 409 cinema_access_request_exists for a second ask', async () => {
    query.mockResolvedValue([]);
    expect(await errorCodeOf(service.requestAccess(MEMBER_ID))).toEqual([
      409,
      'cinema_access_request_exists',
    ]);
  });

  it('answers already granted when a grant lands between the check and the insert', async () => {
    access.hasAccess.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    query.mockResolvedValue([]);
    expect(await errorCodeOf(service.requestAccess(MEMBER_ID))).toEqual([
      409,
      'cinema_access_already_granted',
    ]);
    expect(access.hasAccess).toHaveBeenCalledTimes(2);
  });

  it('cancels idempotently', async () => {
    await service.cancelRequest(MEMBER_ID);
    await service.cancelRequest(MEMBER_ID);
    expect(query.mock.calls).toEqual([
      [
        'DELETE FROM "cinema_access_requests" WHERE "user_id" = $1',
        [MEMBER_ID],
      ],
      [
        'DELETE FROM "cinema_access_requests" WHERE "user_id" = $1',
        [MEMBER_ID],
      ],
    ]);
  });

  it('reads whether the caller has a request waiting', async () => {
    query.mockResolvedValueOnce([{ '?column?': 1 }]);
    query.mockResolvedValueOnce([]);
    expect([
      await service.hasPendingRequest(MEMBER_ID),
      await service.hasPendingRequest(MEMBER_ID),
    ]).toEqual([true, false]);
  });

  it('counts the waiting rows under the same filter as the page', async () => {
    query.mockResolvedValue([{ total_count: 7 }]);
    await expect(service.countWaiting()).resolves.toBe(7);
    query.mockResolvedValue([]);
    await expect(service.countWaiting()).resolves.toBe(0);
  });

  it('lists Waiting oldest first, 30 a page, with an opaque cursor', async () => {
    const rows = Array.from({ length: 31 }, (_unused, index) =>
      requestRow(index + 1),
    );
    query.mockImplementation((sql: string) =>
      Promise.resolve(sql.includes('COUNT(*)') ? [{ total_count: 45 }] : rows),
    );

    const page = await service.listWaiting(undefined);

    expect(firstCall()[0]).toContain(
      'ORDER BY "request"."created_at" ASC, "request"."id" ASC',
    );
    expect(firstCall()[1]).toEqual([null, null, 31]);
    const thirtiethRow = rows[29];
    expect(page.items).toHaveLength(30);
    expect(page.totalCount).toBe(45);
    expect(page.nextCursor).toBe(
      thirtiethRow
        ? encodeCinemaAccessRequestCursor({
            createdAt: thirtiethRow.created_at,
            id: thirtiethRow.id,
          })
        : 'missing row',
    );
    expect(profiles.find).toHaveBeenCalledWith({
      where: { userId: In(rows.slice(0, 30).map((row) => row.user_id)) },
    });

    // The second page holds the 15 requests left after the first 30, so no
    // probe row comes back and the cursor ends.
    const remainingRows = Array.from({ length: 15 }, (_unused, index) =>
      requestRow(index + 31),
    );
    query.mockClear();
    query.mockImplementation((sql: string) =>
      Promise.resolve(
        sql.includes('COUNT(*)') ? [{ total_count: 45 }] : remainingRows,
      ),
    );
    const nextPage = await service.listWaiting(page.nextCursor ?? undefined);
    const resumeCursor = decodeCinemaAccessRequestCursor(
      page.nextCursor ?? undefined,
    );
    expect(firstCall()[1]).toEqual([
      resumeCursor?.createdAt,
      resumeCursor?.id,
      31,
    ]);
    expect(nextPage.nextCursor).toBeNull();
  });

  it('selects is_from_invite on the Waiting page and maps it', async () => {
    expect(CINEMA_WAITING_PAGE_SQL).toContain('"request"."is_from_invite"');
    const invitedRow: CinemaAccessRequestRow = {
      ...requestRow(1),
      is_from_invite: true,
    };
    query.mockImplementation((sql: string) =>
      Promise.resolve(
        sql.includes('COUNT(*)')
          ? [{ total_count: 2 }]
          : [invitedRow, requestRow(2)],
      ),
    );

    const page = await service.listWaiting(undefined);

    expect(page.items.map((item) => item.isFromInvite)).toEqual([true, false]);
  });

  it('files a member request with is_from_invite false by default', () => {
    expect(CINEMA_REQUEST_ACCESS_INSERT_SQL).not.toContain('is_from_invite');
  });

  it('reads a malformed cursor as the first page', async () => {
    await service.listWaiting('bm9wZQ');
    expect(firstCall()[1]).toEqual([null, null, 31]);
  });

  it('grants through the access service', async () => {
    query.mockResolvedValue([{ user_id: MEMBER_ID }]);
    await expect(service.grantRequest(STAFF_ID, REQUEST_ID)).resolves.toEqual(
      GRANT_RESPONSE,
    );
    expect(access.grant).toHaveBeenCalledWith(STAFF_ID, MEMBER_ID);
  });

  it('answers 404 cinema_access_request_not_found for a gone or malformed id', async () => {
    query.mockResolvedValue([]);
    expect(
      await errorCodeOf(service.grantRequest(STAFF_ID, REQUEST_ID)),
    ).toEqual([404, 'cinema_access_request_not_found']);
    query.mockClear();
    expect(
      await errorCodeOf(service.grantRequest(STAFF_ID, 'not-a-uuid')),
    ).toEqual([404, 'cinema_access_request_not_found']);
    expect(query).not.toHaveBeenCalled();
    expect(access.grant).not.toHaveBeenCalled();
  });

  it('dismisses quietly with an audit row only when a row went', async () => {
    manager.query.mockResolvedValue([[{ user_id: MEMBER_ID }], 1]);
    await service.dismissRequest(STAFF_ID, REQUEST_ID);
    expect(modAudit.writeAuditLog).toHaveBeenCalledWith(
      null,
      STAFF_ID,
      'cinema_access_request_dismissed',
      undefined,
      undefined,
      undefined,
      manager,
      MEMBER_ID,
    );
    expect(access.grant).not.toHaveBeenCalled();

    modAudit.writeAuditLog.mockClear();
    manager.query.mockResolvedValue([[], 0]);
    await service.dismissRequest(STAFF_ID, REQUEST_ID);
    expect(modAudit.writeAuditLog).not.toHaveBeenCalled();
  });

  it('returns at once for a malformed id on dismiss', async () => {
    await service.dismissRequest(STAFF_ID, 'not-a-uuid');
    expect(transaction).not.toHaveBeenCalled();
  });
});
