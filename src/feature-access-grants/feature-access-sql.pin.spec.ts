import { EventEmitter2 } from '@nestjs/event-emitter';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { CinemaAccessAlertsListener } from '../cinema/cinema-access-alerts.listener';
import { fileCinemaAccessRequestForInvite } from '../cinema/cinema-access-request-filing';
import { CinemaAccessRequestsService } from '../cinema/cinema-access-requests.service';
import { CinemaAccessService } from '../cinema/cinema-access.service';
import { CINEMA_GRANT_EXISTS_SQL } from '../cinema/cinema-upload-access';
import { CinemaAccessGrant } from '../cinema/entities/cinema-access-grant.entity';
import { ModAuditService } from '../moderation/mod-audit.service';
import { NotificationType } from '../notifications/entities/notification.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { StudioAccessGrant } from '../studio/entities/studio-access-grant.entity';
import { StudioAccessAlertsListener } from '../studio/studio-access-alerts.listener';
import { fileStudioAccessRequestForInvite } from '../studio/studio-access-request-filing';
import { StudioAccessRequestsService } from '../studio/studio-access-requests.service';
import { StudioAccessService } from '../studio/studio-access.service';
import { Profile } from '../users/entities/profile.entity';
import { User } from '../users/entities/user.entity';

/**
 * Pins every statement the Studio and Cinema access grants send to Postgres
 * today, with its parameters, so the shared feature access grant module
 * reproduces both features exactly. SQL is compared with runs of whitespace
 * collapsed: layout is free, words and order are not.
 */

const STAFF_ID = 'aa000000-0000-4000-8000-000000000001';
const MEMBER_ID = 'aa000000-0000-4000-8000-000000000002';
const REQUEST_ID = 'aa100000-0000-4000-8000-000000000001';
const INVITE_ID = 'aa200000-0000-4000-8000-000000000001';
const CREATED_AT = new Date('2026-12-03T10:00:00.000Z');

interface Statement {
  sql: string;
  params: unknown[];
}

function normalizedSql(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim();
}

function statementsOf(queryMock: jest.Mock): Statement[] {
  return (queryMock.mock.calls as unknown[][]).map((call) => ({
    sql: normalizedSql(String(call[0])),
    params: (call[1] as unknown[] | undefined) ?? [],
  }));
}

