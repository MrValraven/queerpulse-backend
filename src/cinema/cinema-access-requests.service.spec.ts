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

  it('reads whether the caller has a request waiting', async () => {
    query.mockResolvedValueOnce([{ '?column?': 1 }]);
    query.mockResolvedValueOnce([]);
    expect([
      await service.hasPendingRequest(MEMBER_ID),
      await service.hasPendingRequest(MEMBER_ID),
    ]).toEqual([true, false]);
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
});
