import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
} from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, In } from 'typeorm';
import { AccountDeactivation } from '../account/entities/account-deactivation.entity';
import { AuthService } from '../auth/auth.service';
import { CommunityMembershipService } from '../communities/community-membership.service';
import { ReportSubjectResolverService } from './report-subject-resolver.service';
import {
  Report,
  ReportSeverity,
  ReportStatus,
  ReportSubjectType,
} from '../reports/entities/report.entity';
import { Listing } from '../listings/entities/listing.entity';
import { Profile } from '../users/entities/profile.entity';
import { Subprofile } from '../subprofiles/entities/subprofile.entity';
import { User, UserRole, UserStatus } from '../users/entities/user.entity';
import { Appeal, AppealStatus } from './entities/appeal.entity';
import { ModAuditLog } from './entities/mod-audit-log.entity';
import { AccountEnforcementService } from './account-enforcement.service';
import { ModAuditService } from './mod-audit.service';
import {
  evidenceForReportDrawer,
  ModerationService,
} from './moderation.service';
import { BanRatificationService } from './ban-ratification.service';
import { BanRatification } from './entities/ban-ratification.entity';
import { BAN_PENDING_AUDIT_ACTION } from './ban-ratification-window';
import { ACCOUNT_REINSTATED } from '../ban-evasion/ban-evasion.events';
import { RemovalKind } from '../ban-evasion/entities/removed-account-signal.entity';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { ContentModerationService } from '../content-moderation/content-moderation.service';
import { NotificationsService } from '../notifications/notifications.service';
import { NotificationType } from '../notifications/entities/notification.entity';
import { AdminQueueNotificationsService } from '../admin-queue-notifications/admin-queue-notifications.service';
import { AdminQueueKey } from '../admin-queue-notifications/admin-queue.registry';
import { IdentityKind } from '../identities/entities/identity.entity';
import { IdentitiesService } from '../identities/identities.service';

// Chainable query-builder stub whose terminal method resolves to a
// configurable row list (mirrors `partners.service.spec.ts`'s `qbStub`,
// adapted to `cursorPaginate`'s `getMany()` terminal call).
function qbStub(rows: Report[] = []) {
  const qb: Record<string, jest.Mock> = {};
  for (const m of [
    'andWhere',
    'orderBy',
    'addOrderBy',
    'take',
    'select',
    'addSelect',
    'where',
    'groupBy',
  ]) {
    qb[m] = jest.fn().mockReturnValue(qb);
  }
  qb.getMany = jest.fn().mockResolvedValue(rows);
  qb.getRawMany = jest.fn().mockResolvedValue([]);
  return qb;
}

// Chainable stub for `Repository<User>.createQueryBuilder(...)` — the email
// fallback path in `ModAuditService.nameForUserId`/`namesForUserIds`
// (`addSelect('user.email').where(...).getOne()/.getMany()`).
function userQbStub() {
  const qb: Record<string, jest.Mock> = {};
  for (const m of ['addSelect', 'where']) {
    qb[m] = jest.fn().mockReturnValue(qb);
  }
  qb.getOne = jest.fn().mockResolvedValue(null);
  qb.getMany = jest.fn().mockResolvedValue([]);
  return qb;
}

/**
 * `expect.any`/`expect.stringContaining` are typed to return `any` in
 * @types/jest, which poisons the object-literal position they sit in with
 * `no-unsafe-assignment`. These narrow the return type to what the field
 * actually is without changing what runs — still `expect.any`/
 * `expect.stringContaining` underneath.
 */
function matchAnyString(): string {
  return expect.any(String) as string;
}
function matchStringContaining(substring: string): string {
  return expect.stringContaining(substring) as string;
}

/** `notificationsCreate.mock.calls[n]` — the real `create(...)` arg tuple. */
type NotificationsCreateArgs = Parameters<NotificationsService['create']>;
type NotificationsCreateMock = jest.Mock<
  ReturnType<NotificationsService['create']>,
  NotificationsCreateArgs
>;

const baseReport = (overrides: Partial<Report> = {}): Report => ({
  id: 'report-1',
  subjectType: ReportSubjectType.Post,
  subjectId: 'post-1',
  reasonCode: 'harassment',
  detail: 'They kept messaging after being asked to stop.',
  anonymous: false,
  contactEmail: null,
  anonymousReporterKey: null,
  evidence: null,
  severity: ReportSeverity.High,
  slaDueAt: new Date('2026-01-02T00:00:00.000Z'),
  status: ReportStatus.Open,
  reporterId: 'reporter-1',
  assignedModeratorId: null,
  assignedAt: null,
  resolvedAt: null,
  resolutionActorId: null,
  resolutionAction: null,
  resolutionDuration: null,
  resolutionNote: null,
  resolutionNotified: null,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  ...overrides,
});