const PINNED_SQL = {
  studioRequestInsert: `INSERT INTO "studio_access_requests" ("user_id", "wants_to_release") SELECT $1::uuid, $2::boolean WHERE NOT EXISTS (SELECT 1 FROM "studio_access_grants" WHERE "user_id" = $1::uuid) ON CONFLICT ("user_id") DO NOTHING RETURNING "created_at"`,
  cinemaRequestInsert: `INSERT INTO "cinema_access_requests" ("user_id") SELECT $1::uuid WHERE NOT EXISTS (SELECT 1 FROM "cinema_access_grants" WHERE "user_id" = $1::uuid) ON CONFLICT ("user_id") DO NOTHING RETURNING "created_at"`,
  studioWaitingPage: `SELECT "request"."id", "request"."user_id", "request"."wants_to_release", "request"."is_from_invite", "request"."created_at" FROM "studio_access_requests" "request" INNER JOIN "users" "member" ON "member"."id" = "request"."user_id" WHERE "member"."status" = 'active' AND NOT EXISTS (SELECT 1 FROM "studio_access_grants" "grant" WHERE "grant"."user_id" = "request"."user_id") AND ($1::boolean IS NULL OR "request"."wants_to_release" < $1::boolean OR ("request"."wants_to_release" = $1::boolean AND ("request"."created_at", "request"."id") > ($2::timestamptz, $3::uuid))) ORDER BY "request"."wants_to_release" DESC, "request"."created_at" ASC, "request"."id" ASC LIMIT $4`,
  studioWaitingCount: `SELECT COUNT(*)::int AS "total_count", COUNT(*) FILTER (WHERE "request"."wants_to_release")::int AS "artist_count" FROM "studio_access_requests" "request" INNER JOIN "users" "member" ON "member"."id" = "request"."user_id" WHERE "member"."status" = 'active' AND NOT EXISTS (SELECT 1 FROM "studio_access_grants" "grant" WHERE "grant"."user_id" = "request"."user_id")`,
  cinemaWaitingPage: `SELECT "request"."id", "request"."user_id", "request"."created_at", "request"."is_from_invite" FROM "cinema_access_requests" "request" INNER JOIN "users" "member" ON "member"."id" = "request"."user_id" WHERE "member"."status" = 'active' AND NOT EXISTS (SELECT 1 FROM "cinema_access_grants" "grant" WHERE "grant"."user_id" = "request"."user_id") AND ($1::timestamptz IS NULL OR ("request"."created_at", "request"."id") > ($1::timestamptz, $2::uuid)) ORDER BY "request"."created_at" ASC, "request"."id" ASC LIMIT $3`,
  cinemaWaitingCount: `SELECT COUNT(*)::int AS "total_count" FROM "cinema_access_requests" "request" INNER JOIN "users" "member" ON "member"."id" = "request"."user_id" WHERE "member"."status" = 'active' AND NOT EXISTS (SELECT 1 FROM "cinema_access_grants" "grant" WHERE "grant"."user_id" = "request"."user_id")`,
  studioInviteFiling: `INSERT INTO "studio_access_requests" ("user_id", "wants_to_release", "is_from_invite") SELECT $2::uuid, bool_or("join_request"."source" = 'studio_artist'), true FROM "join_requests" "join_request" WHERE "join_request"."invite_id" = $1 AND "join_request"."source" IN ('studio_landing', 'studio_artist') HAVING count(*) > 0 ON CONFLICT ("user_id") DO NOTHING`,
  cinemaInviteFiling: `INSERT INTO "cinema_access_requests" ("user_id", "is_from_invite") SELECT $2::uuid, true FROM "join_requests" "join_request" WHERE "join_request"."invite_id" = $1 AND "join_request"."source" = 'cinema_landing' AND NOT EXISTS (SELECT 1 FROM "cinema_access_grants" "grant" WHERE "grant"."user_id" = $2::uuid) HAVING count(*) > 0 ON CONFLICT ("user_id") DO NOTHING`,
  studioGrantedAlert: `SELECT "member_account"."id" AS "user_id" FROM "studio_access_grants" "access_grant" INNER JOIN "users" "member_account" ON "member_account"."id" = "access_grant"."user_id" WHERE "access_grant"."user_id" = $1 AND "member_account"."status" = 'active'`,
  cinemaGrantedAlert: `SELECT "member_account"."id" AS "user_id" FROM "cinema_access_grants" "access_grant" INNER JOIN "users" "member_account" ON "member_account"."id" = "access_grant"."user_id" WHERE "access_grant"."user_id" = $1 AND "member_account"."status" = 'active'`,
  cinemaGrantExists: `SELECT 1 FROM "cinema_access_grants" WHERE "user_id" = $1 LIMIT 1`,
};

interface RequestsHarness {
  query: jest.Mock;
  managerQuery: jest.Mock;
  dataSource: DataSource;
  profiles: Repository<Profile>;
  access: { hasAccess: jest.Mock; grant: jest.Mock };
  modAudit: { writeAuditLog: jest.Mock };
}

function requestsHarness(): RequestsHarness {
  const query = jest.fn().mockResolvedValue([]);
  const managerQuery = jest
    .fn()
    .mockResolvedValue([[{ user_id: MEMBER_ID }], 1]);
  const dataSource = {
    query,
    transaction: jest.fn((work: (manager: unknown) => unknown) =>
      Promise.resolve(work({ query: managerQuery })),
    ),
  } as unknown as DataSource;
  return {
    query,
    managerQuery,
    dataSource,
    profiles: {
      find: jest.fn().mockResolvedValue([]),
    } as unknown as Repository<Profile>,
    access: {
      hasAccess: jest.fn().mockResolvedValue(false),
      grant: jest.fn().mockResolvedValue(null),
    },
    modAudit: { writeAuditLog: jest.fn().mockResolvedValue('audit-1') },
  };
}