describe('ModerationService', () => {
  let service: ModerationService;
  let reports: {
    createQueryBuilder: jest.Mock;
    findOne: jest.Mock;
    find: jest.Mock;
    save: jest.Mock;
    count: jest.Mock;
  };
  let appeals: {
    createQueryBuilder: jest.Mock;
    findOne: jest.Mock;
    find: jest.Mock;
    save: jest.Mock;
    create: jest.Mock;
    count: jest.Mock;
  };
  // TS-11: the appeals queue is keyset-paged now, so its tests read the query
  // builder the same way the reports-queue tests do. One shared instance per
  // test so an assertion can look at what `listAppeals` described.
  let appealsQb: Record<string, jest.Mock>;
  let auditLogs: {
    save: jest.Mock;
    create: jest.Mock;
    find: jest.Mock;
    findOne: jest.Mock;
  };
  let users: { findOne: jest.Mock; createQueryBuilder: jest.Mock };
  // TS-12: the second-moderator hold a permanent ban now opens instead of
  // removing the account outright.
  let banRatifications: {
    findOne: jest.Mock;
    create: jest.Mock;
    save: jest.Mock;
    update: jest.Mock;
  };
  let profiles: { findOne: jest.Mock; find: jest.Mock };
  let revokeAllForUser: jest.Mock;
  let notificationsCreate: NotificationsCreateMock;
  let applyContentAction: jest.Mock;
  let revertContent: jest.Mock;
  let managerUpdate: jest.Mock;
  // The overturn of a legacy slug-filed persona report looks the personas up
  // through the manager. Empty by default: no other case reaches it.
  let managerFind: jest.Mock;
  let communityMembership: {
    isOwnerOrMod: jest.Mock;
    communityIdForPost: jest.Mock;
    communityIdForReply: jest.Mock;
    authorIdForPost: jest.Mock;
    authorIdForReply: jest.Mock;
    slugById: jest.Mock;
    refsByIds: jest.Mock;
  };
  // TS-02/TS-03/TS-14 all read the report's subject through this one service.
  let subjectResolver: { resolve: jest.Mock; resolveMany: jest.Mock };
  // TS-06: the raw `DataSource.query` behind the queue's subject clusters.
  let dataSourceQuery: jest.Mock;
  let adminQueueNotifications: { announce: jest.Mock };
  // Task 21 review M3: resolves an `identity` report's business display name
  // for the queue.
  let identities: { describeIdentities: jest.Mock; staffUserIds: jest.Mock };
  // ENG-486: an overturned `ban` emits `ACCOUNT_REINSTATED` post-commit.
  let eventEmit: jest.Mock;

  beforeEach(async () => {
    reports = {
      createQueryBuilder: jest.fn(() => qbStub()),
      findOne: jest.fn(),
      find: jest.fn().mockResolvedValue([]),
      save: jest.fn((r: unknown) => Promise.resolve(r)),
      count: jest.fn().mockResolvedValue(0),
    };
    appealsQb = qbStub();
    appeals = {
      createQueryBuilder: jest.fn(() => appealsQb),
      findOne: jest.fn(),
      find: jest.fn().mockResolvedValue([]),
      // `save` echoes the row back with the columns the DATABASE fills in, the
      // way TypeORM's does: `submitAppeal` maps the saved entity straight to
      // `SubmittedAppealDTO`, which reads `id`, `createdAt` and `slaDueAt` off
      // it (`slaDueAt` is computed in `create` above, so the spread carries
      // it through).
      save: jest.fn((a: object) =>
        Promise.resolve({ id: 'appeal-1', createdAt: new Date(), ...a }),
      ),
      create: jest.fn((v: object) => v),
      count: jest.fn().mockResolvedValue(0),
    };
    auditLogs = {
      save: jest.fn((l: unknown) => Promise.resolve(l)),
      create: jest.fn((v: object) => v),
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue(null),
    };
    users = {
      findOne: jest.fn().mockResolvedValue(null),
      createQueryBuilder: jest.fn(() => userQbStub()),
    };
    profiles = {
      findOne: jest.fn().mockResolvedValue(null),
      find: jest.fn().mockResolvedValue([]),
    };
    // Defaults to "no hold stands yet", so a ban opens a fresh one. `save`
    // echoes the row back with an id, which is what the enforcement result
    // reports as `ratificationId`.
    banRatifications = {
      findOne: jest.fn().mockResolvedValue(null),
      create: jest.fn((values: object) => values),
      save: jest.fn((row: object) =>
        Promise.resolve({ id: 'ratification-1', ...row }),
      ),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    revokeAllForUser = jest.fn().mockResolvedValue(undefined);
    notificationsCreate = jest
      .fn<ReturnType<NotificationsService['create']>, NotificationsCreateArgs>()
      .mockResolvedValue(null);
    applyContentAction = jest.fn().mockResolvedValue(undefined);
    // An OVERTURNED appeal now undoes the original takedown (BE-COM-08).
    revertContent = jest.fn().mockResolvedValue(undefined);
    managerUpdate = jest.fn().mockResolvedValue({ affected: 1 });
    managerFind = jest.fn().mockResolvedValue([]);
    // Defaults to "no community, not staff" so every pre-existing test below
    // (all acting as a platform Moderator/Admin) never touches this path, and
    // any test that *does* reach the carve-out fails closed unless it
    // explicitly opts in.
    communityMembership = {
      isOwnerOrMod: jest.fn().mockResolvedValue(false),
      communityIdForPost: jest.fn().mockResolvedValue(null),
      communityIdForReply: jest.fn().mockResolvedValue(null),
      // The dismiss carve-out also refuses a community mod acting on their OWN
      // post/reply, so the author of the reported subject is resolved too.
      // Defaults to "someone else wrote it".
      authorIdForPost: jest.fn().mockResolvedValue('author-1'),
      authorIdForReply: jest.fn().mockResolvedValue('author-1'),
      // TS-14: community id -> slug for the queue rows. Defaults to "no such
      // community", so a test only sees a community on a row when it says so.
      slugById: jest.fn().mockResolvedValue(null),
      refsByIds: jest.fn().mockResolvedValue(new Map()),
    };

    dataSourceQuery = jest.fn().mockResolvedValue([]);
    eventEmit = jest.fn();

    adminQueueNotifications = {
      announce: jest.fn().mockResolvedValue(undefined),
    };

    // Defaults to "no identity resolves", so every pre-existing queue test
    // (none of them an `identity` subject) is unaffected.
    identities = {
      describeIdentities: jest.fn().mockResolvedValue(new Map()),
      // SEC-31: the staff of a reported business or persona. Nobody by
      // default, so no pre-existing test's actor is ever one of them.
      staffUserIds: jest.fn().mockResolvedValue([]),
    };

    // Defaults to "nothing resolved", so a `warn` or a `suspend` on a content
    // report fails closed in every pre-existing test unless it opts in.
    subjectResolver = {
      resolve: jest.fn().mockResolvedValue({
        authorUserId: null,
        excerpt: null,
        communityId: null,
        isAuthorAmbiguous: false,
      }),
      resolveMany: jest.fn().mockResolvedValue(new Map()),
    };

    // `actOnReport`/`bulkActOnReports`/`reviewAppeal` now run inside
    // `dataSource.transaction` so the report status, the enforcement against
    // the member, and the audit row commit together. This manager double
    // delegates back to the same repository stubs, so assertions written
    // against `reports.save` / `auditLogs.save` keep working unchanged.
    const manager = {
      save: (e: unknown): Promise<unknown> => {
        const sample = Array.isArray(e) ? (e[0] as object) : (e as object);
        // Reports carry `subjectType`; appeals do not. Enough to route a
        // double, and it keeps both entities' existing assertions intact.
        return sample && 'subjectType' in sample
          ? (reports.save(e) as Promise<unknown>)
          : (appeals.save(e) as Promise<unknown>);
      },
      update: managerUpdate,
      find: managerFind,
      findOne: (entity: unknown, opts: unknown): Promise<unknown> => {
        if (entity === User) return users.findOne(opts) as Promise<unknown>;
        // `revertOriginalAction` resolves the appealed action through the
        // manager, so ModAuditLog reads must not fall through to the reports
        // stub.
        if (entity === ModAuditLog)
          return auditLogs.findOne(opts) as Promise<unknown>;
        return reports.findOne(opts) as Promise<unknown>;
      },
      getRepository: (entity: unknown) => {
        if (entity === ModAuditLog) return auditLogs;
        if (entity === BanRatification) return banRatifications;
        return reports;
      },
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ModerationService,
        ModAuditService,
        AccountEnforcementService,
        { provide: getRepositoryToken(Report), useValue: reports },
        { provide: getRepositoryToken(Appeal), useValue: appeals },
        { provide: getRepositoryToken(ModAuditLog), useValue: auditLogs },
        { provide: getRepositoryToken(User), useValue: users },
        { provide: getRepositoryToken(Profile), useValue: profiles },
        // TS-12: `AccountEnforcementService` injects the hold repository so it
        // can write the hold and the interim suspension in one transaction.
        // The hold itself is opened through the transaction's own
        // `getRepository`, so this token only has to exist.
        {
          provide: getRepositoryToken(BanRatification),
          useValue: banRatifications,
        },
        // Item #13: a `listing`-subject report's detail surfaces the live
        // listing's pasted evidence. A bare findOne mock suffices.
        {
          provide: getRepositoryToken(Listing),
          useValue: { findOne: jest.fn().mockResolvedValue(null) },
        },
        {
          provide: DataSource,
          useValue: {
            transaction: (cb: (m: unknown) => unknown) => cb(manager),
            // TS-06: `clustersFor` runs one raw grouped aggregate per page.
            // Defaults to "no pile anywhere", so every pre-existing `list`
            // test sees an empty `clusters` array and only a test that opts in
            // sees a cluster.
            query: dataSourceQuery,
          },
        },
        { provide: AuthService, useValue: { revokeAllForUser } },
        {
          provide: ContentModerationService,
          useValue: { applyAction: applyContentAction, revert: revertContent },
        },
        {
          provide: NotificationsService,
          useValue: { create: notificationsCreate },
        },
        {
          provide: CommunityMembershipService,
          useValue: communityMembership,
        },
        {
          provide: ReportSubjectResolverService,
          useValue: subjectResolver,
        },
        // `actOnReport` emits `ACCOUNT_REMOVED` post-commit (TS-05). The spec
        // never imported `EventEmitterModule`, so the token needs a stub or
        // Nest cannot construct the service at all.
        { provide: EventEmitter2, useValue: { emit: eventEmit } },
        // TS-12: the second-moderator hold. Defaults to "nothing to withdraw",
        // so every pre-existing appeal test is unaffected.
        {
          provide: BanRatificationService,
          useValue: {
            list: jest.fn().mockResolvedValue([]),
            decide: jest.fn(),
            withdrawPendingHold: jest.fn().mockResolvedValue(false),
            expireDueHolds: jest.fn().mockResolvedValue([]),
          },
        },
        {
          provide: AdminQueueNotificationsService,
          useValue: adminQueueNotifications,
        },
        {
          provide: IdentitiesService,
          useValue: identities,
        },
      ],
    }).compile();
    service = module.get(ModerationService);
  });

  interface UserPatch {
    status: UserStatus;
    suspendedUntil: Date | null;
    restricted?: boolean;
    restrictedUntil?: Date | null;
  }
  type UpdateCall = [unknown, { id: string }, UserPatch];

  /** `manager.update(User, ...)` calls — i.e. actual account enforcement. */
  const userUpdates = (): UpdateCall[] =>
    (managerUpdate.mock.calls as UpdateCall[]).filter(
      ([entity]) => entity === User,
    );

  describe('list', () => {
    it('maps tab=open to an open/escalated status filter', async () => {
      const qb = qbStub([baseReport()]);
      reports.createQueryBuilder.mockReturnValue(qb);

      await service.list({ tab: 'open' });

      expect(qb.andWhere).toHaveBeenCalledWith(
        'r.status IN (:...openStatuses)',
        {
          openStatuses: [ReportStatus.Open, ReportStatus.Escalated],
        },
      );
    });

    it('maps tab=resolved to a resolved status filter', async () => {
      const qb = qbStub([]);
      reports.createQueryBuilder.mockReturnValue(qb);

      await service.list({ tab: 'resolved' });

      expect(qb.andWhere).toHaveBeenCalledWith('r.status = :resolvedStatus', {
        resolvedStatus: ReportStatus.Resolved,
      });
    });

    it('maps tab=appeals to an EXISTS-against-appeals filter', async () => {
      const qb = qbStub([]);
      reports.createQueryBuilder.mockReturnValue(qb);

      await service.list({ tab: 'appeals' });

      expect(qb.andWhere).toHaveBeenCalledWith(
        expect.stringContaining('EXISTS'),
        { appealStatus: AppealStatus.Awaiting },
      );
    });

    it('does not require a tab, subjectType, or severity', async () => {
      const qb = qbStub([baseReport()]);
      reports.createQueryBuilder.mockReturnValue(qb);

      await expect(service.list({})).resolves.toBeDefined();
    });

    it('filters by subjectType, severity, and the emergencies filter when provided', async () => {
      const qb = qbStub([]);
      reports.createQueryBuilder.mockReturnValue(qb);

      await service.list({
        subjectType: ReportSubjectType.Message,
        severity: ReportSeverity.Medium,
        filter: 'emergencies',
      });

      expect(qb.andWhere).toHaveBeenCalledWith('r.subjectType = :subjectType', {
        subjectType: ReportSubjectType.Message,
      });
      expect(qb.andWhere).toHaveBeenCalledWith('r.severity = :severity', {
        severity: ReportSeverity.Medium,
      });
      expect(qb.andWhere).toHaveBeenCalledWith(
        'r.severity = :emergencySeverity',
        {
          emergencySeverity: ReportSeverity.Emergency,
        },
      );
    });

    it('returns {items, counts, page} with an enriched ModReportDTO per row', async () => {
      const qb = qbStub([baseReport()]);
      reports.createQueryBuilder.mockReturnValue(qb);
      // `list` runs per-row enrichment (which counts prior reports against the
      // same subject) concurrently with the tab counts, so a plain FIFO
      // `mockResolvedValueOnce` queue can't assume call order — branch on the
      // `where` shape instead: `subjectId` → prior-reports lookup, a
      // `FindOperator` (`In(...)`) status → the "open" tab count, a plain
      // status value → the "resolved" tab count.
      reports.count.mockImplementation(
        (opts: { where?: Record<string, unknown> } = {}) => {
          const where = opts.where ?? {};
          if ('subjectId' in where) return Promise.resolve(0);
          if ('status' in where) {
            return Promise.resolve(typeof where.status === 'object' ? 3 : 5);
          }
          return Promise.resolve(0);
        },
      );
      appeals.count.mockResolvedValueOnce(2);

      const page = await service.list({});

      expect(page.data).toEqual([
        expect.objectContaining({
          id: 'report-1',
          severity: ReportSeverity.High,
          reasonCode: 'harassment',
          status: ReportStatus.Open,
        }),
      ]);
      expect(page.data[0]!.reporter).toEqual({
        anonymous: false,
        id: 'reporter-1',
        name: 'Member',
        priorReports: 0,
        priorDismissed: 0,
      });
      expect(page.data[0]!.reported).toEqual({
        id: 'post-1',
        handle: 'post-1',
        priorReports: 0,
      });
      expect(page.data[0]).not.toHaveProperty('detail');
      expect(page.counts).toEqual({ open: 3, resolved: 5, appeals: 2 });
      expect(page.pageInfo).toEqual({ nextCursor: null, hasMore: false });
    });

    // Task 21 review M3: the queue shows an `identity` report's business
    // display name in place of the mailbox identity's raw uuid.
    it("shows an identity report's business display name in place of its raw uuid", async () => {
      const IDENTITY_ID = '0c000000-0000-4000-8000-000000000001';
      const qb = qbStub([
        baseReport({
          subjectType: ReportSubjectType.Identity,
          subjectId: IDENTITY_ID,
        }),
      ]);
      reports.createQueryBuilder.mockReturnValue(qb);
      identities.describeIdentities.mockResolvedValue(
        new Map([
          [
            IDENTITY_ID,
            {
              displayName: 'Cafe Lisboa',
              handle: 'cafe-lisboa',
              avatarUrl: null,
            },
          ],
        ]),
      );

      const page = await service.list({});

      expect(identities.describeIdentities).toHaveBeenCalledWith([IDENTITY_ID]);
      expect(page.data[0]!.reported).toEqual({
        id: IDENTITY_ID,
        handle: 'Cafe Lisboa',
        priorReports: 0,
      });
    });

    it('falls back to the raw subject id when the reported identity cannot be described', async () => {
      const IDENTITY_ID = '0c000000-0000-4000-8000-000000000002';
      const qb = qbStub([
        baseReport({
          subjectType: ReportSubjectType.Identity,
          subjectId: IDENTITY_ID,
        }),
      ]);
      reports.createQueryBuilder.mockReturnValue(qb);
      // Default stub: `describeIdentities` resolves nothing.

      const page = await service.list({});

      expect(page.data[0]!.reported).toEqual({
        id: IDENTITY_ID,
        handle: IDENTITY_ID,
        priorReports: 0,
      });
    });

    it('resolves a non-anonymous reporter name from their profile', async () => {
      const qb = qbStub([baseReport()]);
      reports.createQueryBuilder.mockReturnValue(qb);
      // `list` batches reporter-name resolution through `namesForUserIds`
      // (`profiles.find` by `In([...])`), not a per-row `profiles.findOne`.
      profiles.find.mockResolvedValueOnce([
        { userId: 'reporter-1', firstName: 'Ada', lastName: 'Lovelace' },
      ]);

      const page = await service.list({});
      expect(page.data[0]!.reporter).toEqual({
        anonymous: false,
        id: 'reporter-1',
        name: 'Ada Lovelace',
        priorReports: 0,
        priorDismissed: 0,
      });
    });

    it("surfaces a reporter's prior resolved-report history, excluding an already-resolved current report", async () => {
      const qb = qbStub([
        baseReport({
          status: ReportStatus.Resolved,
          resolvedAt: new Date('2026-01-03T00:00:00.000Z'),
          resolutionAction: 'dismiss',
        }),
      ]);
      reports.createQueryBuilder.mockReturnValue(qb);
      // Two resolved reports total for this reporter across the page's
      // batched query: the current row (dismissed) plus one prior warn.
      qb.getRawMany = jest
        .fn()
        .mockResolvedValue([
          { reporterId: 'reporter-1', total: '2', dismissed: '1' },
        ]);

      const page = await service.list({});
      expect(page.data[0]!.reporter).toEqual({
        anonymous: false,
        id: 'reporter-1',
        name: 'Member',
        // The current (already-resolved, dismissed) report is subtracted
        // from both totals so it never counts against its own reporter.
        priorReports: 1,
        priorDismissed: 0,
      });
    });

    it('shields an anonymous reporter', async () => {
      const qb = qbStub([baseReport({ anonymous: true })]);
      reports.createQueryBuilder.mockReturnValue(qb);

      const page = await service.list({});
      expect(page.data[0]!.reporter).toEqual({ anonymous: true });
    });

    it('sets community for community-subject reports and null otherwise', async () => {
      const qb = qbStub([
        baseReport({
          subjectType: ReportSubjectType.Community,
          subjectId: 'my-community',
        }),
      ]);
      reports.createQueryBuilder.mockReturnValue(qb);

      const page = await service.list({});
      expect(page.data[0]!.community).toBe('my-community');
    });
  });

  describe('getById', () => {
    it('404s an unknown report', async () => {
      reports.findOne.mockResolvedValue(null);
      await expect(service.getById('nope')).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('returns an enriched ModReportDTO including the detail block', async () => {
      reports.findOne.mockResolvedValue(baseReport());
      const res = await service.getById('report-1');

      expect(res.id).toBe('report-1');
      expect(res.detail).toEqual(
        expect.objectContaining({
          contentAuthor: 'post-1',
          excerpt: 'They kept messaging after being asked to stop.',
          thread: [],
        }),
      );
      expect(Array.isArray(res.detail?.people)).toBe(true);
    });
  });

  // Business mailboxes, design section 9: the moderator view shows the
  // identity a message was sent as and the human who sent it, whatever
  // either attribution switch says.
  describe('getById on a message sent as a business', () => {
    const SENT_AS_IDENTITY_ID = '66666666-7777-4888-8999-000000000000';

    beforeEach(() => {
      reports.findOne.mockResolvedValue(
        baseReport({
          subjectType: ReportSubjectType.Message,
          subjectId: '11111111-2222-4333-8444-555555555555',
        }),
      );
      profiles.findOne.mockResolvedValue({
        userId: 'staff-user',
        slug: 'rui-staff',
      });
      subjectResolver.resolve.mockResolvedValue({
        authorUserId: 'staff-user',
        excerpt: 'We are closed on Mondays.',
        communityId: null,
        isAuthorAmbiguous: false,
        conversationId: 'conversation-1',
        senderIdentityId: SENT_AS_IDENTITY_ID,
      });
      // The drawer's `reported` person reads the message's sender row.
      const { dataSource } = service as unknown as {
        dataSource: Record<string, unknown>;
      };
      Object.assign(dataSource, {
        getRepository: () => ({
          find: jest.fn().mockResolvedValue([
            {
              id: '11111111-2222-4333-8444-555555555555',
              senderId: 'staff-user',
            },
          ]),
        }),
      });
    });

    function givenIdentities(
      resolved: Array<{ id: string; kind: IdentityKind }>,
    ) {
      Object.assign(identities, {
        getByIds: jest.fn().mockResolvedValue(resolved),
      });
      identities.describeIdentities.mockResolvedValue(
        new Map(
          resolved.map((identity) => [
            identity.id,
            {
              displayName: 'Cafe Lisboa',
              handle: 'cafe-lisboa',
              avatarUrl: null,
            },
          ]),
        ),
      );
    }

    it('names both the business and the human sender', async () => {
      givenIdentities([
        { id: SENT_AS_IDENTITY_ID, kind: IdentityKind.Listing },
      ]);

      const res = await service.getById('report-1');

      expect(res.detail?.contentAuthor).toBe('rui-staff');
      expect(res.detail?.sentAsIdentity).toEqual({
        identityId: SENT_AS_IDENTITY_ID,
        kind: IdentityKind.Listing,
        displayName: 'Cafe Lisboa',
        handle: 'cafe-lisboa',
      });
      expect(res.detail?.people).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ role: 'sent as', name: 'Cafe Lisboa' }),
        ]),
      );
    });

    it('still names the identity after the business was deleted', async () => {
      givenIdentities([]);

      const res = await service.getById('report-1');

      expect(res.detail?.contentAuthor).toBe('rui-staff');
      expect(res.detail?.sentAsIdentity).toEqual({
        identityId: SENT_AS_IDENTITY_ID,
        kind: null,
        displayName: null,
        handle: null,
      });
    });

    it('adds nothing for a personal message sent as the profile', async () => {
      givenIdentities([
        { id: SENT_AS_IDENTITY_ID, kind: IdentityKind.Profile },
      ]);

      const res = await service.getById('report-1');

      expect(res.detail?.contentAuthor).toBe('rui-staff');
      expect(res.detail?.sentAsIdentity).toBeUndefined();
      expect(res.detail?.people.map((person) => person.role)).not.toContain(
        'sent as',
      );
    });
  });

  describe('actOnReport', () => {
    it('404s an unknown report', async () => {
      reports.findOne.mockResolvedValue(null);
      await expect(
        service.actOnReport('nope', 'actor-1', UserRole.Moderator, {
          action: 'dismiss',
          reasonCode: 'spam',
          note: 'Not a violation.',
        }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('escalate moves the report to escalated', async () => {
      reports.findOne.mockResolvedValue(baseReport());

      const res = await service.actOnReport(
        'report-1',
        'actor-1',
        UserRole.Moderator,
        {
          action: 'escalate',
          reasonCode: 'hate_speech',
          note: 'Needs senior review.',
        },
      );

      expect(res.status).toBe(ReportStatus.Escalated);
      expect(reports.save).toHaveBeenCalledWith(
        expect.objectContaining({ status: ReportStatus.Escalated }),
      );
    });

    it('every other action resolves the report and does not include detail', async () => {
      reports.findOne.mockResolvedValue(baseReport());

      const res = await service.actOnReport(
        'report-1',
        'actor-1',
        UserRole.Moderator,
        {
          action: 'remove_content',
          reasonCode: 'hate_speech',
          note: 'Removed the post.',
          duration: undefined,
        },
      );

      expect(res.status).toBe(ReportStatus.Resolved);
      expect(res).not.toHaveProperty('detail');
      expect(auditLogs.save).toHaveBeenCalledWith(
        expect.objectContaining({
          reportId: 'report-1',
          actorId: 'actor-1',
          action: 'remove_content',
          reasonCode: 'hate_speech',
          note: 'Removed the post.',
        }),
      );
    });

    it('persists an optional duration', async () => {
      // Was written against a `Post` report, which now correctly rejects a
      // suspend (you cannot suspend a post). Retargeted at a member report so
      // it still tests what it means to test: that `duration` reaches the log.
      reports.findOne.mockResolvedValue(
        baseReport({
          subjectType: ReportSubjectType.Member,
          subjectId: 'reported-member',
        }),
      );
      profiles.findOne.mockResolvedValue({
        userId: 'user-1',
        slug: 'reported-member',
      });
      users.findOne.mockResolvedValue({
        id: 'user-1',
        role: UserRole.Member,
        status: UserStatus.Active,
      });

      await service.actOnReport('report-1', 'actor-1', UserRole.Moderator, {
        action: 'suspend',
        reasonCode: 'harassment',
        note: 'Suspended for a week.',
        duration: '7d',
      });

      expect(auditLogs.save).toHaveBeenCalledWith(
        expect.objectContaining({ duration: '7d' }),
      );
    });

    // N3 (ENG-446 follow-up): applying a takedown to a legacy persona report
    // canonicalises its subjectId the same way `revertReportedTakedown`
    // already does for an overturn, so the write lands under a key the read
    // paths actually check.
    describe('applying a takedown to a legacy persona report', () => {
      it('fans a slug-filed report out to every persona holding that slug', async () => {
        reports.findOne.mockResolvedValue(
          baseReport({
            subjectType: ReportSubjectType.Subprofile,
            subjectId: 'nightform',
          }),
        );
        managerFind.mockResolvedValue([{ id: 'sp-a' }, { id: 'sp-b' }]);

        await service.actOnReport('report-1', 'actor-1', UserRole.Moderator, {
          action: 'hide_content',
          reasonCode: 'harassment',
          note: 'Legacy slug-filed report.',
        });

        expect(managerFind).toHaveBeenCalledWith(Subprofile, {
          where: { slug: 'nightform' },
          select: { id: true },
        });
        expect(applyContentAction).toHaveBeenCalledTimes(2);
        const appliedSubjectIds = (
          applyContentAction.mock.calls as unknown[][]
        ).map((call) => (call[1] as { subjectId: string }).subjectId);
        expect(appliedSubjectIds).toEqual(['sp-a', 'sp-b']);
      });

      it('lowercases an uppercase-uuid report before applying the takedown', async () => {
        const upperPersonaId = '5E000000-0000-4000-8000-0000000000AA';
        reports.findOne.mockResolvedValue(
          baseReport({
            subjectType: ReportSubjectType.Subprofile,
            subjectId: upperPersonaId,
          }),
        );

        await service.actOnReport('report-1', 'actor-1', UserRole.Moderator, {
          action: 'remove_content',
          reasonCode: 'harassment',
          note: 'Legacy uppercase-uuid report.',
        });

        expect(managerFind).not.toHaveBeenCalled();
        expect(applyContentAction).toHaveBeenCalledTimes(1);
        expect(applyContentAction).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            subjectType: ReportSubjectType.Subprofile,
            subjectId: upperPersonaId.toLowerCase(),
            action: 'remove_content',
          }),
        );
      });
    });

    // The community-owner/mod dismiss carve-out: `PATCH /mod/reports/:id`
    // now admits any active member through the route guard, so
    // `ModerationService.assertCanActOnReport` is the actual authorization —
    // platform Moderator/Admin unchanged, OR a community owner/mod
    // `dismiss`-ing a report on a post/reply in the community they moderate.
    // BE-COM-03: reports now have a real state machine. `open` and `escalated`
    // are actionable, `resolved` is terminal, and the transition is CLAIMED
    // with a conditional `UPDATE ... WHERE status = <expected>` inside the
    // transaction before anything consequential runs. Nothing used to read
    // `report.status` here at all.
    describe('report state machine', () => {
      it('409s a second action on an already-resolved report', async () => {
        reports.findOne.mockResolvedValue(
          baseReport({ status: ReportStatus.Resolved }),
        );

        await expect(
          service.actOnReport('report-1', 'actor-1', UserRole.Moderator, {
            action: 'suspend',
            reasonCode: 'harassment',
            note: 'Again.',
            duration: '7d',
          }),
        ).rejects.toBeInstanceOf(ConflictException);
        // Acting twice would re-run enforcement, overwrite the recorded
        // resolution with a different actor, and re-notify the reporter.
        expect(managerUpdate).not.toHaveBeenCalled();
        expect(reports.save).not.toHaveBeenCalled();
        expect(auditLogs.save).not.toHaveBeenCalled();
        expect(notificationsCreate).not.toHaveBeenCalled();
      });

      it('claims the transition with a conditional UPDATE before enforcing', async () => {
        reports.findOne.mockResolvedValue(baseReport());

        await service.actOnReport('report-1', 'actor-1', UserRole.Moderator, {
          action: 'dismiss',
          reasonCode: 'spam',
          note: 'Not a violation.',
        });

        expect(managerUpdate).toHaveBeenNthCalledWith(
          1,
          Report,
          { id: 'report-1', status: ReportStatus.Open },
          { status: ReportStatus.Resolved },
        );
      });

      it('still lets an escalated report be decided', async () => {
        reports.findOne.mockResolvedValue(
          baseReport({ status: ReportStatus.Escalated }),
        );

        const res = await service.actOnReport(
          'report-1',
          'actor-1',
          UserRole.Moderator,
          { action: 'dismiss', reasonCode: 'spam', note: 'Closed.' },
        );

        expect(res.status).toBe(ReportStatus.Resolved);
        expect(managerUpdate).toHaveBeenNthCalledWith(
          1,
          Report,
          { id: 'report-1', status: ReportStatus.Escalated },
          { status: ReportStatus.Resolved },
        );
      });

      it('409s and enforces nothing when a concurrent moderator won the claim', async () => {
        reports.findOne.mockResolvedValue(
          baseReport({
            subjectType: ReportSubjectType.Member,
            subjectId: 'reported-member',
          }),
        );
        profiles.findOne.mockResolvedValue({
          userId: 'user-1',
          slug: 'reported-member',
        });
        users.findOne.mockResolvedValue({
          id: 'user-1',
          role: UserRole.Member,
          status: UserStatus.Active,
        });
        // The losing side of the race: the row was already moved on.
        managerUpdate.mockResolvedValue({ affected: 0 });

        await expect(
          service.actOnReport('report-1', 'actor-1', UserRole.Moderator, {
            action: 'ban',
            reasonCode: 'harassment',
            note: 'Out.',
          }),
        ).rejects.toBeInstanceOf(ConflictException);
        expect(userUpdates()).toHaveLength(0);
        expect(revokeAllForUser).not.toHaveBeenCalled();
        expect(auditLogs.save).not.toHaveBeenCalled();
      });
    });

    describe('authorization', () => {
      it('lets a platform Moderator/Admin act on any report without consulting community roster at all', async () => {
        reports.findOne.mockResolvedValue(baseReport());

        const res = await service.actOnReport(
          'report-1',
          'admin-1',
          UserRole.Admin,
          { action: 'dismiss', reasonCode: 'spam', note: 'Not a violation.' },
        );

        expect(res.status).toBe(ReportStatus.Resolved);
        // The platform-role path short-circuits before any community lookup.
        expect(communityMembership.communityIdForPost).not.toHaveBeenCalled();
        expect(communityMembership.isOwnerOrMod).not.toHaveBeenCalled();
        // A genuine platform Moderator/Admin still gets the fully resolved
        // report back — this fix must not touch that path.
        expect(res.reporter).toEqual({
          anonymous: false,
          id: 'reporter-1',
          name: 'Member',
          priorReports: 0,
          priorDismissed: 0,
        });
        expect(res.reported).toEqual({
          id: 'post-1',
          handle: 'post-1',
          priorReports: 0,
        });
      });

      it('lets a community owner/mod dismiss a report on a post/reply in the community they moderate, but withholds the report/reporter detail from the response', async () => {
        reports.findOne.mockResolvedValue(
          baseReport({
            subjectType: ReportSubjectType.Post,
            subjectId: 'post-1',
            assignedModeratorId: 'other-moderator-1',
          }),
        );
        communityMembership.communityIdForPost.mockResolvedValue('community-1');
        communityMembership.isOwnerOrMod.mockResolvedValue(true);

        const res = await service.actOnReport(
          'report-1',
          'community-mod-1',
          UserRole.Member,
          { action: 'dismiss', reasonCode: 'spam', note: 'Not a violation.' },
        );

        expect(res.status).toBe(ReportStatus.Resolved);
        expect(communityMembership.communityIdForPost).toHaveBeenCalledWith(
          'post-1',
        );
        expect(communityMembership.isOwnerOrMod).toHaveBeenCalledWith(
          'community-1',
          'community-mod-1',
        );
        // This carve-out grants no report *visibility* (see
        // `assertCanActOnReport`'s doc comment): the reporter's real name and
        // platform-wide prior-report history must not reach a community mod
        // who only authorized through the dismiss carve-out, and neither
        // should which platform moderator (if any) is assigned to the report.
        expect(res.reporter).toEqual({ anonymous: true });
        expect(res.reported).toEqual({
          id: 'post-1',
          handle: 'post-1',
          priorReports: 0,
        });
        expect(res.assignedModeratorId).toBeNull();
        expect(res).not.toHaveProperty('assignedModeratorName');
        expect(res).not.toHaveProperty('detail');
      });

      it('forbids a community owner/mod from dismissing a report in a community they do not moderate', async () => {
        reports.findOne.mockResolvedValue(
          baseReport({
            subjectType: ReportSubjectType.Post,
            subjectId: 'post-1',
          }),
        );
        communityMembership.communityIdForPost.mockResolvedValue(
          'someone-elses-community',
        );
        // Actor is on staff somewhere, just not on THIS post's community.
        communityMembership.isOwnerOrMod.mockResolvedValue(false);

        await expect(
          service.actOnReport(
            'report-1',
            'other-community-mod-1',
            UserRole.Member,
            {
              action: 'dismiss',
              reasonCode: 'spam',
              note: 'Not a violation.',
            },
          ),
        ).rejects.toBeInstanceOf(ForbiddenException);
        expect(reports.save).not.toHaveBeenCalled();
      });

      it('forbids a community owner/mod from dismissing a non-community report (e.g. a member report)', async () => {
        reports.findOne.mockResolvedValue(
          baseReport({
            subjectType: ReportSubjectType.Member,
            subjectId: 'reported-member',
          }),
        );

        await expect(
          service.actOnReport('report-1', 'community-mod-1', UserRole.Member, {
            action: 'dismiss',
            reasonCode: 'harassment',
            note: 'Not a violation.',
          }),
        ).rejects.toBeInstanceOf(ForbiddenException);
        // A `member`-subject report never resolves to a community — the
        // carve-out's resolver isn't even reached for post/reply lookups.
        expect(communityMembership.communityIdForPost).not.toHaveBeenCalled();
        expect(communityMembership.communityIdForReply).not.toHaveBeenCalled();
        expect(reports.save).not.toHaveBeenCalled();
      });

      // `isOwnerOrMod` says the actor moderates the community, not that they
      // are impartial about THIS report. Without this they could close the
      // report about their own post in one call, platform-wide.
      it('forbids a community owner/mod from dismissing a report about their own post', async () => {
        reports.findOne.mockResolvedValue(
          baseReport({
            subjectType: ReportSubjectType.Post,
            subjectId: 'post-1',
          }),
        );
        communityMembership.communityIdForPost.mockResolvedValue('community-1');
        communityMembership.isOwnerOrMod.mockResolvedValue(true);
        communityMembership.authorIdForPost.mockResolvedValue(
          'community-mod-1',
        );

        await expect(
          service.actOnReport('report-1', 'community-mod-1', UserRole.Member, {
            action: 'dismiss',
            reasonCode: 'spam',
            note: 'Nothing to see here.',
          }),
        ).rejects.toBeInstanceOf(ForbiddenException);
        expect(reports.save).not.toHaveBeenCalled();
      });

      /**
       * TS-13: a photograph in a gathering's album is reportable on its own,
       * and a gathering hosted by a community is that community's room. The
       * carve-out's two resolvers used to be `post`/`reply` only, so a photo
       * report was unreachable for the moderators closest to the event.
       *
       * `event_photo` resolves through the shared subject resolver rather than
       * `CommunityMembershipService`, so these tests drive
       * `subjectResolver.resolve` and assert the post/reply lookups are never
       * consulted.
       */
      describe('a gathering photo belongs to the community hosting it (TS-13)', () => {
        // Real uuid shape: `reports.subject_id` is a varchar carrying slugs as
        // well as ids, and the organizer check refuses to compare a non-uuid
        // against a uuid column at all.
        const PHOTO_ID = '11111111-2222-4333-8444-555555555555';

        const photoReport = (overrides: Partial<Report> = {}): Report =>
          baseReport({
            subjectType: ReportSubjectType.EventPhoto,
            subjectId: PHOTO_ID,
            ...overrides,
          });

        /** What the resolver answers for one photo. */
        const resolvedPhoto = (
          overrides: Partial<{
            authorUserId: string | null;
            communityId: string | null;
          }> = {},
        ): void => {
          subjectResolver.resolve.mockResolvedValue({
            authorUserId: 'uploader-1',
            excerpt: '(photo in the album for: Trans swim night) no caption',
            communityId: 'community-1',
            isAuthorAmbiguous: false,
            ...overrides,
          });
        };

        // TS-13 routed the photo report to the community. TS-14 then narrowed
        // what arrives there to ONE action, so this is the test that the
        // routing itself still works: the community is resolved from the
        // gathering, the roster is checked, and the moderator gets a redacted
        // response.
        it('lets a community owner/mod escalate a report about a photo in a gathering their community hosts', async () => {
          reports.findOne.mockResolvedValue(photoReport());
          resolvedPhoto();
          communityMembership.isOwnerOrMod.mockResolvedValue(true);

          const res = await service.actOnReport(
            'report-1',
            'community-mod-1',
            UserRole.Member,
            {
              action: 'escalate',
              reasonCode: 'spam',
              note: 'Two of us recognise the uploader, staff should look.',
            },
          );

          expect(res.status).toBe(ReportStatus.Escalated);
          expect(communityMembership.isOwnerOrMod).toHaveBeenCalledWith(
            'community-1',
            'community-mod-1',
          );
          // The community comes from the GATHERING, never from a post/reply
          // lookup and never from the uploader's own memberships.
          expect(communityMembership.communityIdForPost).not.toHaveBeenCalled();
          expect(
            communityMembership.communityIdForReply,
          ).not.toHaveBeenCalled();
          // Still no report visibility: this carve-out redacts its response
          // exactly as the post/reply one does.
          expect(res.reporter).toEqual({ anonymous: true });
        });

        // A gathering with no community is platform-only. Inferring one from
        // the uploader's memberships would hand the photo to a room that had
        // nothing to do with the event.
        it('forbids a community owner/mod on a photo from a gathering with no community', async () => {
          reports.findOne.mockResolvedValue(photoReport());
          resolvedPhoto({ communityId: null });
          // Even a member who moderates somewhere gets nowhere: with no
          // community resolved there is no roster to check them against.
          communityMembership.isOwnerOrMod.mockResolvedValue(true);

          await expect(
            service.actOnReport(
              'report-1',
              'community-mod-1',
              UserRole.Member,
              {
                action: 'dismiss',
                reasonCode: 'spam',
                note: 'Not a violation.',
              },
            ),
          ).rejects.toBeInstanceOf(ForbiddenException);
          expect(communityMembership.isOwnerOrMod).not.toHaveBeenCalled();
          expect(reports.save).not.toHaveBeenCalled();
        });

        /**
         * `event_photos.uploader_id` is `ON DELETE SET NULL`
         * (`AddEventPhotoAndFeaturedCommunityForeignKeys1785001300000`), so an
         * uploader who erased their account leaves the photo with no author.
         * The conflict check must then find nobody to match rather than
         * throwing or resolving to the gathering's host, who is a different
         * person on most albums.
         */
        it('degrades to no author when the uploader erased their account, and still lets the community escalate', async () => {
          reports.findOne.mockResolvedValue(photoReport());
          resolvedPhoto({ authorUserId: null });
          communityMembership.isOwnerOrMod.mockResolvedValue(true);

          const res = await service.actOnReport(
            'report-1',
            'community-mod-1',
            UserRole.Member,
            {
              action: 'escalate',
              reasonCode: 'harassment',
              note: 'Sending this up.',
            },
          );

          expect(res.status).toBe(ReportStatus.Escalated);
          expect(reports.save).toHaveBeenCalledWith(
            expect.objectContaining({ status: ReportStatus.Escalated }),
          );
        });

        // The same self-dealing the post arm refuses: `isOwnerOrMod` says the
        // actor moderates the room, and says nothing about whether they are
        // impartial about this photo. Since TS-14 the subject refusal lands
        // first and this is doubly refused; the assertion stays because the
        // outcome it protects is the one that matters.
        it('forbids a community owner/mod from closing a report about a photo they uploaded', async () => {
          reports.findOne.mockResolvedValue(photoReport());
          resolvedPhoto({ authorUserId: 'community-mod-1' });
          communityMembership.isOwnerOrMod.mockResolvedValue(true);

          await expect(
            service.actOnReport(
              'report-1',
              'community-mod-1',
              UserRole.Member,
              {
                action: 'dismiss',
                reasonCode: 'spam',
                note: 'Nothing to see here.',
              },
            ),
          ).rejects.toBeInstanceOf(ForbiddenException);
          expect(reports.save).not.toHaveBeenCalled();
        });

        /**
         * A photo has a conflicted party a post does not. Attaching to an album
         * is organizer-only, so the host and co-hosts publish the album
         * together and a report about it is a complaint about something they
         * run. `authorIdForReportSubject` cannot see them, so the carve-out
         * asks the gathering directly.
         */
        it('forbids a community owner/mod who hosts the gathering the photo is in, now via the subject refusal that lands first', async () => {
          reports.findOne.mockResolvedValue(photoReport());
          // Somebody else uploaded it, so the author check would pass and only
          // the organizer check could catch this.
          resolvedPhoto({ authorUserId: 'uploader-1' });
          communityMembership.isOwnerOrMod.mockResolvedValue(true);
          dataSourceQuery.mockResolvedValue([{ one: 1 }]);

          await expect(
            service.actOnReport(
              'report-1',
              'community-mod-1',
              UserRole.Member,
              {
                action: 'dismiss',
                reasonCode: 'spam',
                note: 'Nothing to see here.',
              },
            ),
          ).rejects.toBeInstanceOf(ForbiddenException);
          // TS-14 refuses every non-escalate action on an `event_photo` before
          // the carve-out resolves the community, so the organizer query is
          // never reached. `assertNotOrganiserOfReportedPhoto` is kept on
          // purpose: take `event_photo` back out of
          // `SUBJECT_TYPES_A_COMMUNITY_MOD_CANNOT_SEE` and it is load bearing
          // again immediately.
          expect(dataSourceQuery).not.toHaveBeenCalled();
          expect(reports.save).not.toHaveBeenCalled();
        });

        /**
         * `outing` and `doxxing` are `ReportSeverity.Emergency` with a one-hour
         * SLA, and they lead the photo reason set. Routing photos to a
         * community must not put the emergency band in its moderators' hands:
         * TS-07 already refuses every settling action there, and escalation
         * stays open so the report reaches trained staff in one call.
         */
        it('still refuses an emergency photo report to the community, and still lets it be escalated', async () => {
          reports.findOne.mockResolvedValue(
            photoReport({ severity: ReportSeverity.Emergency }),
          );
          resolvedPhoto();
          communityMembership.isOwnerOrMod.mockResolvedValue(true);

          await expect(
            service.actOnReport(
              'report-1',
              'community-mod-1',
              UserRole.Member,
              {
                action: 'dismiss',
                reasonCode: 'outing',
                note: 'Nothing to see here.',
              },
            ),
          ).rejects.toBeInstanceOf(ForbiddenException);
          expect(reports.save).not.toHaveBeenCalled();

          const res = await service.actOnReport(
            'report-1',
            'community-mod-1',
            UserRole.Member,
            {
              action: 'escalate',
              reasonCode: 'outing',
              note: 'Staff should decide this.',
            },
          );
          expect(res.status).toBe(ReportStatus.Escalated);
        });

        /**
         * TS-14: a community moderator cannot be shown the reported
         * photograph by ANY route. `GET /mod/report-photo-evidence/:reportId`
         * is `@Roles(Moderator, Admin)`, `GET /events/:slug/photos` is that
         * gathering's participants only, and `GET /files/gathering-photos/...`
         * is uploader-only. The emergency rule covers `outing` and `doxxing`
         * and stops there, so on the six non-emergency reason codes an
         * `event_photo` report carries they were being offered a takedown and
         * a platform-wide dismissal over a photo they had never seen.
         *
         * These tests are about the ACTION being narrowed. No test here, and
         * nothing in this change, gives anybody a new way to look at a
         * photograph.
         */
        describe('a photo a community moderator cannot see is not theirs to settle (TS-14)', () => {
          it.each(['dismiss', 'remove_content'] as const)(
            'forbids a community owner/mod from applying %s to a NON-emergency photo report, and says why',
            async (action) => {
              reports.findOne.mockResolvedValue(
                // Every non-emergency reason an `event_photo` report can
                // carry lands here. `harassment` stands for the six.
                photoReport({
                  reasonCode: 'harassment',
                  severity: ReportSeverity.High,
                }),
              );
              resolvedPhoto();
              communityMembership.isOwnerOrMod.mockResolvedValue(true);

              // The refusal names the real reason and the way forward. A bare
              // "not permitted" reads as a bug or a slight to the moderator
              // who was just offered the button.
              await expect(
                service.actOnReport(
                  'report-1',
                  'community-mod-1',
                  UserRole.Member,
                  {
                    action,
                    reasonCode: 'harassment',
                    note: 'Handled internally.',
                  },
                ),
              ).rejects.toThrow(/cannot be shown to you[\s\S]*escalate/i);
              expect(reports.save).not.toHaveBeenCalled();
              // Above all: no takedown was written for a photograph nobody in
              // the community could look at.
              expect(applyContentAction).not.toHaveBeenCalled();
            },
          );

          // The refusal must never be a dead end. Escalation is what carries
          // the community's local knowledge to the people who can see the
          // image, and it is the reason a photo report cannot get stuck in a
          // community queue with nothing its moderators may do.
          it('still lets a community owner/mod ESCALATE the same non-emergency photo report', async () => {
            reports.findOne.mockResolvedValue(
              photoReport({
                reasonCode: 'harassment',
                severity: ReportSeverity.High,
              }),
            );
            resolvedPhoto();
            communityMembership.isOwnerOrMod.mockResolvedValue(true);

            const res = await service.actOnReport(
              'report-1',
              'community-mod-1',
              UserRole.Member,
              {
                action: 'escalate',
                reasonCode: 'harassment',
                note: 'The uploader was warned about this at the last event.',
              },
            );

            expect(res.status).toBe(ReportStatus.Escalated);
            // Escalating settles nothing and grants no visibility.
            expect(res).not.toHaveProperty('resolution');
            expect(res.reporter).toEqual({ anonymous: true });
          });

          // The rule is about who can SEE the photo, so it narrows the
          // community carve-out and touches platform staff nowhere: they have
          // `GET /mod/report-photo-evidence/:reportId` and decide as before.
          it.each(['dismiss', 'remove_content', 'escalate'] as const)(
            'leaves platform staff free to apply %s to the same photo report',
            async (action) => {
              reports.findOne.mockResolvedValue(
                photoReport({
                  reasonCode: 'harassment',
                  severity: ReportSeverity.High,
                }),
              );
              resolvedPhoto();

              const res = await service.actOnReport(
                'report-1',
                'staff-1',
                UserRole.Moderator,
                {
                  action,
                  reasonCode: 'harassment',
                  note: 'Reviewed the image.',
                },
              );

              expect(res.status).toBe(
                action === 'escalate'
                  ? ReportStatus.Escalated
                  : ReportStatus.Resolved,
              );
              // Staff authorize on their role, so the community roster is
              // never consulted for them.
              expect(communityMembership.isOwnerOrMod).not.toHaveBeenCalled();
            },
          );

          // The two refusals coexist and refuse for different reasons, so an
          // emergency photo report keeps answering with the emergency
          // sentence. Nobody reading the code should come away thinking one
          // rule replaced the other.
          it('keeps the emergency wording on an emergency photo report', async () => {
            reports.findOne.mockResolvedValue(
              photoReport({
                reasonCode: 'outing',
                severity: ReportSeverity.Emergency,
              }),
            );
            resolvedPhoto();
            communityMembership.isOwnerOrMod.mockResolvedValue(true);

            await expect(
              service.actOnReport(
                'report-1',
                'community-mod-1',
                UserRole.Member,
                {
                  action: 'dismiss',
                  reasonCode: 'outing',
                  note: 'Handled internally.',
                },
              ),
            ).rejects.toThrow(/trained platform staff/i);
          });
        });
      });

      // `escalated` means "send this up" — letting the community it came from
      // close it undoes a platform moderator's decision.
      it('forbids a community owner/mod from dismissing a report that is no longer open', async () => {
        reports.findOne.mockResolvedValue(
          baseReport({
            subjectType: ReportSubjectType.Post,
            subjectId: 'post-1',
            status: ReportStatus.Escalated,
          }),
        );
        communityMembership.communityIdForPost.mockResolvedValue('community-1');
        communityMembership.isOwnerOrMod.mockResolvedValue(true);

        await expect(
          service.actOnReport('report-1', 'community-mod-1', UserRole.Member, {
            action: 'dismiss',
            reasonCode: 'spam',
            note: 'Not a violation.',
          }),
        ).rejects.toBeInstanceOf(ForbiddenException);
        expect(reports.save).not.toHaveBeenCalled();
      });

      // The carve-out is three actions wide since TS-07/TS-08 (dismiss,
      // remove_content, escalate). Everything else is an account-level or
      // platform-wide consequence and stays staff-only.
      it.each(['warn', 'restrict', 'suspend', 'ban', 'hide_content'] as const)(
        'forbids a community owner/mod from applying %s, even within their own community',
        async (action) => {
          reports.findOne.mockResolvedValue(
            baseReport({
              subjectType: ReportSubjectType.Post,
              subjectId: 'post-1',
            }),
          );
          communityMembership.communityIdForPost.mockResolvedValue(
            'community-1',
          );
          communityMembership.isOwnerOrMod.mockResolvedValue(true);

          await expect(
            service.actOnReport(
              'report-1',
              'community-mod-1',
              UserRole.Member,
              {
                action,
                reasonCode: 'hate_speech',
                note: 'Acting on the post.',
              },
            ),
          ).rejects.toBeInstanceOf(ForbiddenException);
          expect(reports.save).not.toHaveBeenCalled();
        },
      );

      // TS-07. `report-severity.ts` maps outing/doxxing to Emergency, and the
      // dismissal a community mod could file was platform-wide and terminal.
      describe('an emergency report is not the community’s to settle (TS-07)', () => {
        const emergencyPostReport = () =>
          baseReport({
            subjectType: ReportSubjectType.Post,
            subjectId: 'post-1',
            reasonCode: 'outing',
            severity: ReportSeverity.Emergency,
          });

        it.each(['dismiss', 'remove_content'] as const)(
          'forbids a community owner/mod from applying %s to an emergency report, and says where it is going',
          async (action) => {
            reports.findOne.mockResolvedValue(emergencyPostReport());
            communityMembership.communityIdForPost.mockResolvedValue(
              'community-1',
            );
            communityMembership.isOwnerOrMod.mockResolvedValue(true);

            await expect(
              service.actOnReport(
                'report-1',
                'community-mod-1',
                UserRole.Member,
                { action, reasonCode: 'outing', note: 'Handled internally.' },
              ),
            ).rejects.toThrow(/trained platform staff/i);
            expect(reports.save).not.toHaveBeenCalled();
            expect(applyContentAction).not.toHaveBeenCalled();
          },
        );

        it('still lets a community owner/mod ESCALATE an emergency report, so the refusal is not a dead end', async () => {
          reports.findOne.mockResolvedValue(emergencyPostReport());
          communityMembership.communityIdForPost.mockResolvedValue(
            'community-1',
          );
          communityMembership.isOwnerOrMod.mockResolvedValue(true);

          const res = await service.actOnReport(
            'report-1',
            'community-mod-1',
            UserRole.Member,
            {
              action: 'escalate',
              reasonCode: 'outing',
              note: 'This needs staff.',
            },
          );

          expect(res.status).toBe(ReportStatus.Escalated);
          // Escalating settles nothing, so the report keeps no resolution
          // block and nobody is sanctioned.
          expect(res).not.toHaveProperty('resolution');
          expect(userUpdates()).toHaveLength(0);
          // Still redacted: escalating grants no report visibility either.
          expect(res.reporter).toEqual({ anonymous: true });
        });

        it('lets a community owner/mod escalate a report about their OWN post — sending it up is never self-dealing', async () => {
          reports.findOne.mockResolvedValue(emergencyPostReport());
          communityMembership.communityIdForPost.mockResolvedValue(
            'community-1',
          );
          communityMembership.isOwnerOrMod.mockResolvedValue(true);
          communityMembership.authorIdForPost.mockResolvedValue(
            'community-mod-1',
          );

          const res = await service.actOnReport(
            'report-1',
            'community-mod-1',
            UserRole.Member,
            {
              action: 'escalate',
              reasonCode: 'outing',
              note: 'This is about me. Staff should decide.',
            },
          );

          expect(res.status).toBe(ReportStatus.Escalated);
        });
      });

      // TS-08. The console used to delete the post through the community
      // endpoint and then close the report as `dismiss` with an empty note, so
      // the audit trail read "Dismissed" for the most common community action
      // and no `content_moderation` row was ever written.
      describe('a community removal is recorded as a removal (TS-08)', () => {
        it('lets a community owner/mod remove the reported post, writing the takedown and the mod’s own reason', async () => {
          reports.findOne.mockResolvedValue(
            baseReport({
              subjectType: ReportSubjectType.Post,
              subjectId: 'post-1',
            }),
          );
          communityMembership.communityIdForPost.mockResolvedValue(
            'community-1',
          );
          communityMembership.isOwnerOrMod.mockResolvedValue(true);

          const res = await service.actOnReport(
            'report-1',
            'community-mod-1',
            UserRole.Member,
            {
              action: 'remove_content',
              reasonCode: 'hate_speech',
              note: 'This breaks rule 2.',
            },
          );

          expect(res.status).toBe(ReportStatus.Resolved);
          // The takedown goes through the same transaction as the report
          // close, exactly as the platform path already does.
          expect(applyContentAction).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({
              subjectType: ReportSubjectType.Post,
              subjectId: 'post-1',
              action: 'remove_content',
              actorId: 'community-mod-1',
              reportId: 'report-1',
              reasonCode: 'hate_speech',
              note: 'This breaks rule 2.',
            }),
          );
          const saveCalls = reports.save.mock.calls as [Report][];
          const savedReport = saveCalls[0]?.[0];
          expect(savedReport?.resolutionAction).toBe('remove_content');
          expect(savedReport?.resolutionNote).toBe('This breaks rule 2.');
        });

        it('lets a community owner/mod remove a reported REPLY the same way', async () => {
          reports.findOne.mockResolvedValue(
            baseReport({
              subjectType: ReportSubjectType.Reply,
              subjectId: 'reply-1',
            }),
          );
          communityMembership.communityIdForReply.mockResolvedValue(
            'community-1',
          );
          communityMembership.isOwnerOrMod.mockResolvedValue(true);

          const res = await service.actOnReport(
            'report-1',
            'community-mod-1',
            UserRole.Member,
            {
              action: 'remove_content',
              reasonCode: 'spam',
              note: 'Spam reply.',
            },
          );

          expect(res.status).toBe(ReportStatus.Resolved);
          expect(applyContentAction).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({
              subjectType: ReportSubjectType.Reply,
              subjectId: 'reply-1',
              action: 'remove_content',
            }),
          );
        });

        it('forbids a community owner/mod from removing their OWN post through the report', async () => {
          reports.findOne.mockResolvedValue(
            baseReport({
              subjectType: ReportSubjectType.Post,
              subjectId: 'post-1',
            }),
          );
          communityMembership.communityIdForPost.mockResolvedValue(
            'community-1',
          );
          communityMembership.isOwnerOrMod.mockResolvedValue(true);
          communityMembership.authorIdForPost.mockResolvedValue(
            'community-mod-1',
          );

          await expect(
            service.actOnReport(
              'report-1',
              'community-mod-1',
              UserRole.Member,
              {
                action: 'remove_content',
                reasonCode: 'spam',
                note: 'Nothing to see here.',
              },
            ),
          ).rejects.toBeInstanceOf(ForbiddenException);
          expect(applyContentAction).not.toHaveBeenCalled();
        });
      });
    });
  });

  describe('bulkActOnReports', () => {
    it('returns an empty updated list when no ids match', async () => {
      reports.find.mockResolvedValue([]);
      const res = await service.bulkActOnReports('actor-1', {
        ids: ['nope'],
        action: 'dismiss',
        reasonCode: 'spam',
      });
      // Continue-on-error (P0-16): the response reports both halves of the
      // batch, so an empty run is `{ updated: [], failed: [] }`.
      expect(res).toEqual({ updated: [], failed: [] });
      expect(auditLogs.save).not.toHaveBeenCalled();
    });

    it('updates every matched report and logs one audit row each', async () => {
      reports.find.mockResolvedValue([
        baseReport({ id: 'report-1' }),
        baseReport({ id: 'report-2' }),
      ]);

      const res = await service.bulkActOnReports('actor-1', {
        ids: ['report-1', 'report-2'],
        action: 'dismiss',
        reasonCode: 'spam',
        note: 'Bulk dismiss — spam wave.',
      });

      expect(res.updated).toEqual(['report-1', 'report-2']);
      expect(res.failed).toEqual([]);
      // One transaction (and so one save) PER report, rather than a single
      // batched `save([...])`: each report is applied on its own so one
      // failure can no longer roll the whole selection back.
      expect(reports.save).toHaveBeenCalledTimes(2);
      expect(reports.save).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          id: 'report-1',
          status: ReportStatus.Resolved,
        }),
      );
      expect(reports.save).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          id: 'report-2',
          status: ReportStatus.Resolved,
        }),
      );
      expect(auditLogs.save).toHaveBeenCalledTimes(2);
    });

    it('escalates every matched report when the bulk action is escalate', async () => {
      reports.find.mockResolvedValue([baseReport({ id: 'report-1' })]);

      const res = await service.bulkActOnReports('actor-1', {
        ids: ['report-1'],
        action: 'escalate',
        reasonCode: 'hate_speech',
      });

      expect(res.updated).toEqual(['report-1']);
      expect(reports.save).toHaveBeenCalledWith(
        expect.objectContaining({ status: ReportStatus.Escalated }),
      );
    });

    // Same state machine as the single-report path: a resolved report swept
    // into a bulk selection must not be silently re-enforced against.
    it('lands an already-resolved report in failed instead of re-actioning it', async () => {
      reports.find.mockResolvedValue([
        baseReport({ id: 'report-1' }),
        baseReport({ id: 'report-2', status: ReportStatus.Resolved }),
      ]);

      const res = await service.bulkActOnReports('actor-1', {
        ids: ['report-1', 'report-2'],
        action: 'dismiss',
        reasonCode: 'spam',
      });

      expect(res.updated).toEqual(['report-1']);
      expect(res.failed).toEqual([
        { id: 'report-2', reason: matchStringContaining('already') },
      ]);
      expect(reports.save).toHaveBeenCalledTimes(1);
      expect(auditLogs.save).toHaveBeenCalledTimes(1);
    });

    it('notifies each sanctioned member — one row per report', async () => {
      reports.find.mockResolvedValue([
        baseReport({
          id: 'report-1',
          subjectType: ReportSubjectType.Member,
          subjectId: 'reported-member',
        }),
        baseReport({
          id: 'report-2',
          subjectType: ReportSubjectType.Member,
          subjectId: 'reported-member',
        }),
      ]);
      profiles.findOne.mockResolvedValue({
        userId: 'user-1',
        slug: 'reported-member',
      });
      users.findOne.mockResolvedValue({
        id: 'user-1',
        role: UserRole.Member,
        status: UserStatus.Active,
      });

      await service.bulkActOnReports('actor-1', {
        ids: ['report-1', 'report-2'],
        action: 'suspend',
        reasonCode: 'harassment',
        note: 'Bulk suspend.',
        duration: '7d',
      });

      const memberCalls = notificationsCreate.mock.calls.filter(
        (args) => args[1] === NotificationType.ModerationOutcome,
      );
      expect(memberCalls).toHaveLength(2);
      expect(memberCalls[0]).toEqual([
        'user-1',
        NotificationType.ModerationOutcome,
        expect.objectContaining({
          source: 'moderation',
          action: 'suspend',
          expiresAt: matchAnyString(),
        }),
      ]);
    });

    // Closing the loop on a report. Batch-actioning a queue is how most
    // reports are actually closed, and this path used to notify the sanctioned
    // member and nobody else, so most reporters heard nothing ever.
    it('tells every reporter their report reached an outcome', async () => {
      reports.find.mockResolvedValue([
        baseReport({ id: 'report-1', reporterId: 'reporter-1' }),
        baseReport({ id: 'report-2', reporterId: 'reporter-2' }),
      ]);

      await service.bulkActOnReports('actor-1', {
        ids: ['report-1', 'report-2'],
        action: 'dismiss',
        reasonCode: 'spam',
        note: 'Internal reasoning the reporter must never see.',
      });

      const reporterCalls = notificationsCreate.mock.calls.filter(
        (args) => args[1] === NotificationType.ReportResolved,
      );
      expect(reporterCalls).toHaveLength(2);
      expect(reporterCalls[0]).toEqual([
        'reporter-1',
        NotificationType.ReportResolved,
        {
          source: 'report',
          reportId: 'report-1',
          reference: matchAnyString(),
          subjectType: ReportSubjectType.Post,
          outcome: ReportStatus.Resolved,
        },
      ]);
    });

    // The boundary that matters more than the notification itself.
    it('never discloses the moderator, the action, the duration or the note to the reporter', async () => {
      // A member report with a resolvable account, so the suspend actually
      // lands and the reporter notification this test is about gets written.
      reports.find.mockResolvedValue([
        baseReport({
          id: 'report-1',
          subjectType: ReportSubjectType.Member,
          subjectId: 'reported-member',
        }),
      ]);
      profiles.findOne.mockResolvedValue({
        userId: 'user-1',
        slug: 'reported-member',
      });
      users.findOne.mockResolvedValue({
        id: 'user-1',
        role: UserRole.Member,
        status: UserStatus.Active,
      });

      await service.bulkActOnReports('actor-1', {
        ids: ['report-1'],
        action: 'suspend',
        reasonCode: 'harassment',
        note: 'Third strike, prior warnings on file.',
        duration: '7d',
      });

      const reporterCall = notificationsCreate.mock.calls.find(
        (args) => args[1] === NotificationType.ReportResolved,
      );
      expect(reporterCall).toBeDefined();
      const payload = JSON.stringify(reporterCall?.[2] ?? {});
      expect(payload).not.toContain('actor-1');
      expect(payload).not.toContain('suspend');
      expect(payload).not.toContain('7d');
      expect(payload).not.toContain('Third strike');
      // And no third argument at all, so the block/mute filter and the
      // preference gate are both bypassed: this is the platform's word.
      expect(reporterCall?.[3]).toBeUndefined();
    });

    it('does not notify a reporter who is the acting moderator', async () => {
      reports.find.mockResolvedValue([
        baseReport({ id: 'report-1', reporterId: 'actor-1' }),
      ]);

      await service.bulkActOnReports('actor-1', {
        ids: ['report-1'],
        action: 'dismiss',
        reasonCode: 'spam',
      });

      expect(
        notificationsCreate.mock.calls.filter(
          (args) => args[1] === NotificationType.ReportResolved,
        ),
      ).toHaveLength(0);
    });

    it('does not notify an anonymous filing with no reporter to reach', async () => {
      reports.find.mockResolvedValue([
        baseReport({ id: 'report-1', reporterId: null }),
      ]);

      await service.bulkActOnReports('actor-1', {
        ids: ['report-1'],
        action: 'dismiss',
        reasonCode: 'spam',
      });

      expect(
        notificationsCreate.mock.calls.filter(
          (args) => args[1] === NotificationType.ReportResolved,
        ),
      ).toHaveLength(0);
    });

    // The riskiest claim in the whole ban-ratifications wiring: bulk-banning
    // one member across many reports must announce ONCE, on the report that
    // opens the hold, never once per report. `banRatifications` in the outer
    // `beforeEach` always answers `findOne` with `null`, which would make
    // every report in a bulk selection look like it opens a fresh hold — that
    // is not what real Postgres would do, since each report's transaction
    // commits before the next one starts and the second `findOne` would see
    // the first report's row. This stateful stub mirrors that: `save` records
    // the hold it created against `targetUserId`, and `findOne` answers with
    // whatever is on file for that target, so the mock actually enforces the
    // real sequencing rather than asserting it by fiat.
    describe('ban-ratification announce (TS-12 / admin-queue-notifications)', () => {
      const statefulBanRatifications = () => {
        const holdsByTarget = new Map<
          string,
          { id: string; expiresAt: Date }
        >();
        let nextHoldId = 1;
        banRatifications.findOne.mockImplementation(
          ({ where }: { where: { targetUserId: string } }) =>
            Promise.resolve(holdsByTarget.get(where.targetUserId) ?? null),
        );
        banRatifications.save.mockImplementation(
          (row: { targetUserId: string }) => {
            const hold = {
              id: `ratification-${nextHoldId++}`,
              expiresAt: new Date(Date.now() + 72 * 60 * 60 * 1000),
              ...row,
            };
            holdsByTarget.set(row.targetUserId, hold);
            return Promise.resolve(hold);
          },
        );
        return holdsByTarget;
      };

      const memberBanReport = (id: string, subjectId: string) =>
        baseReport({
          id,
          subjectType: ReportSubjectType.Member,
          subjectId,
        });

      it('announces once per hold when several reports name the SAME member, not once per report', async () => {
        statefulBanRatifications();
        reports.find.mockResolvedValue([
          memberBanReport('report-1', 'reported-member'),
          memberBanReport('report-2', 'reported-member'),
          memberBanReport('report-3', 'reported-member'),
        ]);
        profiles.findOne.mockResolvedValue({
          userId: 'user-1',
          slug: 'reported-member',
        });
        users.findOne.mockResolvedValue({
          id: 'user-1',
          role: UserRole.Member,
          status: UserStatus.Active,
        });

        const res = await service.bulkActOnReports('actor-1', {
          ids: ['report-1', 'report-2', 'report-3'],
          action: 'ban',
          reasonCode: 'harassment',
          note: 'Out.',
        });

        expect(res.updated).toEqual(['report-1', 'report-2', 'report-3']);
        // Three reports opened/joined a hold; only the FIRST opened it.
        expect(banRatifications.save).toHaveBeenCalledTimes(1);
        expect(adminQueueNotifications.announce).toHaveBeenCalledTimes(1);
        expect(adminQueueNotifications.announce).toHaveBeenCalledWith(
          AdminQueueKey.BanRatifications,
          'ratification-1',
          ['actor-1'],
        );
      });

      it('announces once per hold, per distinct member, when reports name TWO different members', async () => {
        statefulBanRatifications();
        reports.find.mockResolvedValue([
          memberBanReport('report-1', 'member-one'),
          memberBanReport('report-2', 'member-two'),
          memberBanReport('report-3', 'member-one'),
        ]);
        // `resolveReportedProfile` queries with `where` as an ARRAY of
        // alternatives (`[{ slug }, { userId }]` for a uuid-shaped subject id,
        // `[{ slug }]` otherwise) — these fixture ids are plain strings, so
        // it is always the single-element `[{ slug }]` form.
        profiles.findOne.mockImplementation(
          (opts: { where: Array<{ slug?: string }> }) => {
            const slug = opts.where[0]?.slug;
            if (slug === 'member-one') {
              return Promise.resolve({ userId: 'user-1', slug: 'member-one' });
            }
            if (slug === 'member-two') {
              return Promise.resolve({ userId: 'user-2', slug: 'member-two' });
            }
            return Promise.resolve(null);
          },
        );
        users.findOne.mockImplementation((opts: { where: { id: string } }) =>
          Promise.resolve({
            id: opts.where.id,
            role: UserRole.Member,
            status: UserStatus.Active,
          }),
        );

        const res = await service.bulkActOnReports('actor-1', {
          ids: ['report-1', 'report-2', 'report-3'],
          action: 'ban',
          reasonCode: 'harassment',
          note: 'Out.',
        });

        expect(res.updated).toEqual(['report-1', 'report-2', 'report-3']);
        // Two distinct members: two holds opened (report-1 and report-2),
        // report-3 joins report-1's already-open hold.
        expect(banRatifications.save).toHaveBeenCalledTimes(2);
        expect(adminQueueNotifications.announce).toHaveBeenCalledTimes(2);
        expect(adminQueueNotifications.announce).toHaveBeenNthCalledWith(
          1,
          AdminQueueKey.BanRatifications,
          'ratification-1',
          ['actor-1'],
        );
        expect(adminQueueNotifications.announce).toHaveBeenNthCalledWith(
          2,
          AdminQueueKey.BanRatifications,
          'ratification-2',
          ['actor-1'],
        );
      });
    });
  });

  /**
   * COM-5: assignment is a CLAIM, not a free-for-all. It used to write
   * `assignedModeratorId = assign ? actorId : null` unconditionally, so any
   * moderator could take a report off a colleague mid-investigation or release
   * anyone's. The write is now a conditional `UPDATE ... WHERE
   * assigned_moderator_id IS NOT DISTINCT FROM <expected>`.
   */
  describe('setAssignment', () => {
    // `.createQueryBuilder().update().set().where().andWhere().execute()`.
    function updateQbStub(affected = 1) {
      const qb: Record<string, jest.Mock> = {};
      for (const method of ['update', 'set', 'where', 'andWhere']) {
        qb[method] = jest.fn().mockReturnValue(qb);
      }
      qb.execute = jest.fn().mockResolvedValue({ affected });
      return qb;
    }

    it('claims an unassigned report', async () => {
      reports.findOne.mockResolvedValue(baseReport());
      const qb = updateQbStub();
      reports.createQueryBuilder.mockReturnValue(qb);

      await service.setAssignment(
        'report-1',
        'moderator-1',
        UserRole.Moderator,
        true,
      );

      expect(qb.set).toHaveBeenCalledWith(
        expect.objectContaining({ assignedModeratorId: 'moderator-1' }),
      );
      // NULL is the expected value on an unclaimed report, and `NULL = NULL` is
      // NULL rather than true — hence `IS NOT DISTINCT FROM`.
      expect(qb.andWhere).toHaveBeenCalledWith(
        'assigned_moderator_id IS NOT DISTINCT FROM :expected',
        { expected: null },
      );
    });

    it('is idempotent when re-claiming a report you already hold', async () => {
      reports.findOne.mockResolvedValue(
        baseReport({ assignedModeratorId: 'moderator-1' }),
      );

      await expect(
        service.setAssignment(
          'report-1',
          'moderator-1',
          UserRole.Moderator,
          true,
        ),
      ).resolves.toBeDefined();
      expect(reports.createQueryBuilder).not.toHaveBeenCalled();
    });

    it('409s a moderator taking a report already assigned to someone else', async () => {
      reports.findOne.mockResolvedValue(
        baseReport({ assignedModeratorId: 'other-moderator' }),
      );

      await expect(
        service.setAssignment(
          'report-1',
          'moderator-1',
          UserRole.Moderator,
          true,
        ),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(reports.createQueryBuilder).not.toHaveBeenCalled();
    });

    it('lets an Admin take over another moderator’s report', async () => {
      reports.findOne.mockResolvedValue(
        baseReport({ assignedModeratorId: 'other-moderator' }),
      );
      const qb = updateQbStub();
      reports.createQueryBuilder.mockReturnValue(qb);

      await expect(
        service.setAssignment('report-1', 'admin-1', UserRole.Admin, true),
      ).resolves.toBeDefined();
      expect(qb.andWhere).toHaveBeenCalledWith(
        'assigned_moderator_id IS NOT DISTINCT FROM :expected',
        { expected: 'other-moderator' },
      );
    });

    it('403s a moderator releasing someone else’s report', async () => {
      reports.findOne.mockResolvedValue(
        baseReport({ assignedModeratorId: 'other-moderator' }),
      );

      await expect(
        service.setAssignment(
          'report-1',
          'moderator-1',
          UserRole.Moderator,
          false,
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(reports.createQueryBuilder).not.toHaveBeenCalled();
    });

    it('409s when the assignment changed under the claim', async () => {
      reports.findOne.mockResolvedValue(baseReport());
      reports.createQueryBuilder.mockReturnValue(updateQbStub(0));

      await expect(
        service.setAssignment(
          'report-1',
          'moderator-1',
          UserRole.Moderator,
          true,
        ),
      ).rejects.toBeInstanceOf(ConflictException);
    });
  });

  describe('auditTrail', () => {
    it('reads the trail for one report, oldest first, renaming createdAt to at and resolving actorName', async () => {
      auditLogs.find.mockResolvedValue([
        {
          id: 'log-1',
          reportId: 'report-1',
          actorId: 'actor-1',
          action: 'remove_content',
          reasonCode: 'hate_speech',
          note: 'Removed.',
          duration: null,
          createdAt: new Date('2026-01-03T00:00:00.000Z'),
        },
      ]);
      // `auditTrail` now resolves actor names in one batched `namesForUserIds`
      // (`profiles.find` by `In([...])`), not a per-row `profiles.findOne`.
      profiles.find.mockResolvedValueOnce([
        { userId: 'actor-1', firstName: 'Mod', lastName: 'Erator' },
      ]);

      const rows = await service.auditTrail('report-1');

      expect(auditLogs.find).toHaveBeenCalledWith({
        where: { reportId: 'report-1' },
        order: { createdAt: 'ASC' },
        take: 20,
      });
      expect(rows).toEqual([
        {
          id: 'log-1',
          reportId: 'report-1',
          actorId: 'actor-1',
          actorName: 'Mod Erator',
          action: 'remove_content',
          reasonCode: 'hate_speech',
          note: 'Removed.',
          at: '2026-01-03T00:00:00.000Z',
        },
      ]);
    });
  });

  describe('listAppeals', () => {
    // TS-11 replaced the one unpaginated `find` with two keyset-paged tabs, so
    // the assertion moved from "what did it ask the repository for" to "which
    // tab did the query builder describe". `appeals.createQueryBuilder` is the
    // shared mock builder, the same one the reports-queue tests read.
    it('pages the awaiting tab, soonest-due first', async () => {
      await service.listAppeals({});
      expect(appealsQb.andWhere).toHaveBeenCalledWith('a.status = :awaiting', {
        awaiting: AppealStatus.Awaiting,
      });
    });

    it('pages the decided tab as everything already decided', async () => {
      await service.listAppeals({ tab: 'decided' });
      expect(appealsQb.andWhere).toHaveBeenCalledWith('a.status != :awaiting', {
        awaiting: AppealStatus.Awaiting,
      });
    });

    it('narrows to appeals whose decision window has closed', async () => {
      await service.listAppeals({ tab: 'awaiting', filter: 'overdue' });
      expect(appealsQb.andWhere).toHaveBeenCalledWith('a.slaDueAt < :now', {
        now: expect.any(Date) as Date,
      });
    });

    // The overdue filter is meaningless on the decided tab and must not narrow
    // it: a decided appeal has no window left to be outside of.
    // SEC-31: a staff member's own appeals stay out of their queue.
    it("leaves the viewer's own appeals out of their queue", async () => {
      await service.listAppeals({}, 'staff-1');
      expect(appealsQb.andWhere).toHaveBeenCalledWith(
        '(a.appellantId IS NULL OR a.appellantId <> :viewerUserId)',
        { viewerUserId: 'staff-1' },
      );
    });

    it('ignores the overdue filter on the decided tab', async () => {
      await service.listAppeals({ tab: 'decided', filter: 'overdue' });
      expect(appealsQb.andWhere).not.toHaveBeenCalledWith(
        'a.slaDueAt < :now',
        expect.anything(),
      );
    });
  });

  describe('submitAppeal (TS-11)', () => {
    // A real UUID, because the community-ban lookup guards its `community_bans`
    // read with a UUID shape test (a slug or content id in `target_user_id`
    // would be an "invalid input syntax for type uuid" from Postgres, not a
    // match) and returns null for anything else.
    const APPELLANT_ID = '11111111-2222-4333-8444-555555555555';
    const auditRow = (createdAt: Date) => ({
      id: 'log-1',
      reportId: null,
      actorId: 'mod-1',
      action: 'community_ban_applied',
      targetUserId: APPELLANT_ID,
      createdAt,
    });

    beforeEach(() => {
      profiles.findOne.mockResolvedValue(null);
      reports.find.mockResolvedValue([]);
      appeals.findOne.mockResolvedValue(null);
    });

    // Step 5, and the highest-value half of TS-11: a community ban writes a
    // report-less `mod_audit_logs` row with the barred member in
    // `target_user_id`, and used to be unappealable because the resolver only
    // ever looked through `member`-subject reports.
    it('resolves a report-less community ban as the appealed decision', async () => {
      auditLogs.findOne.mockResolvedValue(auditRow(new Date()));
      dataSourceQuery.mockResolvedValue([{ slug: 'lisbon-queers' }]);

      await service.submitAppeal(APPELLANT_ID, {
        reason: 'I was barred for a post that was not mine.',
      });

      expect(appeals.create).toHaveBeenCalledWith(
        expect.objectContaining({
          actionId: 'log-1',
          reportId: null,
          // Hardcoded `null` before TS-11, so every appeal reached the queue
          // with no idea which room it came out of.
          community: 'lisbon-queers',
          slaDueAt: expect.any(Date) as Date,
          decidedAt: null,
        }),
      );
    });

    it('refuses a filing more than 14 days after the decision', async () => {
      const longAgo = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000);
      auditLogs.findOne.mockResolvedValue(auditRow(longAgo));
      dataSourceQuery.mockResolvedValue([]);

      await expect(
        service.submitAppeal(APPELLANT_ID, {
          reason: 'This was a mistake and I would like it looked at again.',
        }),
      ).rejects.toThrow(/14 days/);
      expect(appeals.create).not.toHaveBeenCalled();
    });

    // No resolvable action means the software cannot say when the decision was
    // taken, so it has no honest basis for calling the member late.
    it('applies no deadline to a cold appeal', async () => {
      auditLogs.findOne.mockResolvedValue(null);

      await service.submitAppeal(APPELLANT_ID, {
        reason: 'Nobody told me what I did and I want it reviewed.',
      });

      expect(appeals.create).toHaveBeenCalledWith(
        expect.objectContaining({ actionId: null, community: null }),
      );
    });

    it('tells the appeals queue that a new appeal landed', async () => {
      auditLogs.findOne.mockResolvedValue(null);

      await service.submitAppeal(APPELLANT_ID, {
        reason: 'Nobody told me what I did and I want it reviewed.',
      });

      expect(adminQueueNotifications.announce).toHaveBeenCalledWith(
        AdminQueueKey.Appeals,
        'appeal-1',
      );
    });

    it('tells nobody when the filing is refused', async () => {
      const longAgo = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000);
      auditLogs.findOne.mockResolvedValue(auditRow(longAgo));
      dataSourceQuery.mockResolvedValue([]);

      await expect(
        service.submitAppeal(APPELLANT_ID, {
          reason: 'This was a mistake and I would like it looked at again.',
        }),
      ).rejects.toThrow(/14 days/);
      expect(adminQueueNotifications.announce).not.toHaveBeenCalled();
    });

    // PRD-459: each decision can be appealed once, and the appeal's outcome is
    // final. A second appeal on a decided action is a typed 409; a cold appeal
    // has no action to count against and keeps the awaiting-only rule.
    describe('each decision can be appealed once (PRD-459)', () => {
      const REASON = 'I would like this decision looked at again.';
      const decidedAppeal = (status: AppealStatus) => ({
        id: 'appeal-0',
        appellantId: APPELLANT_ID,
        actionId: 'log-1',
        status,
      });
      // Answers the awaiting lookup with `awaiting` and every other lookup
      // (the decided one) with `decided`.
      const appealsOnFile = (input: {
        awaiting?: unknown;
        decided?: unknown;
      }) =>
        appeals.findOne.mockImplementation(
          ({ where }: { where: { status?: unknown } }) =>
            Promise.resolve(
              where.status === AppealStatus.Awaiting
                ? (input.awaiting ?? null)
                : (input.decided ?? null),
            ),
        );
      const refusalOf = async (
        attempt: Promise<unknown>,
      ): Promise<{ error: unknown; body: Record<string, unknown> }> => {
        try {
          await attempt;
        } catch (error) {
          return {
            error,
            body: (error as HttpException).getResponse() as Record<
              string,
              unknown
            >,
          };
        }
        throw new Error('expected the appeal to be refused');
      };

      beforeEach(() => {
        auditLogs.findOne.mockResolvedValue(auditRow(new Date()));
        dataSourceQuery.mockResolvedValue([]);
      });

      it.each([AppealStatus.Upheld, AppealStatus.Overturned])(
        'refuses a second appeal once the first was %s',
        async (status) => {
          appealsOnFile({ decided: decidedAppeal(status) });

          const { error, body } = await refusalOf(
            service.submitAppeal(APPELLANT_ID, {
              actionId: 'log-1',
              reason: REASON,
            }),
          );

          expect(error).toBeInstanceOf(ConflictException);
          expect(body).toMatchObject({
            statusCode: 409,
            code: 'APPEAL_ALREADY_DECIDED',
            message:
              'This decision has already been appealed. The appeal decision is final.',
          });
          expect(appeals.findOne).toHaveBeenCalledWith({
            where: {
              appellantId: APPELLANT_ID,
              actionId: 'log-1',
              status: In([AppealStatus.Upheld, AppealStatus.Overturned]),
            },
          });
          expect(appeals.create).not.toHaveBeenCalled();
          expect(adminQueueNotifications.announce).not.toHaveBeenCalled();
        },
      );

      it('counts the latest decision the same way when no action is named', async () => {
        appealsOnFile({ decided: decidedAppeal(AppealStatus.Upheld) });

        const { body } = await refusalOf(
          service.submitAppeal(APPELLANT_ID, { reason: REASON }),
        );

        expect(body).toMatchObject({ code: 'APPEAL_ALREADY_DECIDED' });
        expect(appeals.create).not.toHaveBeenCalled();
      });

      it('keeps the awaiting refusal while the first appeal is open', async () => {
        appealsOnFile({ awaiting: decidedAppeal(AppealStatus.Awaiting) });

        const { error, body } = await refusalOf(
          service.submitAppeal(APPELLANT_ID, {
            actionId: 'log-1',
            reason: REASON,
          }),
        );

        expect(error).toBeInstanceOf(ConflictException);
        expect(body.code).toBeUndefined();
        expect(String(body.message)).toMatch(/awaiting review/);
        expect(appeals.create).not.toHaveBeenCalled();
      });

      it('files a first appeal on the action', async () => {
        appealsOnFile({});

        await service.submitAppeal(APPELLANT_ID, {
          actionId: 'log-1',
          reason: REASON,
        });

        expect(appeals.create).toHaveBeenCalledWith(
          expect.objectContaining({ actionId: 'log-1' }),
        );
      });

      it('leaves a cold appeal to the awaiting-only rule', async () => {
        auditLogs.findOne.mockResolvedValue(null);
        appealsOnFile({ decided: decidedAppeal(AppealStatus.Upheld) });

        await service.submitAppeal(APPELLANT_ID, { reason: REASON });

        expect(appeals.findOne).toHaveBeenCalledTimes(1);
        expect(appeals.create).toHaveBeenCalledWith(
          expect.objectContaining({ actionId: null }),
        );
      });
    });

    // Since ENG-480 the bookkeeping rows an appeal decision writes name the
    // member in `targetUserId`, so a deep link to one proves ownership. It is
    // still no decision the member can contest.
    it.each(['appeal_upheld', 'suspension_lifted', 'content_restored'])(
      'refuses a deep link to a %s bookkeeping row',
      async (action) => {
        auditLogs.findOne.mockResolvedValue({
          ...auditRow(new Date()),
          action,
        });

        await expect(
          service.submitAppeal(APPELLANT_ID, {
            actionId: 'log-1',
            reason: 'I would like this decision looked at again.',
          }),
        ).rejects.toBeInstanceOf(ForbiddenException);
        expect(appeals.create).not.toHaveBeenCalled();
      },
    );

    // A suspended member reaches the form only through the bare route on the
    // suspended and banned pages, with no `actionId`. A moderator who
    // suspends someone and then removes their posts leaves a newer
    // `remove_content` row naming them, and the bare appeal must still land
    // on the suspension.
    describe('a bare appeal from a suspended member targets the lockout', () => {
      const REASON = 'I would like my suspension looked at again.';
      const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
      const suspendRow = {
        ...auditRow(hourAgo),
        id: 'log-suspend',
        action: 'suspend',
      };
      const removalRow = {
        ...auditRow(new Date()),
        id: 'log-removal',
        action: 'remove_content',
      };
      // Answers the way the table would: the newest row naming the member
      // whose action is in the `In(...)` list the query passed.
      const auditTable = (rows: Array<typeof suspendRow>) =>
        auditLogs.findOne.mockImplementation(
          ({
            where,
          }: {
            where: { targetUserId?: string; action: { value: string[] } };
          }) =>
            Promise.resolve(
              rows
                .filter(
                  (row) =>
                    row.targetUserId === where.targetUserId &&
                    where.action.value.includes(row.action),
                )
                .sort(
                  (left, right) =>
                    right.createdAt.getTime() - left.createdAt.getTime(),
                )[0] ?? null,
            ),
        );

      beforeEach(() => {
        auditTable([suspendRow, removalRow]);
        dataSourceQuery.mockResolvedValue([]);
      });

      it('resolves to the suspend row over a newer remove_content row', async () => {
        users.findOne.mockResolvedValue({
          id: APPELLANT_ID,
          status: UserStatus.Suspended,
        });

        await service.submitAppeal(APPELLANT_ID, { reason: REASON });

        expect(appeals.create).toHaveBeenCalledWith(
          expect.objectContaining({ actionId: 'log-suspend' }),
        );
        expect(auditLogs.findOne).toHaveBeenCalledWith({
          where: {
            targetUserId: APPELLANT_ID,
            action: In(['suspend', 'ban', 'ban_pending_ratification']),
          },
          order: { createdAt: 'DESC' },
        });
      });

      it('keeps the newest appealable row for an active member', async () => {
        users.findOne.mockResolvedValue({
          id: APPELLANT_ID,
          status: UserStatus.Active,
        });

        await service.submitAppeal(APPELLANT_ID, { reason: REASON });

        expect(appeals.create).toHaveBeenCalledWith(
          expect.objectContaining({ actionId: 'log-removal' }),
        );
      });
    });
  });

  describe('reviewAppeal', () => {
    const baseAppeal = (overrides: Partial<Appeal> = {}): Appeal => ({
      id: 'appeal-1',
      reportId: 'report-1',
      actionId: 'log-1',
      appellantId: 'member-1',
      severity: ReportSeverity.High,
      community: null,
      argument: 'I was not spamming.',
      status: AppealStatus.Awaiting,
      decision: null,
      slaDueAt: new Date('2026-01-09T00:00:00.000Z'),
      decidedAt: null,
      createdAt: new Date('2026-01-02T00:00:00.000Z'),
      ...overrides,
    });

    it('404s an unknown appeal', async () => {
      appeals.findOne.mockResolvedValue(null);
      await expect(
        service.reviewAppeal('nope', 'actor-1', {
          decision: 'uphold',
          note: 'n/a',
        }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    // SEC-31: an appeal is the appellant's own case.
    it('refuses the appellant their own appeal with the coded refusal', async () => {
      appeals.findOne.mockResolvedValue(baseAppeal({ appellantId: 'staff-1' }));
      await expect(
        service.reviewAppeal('appeal-1', 'staff-1', {
          decision: 'overturn',
          note: 'n/a',
        }),
      ).rejects.toMatchObject({
        response: { code: 'REPORT_ABOUT_ACTOR' },
      });
      expect(auditLogs.findOne).not.toHaveBeenCalled();
    });

    it('rejects reviewing an already-decided appeal', async () => {
      appeals.findOne.mockResolvedValue(
        baseAppeal({ status: AppealStatus.Upheld }),
      );
      await expect(
        service.reviewAppeal('appeal-1', 'actor-1', {
          decision: 'overturn',
          note: 'n/a',
        }),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('upholds, logs against the linked report, and returns the enriched AppealDTO', async () => {
      appeals.findOne.mockResolvedValue(baseAppeal());
      auditLogs.findOne.mockResolvedValue({
        id: 'log-1',
        reportId: 'report-1',
        actorId: 'actor-2',
        action: 'remove_content',
        reasonCode: 'hate_speech',
        note: null,
        duration: null,
        createdAt: new Date('2026-01-01T12:00:00.000Z'),
      });
      profiles.findOne
        .mockResolvedValueOnce({ slug: 'appellant-slug', pronouns: 'she/her' }) // appellant
        .mockResolvedValueOnce({ firstName: 'Mod', lastName: 'Erator' }); // original actor

      const res = await service.reviewAppeal('appeal-1', 'actor-1', {
        decision: 'uphold',
        note: 'Evidence supports the original action.',
      });

      expect(res.status).toBe(AppealStatus.Upheld);
      expect(res.argument).toBe('I was not spamming.');
      expect(res.appellant).toEqual({
        handle: 'appellant-slug',
        pronoun: 'she/her',
      });
      expect(res.original).toEqual({
        action: 'remove_content',
        by: 'Mod Erator',
        when: '2026-01-01T12:00:00.000Z',
        reason: 'hate_speech',
      });
      expect(auditLogs.save).toHaveBeenCalledWith(
        expect.objectContaining({
          reportId: 'report-1',
          actorId: 'actor-1',
          action: 'appeal_upheld',
        }),
      );
    });

    // BE-COM-08: an overturn used to flip the appeal's status (and, for a
    // suspension, restore the account) and nothing else — a member whose post
    // was hidden and who WON their appeal still had the post hidden, and admin
    // saw "overturned" while nothing had changed for them.
    describe('an overturn reverts the original action', () => {
      it('restores hidden/removed content and logs content_restored', async () => {
        appeals.findOne.mockResolvedValue(baseAppeal());
        auditLogs.findOne.mockResolvedValue({
          id: 'log-1',
          reportId: 'report-1',
          actorId: 'actor-2',
          action: 'hide_content',
          reasonCode: 'hate_speech',
          note: null,
          duration: null,
          createdAt: new Date('2026-01-01T12:00:00.000Z'),
        });
        reports.findOne.mockResolvedValue(baseReport());

        await service.reviewAppeal('appeal-1', 'actor-1', {
          decision: 'overturn',
          note: 'The post was fine.',
        });

        expect(revertContent).toHaveBeenCalledWith(
          expect.anything(),
          ReportSubjectType.Post,
          'post-1',
        );
        expect(managerFind).not.toHaveBeenCalled();
        expect(auditLogs.save).toHaveBeenCalledWith(
          expect.objectContaining({
            reportId: 'report-1',
            actorId: 'actor-1',
            action: 'content_restored',
          }),
        );
      });

      // ENG-446: a legacy persona report filed by slug had its takedown moved
      // to the uuid of every persona holding that slug.
      it('lifts the uuid key of every persona holding the slug a legacy persona report named', async () => {
        appeals.findOne.mockResolvedValue(baseAppeal());
        auditLogs.findOne.mockResolvedValue({
          id: 'log-1',
          reportId: 'report-1',
          actorId: 'actor-2',
          action: 'remove_content',
          reasonCode: 'harassment',
          note: null,
          duration: null,
          createdAt: new Date('2026-01-01T12:00:00.000Z'),
        });
        reports.findOne.mockResolvedValue(
          baseReport({
            subjectType: ReportSubjectType.Subprofile,
            subjectId: 'nightform',
          }),
        );
        managerFind.mockResolvedValue([{ id: 'sp-a' }, { id: 'sp-b' }]);

        await service.reviewAppeal('appeal-1', 'actor-1', {
          decision: 'overturn',
          note: 'The persona was fine.',
        });

        expect(managerFind).toHaveBeenCalledWith(Subprofile, {
          where: { slug: 'nightform' },
          select: { id: true },
        });
        const revertedKeys = (revertContent.mock.calls as unknown[][]).map(
          (call) => call[2],
        );
        expect(revertedKeys).toEqual(['nightform', 'sp-a', 'sp-b']);
      });

      it('lifts only the uuid key for a persona report filed by uuid', async () => {
        appeals.findOne.mockResolvedValue(baseAppeal());
        auditLogs.findOne.mockResolvedValue({
          id: 'log-1',
          reportId: 'report-1',
          actorId: 'actor-2',
          action: 'hide_content',
          reasonCode: 'harassment',
          note: null,
          duration: null,
          createdAt: new Date('2026-01-01T12:00:00.000Z'),
        });
        const personaId = '5e000000-0000-4000-8000-0000000000aa';
        reports.findOne.mockResolvedValue(
          baseReport({
            subjectType: ReportSubjectType.Subprofile,
            subjectId: personaId,
          }),
        );

        await service.reviewAppeal('appeal-1', 'actor-1', {
          decision: 'overturn',
          note: 'The persona was fine.',
        });

        expect(managerFind).not.toHaveBeenCalled();
        expect(revertContent).toHaveBeenCalledTimes(1);
        expect(revertContent).toHaveBeenCalledWith(
          expect.anything(),
          ReportSubjectType.Subprofile,
          personaId,
        );
      });

      it('clears the restriction flags and logs restriction_lifted', async () => {
        appeals.findOne.mockResolvedValue(baseAppeal());
        auditLogs.findOne.mockResolvedValue({
          id: 'log-1',
          reportId: 'report-1',
          actorId: 'actor-2',
          action: 'restrict',
          reasonCode: 'harassment',
          note: null,
          duration: '7d',
          createdAt: new Date('2026-01-01T12:00:00.000Z'),
        });
        reports.findOne.mockResolvedValue(
          baseReport({
            subjectType: ReportSubjectType.Member,
            subjectId: 'reported-member',
          }),
        );
        profiles.findOne.mockResolvedValue({
          userId: 'user-1',
          slug: 'reported-member',
        });

        await service.reviewAppeal('appeal-1', 'actor-1', {
          decision: 'overturn',
          note: 'Overturned.',
        });

        // `status` is deliberately untouched — a restriction never changed it.
        expect(managerUpdate).toHaveBeenCalledWith(
          User,
          { id: 'user-1' },
          { restricted: false, restrictedUntil: null },
        );
        expect(auditLogs.save).toHaveBeenCalledWith(
          expect.objectContaining({
            actorId: 'actor-1',
            action: 'restriction_lifted',
          }),
        );
      });

      it('leaves the content alone when the appeal is upheld', async () => {
        appeals.findOne.mockResolvedValue(baseAppeal());
        auditLogs.findOne.mockResolvedValue({
          id: 'log-1',
          reportId: 'report-1',
          actorId: 'actor-2',
          action: 'hide_content',
          reasonCode: 'hate_speech',
          note: null,
          duration: null,
          createdAt: new Date('2026-01-01T12:00:00.000Z'),
        });
        reports.findOne.mockResolvedValue(baseReport());

        await service.reviewAppeal('appeal-1', 'actor-1', {
          decision: 'uphold',
          note: 'The original call stands.',
        });

        expect(revertContent).not.toHaveBeenCalled();
      });
    });

    it('overturns and skips the audit log when there is no linked report', async () => {
      appeals.findOne.mockResolvedValue(
        baseAppeal({ reportId: null, actionId: null, appellantId: null }),
      );

      const res = await service.reviewAppeal('appeal-1', 'actor-1', {
        decision: 'overturn',
        note: 'n/a',
      });

      expect(res.status).toBe(AppealStatus.Overturned);
      expect(res.reportId).toBe('');
      expect(res.actionId).toBe('');
      expect(res.appellant).toEqual({ handle: 'member' });
      expect(auditLogs.save).not.toHaveBeenCalled();
    });
  });

  /**
   * `suspend` and `ban` used to do nothing to the reported member: they closed
   * the report, wrote a convincing audit row, and left the account fully
   * active. Any moderator who banned someone believed it took effect; it did
   * not. The assertions on `users.status` below are the point of this block.
   */
  describe('enforcement against the reported member', () => {
    const memberReport = () =>
      baseReport({
        subjectType: ReportSubjectType.Member,
        subjectId: 'reported-member',
      });

    beforeEach(() => {
      reports.findOne.mockResolvedValue(memberReport());
      profiles.findOne.mockResolvedValue({
        userId: 'user-1',
        slug: 'reported-member',
      });
      // Enforcement now loads the target account and refuses to act on a
      // non-member (staff-guard, a prior security fix), so the resolved user
      // must carry a role for the suspend/ban path to reach the account.
      users.findOne.mockResolvedValue({
        id: 'user-1',
        role: UserRole.Member,
        status: UserStatus.Active,
      });
      // `warn` resolves its target through the shared subject resolver now
      // (TS-02), so a member report has to resolve there as well as through
      // `profiles.findOne`.
      subjectResolver.resolve.mockResolvedValue({
        authorUserId: 'user-1',
        excerpt: null,
        communityId: null,
        isAuthorAmbiguous: false,
      });
    });

    it('suspend sets the member suspended with an expiry from the duration', async () => {
      await service.actOnReport('report-1', 'actor-1', UserRole.Moderator, {
        action: 'suspend',
        reasonCode: 'harassment',
        note: 'Seven days.',
        duration: '7d',
      });

      const [, where, patch] = userUpdates()[0]!;
      expect(where).toEqual({ id: 'user-1' });
      expect(patch.status).toBe(UserStatus.Suspended);
      expect(patch.suspendedUntil).toBeInstanceOf(Date);
      const days =
        ((patch.suspendedUntil as Date).getTime() - Date.now()) /
        (24 * 60 * 60 * 1000);
      expect(days).toBeGreaterThan(6.9);
      expect(days).toBeLessThan(7.1);
    });

    // TS-12: a `ban` no longer removes the account here. It opens a
    // second-moderator ratification hold and suspends the member for exactly
    // the length of that hold, so the write carries the hold's expiry rather
    // than the permanent `suspendedUntil: null`. The permanent shape is
    // written later, by `applyRatifiedBan`, once a second moderator confirms.
    it('ban opens a ratification hold and suspends only for its window', async () => {
      await service.actOnReport('report-1', 'actor-1', UserRole.Moderator, {
        action: 'ban',
        reasonCode: 'harassment',
        note: 'Out.',
      });

      expect(banRatifications.save).toHaveBeenCalledTimes(1);
      const [hold] = banRatifications.save.mock.calls[0] as [
        { targetUserId: string; expiresAt: Date; requestedBy: string | null },
      ];
      expect(hold.targetUserId).toBe('user-1');
      expect(hold.requestedBy).toBe('actor-1');

      const [, , patch] = userUpdates()[0]!;
      expect(patch.status).toBe(UserStatus.Suspended);
      // Never the permanent `null` before a second signature exists.
      expect(patch.suspendedUntil).toBeInstanceOf(Date);
      expect(patch.suspendedUntil?.getTime()).toBe(hold.expiresAt.getTime());
    });

    it('revokes the suspended member’s live sessions', async () => {
      await service.actOnReport('report-1', 'actor-1', UserRole.Moderator, {
        action: 'ban',
        reasonCode: 'harassment',
        note: 'Out.',
      });

      expect(revokeAllForUser).toHaveBeenCalledWith('user-1');
    });

    it('tells the ban-ratifications queue a hold is waiting, excluding the proposing moderator', async () => {
      await service.actOnReport('report-1', 'actor-1', UserRole.Moderator, {
        action: 'ban',
        reasonCode: 'harassment',
        note: 'Out.',
      });

      expect(adminQueueNotifications.announce).toHaveBeenCalledWith(
        AdminQueueKey.BanRatifications,
        'ratification-1',
        ['actor-1'],
      );
    });

    it('does not announce again when the ban joins an already-pending hold', async () => {
      // A second report against the same member, resolved while the first
      // report's hold is still live: `openBanHold` joins it rather than
      // opening a second one, and a repeat notification about the same
      // pending row would tell staff nothing new.
      banRatifications.findOne.mockResolvedValue({
        id: 'ratification-existing',
        targetUserId: 'user-1',
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      });

      await service.actOnReport('report-1', 'actor-1', UserRole.Moderator, {
        action: 'ban',
        reasonCode: 'harassment',
        note: 'Out.',
      });

      expect(adminQueueNotifications.announce).not.toHaveBeenCalled();
    });

    // The audit's open gap: a warned/suspended/banned member was told nothing.
    // The reporter got `report_resolved`; the sanctioned member now gets
    // `moderation_outcome` with the reason.
    describe('outcome notification to the sanctioned member', () => {
      // The `moderation_outcome` create call, past the reporter's
      // `report_resolved` create that `actOnReport` also fires.
      const memberCall = () =>
        notificationsCreate.mock.calls.find(
          (args) => args[1] === NotificationType.ModerationOutcome,
        );

      it('warn notifies the warned member with the reason', async () => {
        await service.actOnReport('report-1', 'actor-1', UserRole.Moderator, {
          action: 'warn',
          reasonCode: 'harassment',
          note: 'Please stop.',
        });

        expect(memberCall()).toEqual([
          'user-1',
          NotificationType.ModerationOutcome,
          expect.objectContaining({
            source: 'moderation',
            action: 'warn',
            reasonCode: 'harassment',
            note: 'Please stop.',
          }),
        ]);
      });

      it('suspend notifies the member and carries the expiry', async () => {
        await service.actOnReport('report-1', 'actor-1', UserRole.Moderator, {
          action: 'suspend',
          reasonCode: 'harassment',
          note: 'Seven days.',
          duration: '7d',
        });

        const call = memberCall();
        expect(call?.[0]).toBe('user-1');
        expect(call?.[2]).toEqual(
          expect.objectContaining({
            action: 'suspend',
            expiresAt: matchAnyString(),
          }),
        );
      });

      // TS-12: while the hold stands, the member is suspended and nothing has
      // been removed, so the outcome they are told is the suspension it
      // currently is, with the hold's expiry. They hear again, as a ban, only
      // if a second moderator confirms it.
      it('a ban awaiting ratification notifies the member as the suspension it is', async () => {
        await service.actOnReport('report-1', 'actor-1', UserRole.Moderator, {
          action: 'ban',
          reasonCode: 'harassment',
          note: 'Out.',
        });

        const call = memberCall();
        expect(call?.[0]).toBe('user-1');
        expect(call?.[2]).toMatchObject({ action: 'suspend' });
        expect(call?.[2]).toHaveProperty('expiresAt');
      });

      it('is delivered with no actor — bypassing the block/mute + mute gate', async () => {
        await service.actOnReport('report-1', 'actor-1', UserRole.Moderator, {
          action: 'warn',
          reasonCode: 'harassment',
          note: 'n',
        });

        // `create(userId, type, payload)` — a fourth `actorId` arg would
        // re-enable the block/mute + per-type-mute filter a moderation outcome
        // must always skip.
        expect(memberCall()).toHaveLength(3);
      });

      it.each(['dismiss', 'escalate'])(
        '%s does not notify the member (no decision landed on them)',
        async (action) => {
          await service.actOnReport('report-1', 'actor-1', UserRole.Moderator, {
            action,
            reasonCode: 'harassment',
            note: 'n',
          } as never);

          expect(memberCall()).toBeUndefined();
        },
      );

      // PRD-458: a takedown used to close the report and tell the author
      // nothing. It now reaches them on the same channel as a warning, with
      // the audit row id so the bell opens the appeal form on this decision.
      it.each(['hide_content', 'remove_content'] as const)(
        '%s tells the author, carrying the audit row id',
        async (action) => {
          auditLogs.save.mockImplementation((row: object) =>
            Promise.resolve({ id: 'audit-9', ...row }),
          );

          await service.actOnReport('report-1', 'actor-1', UserRole.Moderator, {
            action,
            reasonCode: 'harassment',
            note: 'We took this down because it named someone.',
          });

          expect(memberCall()).toEqual([
            'user-1',
            NotificationType.ModerationOutcome,
            expect.objectContaining({
              source: 'moderation',
              action,
              note: 'We took this down because it named someone.',
              actionId: 'audit-9',
            }),
          ]);
          const savedReport = (reports.save.mock.calls as unknown[][]).at(
            -1,
          )?.[0] as Report;
          expect(savedReport.resolutionNotified).toContain('member');
        },
      );

      it('restrict notifies the member and carries the expiry', async () => {
        await service.actOnReport('report-1', 'actor-1', UserRole.Moderator, {
          action: 'restrict',
          reasonCode: 'harassment',
          note: 'Cool it for a week.',
          duration: '7d',
        });

        const call = memberCall();
        expect(call?.[0]).toBe('user-1');
        expect(call?.[2]).toEqual(
          expect.objectContaining({
            action: 'restrict',
            expiresAt: matchAnyString(),
          }),
        );
      });

      it('never notifies a moderator acting on their own report', async () => {
        // The reported member IS the actor. SEC-31 refuses the action with the
        // coded refusal before any enforcement, so no outcome notification
        // can reach them either.
        await expect(
          service.actOnReport('report-1', 'user-1', UserRole.Moderator, {
            action: 'warn',
            reasonCode: 'harassment',
            note: 'n',
          }),
        ).rejects.toMatchObject({
          response: { code: 'REPORT_ABOUT_ACTOR' },
        });

        expect(memberCall()).toBeUndefined();
        expect(reports.save).not.toHaveBeenCalled();
      });
    });

    it('keeps an open deactivation row’s previousStatus in step', async () => {
      await service.actOnReport('report-1', 'actor-1', UserRole.Moderator, {
        action: 'ban',
        reasonCode: 'harassment',
        note: 'Out.',
      });

      // Otherwise the member deactivates, signs back in, is restored to
      // `active`, and the ban is laundered away in one click.
      // Matched on `AccountDeactivation` specifically: the transaction now
      // opens with a conditional `manager.update(Report, { id, status }, ...)`
      // claiming the state transition, which is also a non-`User` update and
      // would otherwise be the row this assertion picked up.
      const call = (managerUpdate.mock.calls as UpdateCall[]).find(
        ([entity]) => entity === AccountDeactivation,
      );
      expect(call?.[2]).toEqual({ previousStatus: UserStatus.Suspended });
    });

    // BE-COM-33: the house account carries `role = member` with
    // `is_system = true`, so the staff-role check below does not catch it — a
    // ban resolved from a report against its slug would suspend the platform's
    // own account and revoke its sessions.
    it('refuses to enforce against the system/house account', async () => {
      users.findOne.mockResolvedValue({
        id: 'user-1',
        role: UserRole.Member,
        status: UserStatus.Active,
        isSystem: true,
      });

      await expect(
        service.actOnReport('report-1', 'actor-1', UserRole.Moderator, {
          action: 'ban',
          reasonCode: 'harassment',
          note: 'Out.',
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(userUpdates()).toHaveLength(0);
      expect(revokeAllForUser).not.toHaveBeenCalled();
    });

    it('rejects a suspension with no duration rather than making it permanent', async () => {
      await expect(
        service.actOnReport('report-1', 'actor-1', UserRole.Moderator, {
          action: 'suspend',
          reasonCode: 'harassment',
          note: 'n',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(userUpdates()).toHaveLength(0);
      expect(revokeAllForUser).not.toHaveBeenCalled();
    });

    it('rejects a malformed duration', async () => {
      await expect(
        service.actOnReport('report-1', 'actor-1', UserRole.Moderator, {
          action: 'suspend',
          reasonCode: 'harassment',
          note: 'n',
          duration: 'forever',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(userUpdates()).toHaveLength(0);
    });

    it('rejects a ban carrying a duration', async () => {
      await expect(
        service.actOnReport('report-1', 'actor-1', UserRole.Moderator, {
          action: 'ban',
          reasonCode: 'harassment',
          note: 'n',
          duration: '7d',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    // TS-03 replaced "a non-member report can never be suspended" with "it is
    // suspended against the AUTHOR the subject resolves to" (covered by
    // 'suspend lands on the post author instead of 400ing'). What survives,
    // and is the half that matters, is the fail-closed arm: a subject that
    // resolves to nobody still 400s and touches no account, rather than
    // silently no-op-ing into a resolved report nobody was sanctioned for.
    it('rejects suspend on a report whose subject resolves to no account', async () => {
      reports.findOne.mockResolvedValue(baseReport()); // subjectType: Post
      subjectResolver.resolve.mockResolvedValue({
        authorUserId: null,
        excerpt: null,
        communityId: null,
        isAuthorAmbiguous: false,
      });

      await expect(
        service.actOnReport('report-1', 'actor-1', UserRole.Moderator, {
          action: 'suspend',
          reasonCode: 'harassment',
          note: 'n',
          duration: '7d',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(userUpdates()).toHaveLength(0);
    });

    it('rejects suspend when the member cannot be resolved to an account', async () => {
      profiles.findOne.mockResolvedValue(null);

      await expect(
        service.actOnReport('report-1', 'actor-1', UserRole.Moderator, {
          action: 'suspend',
          reasonCode: 'harassment',
          note: 'n',
          duration: '7d',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    // Guards the other direction: these must NOT touch the account.
    it.each(['dismiss', 'warn', 'escalate', 'hide_content', 'remove_content'])(
      '%s never touches users.status',
      async (action) => {
        await service.actOnReport('report-1', 'actor-1', UserRole.Moderator, {
          action,
          reasonCode: 'harassment',
          note: 'n',
        } as never);

        expect(userUpdates()).toHaveLength(0);
        expect(revokeAllForUser).not.toHaveBeenCalled();
      },
    );

    it('restrict sets the member restricted with an expiry from the duration, leaving status untouched', async () => {
      await service.actOnReport('report-1', 'actor-1', UserRole.Moderator, {
        action: 'restrict',
        reasonCode: 'harassment',
        note: 'n',
        duration: '7d',
      });

      const [, where, patch] = userUpdates()[0]!;
      expect(where).toEqual({ id: 'user-1' });
      expect(patch).not.toHaveProperty('status');
      expect(patch).not.toHaveProperty('suspendedUntil');
      expect(patch.restricted).toBe(true);
      expect(patch.restrictedUntil).toBeInstanceOf(Date);
      const days =
        ((patch.restrictedUntil as Date).getTime() - Date.now()) /
        (24 * 60 * 60 * 1000);
      expect(days).toBeGreaterThan(6.9);
      expect(days).toBeLessThan(7.1);
    });

    it('restrict without a duration falls back to a default rather than 400ing', async () => {
      await service.actOnReport('report-1', 'actor-1', UserRole.Moderator, {
        action: 'restrict',
        reasonCode: 'harassment',
        note: 'n',
      });

      const [, , patch] = userUpdates()[0]!;
      expect(patch.restricted).toBe(true);
      expect(patch.restrictedUntil).toBeInstanceOf(Date);
    });

    it('preserves a member-initiated deactivation rather than overwriting it', async () => {
      users.findOne.mockResolvedValue({
        id: 'user-1',
        role: UserRole.Member,
        status: UserStatus.Deactivated,
      });

      await service.actOnReport('report-1', 'actor-1', UserRole.Moderator, {
        action: 'ban',
        reasonCode: 'harassment',
        note: 'Out.',
      });

      // `status` is untouched — they asked to be hidden — but the suspension is
      // still recorded, so reactivating brings them back suspended. TS-12: the
      // recorded expiry is the ratification hold's, not the permanent `null`.
      const [, , patch] = userUpdates()[0]!;
      expect(patch).not.toHaveProperty('status');
      expect(patch.suspendedUntil).toBeInstanceOf(Date);
      const deactivationCall = (managerUpdate.mock.calls as UpdateCall[]).find(
        ([entity]) => entity === AccountDeactivation,
      );
      expect(deactivationCall?.[2]).toEqual({
        previousStatus: UserStatus.Suspended,
      });
    });

    // Continue-on-error (P0-16): a bulk action used to run in ONE transaction,
    // so a single unenforceable report (a `post` slipped into a suspend
    // selection) rolled back every other report the moderator had picked and
    // told them nothing about which one was at fault. Each report now applies
    // in its own transaction and the unenforceable one is reported per-item.
    it('bulk suspend applies the enforceable reports and reports the rest per item', async () => {
      reports.find.mockResolvedValue([
        memberReport(),
        baseReport({ id: 'report-2' }),
      ]);
      // `report-2` is a Post whose author resolves to nobody, so it is the
      // unenforceable half of the batch (TS-03 made a Post with a resolvable
      // author enforceable, so "a Post" is no longer what makes it fail).
      subjectResolver.resolve.mockImplementation((report: { id: string }) =>
        Promise.resolve(
          report.id === 'report-2'
            ? {
                authorUserId: null,
                excerpt: null,
                communityId: null,
                isAuthorAmbiguous: false,
              }
            : {
                authorUserId: 'user-1',
                excerpt: null,
                communityId: null,
                isAuthorAmbiguous: false,
              },
        ),
      );

      const res = await service.bulkActOnReports('actor-1', {
        ids: ['report-1', 'report-2'],
        action: 'suspend',
        reasonCode: 'harassment',
        note: 'n',
        duration: '7d',
      });

      expect(res.updated).toEqual(['report-1']);
      expect(res.failed).toEqual([
        {
          id: 'report-2',
          reason: matchStringContaining('post'),
          // SEC-31 follow-up: a coded refusal carries its code into failed[].
          code: 'ENFORCEMENT_TARGET_UNRESOLVED',
        },
      ]);
      // The report that DID commit still enforces in full — the failed sibling
      // must not suppress it.
      expect(revokeAllForUser).toHaveBeenCalledWith('user-1');
      expect(revokeAllForUser).toHaveBeenCalledTimes(1);
    });

    // The unenforceable report is left exactly as it was: the claiming UPDATE
    // is inside the per-report transaction, so its rollback takes the status
    // change with it rather than leaving a `resolved` report nobody acted on.
    it('does not enforce against anyone for the failed half of the batch', async () => {
      reports.find.mockResolvedValue([baseReport({ id: 'report-2' })]);
      // Unenforceable for the same reason as above: nobody behind the subject.
      subjectResolver.resolve.mockResolvedValue({
        authorUserId: null,
        excerpt: null,
        communityId: null,
        isAuthorAmbiguous: false,
      });

      const res = await service.bulkActOnReports('actor-1', {
        ids: ['report-2'],
        action: 'suspend',
        reasonCode: 'harassment',
        note: 'n',
        duration: '7d',
      });

      expect(res.updated).toEqual([]);
      expect(res.failed).toHaveLength(1);
      expect(userUpdates()).toHaveLength(0);
      expect(revokeAllForUser).not.toHaveBeenCalled();
    });
  });

  describe('liftSuspension', () => {
    it('404s an unknown user', async () => {
      users.findOne.mockResolvedValue(null);
      await expect(
        service.liftSuspension('nope', 'actor-1', {
          reasonCode: 'harassment',
          note: 'n',
        }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('restores a suspended member to active', async () => {
      users.findOne.mockResolvedValue({
        id: 'user-1',
        status: UserStatus.Suspended,
      });

      const res = await service.liftSuspension('user-1', 'actor-1', {
        reasonCode: 'harassment',
        note: 'Lifted on review.',
      });

      expect(res).toEqual({ userId: 'user-1', status: UserStatus.Active });
      const [, , patch] = userUpdates()[0]!;
      expect(patch).toEqual({
        status: UserStatus.Active,
        suspendedUntil: null,
      });
    });

    it('writes an audit row with a null reportId when none is given', async () => {
      users.findOne.mockResolvedValue({
        id: 'user-1',
        status: UserStatus.Suspended,
      });

      await service.liftSuspension('user-1', 'actor-1', {
        reasonCode: 'harassment',
        note: 'n',
      });

      expect(auditLogs.save).toHaveBeenCalledWith(
        expect.objectContaining({
          reportId: null,
          action: 'suspension_lifted',
        }),
      );
    });

    it('is idempotent for a member who is not suspended', async () => {
      users.findOne.mockResolvedValue({
        id: 'user-1',
        status: UserStatus.Active,
      });

      const res = await service.liftSuspension('user-1', 'actor-1', {
        reasonCode: 'harassment',
        note: 'n',
      });

      expect(res.status).toBe(UserStatus.Active);
      expect(userUpdates()).toHaveLength(0);
      expect(auditLogs.save).not.toHaveBeenCalled();
    });
  });

  /**
   * TS-02 / TS-03 / TS-14: a report about CONTENT is most of the queue, and
   * until now it was the half of the queue where nothing could reach the person
   * behind it. `warn` notified nobody, `suspend`/`ban`/`restrict` threw a 400,
   * and the row could not name the community it came from.
   */
  describe('acting on the author of reported content', () => {
    const postReport = () =>
      baseReport({
        subjectType: ReportSubjectType.Post,
        subjectId: '11111111-2222-3333-4444-555555555555',
      });

    beforeEach(() => {
      reports.findOne.mockResolvedValue(postReport());
      subjectResolver.resolve.mockResolvedValue({
        authorUserId: 'author-9',
        excerpt: 'the reported body',
        communityId: 'community-1',
        isAuthorAmbiguous: false,
      });
      users.findOne.mockResolvedValue({
        id: 'author-9',
        role: UserRole.Member,
        status: UserStatus.Active,
      });
    });

    const memberCall = () =>
      notificationsCreate.mock.calls.find(
        (args) => args[1] === NotificationType.ModerationOutcome,
      );

    it('warn reaches the post author (TS-02)', async () => {
      await service.actOnReport('report-1', 'actor-1', UserRole.Moderator, {
        action: 'warn',
        reasonCode: 'harassment',
        note: 'Please stop.',
      });

      expect(memberCall()?.[0]).toBe('author-9');
    });

    /**
     * A `warn` with nobody to warn used to close the report and log "warned"
     * while notifying no one, which reads to the moderator exactly like a
     * warning that landed. It refuses now, the same way the three
     * account-changing actions already did.
     */
    it('warn refuses rather than resolving the report and telling nobody', async () => {
      subjectResolver.resolve.mockResolvedValue({
        authorUserId: null,
        excerpt: null,
        communityId: null,
        isAuthorAmbiguous: false,
      });

      await expect(
        service.actOnReport('report-1', 'actor-1', UserRole.Moderator, {
          action: 'warn',
          reasonCode: 'harassment',
          note: 'n',
        }),
      ).rejects.toMatchObject({
        response: {
          code: 'ENFORCEMENT_TARGET_UNRESOLVED',
          target: 'no_account',
        },
      });

      expect(memberCall()).toBeUndefined();
      // The refusal is raised inside the action's transaction, so the report
      // is not closed on the way out.
      expect(auditLogs.save).not.toHaveBeenCalled();
    });

    it('suspend lands on the post author instead of 400ing (TS-03)', async () => {
      await service.actOnReport('report-1', 'actor-1', UserRole.Moderator, {
        action: 'suspend',
        reasonCode: 'harassment',
        note: 'Seven days.',
        duration: '7d',
      });

      const [, where, patch] = userUpdates()[0]!;
      expect(where).toEqual({ id: 'author-9' });
      expect(patch.status).toBe(UserStatus.Suspended);
    });

    it('links the sanction to the report, so it is appealable as that decision', async () => {
      await service.actOnReport('report-1', 'actor-1', UserRole.Moderator, {
        action: 'ban',
        reasonCode: 'harassment',
        note: 'Out.',
      });

      // TS-12: recorded as the hold it actually is, so the trail cannot claim
      // a member was removed while a second moderator has yet to confirm it.
      // The bare `ban` row is written by `BanRatificationService.decide`.
      expect(auditLogs.save).toHaveBeenCalledWith(
        expect.objectContaining({
          reportId: 'report-1',
          action: BAN_PENDING_AUDIT_ACTION,
        }),
      );
    });

    it('restrict does not revoke the author’s sessions', async () => {
      await service.actOnReport('report-1', 'actor-1', UserRole.Moderator, {
        action: 'restrict',
        reasonCode: 'harassment',
        note: 'A week.',
        duration: '7d',
      });

      expect(revokeAllForUser).not.toHaveBeenCalled();
    });

    it('still refuses to sanction a staff account reached through content', async () => {
      users.findOne.mockResolvedValue({
        id: 'author-9',
        role: UserRole.Moderator,
        status: UserStatus.Active,
      });

      await expect(
        service.actOnReport('report-1', 'actor-1', UserRole.Admin, {
          action: 'ban',
          reasonCode: 'harassment',
          note: 'Out.',
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('still refuses to sanction the house account reached through content', async () => {
      users.findOne.mockResolvedValue({
        id: 'author-9',
        role: UserRole.Member,
        status: UserStatus.Active,
        isSystem: true,
      });

      await expect(
        service.actOnReport('report-1', 'actor-1', UserRole.Admin, {
          action: 'ban',
          reasonCode: 'harassment',
          note: 'Out.',
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('400s when the subject resolves to no account at all', async () => {
      subjectResolver.resolve.mockResolvedValue({
        authorUserId: null,
        excerpt: null,
        communityId: null,
        isAuthorAmbiguous: false,
      });

      await expect(
        service.actOnReport('report-1', 'actor-1', UserRole.Moderator, {
          action: 'ban',
          reasonCode: 'harassment',
          note: 'Out.',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    /**
     * The drawer used to show "Couldn't reach the safety service. Restored."
     * for all four of these, which is false in every one of them: the service
     * answered, and it answered for a reason. The code is the contract; the
     * `target` field says which case.
     */
    describe('every refusal carries a typed code', () => {
      const refusalBody = async (
        setUp: () => void,
      ): Promise<Record<string, unknown>> => {
        setUp();
        try {
          await service.actOnReport('report-1', 'actor-1', UserRole.Admin, {
            action: 'ban',
            reasonCode: 'harassment',
            note: 'Out.',
          });
        } catch (error) {
          return (error as HttpException).getResponse() as Record<
            string,
            unknown
          >;
        }
        throw new Error('expected the action to be refused');
      };

      it('names an unresolvable subject as no_account', async () => {
        const body = await refusalBody(() =>
          subjectResolver.resolve.mockResolvedValue({
            authorUserId: null,
            excerpt: null,
            communityId: null,
            isAuthorAmbiguous: false,
          }),
        );

        expect(body).toMatchObject({
          statusCode: 400,
          code: 'ENFORCEMENT_TARGET_UNRESOLVED',
          target: 'no_account',
        });
        expect(typeof body.message).toBe('string');
      });

      it('names the house account', async () => {
        const body = await refusalBody(() =>
          users.findOne.mockResolvedValue({
            id: 'author-9',
            role: UserRole.Member,
            status: UserStatus.Active,
            isSystem: true,
          }),
        );

        expect(body).toMatchObject({
          statusCode: 403,
          code: 'ENFORCEMENT_TARGET_PROTECTED',
          target: 'house_account',
        });
      });

      it('names a staff account', async () => {
        const body = await refusalBody(() =>
          users.findOne.mockResolvedValue({
            id: 'author-9',
            role: UserRole.Moderator,
            status: UserStatus.Active,
          }),
        );

        expect(body).toMatchObject({
          statusCode: 403,
          code: 'ENFORCEMENT_TARGET_PROTECTED',
          target: 'staff_account',
        });
      });
    });

    it('shows the reported content, not only the complaint about it', async () => {
      profiles.findOne.mockResolvedValue({
        userId: 'author-9',
        slug: 'author-nine',
      });

      const row = await service.getById('report-1');

      expect(row.detail).toEqual(
        expect.objectContaining({
          contentAuthor: 'author-nine',
          excerpt: 'the reported body',
        }),
      );
    });

    it('names the community a post report came from (TS-14)', async () => {
      communityMembership.slugById.mockResolvedValue('porto-queers');

      const row = await service.getById('report-1');

      expect(row.community).toBe('porto-queers');
      expect(communityMembership.slugById).toHaveBeenCalledWith('community-1');
    });

    it('leaves the community null when the subject belongs to none', async () => {
      subjectResolver.resolve.mockResolvedValue({
        authorUserId: 'author-9',
        excerpt: null,
        communityId: null,
      });

      const row = await service.getById('report-1');

      expect(row.community).toBeNull();
      expect(communityMembership.slugById).not.toHaveBeenCalled();
    });
  });

  /**
   * A `review` report covers the reviewer's review AND the reviewed party's
   * public reply under it, and nothing on the wire says which half was
   * reported. The resolver names the REVIEWER as the author, so before this
   * fix a moderator reading an offending REPLY and clicking Ban banned the
   * person the reply was aimed at. Nothing 400d, nothing looked unusual, and
   * the audit row, the notification and the appeal would all have named the
   * wrong member, so the mistake was unlearnable.
   *
   * Account-level actions refuse now. Content-level actions are untouched:
   * hiding the exchange, removing it, dismissing or escalating the report all
   * still work, and none of them needs to know who wrote which half.
   */
  describe('an ambiguous subject refuses account-level enforcement', () => {
    beforeEach(() => {
      reports.findOne.mockResolvedValue(
        baseReport({
          subjectType: ReportSubjectType.Review,
          subjectId: '33333333-3333-3333-3333-333333333333',
        }),
      );
      subjectResolver.resolve.mockResolvedValue({
        // The reviewer IS resolved. Taking that as the target is the defect.
        authorUserId: 'reviewer-1',
        excerpt: 'the step-free entrance was blocked / reply: read the sign',
        communityId: null,
        isAuthorAmbiguous: true,
      });
      users.findOne.mockResolvedValue({
        id: 'reviewer-1',
        role: UserRole.Member,
        status: UserStatus.Active,
      });
    });

    const refuses = (action: 'ban' | 'suspend' | 'restrict' | 'warn') =>
      it(`${action} refuses instead of guessing between the two authors`, async () => {
        await expect(
          service.actOnReport('report-1', 'actor-1', UserRole.Admin, {
            action,
            reasonCode: 'harassment',
            note: 'Out.',
            ...(action === 'suspend' || action === 'restrict'
              ? { duration: '7d' }
              : {}),
          }),
        ).rejects.toMatchObject({
          response: {
            statusCode: 400,
            code: 'ENFORCEMENT_TARGET_UNRESOLVED',
            target: 'ambiguous_authors',
          },
        });

        // Nobody was sanctioned and nothing was written.
        expect(userUpdates()).toHaveLength(0);
        expect(auditLogs.save).not.toHaveBeenCalled();
      });

    refuses('ban');
    refuses('suspend');
    refuses('restrict');
    refuses('warn');

    it('never notifies the reviewer about a reply they did not write', async () => {
      await expect(
        service.actOnReport('report-1', 'actor-1', UserRole.Admin, {
          action: 'warn',
          reasonCode: 'harassment',
          note: 'Out.',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(notificationsCreate).not.toHaveBeenCalled();
    });

    it('still lets the moderator take the content down', async () => {
      await service.actOnReport('report-1', 'actor-1', UserRole.Admin, {
        action: 'remove_content',
        reasonCode: 'harassment',
        note: 'Taken down.',
      });

      expect(applyContentAction).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          subjectType: ReportSubjectType.Review,
          action: 'remove_content',
        }),
      );
      // PRD-458 / ENG-480: two people could have written it, so nobody is
      // named on the audit row and nobody is told.
      expect(auditLogs.save).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'remove_content',
          targetUserId: null,
        }),
      );
      expect(
        notificationsCreate.mock.calls.find(
          (args) => args[1] === NotificationType.ModerationOutcome,
        ),
      ).toBeUndefined();
    });

    it('still lets the moderator dismiss the report', async () => {
      await service.actOnReport('report-1', 'actor-1', UserRole.Admin, {
        action: 'dismiss',
        reasonCode: 'other',
        note: 'Nothing wrong here.',
      });

      expect(auditLogs.save).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'dismiss' }),
      );
    });
  });

  describe('the queue names each report’s community (TS-14)', () => {
    it('batch-resolves a page in one resolver call plus one slug lookup', async () => {
      const rows = [
        baseReport({ id: 'report-1', subjectId: 'post-a' }),
        baseReport({ id: 'report-2', subjectId: 'post-b' }),
      ];
      reports.createQueryBuilder.mockReturnValue(qbStub(rows));
      subjectResolver.resolveMany.mockResolvedValue(
        new Map([
          [
            'report-1',
            { authorUserId: 'a', excerpt: null, communityId: 'community-1' },
          ],
          [
            'report-2',
            { authorUserId: 'b', excerpt: null, communityId: 'community-1' },
          ],
        ]),
      );
      communityMembership.refsByIds.mockResolvedValue(
        new Map([
          [
            'community-1',
            { slug: 'porto-queers', name: 'Porto', avatarImageUrl: null },
          ],
        ]),
      );

      const page = await service.list({});

      expect(page.data.map((row) => row.community)).toEqual([
        'porto-queers',
        'porto-queers',
      ]);
      expect(subjectResolver.resolveMany).toHaveBeenCalledTimes(1);
      expect(communityMembership.refsByIds).toHaveBeenCalledTimes(1);
    });

    it('reads a community-subject report’s slug straight off the row', async () => {
      const rows = [
        baseReport({
          id: 'report-1',
          subjectType: ReportSubjectType.Community,
          subjectId: 'trans-and-friends',
        }),
      ];
      reports.createQueryBuilder.mockReturnValue(qbStub(rows));

      const page = await service.list({});

      expect(page.data[0]?.community).toBe('trans-and-friends');
      // A community subject needs no lookup at all: its `subjectId` IS the
      // slug, so the resolver is never asked.
      expect(subjectResolver.resolveMany).not.toHaveBeenCalled();
    });

    it('narrows the queue to one community when asked', async () => {
      const qb = qbStub([]);
      reports.createQueryBuilder.mockReturnValue(qb);

      await service.list({ community: 'porto-queers' });

      const andWhere = qb.andWhere as jest.Mock;
      const communityWhere = (andWhere.mock.calls as [string, unknown][])
        .map(([sql]) => sql)
        .find((sql) => sql.includes('community_posts'));
      expect(communityWhere).toBeDefined();
    });
  });

  describe('the queue clusters a pile-on by subject (TS-06)', () => {
    const clusterRow = (overrides: Record<string, unknown> = {}) => ({
      subjectType: ReportSubjectType.Member,
      subjectId: 'reported-member',
      openCount: 30,
      distinctReporterCount: 30,
      overdueCount: 4,
      severityRank: 1,
      firstReportedAt: new Date('2026-01-01T10:00:00.000Z'),
      lastReportedAt: new Date('2026-01-01T10:10:00.000Z'),
      reportIds: ['report-1', 'report-2'],
      ...overrides,
    });

    it('summarizes every open report about the page’s subjects, not just the ones on the page', async () => {
      const qb = qbStub([
        baseReport({
          id: 'report-1',
          subjectType: ReportSubjectType.Member,
          subjectId: 'reported-member',
        }),
      ]);
      reports.createQueryBuilder.mockReturnValue(qb);
      dataSourceQuery.mockResolvedValue([clusterRow()]);

      const page = await service.list({ tab: 'open' });

      expect(page.clusters).toEqual([
        {
          subjectType: ReportSubjectType.Member,
          subjectId: 'reported-member',
          openCount: 30,
          distinctReporterCount: 30,
          overdueCount: 4,
          highestSeverity: ReportSeverity.High,
          firstReportedAt: '2026-01-01T10:00:00.000Z',
          lastReportedAt: '2026-01-01T10:10:00.000Z',
          isSurge: true,
          reportIds: ['report-1', 'report-2'],
        },
      ]);
      // One statement for the whole page, whatever its size.
      expect(dataSourceQuery).toHaveBeenCalledTimes(1);
    });

    it('drops an aggregate row that is not actually on this page', async () => {
      const qb = qbStub([
        baseReport({
          subjectType: ReportSubjectType.Member,
          subjectId: 'reported-member',
        }),
      ]);
      reports.createQueryBuilder.mockReturnValue(qb);
      // Same id, different subject type: the two `ANY(...)` lists are matched
      // independently, so the aggregate can be very slightly wider than the
      // page. It is narrowed back before anything is returned.
      dataSourceQuery.mockResolvedValue([
        clusterRow({ subjectType: ReportSubjectType.Post }),
      ]);

      const page = await service.list({ tab: 'open' });

      expect(page.clusters).toEqual([]);
    });

    it('does not call a pile a surge when one person filed all of it', async () => {
      const qb = qbStub([
        baseReport({
          subjectType: ReportSubjectType.Member,
          subjectId: 'reported-member',
        }),
      ]);
      reports.createQueryBuilder.mockReturnValue(qb);
      dataSourceQuery.mockResolvedValue([
        clusterRow({ openCount: 6, distinctReporterCount: 1 }),
      ]);

      const page = await service.list({ tab: 'open' });

      expect(page.clusters[0]?.isSurge).toBe(false);
      // The cluster is still reported: six open reports about one subject is
      // worth seeing as one thing even when one member filed them all.
      expect(page.clusters[0]?.openCount).toBe(6);
    });

    it('asks for no clusters at all on an empty page', async () => {
      reports.createQueryBuilder.mockReturnValue(qbStub([]));

      const page = await service.list({ tab: 'open' });

      expect(page.clusters).toEqual([]);
      expect(dataSourceQuery).not.toHaveBeenCalled();
    });

    it('narrows the queue to overdue reports when asked', async () => {
      const qb = qbStub([]);
      reports.createQueryBuilder.mockReturnValue(qb);

      await service.list({ tab: 'open', filter: 'overdue' });

      expect(qb.andWhere).toHaveBeenCalledWith('r.slaDueAt < now()');
      expect(qb.andWhere).toHaveBeenCalledWith(
        'r.status != :resolvedForOverdue',
        {
          resolvedForOverdue: ReportStatus.Resolved,
        },
      );
    });

    it('narrows the queue to surges using the auto-freeze thresholds', async () => {
      const qb = qbStub([]);
      reports.createQueryBuilder.mockReturnValue(qb);

      await service.list({ tab: 'open', filter: 'surge' });

      const andWhere = qb.andWhere as jest.Mock;
      const surgeCall = (
        andWhere.mock.calls as [string, Record<string, unknown>?][]
      ).find(([sql]) => sql.includes('surgeMinReporters'));
      expect(surgeCall).toBeDefined();
      expect(surgeCall?.[1]).toEqual({
        surgeOpenStatuses: [ReportStatus.Open, ReportStatus.Escalated],
        surgeMinOpen: 5,
        surgeMinReporters: 3,
      });
    });
  });

  /**
   * ENG-480 / ENG-484 / PRD-458. A sanction decided on a CONTENT report used
   * to carry no member at all: the author's appeal could not find it, an
   * overturned restriction lifted nothing, and a takedown told nobody. A
   * takedown on a subject nothing reads was accepted and did nothing.
   */
  describe('content reports name the member they land on', () => {
    const postReport = (overrides: Partial<Report> = {}) =>
      baseReport({
        subjectType: ReportSubjectType.Post,
        subjectId: '11111111-2222-3333-4444-555555555555',
        ...overrides,
      });
    const memberFacingNote = 'We took this down because it named someone.';

    beforeEach(() => {
      reports.findOne.mockResolvedValue(postReport());
      subjectResolver.resolve.mockResolvedValue({
        authorUserId: 'author-9',
        excerpt: 'the reported body',
        communityId: null,
        isAuthorAmbiguous: false,
      });
      users.findOne.mockResolvedValue({
        id: 'author-9',
        role: UserRole.Member,
        status: UserStatus.Active,
      });
    });

    describe('the audit row carries targetUserId', () => {
      it.each(['hide_content', 'remove_content', 'warn'] as const)(
        '%s on a post names its author',
        async (action) => {
          await service.actOnReport('report-1', 'actor-1', UserRole.Moderator, {
            action,
            reasonCode: 'harassment',
            note: memberFacingNote,
          });

          expect(auditLogs.save).toHaveBeenCalledWith(
            expect.objectContaining({
              reportId: 'report-1',
              action,
              targetUserId: 'author-9',
            }),
          );
        },
      );

      it('suspend on a post names the account the suspension landed on', async () => {
        await service.actOnReport('report-1', 'actor-1', UserRole.Moderator, {
          action: 'suspend',
          reasonCode: 'harassment',
          note: memberFacingNote,
          duration: '7d',
        });

        expect(auditLogs.save).toHaveBeenCalledWith(
          expect.objectContaining({
            action: 'suspend',
            targetUserId: 'author-9',
          }),
        );
      });

      it.each(['dismiss', 'escalate'] as const)(
        '%s names nobody',
        async (action) => {
          await service.actOnReport('report-1', 'actor-1', UserRole.Moderator, {
            action,
            reasonCode: 'other',
            note: 'Nothing wrong here.',
          });

          expect(auditLogs.save).toHaveBeenCalledWith(
            expect.objectContaining({ action, targetUserId: null }),
          );
        },
      );

      it('the bulk path names the author and tells them, one row per report', async () => {
        reports.find.mockResolvedValue([
          postReport({ id: 'report-1' }),
          postReport({ id: 'report-2' }),
        ]);

        const result = await service.bulkActOnReports('actor-1', {
          ids: ['report-1', 'report-2'],
          action: 'remove_content',
          reasonCode: 'harassment',
          note: memberFacingNote,
        });

        expect(result.updated).toEqual(['report-1', 'report-2']);
        expect(auditLogs.save).toHaveBeenCalledWith(
          expect.objectContaining({
            reportId: 'report-2',
            action: 'remove_content',
            targetUserId: 'author-9',
          }),
        );
        const authorCalls = notificationsCreate.mock.calls.filter(
          (args) =>
            args[0] === 'author-9' &&
            args[1] === NotificationType.ModerationOutcome,
        );
        expect(authorCalls).toHaveLength(2);
        expect(authorCalls[0]?.[2]).toMatchObject({
          action: 'remove_content',
          note: memberFacingNote,
        });
      });

      it('a takedown on content with no author closes the report and tells nobody', async () => {
        subjectResolver.resolve.mockResolvedValue({
          authorUserId: null,
          excerpt: null,
          communityId: null,
          isAuthorAmbiguous: false,
        });

        await service.actOnReport('report-1', 'actor-1', UserRole.Moderator, {
          action: 'hide_content',
          reasonCode: 'harassment',
          note: memberFacingNote,
        });

        expect(applyContentAction).toHaveBeenCalled();
        expect(
          notificationsCreate.mock.calls.find(
            (args) => args[1] === NotificationType.ModerationOutcome,
          ),
        ).toBeUndefined();
        const savedReport = (reports.save.mock.calls as unknown[][]).at(
          -1,
        )?.[0] as Report;
        expect(savedReport.resolutionNotified).not.toContain('member');
      });
    });

    describe('a takedown on a subject nothing reads is refused (ENG-484)', () => {
      it.each([
        ReportSubjectType.Conversation,
        ReportSubjectType.Identity,
        ReportSubjectType.Venue,
      ])('refuses hide_content on a %s report', async (subjectType) => {
        reports.findOne.mockResolvedValue(postReport({ subjectType }));

        await expect(
          service.actOnReport('report-1', 'actor-1', UserRole.Moderator, {
            action: 'hide_content',
            reasonCode: 'harassment',
            note: memberFacingNote,
          }),
        ).rejects.toMatchObject({
          response: {
            statusCode: 400,
            code: 'CONTENT_ACTION_UNSUPPORTED',
            subjectType,
          },
        });
        expect(managerUpdate).not.toHaveBeenCalled();
        expect(auditLogs.save).not.toHaveBeenCalled();
        expect(applyContentAction).not.toHaveBeenCalled();
      });

      it('still lets the moderator dismiss a conversation report', async () => {
        reports.findOne.mockResolvedValue(
          postReport({ subjectType: ReportSubjectType.Conversation }),
        );

        await service.actOnReport('report-1', 'actor-1', UserRole.Moderator, {
          action: 'dismiss',
          reasonCode: 'other',
          note: 'Nothing wrong here.',
        });

        expect(auditLogs.save).toHaveBeenCalledWith(
          expect.objectContaining({ action: 'dismiss' }),
        );
      });

      it('accepts a takedown on a volunteering posting', async () => {
        reports.findOne.mockResolvedValue(
          postReport({
            subjectType: ReportSubjectType.Volunteering,
            subjectId: 'beach-cleanup',
          }),
        );

        await service.actOnReport('report-1', 'actor-1', UserRole.Moderator, {
          action: 'remove_content',
          reasonCode: 'spam',
          note: memberFacingNote,
        });

        expect(applyContentAction).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            subjectType: ReportSubjectType.Volunteering,
            subjectId: 'beach-cleanup',
          }),
        );
      });

      it('accepts a takedown on a room in a housing group', async () => {
        reports.findOne.mockResolvedValue(
          postReport({
            subjectType: ReportSubjectType.GroupListing,
            subjectId: '7f4f6a3e-5b1c-4d2a-9c3e-2a1b0c9d8e7f',
          }),
        );

        await service.actOnReport('report-1', 'actor-1', UserRole.Moderator, {
          action: 'hide_content',
          reasonCode: 'housing_scam',
          note: memberFacingNote,
        });

        expect(applyContentAction).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            subjectType: ReportSubjectType.GroupListing,
            subjectId: '7f4f6a3e-5b1c-4d2a-9c3e-2a1b0c9d8e7f',
          }),
        );
      });

      it('lands a refused row in failed and still actions the rest of a batch', async () => {
        reports.find.mockResolvedValue([
          postReport({ id: 'report-1' }),
          postReport({
            id: 'report-2',
            subjectType: ReportSubjectType.Conversation,
          }),
        ]);

        const result = await service.bulkActOnReports('actor-1', {
          ids: ['report-1', 'report-2'],
          action: 'hide_content',
          reasonCode: 'harassment',
          note: memberFacingNote,
        });

        expect(result.updated).toEqual(['report-1']);
        expect(result.failed).toEqual([
          {
            id: 'report-2',
            reason: matchStringContaining('nothing to hide'),
            code: 'CONTENT_ACTION_UNSUPPORTED',
          },
        ]);
        expect(applyContentAction).toHaveBeenCalledTimes(1);
      });
    });

    describe('an appeal on a content-report decision finds its report', () => {
      const contentRow = (overrides: Partial<ModAuditLog> = {}) => ({
        id: 'log-7',
        reportId: 'report-1',
        actorId: 'mod-1',
        action: 'hide_content',
        targetUserId: 'author-9',
        createdAt: new Date(),
        ...overrides,
      });

      beforeEach(() => {
        reports.find.mockResolvedValue([]);
        appeals.findOne.mockResolvedValue(null);
      });

      it('resolves reportId and severity for a deep-linked action', async () => {
        auditLogs.findOne.mockResolvedValue(contentRow());

        await service.submitAppeal('author-9', {
          actionId: 'log-7',
          reason: 'The post quoted a public article and named nobody.',
        });

        expect(reports.findOne).toHaveBeenCalledWith({
          where: { id: 'report-1' },
        });
        expect(appeals.create).toHaveBeenCalledWith(
          expect.objectContaining({
            actionId: 'log-7',
            reportId: 'report-1',
            severity: ReportSeverity.High,
          }),
        );
      });

      it('resolves the report for the latest decision when no action is named', async () => {
        auditLogs.findOne.mockResolvedValue(contentRow());

        await service.submitAppeal('author-9', {
          reason: 'The post quoted a public article and named nobody.',
        });

        expect(appeals.create).toHaveBeenCalledWith(
          expect.objectContaining({
            actionId: 'log-7',
            reportId: 'report-1',
          }),
        );
      });

      it('refuses a deep link to a decision that names someone else', async () => {
        auditLogs.findOne.mockResolvedValue(
          contentRow({ targetUserId: 'someone-else' }),
        );

        await expect(
          service.submitAppeal('author-9', {
            actionId: 'log-7',
            reason: 'The post quoted a public article and named nobody.',
          }),
        ).rejects.toBeInstanceOf(ForbiddenException);
        expect(reports.findOne).not.toHaveBeenCalled();
        expect(appeals.create).not.toHaveBeenCalled();
      });
    });

    describe('an overturn reaches the member the row names', () => {
      const appealOn = (overrides: Partial<Appeal> = {}): Appeal => ({
        id: 'appeal-1',
        reportId: 'report-1',
        actionId: 'log-1',
        appellantId: 'author-9',
        severity: ReportSeverity.High,
        community: null,
        argument: 'That was not what I wrote.',
        status: AppealStatus.Awaiting,
        decision: null,
        slaDueAt: new Date('2026-01-09T00:00:00.000Z'),
        decidedAt: null,
        createdAt: new Date('2026-01-02T00:00:00.000Z'),
        ...overrides,
      });
      const originalRow = (overrides: Partial<ModAuditLog> = {}) => ({
        id: 'log-1',
        reportId: 'report-1',
        actorId: 'actor-2',
        action: 'restrict',
        targetUserId: 'author-9',
        reasonCode: 'harassment',
        note: null,
        duration: '7d',
        createdAt: new Date('2026-01-01T12:00:00.000Z'),
        ...overrides,
      });

      it('lifts a restriction decided on a content report', async () => {
        appeals.findOne.mockResolvedValue(appealOn());
        auditLogs.findOne.mockResolvedValue(originalRow());

        await service.reviewAppeal('appeal-1', 'actor-1', {
          decision: 'overturn',
          note: 'The restriction was not warranted.',
        });

        expect(managerUpdate).toHaveBeenCalledWith(
          User,
          { id: 'author-9' },
          { restricted: false, restrictedUntil: null },
        );
        expect(auditLogs.save).toHaveBeenCalledWith(
          expect.objectContaining({
            action: 'restriction_lifted',
            targetUserId: 'author-9',
          }),
        );
        expect(auditLogs.save).toHaveBeenCalledWith(
          expect.objectContaining({
            reportId: 'report-1',
            action: 'appeal_overturned',
            targetUserId: 'author-9',
          }),
        );
      });

      it('restores a member suspended by a report-less drawer ban hold', async () => {
        appeals.findOne.mockResolvedValue(
          appealOn({ reportId: null, appellantId: 'author-9' }),
        );
        auditLogs.findOne.mockResolvedValue(
          originalRow({
            reportId: null,
            action: BAN_PENDING_AUDIT_ACTION,
            duration: null,
          }),
        );
        users.findOne.mockResolvedValue({
          id: 'author-9',
          role: UserRole.Member,
          status: UserStatus.Suspended,
        });

        await service.reviewAppeal('appeal-1', 'actor-1', {
          decision: 'overturn',
          note: 'The ban was not warranted.',
        });

        expect(userUpdates()).toContainEqual([
          User,
          { id: 'author-9' },
          expect.objectContaining({ status: UserStatus.Active }),
        ]);
        // Written with no report now, so the drawer shows how it ended.
        expect(auditLogs.save).toHaveBeenCalledWith(
          expect.objectContaining({
            reportId: null,
            action: 'appeal_overturned',
            targetUserId: 'author-9',
          }),
        );
      });

      it('leaves a platform suspension alone when a community ban is overturned', async () => {
        appeals.findOne.mockResolvedValue(appealOn({ reportId: null }));
        auditLogs.findOne.mockResolvedValue(
          originalRow({
            reportId: null,
            action: 'community_ban_applied',
            duration: null,
          }),
        );
        users.findOne.mockResolvedValue({
          id: 'author-9',
          role: UserRole.Member,
          status: UserStatus.Suspended,
        });

        await service.reviewAppeal('appeal-1', 'actor-1', {
          decision: 'overturn',
          note: 'The community ban was not warranted.',
        });

        expect(userUpdates()).toHaveLength(0);
      });

      // ENG-486: the ban-evasion signal written when the ban was ratified says
      // this account is removed, which an overturn makes false.
      it('emits ACCOUNT_REINSTATED when a ban is overturned', async () => {
        appeals.findOne.mockResolvedValue(appealOn());
        auditLogs.findOne.mockResolvedValue(
          originalRow({ action: 'ban', duration: null }),
        );
        users.findOne.mockResolvedValue({
          id: 'author-9',
          role: UserRole.Member,
          status: UserStatus.Suspended,
        });

        await service.reviewAppeal('appeal-1', 'actor-1', {
          decision: 'overturn',
          note: 'The ban was not warranted.',
        });

        expect(eventEmit).toHaveBeenCalledWith(
          ACCOUNT_REINSTATED,
          expect.objectContaining({
            userId: 'author-9',
            removalKind: RemovalKind.PlatformBan,
            communityId: null,
          }),
        );
      });

      it('emits nothing when a ban is upheld', async () => {
        appeals.findOne.mockResolvedValue(appealOn());
        auditLogs.findOne.mockResolvedValue(
          originalRow({ action: 'ban', duration: null }),
        );

        await service.reviewAppeal('appeal-1', 'actor-1', {
          decision: 'uphold',
          note: 'The ban stands.',
        });

        expect(eventEmit).not.toHaveBeenCalledWith(
          ACCOUNT_REINSTATED,
          expect.anything(),
        );
      });
    });
  });
});

// Members-only images (2026-12-02): the drawer never receives a message
// attachment's storage key, which names its uploader; it reads a
// `hasStoredFile` flag and opens the file by report id.
describe('evidenceForReportDrawer', () => {
  const UPLOADER_ID = '11111111-2222-4333-8444-555555555555';
  const STORAGE_KEY = `message-images/${UPLOADER_ID}/66666666-7777-4888-8999-aaaaaaaaaaaa.jpg`;
  const messageSnapshot = (storageKey: string | null) => ({
    type: 'message-snapshot',
    messageId: '7f1c0e2a-3b4d-4e5f-8a9b-0c1d2e3f4a5b',
    body: '',
    senderId: UPLOADER_ID,
    createdAt: '2026-11-20T10:00:00.000Z',
    editedAt: null,
    deletedAtTimeOfReport: false,
    attachment: {
      storageKey,
      fileName: null,
      mimeType: 'image/jpeg',
      sizeBytes: 1024,
      provider: 'upload',
      caption: 'at the beach',
    },
  });

  it('drops the storage key for a hasStoredFile flag and keeps every fact', () => {
    const stored = [messageSnapshot(STORAGE_KEY)];

    const [drawerEntry] = evidenceForReportDrawer(stored) as Array<{
      attachment: Record<string, unknown>;
    }>;

    expect(drawerEntry?.attachment).toEqual({
      fileName: null,
      mimeType: 'image/jpeg',
      sizeBytes: 1024,
      provider: 'upload',
      caption: 'at the beach',
      hasStoredFile: true,
    });
    expect(JSON.stringify(drawerEntry)).not.toContain(STORAGE_KEY);
    // The stored row is left as it was.
    expect(stored[0]?.attachment.storageKey).toBe(STORAGE_KEY);
  });

  it('reads a GIF or sticker snapshot with no stored file as hasStoredFile false', () => {
    const [drawerEntry] = evidenceForReportDrawer([
      messageSnapshot(null),
    ]) as Array<{ attachment: Record<string, unknown> }>;

    expect(drawerEntry?.attachment.hasStoredFile).toBe(false);
    expect(drawerEntry?.attachment).not.toHaveProperty('storageKey');
  });

  it('passes every other evidence entry through unchanged', () => {
    const screenshot = { type: 'screenshot', uploadId: 'upload-1' };
    const withoutAttachment = { ...messageSnapshot(null), attachment: null };

    expect(evidenceForReportDrawer([screenshot, withoutAttachment])).toEqual([
      screenshot,
      withoutAttachment,
    ]);
  });
});