describe('Studio access requests SQL (pinned)', () => {
  let harness: RequestsHarness;
  let service: StudioAccessRequestsService;

  beforeEach(() => {
    harness = requestsHarness();
    service = new StudioAccessRequestsService(
      harness.dataSource,
      harness.profiles,
      harness.access as unknown as StudioAccessService,
      harness.modAudit as unknown as ModAuditService,
    );
  });

  it('files a request with the release flag', async () => {
    harness.query.mockResolvedValue([{ created_at: CREATED_AT }]);
    await service.requestAccess(MEMBER_ID, true);
    expect(statementsOf(harness.query)).toEqual([
      { sql: PINNED_SQL.studioRequestInsert, params: [MEMBER_ID, true] },
    ]);
  });

  it('cancels, reads its own request and finds a request by id', async () => {
    harness.query.mockResolvedValue([{ user_id: MEMBER_ID }]);
    await service.cancelRequest(MEMBER_ID);
    await service.findOwnRequest(MEMBER_ID).catch(() => null);
    await service.grantRequest(STAFF_ID, REQUEST_ID);
    expect(statementsOf(harness.query)).toEqual([
      {
        sql: 'DELETE FROM "studio_access_requests" WHERE "user_id" = $1',
        params: [MEMBER_ID],
      },
      {
        sql: 'SELECT "wants_to_release", "created_at" FROM "studio_access_requests" WHERE "user_id" = $1',
        params: [MEMBER_ID],
      },
      {
        sql: 'SELECT "user_id" FROM "studio_access_requests" WHERE "id" = $1',
        params: [REQUEST_ID],
      },
    ]);
    expect(harness.access.grant).toHaveBeenCalledWith(STAFF_ID, MEMBER_ID);
    expect(harness.modAudit.writeAuditLog).not.toHaveBeenCalled();
  });

  it('dismisses inside a transaction and audits the member', async () => {
    await service.dismissRequest(STAFF_ID, REQUEST_ID);
    expect(statementsOf(harness.query)).toEqual([]);
    expect(statementsOf(harness.managerQuery)).toEqual([
      {
        sql: 'DELETE FROM "studio_access_requests" WHERE "id" = $1 RETURNING "user_id"',
        params: [REQUEST_ID],
      },
    ]);
    expect(harness.modAudit.writeAuditLog).toHaveBeenCalledWith(
      null,
      STAFF_ID,
      'studio_access_request_dismissed',
      undefined,
      undefined,
      undefined,
      expect.anything(),
      MEMBER_ID,
    );
  });

  it('reads the waiting page and its counts', async () => {
    await service.listWaiting(undefined);
    expect(statementsOf(harness.query)).toEqual([
      { sql: PINNED_SQL.studioWaitingPage, params: [null, null, null, 31] },
      { sql: PINNED_SQL.studioWaitingCount, params: [] },
    ]);
  });
});

describe('Cinema access requests SQL (pinned)', () => {
  let harness: RequestsHarness;
  let service: CinemaAccessRequestsService;

  beforeEach(() => {
    harness = requestsHarness();
    service = new CinemaAccessRequestsService(
      harness.dataSource,
      harness.profiles,
      harness.access as unknown as CinemaAccessService,
      harness.modAudit as unknown as ModAuditService,
    );
  });

  it('files a request with no release flag', async () => {
    harness.query.mockResolvedValue([{ created_at: CREATED_AT }]);
    await service.requestAccess(MEMBER_ID);
    expect(statementsOf(harness.query)).toEqual([
      { sql: PINNED_SQL.cinemaRequestInsert, params: [MEMBER_ID] },
    ]);
  });

  it('cancels, reads the pending flag and finds a request by id', async () => {
    harness.query.mockResolvedValue([{ user_id: MEMBER_ID }]);
    await service.cancelRequest(MEMBER_ID);
    await service.hasPendingRequest(MEMBER_ID);
    await service.grantRequest(STAFF_ID, REQUEST_ID);
    expect(statementsOf(harness.query)).toEqual([
      {
        sql: 'DELETE FROM "cinema_access_requests" WHERE "user_id" = $1',
        params: [MEMBER_ID],
      },
      {
        sql: 'SELECT 1 FROM "cinema_access_requests" WHERE "user_id" = $1',
        params: [MEMBER_ID],
      },
      {
        sql: 'SELECT "user_id" FROM "cinema_access_requests" WHERE "id" = $1',
        params: [REQUEST_ID],
      },
    ]);
    expect(harness.access.grant).toHaveBeenCalledWith(STAFF_ID, MEMBER_ID);
  });

  it('dismisses inside a transaction and audits the member', async () => {
    await service.dismissRequest(STAFF_ID, REQUEST_ID);
    expect(statementsOf(harness.query)).toEqual([]);
    expect(statementsOf(harness.managerQuery)).toEqual([
      {
        sql: 'DELETE FROM "cinema_access_requests" WHERE "id" = $1 RETURNING "user_id"',
        params: [REQUEST_ID],
      },
    ]);
    expect(harness.modAudit.writeAuditLog).toHaveBeenCalledWith(
      null,
      STAFF_ID,
      'cinema_access_request_dismissed',
      undefined,
      undefined,
      undefined,
      expect.anything(),
      MEMBER_ID,
    );
  });

  it('reads the waiting page, its count and the console count', async () => {
    harness.query.mockImplementation((sql: string) =>
      Promise.resolve(sql.includes('COUNT(*)') ? [{ total_count: 0 }] : []),
    );
    await service.listWaiting(undefined);
    await service.countWaiting();
    expect(statementsOf(harness.query)).toEqual([
      { sql: PINNED_SQL.cinemaWaitingPage, params: [null, null, 31] },
      { sql: PINNED_SQL.cinemaWaitingCount, params: [] },
      { sql: PINNED_SQL.cinemaWaitingCount, params: [] },
    ]);
  });
});

interface GrantHarness {
  managerQuery: jest.Mock;
  into: jest.Mock;
  values: jest.Mock;
  managerDelete: jest.Mock;
  exists: jest.Mock;
  writeAuditLog: jest.Mock;
  emit: jest.Mock;
  grants: Repository<StudioAccessGrant>;
  users: Repository<User>;
  modAudit: ModAuditService;
  eventEmitter: EventEmitter2;
}

function grantHarness(): GrantHarness {
  const managerQuery = jest.fn().mockResolvedValue([]);
  const into = jest.fn().mockReturnThis();
  const values = jest.fn().mockReturnThis();
  const insertBuilder = {
    insert: jest.fn().mockReturnThis(),
    into,
    values,
    orIgnore: jest.fn().mockReturnThis(),
    returning: jest.fn().mockReturnThis(),
    execute: jest.fn().mockResolvedValue({ raw: [{ id: 'grant-1' }] }),
  };
  const managerDelete = jest.fn().mockResolvedValue({ affected: 1 });
  const manager = {
    createQueryBuilder: jest.fn().mockReturnValue(insertBuilder),
    delete: managerDelete,
    query: managerQuery,
  };
  const exists = jest.fn().mockResolvedValue(true);
  const writeAuditLog = jest.fn().mockResolvedValue('audit-1');
  const emit = jest.fn();
  return {
    managerQuery,
    into,
    values,
    managerDelete,
    exists,
    writeAuditLog,
    emit,
    grants: {
      exists,
      findOne: jest.fn().mockResolvedValue({
        id: 'grant-1',
        userId: MEMBER_ID,
        grantedById: null,
        createdAt: CREATED_AT,
      }),
      manager: {
        transaction: jest.fn((work: (inner: typeof manager) => unknown) =>
          Promise.resolve(work(manager)),
        ),
      },
    } as unknown as Repository<StudioAccessGrant>,
    users: {
      exists: jest.fn().mockResolvedValue(true),
    } as unknown as Repository<User>,
    modAudit: {
      writeAuditLog,
      nameForUserId: jest.fn().mockResolvedValue('Rita Lobo'),
    } as unknown as ModAuditService,
    eventEmitter: { emit } as unknown as EventEmitter2,
  };
}

describe.each([
  {
    feature: 'studio',
    grantEntity: StudioAccessGrant,
    grantedEvent: 'studio.access.granted',
    makeService: (harness: GrantHarness) =>
      new StudioAccessService(
        harness.grants,
        harness.users,
        harness.modAudit,
        harness.eventEmitter,
      ),
  },
  {
    feature: 'cinema',
    grantEntity: CinemaAccessGrant,
    grantedEvent: 'cinema.access.granted',
    makeService: (harness: GrantHarness) =>
      new CinemaAccessService(
        harness.grants as unknown as Repository<CinemaAccessGrant>,
        harness.users,
        harness.modAudit,
        harness.eventEmitter,
      ),
  },
])('$feature access grant writes (pinned)', (pinnedCase) => {
  it('reads access by member, grants, clears the request, audits and emits', async () => {
    const harness = grantHarness();
    const service = pinnedCase.makeService(harness);
    await service.hasAccess(MEMBER_ID);
    await service.grant(STAFF_ID, MEMBER_ID);
    expect(harness.exists).toHaveBeenCalledWith({
      where: { userId: MEMBER_ID },
    });
    expect(harness.into).toHaveBeenCalledWith(pinnedCase.grantEntity);
    expect(harness.values).toHaveBeenCalledWith({
      userId: MEMBER_ID,
      grantedById: STAFF_ID,
    });
    expect(statementsOf(harness.managerQuery)).toEqual([
      {
        sql: `DELETE FROM "${pinnedCase.feature}_access_requests" WHERE "user_id" = $1`,
        params: [MEMBER_ID],
      },
    ]);
    expect(harness.writeAuditLog).toHaveBeenCalledWith(
      null,
      STAFF_ID,
      `${pinnedCase.feature}_access_granted`,
      undefined,
      undefined,
      undefined,
      expect.anything(),
      MEMBER_ID,
    );
    expect(harness.emit).toHaveBeenCalledWith(pinnedCase.grantedEvent, {
      userId: MEMBER_ID,
    });
  });

  it('revokes by member and audits the removal', async () => {
    const harness = grantHarness();
    const service = pinnedCase.makeService(harness);
    await service.revoke(STAFF_ID, MEMBER_ID);
    expect(harness.managerDelete).toHaveBeenCalledWith(pinnedCase.grantEntity, {
      userId: MEMBER_ID,
    });
    expect(harness.writeAuditLog).toHaveBeenCalledWith(
      null,
      STAFF_ID,
      `${pinnedCase.feature}_access_revoked`,
      undefined,
      undefined,
      undefined,
      expect.anything(),
      MEMBER_ID,
    );
  });
});

describe('access granted alerts SQL (pinned)', () => {
  it.each([
    {
      feature: 'studio',
      sql: PINNED_SQL.studioGrantedAlert,
      notificationType: NotificationType.StudioAccessGranted,
      makeListener: (
        dataSource: DataSource,
        notifications: NotificationsService,
      ) => new StudioAccessAlertsListener(dataSource, notifications),
    },
    {
      feature: 'cinema',
      sql: PINNED_SQL.cinemaGrantedAlert,
      notificationType: NotificationType.CinemaAccessGranted,
      makeListener: (
        dataSource: DataSource,
        notifications: NotificationsService,
      ) => new CinemaAccessAlertsListener(dataSource, notifications),
    },
  ])('$feature reads the recipient and notifies', async (pinnedCase) => {
    const query = jest.fn().mockResolvedValue([{ user_id: MEMBER_ID }]);
    const createForRecipients = jest.fn().mockResolvedValue(undefined);
    const listener = pinnedCase.makeListener(
      { query } as unknown as DataSource,
      { createForRecipients } as unknown as NotificationsService,
    );
    await listener.onAccessGranted({ userId: MEMBER_ID });
    expect(statementsOf(query)).toEqual([
      { sql: pinnedCase.sql, params: [MEMBER_ID] },
    ]);
    expect(createForRecipients).toHaveBeenCalledWith(
      [MEMBER_ID],
      pinnedCase.notificationType,
      {},
    );
  });
});

describe('invite filing and upload grant SQL (pinned)', () => {
  it('files each feature request from the invite', async () => {
    const query = jest.fn().mockResolvedValue([]);
    const manager = { query } as unknown as EntityManager;
    await fileStudioAccessRequestForInvite(manager, INVITE_ID, MEMBER_ID);
    await fileCinemaAccessRequestForInvite(manager, INVITE_ID, MEMBER_ID);
    expect(statementsOf(query)).toEqual([
      { sql: PINNED_SQL.studioInviteFiling, params: [INVITE_ID, MEMBER_ID] },
      { sql: PINNED_SQL.cinemaInviteFiling, params: [INVITE_ID, MEMBER_ID] },
    ]);
  });

  it('keeps the Cinema upload grant read', () => {
    expect(normalizedSql(CINEMA_GRANT_EXISTS_SQL)).toBe(
      PINNED_SQL.cinemaGrantExists,
    );
  });
});
