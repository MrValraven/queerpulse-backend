import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, EntityTarget, In, ObjectLiteral } from 'typeorm';
import { AmbassadorsService } from '../ambassadors/ambassadors.service';
import { DEFAULT_LIST_LIMIT } from '../common/pagination';
import {
  CommunityMember,
  RosterRole,
} from '../communities/entities/community-member.entity';
import {
  DROP_LEAD_ASSIGNMENTS_SQL,
  LOCK_LEADS_OF_ASSIGNEE_SQL,
} from '../leads/lead-assignee-access';
import { dropCulturalTaskAssignmentsOfUser } from '../cultural-production/cultural-task-assignee-access';
import { Invite, InviteStatus } from '../membership/entities/invite.entity';
import { ModAuditLog } from '../moderation/entities/mod-audit-log.entity';
import {
  Report,
  ReportSeverity,
  ReportStatus,
  ReportSubjectType,
} from '../reports/entities/report.entity';
import { Profile } from '../users/entities/profile.entity';
import { User, UserRole, UserStatus } from '../users/entities/user.entity';
import { UserStaffRole } from '../users/entities/user-staff-role.entity';
import { Vouch } from '../vouch/entities/vouch.entity';
import { UsersService } from '../users/users.service';
import { VouchService } from '../vouch/vouch.service';
import {
  AdminMembersService,
  ADMIN_MEMBERS_PAGE_SIZE,
} from './admin-members.service';
import { OfficialMailboxSeatsService } from '../identities/official-mailbox-seats.service';
import { USER_SESSION_REVOKED } from '../chat/session.events';

// The Cultural Production access hook is pinned by its own spec; here only
// the call sites matter, so the hook is a mock answering no dropped task.
jest.mock('../cultural-production/cultural-task-assignee-access', () => ({
  ...jest.requireActual<
    typeof import('../cultural-production/cultural-task-assignee-access')
  >('../cultural-production/cultural-task-assignee-access'),
  dropCulturalTaskAssignmentsOfUser: jest.fn().mockResolvedValue([]),
}));

/** The mocked Cultural Production access hook. */
const dropCulturalTaskAssignmentsMock = jest.mocked(
  dropCulturalTaskAssignmentsOfUser,
);

const DAY_MS = 24 * 60 * 60 * 1000;
const FIXED_NOW = new Date('2026-07-21T12:00:00.000Z');

function daysAgo(days: number): Date {
  return new Date(FIXED_NOW.getTime() - days * DAY_MS);
}

/** Only the fields this service actually reads off a `Profile` row — the rest
 *  is irrelevant to it and left off deliberately. */
function makeProfile(overrides: Partial<Profile> = {}): Profile {
  return {
    userId: 'user-ines',
    slug: 'ines-martins',
    firstName: 'Inês',
    lastName: 'Martins',
    pronouns: 'she/her',
    tagline: 'Softly, together.',
    avatarUrl: null,
    verified: true,
    joinedAt: daysAgo(200),
    ...overrides,
  } as unknown as Profile;
}

function makeReport(overrides: Partial<Report> = {}): Report {
  return {
    id: 'report-1',
    subjectType: ReportSubjectType.Member,
    subjectId: 'user-ines',
    reasonCode: 'harassment',
    detail: 'Repeated targeting in the thread.',
    anonymous: false,
    contactEmail: null,
    anonymousReporterKey: null,
    evidence: null,
    severity: ReportSeverity.High,
    slaDueAt: daysAgo(-1),
    status: ReportStatus.Open,
    reporterId: 'user-reporter',
    assignedModeratorId: null,
    assignedAt: null,
    resolvedAt: null,
    resolutionActorId: null,
    resolutionAction: null,
    resolutionDuration: null,
    resolutionNote: null,
    resolutionNotified: null,
    createdAt: daysAgo(2),
    ...overrides,
  };
}

type QueryBuilderStub = Record<string, jest.Mock>;

const CHAINED_BUILDER_METHODS = [
  'select',
  'addSelect',
  'from',
  'innerJoin',
  'where',
  'andWhere',
  'groupBy',
  'orderBy',
  'addOrderBy',
  'skip',
  'take',
];

/** Stubs the fluent `createQueryBuilder` chain: every builder method returns
 *  the builder itself; the three possible terminal methods each resolve to
 *  whatever is passed in (defaulting to "no rows"), since which terminal
 *  method a given call site uses depends on the query. */
function makeQueryBuilderStub(
  terminals: {
    getMany?: unknown[];
    getManyAndCount?: [unknown[], number];
    getRawMany?: unknown[];
  } = {},
): QueryBuilderStub {
  const queryBuilder: QueryBuilderStub = {};
  for (const chainedMethod of CHAINED_BUILDER_METHODS) {
    queryBuilder[chainedMethod] = jest.fn().mockReturnValue(queryBuilder);
  }
  queryBuilder.getMany = jest.fn().mockResolvedValue(terminals.getMany ?? []);
  queryBuilder.getManyAndCount = jest
    .fn()
    .mockResolvedValue(terminals.getManyAndCount ?? [[], 0]);
  queryBuilder.getRawMany = jest
    .fn()
    .mockResolvedValue(terminals.getRawMany ?? []);
  return queryBuilder;
}

describe('AdminMembersService', () => {
  let service: AdminMembersService;
  let profiles: {
    find: jest.Mock;
    findOne: jest.Mock;
    createQueryBuilder: jest.Mock;
  };
  let users: { find: jest.Mock; findOne: jest.Mock };
  let vouches: {
    find: jest.Mock;
    count: jest.Mock;
    createQueryBuilder: jest.Mock;
    // `loadTopVouchers` builds its bounded window query through the repo's
    // EntityManager (`this.vouches.manager.createQueryBuilder()`), so the mock
    // repo needs a `manager` with its own builder stub.
    manager: { createQueryBuilder: jest.Mock };
  };
  let communityMembers: { createQueryBuilder: jest.Mock };
  let reports: { find: jest.Mock; createQueryBuilder: jest.Mock };
  let modAuditLogs: { find: jest.Mock };
  let staffRoles: { find: jest.Mock };
  // `getMember` counts the member's still-usable invites
  // (`pendingInviteCount`).
  let invites: { count: jest.Mock };
  let vouchService: { getVouchCounts: jest.Mock; getVouchCount: jest.Mock };
  // The last-admin guard counts the OTHER active admins through
  // `UsersService.countOtherActiveAdmins`, inside the demotion's own
  // transaction. One by default, so an ordinary role change is never the
  // last-admin case.
  let usersService: { countOtherActiveAdmins: jest.Mock };
  let dataSource: { transaction: jest.Mock };
  // ENG-457: losing the `partnerships` grant or the admin tier releases the
  // member's staff seat in the ambassadors circle.
  let ambassadorsService: { releaseStaffSeat: jest.Mock };
  let officialMailboxSeats: { resyncStaff: jest.Mock };
  let eventEmitter: { emit: jest.Mock };

  // The repos as seen through `manager.getRepository(...)` inside
  // `dataSource.transaction` — separate mocks from the top-level injected
  // repos above, since `updateRole`/`grantStaffRole`/`revokeStaffRole` all do
  // their reads/writes through the transactional `EntityManager`, not the
  // constructor-injected repositories.
  let transactionUsers: {
    findOne: jest.Mock;
    update: jest.Mock;
    count: jest.Mock;
  };
  let transactionStaffRoles: {
    findOne: jest.Mock;
    find: jest.Mock;
    create: jest.Mock;
    save: jest.Mock;
    delete: jest.Mock;
  };
  let transactionAuditLogs: { create: jest.Mock; save: jest.Mock };
  // Raw SQL on the transactional `EntityManager`: the house Music co-host
  // seat lock and the seat removal (`house-music-events.ts`).
  let transactionQuery: jest.Mock;

  beforeEach(async () => {
    jest.useFakeTimers().setSystemTime(FIXED_NOW);

    profiles = {
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn(),
      createQueryBuilder: jest.fn(() => makeQueryBuilderStub()),
    };
    users = {
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue(null),
    };
    vouches = {
      find: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      createQueryBuilder: jest.fn(() => makeQueryBuilderStub()),
      manager: {
        createQueryBuilder: jest.fn(() => makeQueryBuilderStub()),
      },
    };
    communityMembers = {
      createQueryBuilder: jest.fn(() => makeQueryBuilderStub()),
    };
    reports = {
      find: jest.fn().mockResolvedValue([]),
      createQueryBuilder: jest.fn(() => makeQueryBuilderStub()),
    };
    modAuditLogs = { find: jest.fn().mockResolvedValue([]) };
    staffRoles = { find: jest.fn().mockResolvedValue([]) };
    invites = { count: jest.fn().mockResolvedValue(0) };
    vouchService = {
      getVouchCounts: jest.fn().mockResolvedValue(new Map()),
      getVouchCount: jest.fn().mockResolvedValue(0),
    };
    usersService = { countOtherActiveAdmins: jest.fn().mockResolvedValue(1) };
    ambassadorsService = {
      releaseStaffSeat: jest.fn().mockResolvedValue(undefined),
    };
    officialMailboxSeats = {
      resyncStaff: jest.fn().mockResolvedValue(undefined),
    };

    transactionUsers = {
      findOne: jest.fn().mockResolvedValue(null),
      update: jest.fn().mockResolvedValue(undefined),
      count: jest.fn().mockResolvedValue(0),
    };
    transactionStaffRoles = {
      findOne: jest.fn().mockResolvedValue(null),
      find: jest.fn().mockResolvedValue([]),
      create: jest.fn((row: unknown) => row),
      save: jest.fn().mockResolvedValue(undefined),
      delete: jest.fn().mockResolvedValue({ affected: 0 }),
    };
    transactionAuditLogs = {
      create: jest.fn((row: unknown) => row),
      save: jest.fn().mockResolvedValue(undefined),
    };
    transactionQuery = jest.fn().mockResolvedValue([]);

    eventEmitter = { emit: jest.fn() };

    // `updateRole`/`grantStaffRole`/`revokeStaffRole` are the only methods
    // that open a transaction. This stub runs the callback for real against a
    // fake `EntityManager` whose `getRepository` resolves to whichever of the
    // three transactional repo stubs above matches the entity class asked
    // for — the same three entities every one of those methods touches.
    dataSource = {
      transaction: jest.fn(
        async (
          runInTransaction: (manager: {
            query: jest.Mock;
            getRepository: (entity: EntityTarget<ObjectLiteral>) => unknown;
          }) => Promise<unknown>,
        ) =>
          runInTransaction({
            query: transactionQuery,
            getRepository: (entity: EntityTarget<ObjectLiteral>) => {
              if (entity === User) return transactionUsers;
              if (entity === UserStaffRole) return transactionStaffRoles;
              if (entity === ModAuditLog) return transactionAuditLogs;
              const entityName =
                typeof entity === 'function' ? entity.name : 'unknown';
              throw new Error(
                `Unexpected repository requested in transaction stub: ${entityName}`,
              );
            },
          }),
      ),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AdminMembersService,
        { provide: getRepositoryToken(Profile), useValue: profiles },
        { provide: getRepositoryToken(User), useValue: users },
        { provide: getRepositoryToken(Vouch), useValue: vouches },
        {
          provide: getRepositoryToken(CommunityMember),
          useValue: communityMembers,
        },
        { provide: getRepositoryToken(Report), useValue: reports },
        { provide: getRepositoryToken(ModAuditLog), useValue: modAuditLogs },
        { provide: getRepositoryToken(UserStaffRole), useValue: staffRoles },
        { provide: getRepositoryToken(Invite), useValue: invites },
        { provide: VouchService, useValue: vouchService },
        { provide: UsersService, useValue: usersService },
        { provide: DataSource, useValue: dataSource },
        { provide: AmbassadorsService, useValue: ambassadorsService },
        {
          provide: OfficialMailboxSeatsService,
          useValue: officialMailboxSeats,
        },
        { provide: EventEmitter2, useValue: eventEmitter },
      ],
    }).compile();

    service = module.get(AdminMembersService);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  describe('list', () => {
    it('returns a paginated envelope with each row adapted into a card', async () => {
      const profileRow = makeProfile();
      profiles.createQueryBuilder.mockReturnValue(
        makeQueryBuilderStub({ getManyAndCount: [[profileRow], 1] }),
      );
      // Every other grouped query is stubbed to "no rows" per the harness
      // note in the task brief — this test only exercises the envelope shape
      // and the vouch-count wiring, not every batched aggregate.
      vouches.createQueryBuilder.mockReturnValue(
        makeQueryBuilderStub({ getMany: [] }),
      );
      reports.createQueryBuilder.mockReturnValue(
        makeQueryBuilderStub({ getRawMany: [] }),
      );
      communityMembers.createQueryBuilder.mockReturnValue(
        makeQueryBuilderStub({ getRawMany: [] }),
      );
      vouchService.getVouchCounts.mockResolvedValue(
        new Map([[profileRow.userId, 3]]),
      );

      const result = await service.list({ page: 1 });

      expect(result.total).toBe(1);
      expect(result.page).toBe(1);
      expect(result.pageSize).toBe(ADMIN_MEMBERS_PAGE_SIZE);
      expect(result.items).toHaveLength(1);
      expect(result.items[0]).toMatchObject({
        slug: 'ines-martins',
        name: 'Inês Martins',
        initials: 'IM',
        vouchCount: 3,
      });
    });

    it('withholds the open report count on the viewer’s own row (SEC-31)', async () => {
      const viewerRow = makeProfile();
      const otherRow = makeProfile({
        userId: 'user-bea',
        slug: 'bea-lopes',
        firstName: 'Bea',
        lastName: 'Lopes',
      });
      profiles.createQueryBuilder.mockReturnValue(
        makeQueryBuilderStub({ getManyAndCount: [[viewerRow, otherRow], 2] }),
      );
      vouches.createQueryBuilder.mockReturnValue(
        makeQueryBuilderStub({ getMany: [] }),
      );
      reports.createQueryBuilder.mockReturnValue(
        makeQueryBuilderStub({ getRawMany: [] }),
      );
      communityMembers.createQueryBuilder.mockReturnValue(
        makeQueryBuilderStub({ getRawMany: [] }),
      );
      vouchService.getVouchCounts.mockResolvedValue(new Map());

      const result = await service.list({ page: 1 }, viewerRow.userId);

      expect(
        result.items.map((card) => [card.slug, card.openReportCount]),
      ).toEqual([
        ['ines-martins', null],
        ['bea-lopes', 0],
      ]);
    });

    it('excludes spaces (subcommunities) from each card’s community names', async () => {
      const profileRow = makeProfile();
      profiles.createQueryBuilder.mockReturnValue(
        makeQueryBuilderStub({ getManyAndCount: [[profileRow], 1] }),
      );
      vouches.createQueryBuilder.mockReturnValue(
        makeQueryBuilderStub({ getMany: [] }),
      );
      reports.createQueryBuilder.mockReturnValue(
        makeQueryBuilderStub({ getRawMany: [] }),
      );
      const membershipQueryBuilder = makeQueryBuilderStub({ getRawMany: [] });
      communityMembers.createQueryBuilder.mockReturnValue(
        membershipQueryBuilder,
      );
      vouchService.getVouchCounts.mockResolvedValue(new Map());

      await service.list({ page: 1 });

      expect(membershipQueryBuilder.andWhere).toHaveBeenCalledWith(
        'community.parent_id IS NULL',
      );
    });

    it('matches a name search on the server, folded and with LIKE wildcards escaped', async () => {
      const profileQueryBuilder = makeQueryBuilderStub({
        getManyAndCount: [[], 0],
      });
      profiles.createQueryBuilder.mockReturnValue(profileQueryBuilder);

      await service.list({ q: '  Joao_%  ' });

      const andWhereCalls = (profileQueryBuilder.andWhere?.mock.calls ??
        []) as [string, unknown][];
      const searchCall = andWhereCalls.find(([clause]) =>
        clause.includes(':searchTerm'),
      );
      expect(searchCall).toBeDefined();
      const [clause, parameters] = searchCall ?? ['', undefined];
      expect(clause).toContain('"profile"."first_name"');
      expect(clause).toContain('"profile"."pronouns"');
      expect(clause).toContain('translate(');
      expect(clause).toContain("ESCAPE '\\'");
      expect(parameters).toEqual({ searchTerm: '%Joao\\_\\%%' });
    });

    it('adds no search clause for a blank query', async () => {
      const profileQueryBuilder = makeQueryBuilderStub({
        getManyAndCount: [[], 0],
      });
      profiles.createQueryBuilder.mockReturnValue(profileQueryBuilder);

      await service.list({ q: '   ' });

      expect(profileQueryBuilder.andWhere).not.toHaveBeenCalled();
    });

    it('orders by first then last name with a userId tiebreaker by default', async () => {
      const profileQueryBuilder = makeQueryBuilderStub({
        getManyAndCount: [[], 0],
      });
      profiles.createQueryBuilder.mockReturnValue(profileQueryBuilder);

      await service.list({});

      expect(profileQueryBuilder.orderBy).toHaveBeenCalledTimes(1);
      expect(profileQueryBuilder.orderBy).toHaveBeenCalledWith(
        'profile.firstName',
        'ASC',
      );
      expect(profileQueryBuilder.addOrderBy?.mock.calls).toEqual([
        ['profile.lastName', 'ASC'],
        ['profile.userId', 'ASC'],
      ]);
    });

    it('orders by join date, newest first, for sort newest', async () => {
      const profileQueryBuilder = makeQueryBuilderStub({
        getManyAndCount: [[], 0],
      });
      profiles.createQueryBuilder.mockReturnValue(profileQueryBuilder);

      await service.list({ sort: 'newest' });

      expect(profileQueryBuilder.orderBy).toHaveBeenCalledTimes(1);
      expect(profileQueryBuilder.orderBy).toHaveBeenCalledWith(
        'profile.joinedAt',
        'DESC',
      );
      expect(profileQueryBuilder.addOrderBy?.mock.calls).toEqual([
        ['profile.userId', 'ASC'],
      ]);
    });

    it('defaults to page 1 and returns an empty envelope with no members', async () => {
      profiles.createQueryBuilder.mockReturnValue(
        makeQueryBuilderStub({ getManyAndCount: [[], 0] }),
      );

      const result = await service.list({});

      expect(result).toEqual({
        items: [],
        total: 0,
        page: 1,
        pageSize: ADMIN_MEMBERS_PAGE_SIZE,
      });
      // No member rows means none of the per-page aggregate queries should
      // ever run.
      expect(vouchService.getVouchCounts).not.toHaveBeenCalled();
      expect(vouches.createQueryBuilder).not.toHaveBeenCalled();
      expect(reports.createQueryBuilder).not.toHaveBeenCalled();
      expect(communityMembers.createQueryBuilder).not.toHaveBeenCalled();
    });
  });

  describe('listFlagged', () => {
    it('returns an empty list when nobody has an open report or is suspended', async () => {
      reports.find.mockResolvedValue([]);
      users.find.mockResolvedValue([]);

      await expect(service.listFlagged()).resolves.toEqual([]);
      // No candidate userId was ever discovered, so the profile lookup that
      // would build the flagged cards never needs to run.
      expect(profiles.find).not.toHaveBeenCalled();
    });

    it('flags a suspended member even with no open reports, as frozen', async () => {
      reports.find.mockResolvedValue([]);
      users.find.mockResolvedValue([{ id: 'user-suspended' }]);
      profiles.find.mockResolvedValue([
        makeProfile({ userId: 'user-suspended', slug: 'kai-devon' }),
      ]);

      const [flaggedMember] = await service.listFlagged();

      expect(flaggedMember!.slug).toBe('kai-devon');
      expect(flaggedMember!.openReportCount).toBe(0);
      // Suspended with no open reports left driving it reads as frozen, per
      // the documented heuristic in the service.
      expect(flaggedMember!.moderationState).toBe('frozen');
    });

    it('leaves the viewing staff member out of their own flagged queue (SEC-31)', async () => {
      reports.find.mockResolvedValue([]);
      users.find.mockResolvedValue([
        { id: 'user-staff' },
        { id: 'user-other' },
      ]);
      profiles.find.mockResolvedValue([
        makeProfile({ userId: 'user-other', slug: 'other-member' }),
      ]);

      await service.listFlagged('user-staff');
      // The viewer never reaches the profile read, so no row of theirs can.
      expect(profiles.find).toHaveBeenLastCalledWith({
        where: { userId: In(['user-other']) },
      });

      await service.listFlagged('user-colleague');
      expect(profiles.find).toHaveBeenLastCalledWith({
        where: { userId: In(['user-staff', 'user-other']) },
      });
    });

    it("discovers a member by their reports' subjectId (slug), and surfaces the most frequent reason and latest detail", async () => {
      const flaggedProfile = makeProfile({
        userId: 'user-devon',
        slug: 'devon-rae',
      });
      // Newest first, mirroring the service's `order: { createdAt: 'DESC' }`.
      reports.find.mockResolvedValue([
        makeReport({
          id: 'report-new',
          subjectId: 'devon-rae',
          reasonCode: 'harassment',
          detail: 'Second complaint, same reason.',
          createdAt: daysAgo(1),
        }),
        makeReport({
          id: 'report-old',
          subjectId: 'devon-rae',
          reasonCode: 'harassment',
          detail: 'First complaint.',
          createdAt: daysAgo(5),
        }),
      ]);
      users.find.mockResolvedValue([]);
      profiles.find.mockResolvedValue([flaggedProfile]);

      const [flaggedMember] = await service.listFlagged();

      expect(flaggedMember!.slug).toBe('devon-rae');
      expect(flaggedMember!.openReportCount).toBe(2);
      expect(flaggedMember!.topReasonCode).toBe('harassment');
      expect(flaggedMember!.latestReportDetail).toBe(
        'Second complaint, same reason.',
      );
      // Neither suspended nor frozen — just under active review.
      expect(flaggedMember!.moderationState).toBe('under_review');
    });
  });

  describe('getMember', () => {
    it('404s on an unknown slug or id', async () => {
      profiles.findOne.mockResolvedValue(null);

      await expect(service.getMember('nobody')).rejects.toThrow(
        NotFoundException,
      );
      expect(profiles.findOne).toHaveBeenCalledWith({
        where: [{ slug: 'nobody' }],
      });
    });

    it('assembles the detail view for a known member', async () => {
      const profile = makeProfile();
      profiles.findOne.mockResolvedValue(profile);
      vouchService.getVouchCount.mockResolvedValue(5);
      vouches.find.mockResolvedValue([]);
      reports.find.mockResolvedValue([]);
      const membershipQueryBuilder = makeQueryBuilderStub({
        getRawMany: [{ role: RosterRole.Member, name: 'Circle of Care' }],
      });
      communityMembers.createQueryBuilder.mockReturnValue(
        membershipQueryBuilder,
      );

      const result = await service.getMember('ines-martins');

      expect(result.slug).toBe('ines-martins');
      expect(result.vouchCount).toBe(5);
      expect(result.communities).toEqual([
        { name: 'Circle of Care', role: 'member' },
      ]);
      // No open reports and a verified profile both synthesize a "good"
      // timeline entry.
      expect(
        result.moderationTimeline.some((entry) => entry.action === 'verified'),
      ).toBe(true);
      expect(
        result.moderationTimeline.some(
          (entry) => entry.action === 'no_reports',
        ),
      ).toBe(true);
    });

    it('excludes spaces (subcommunities) from the communities list', async () => {
      const profile = makeProfile();
      profiles.findOne.mockResolvedValue(profile);
      vouchService.getVouchCount.mockResolvedValue(0);
      vouches.find.mockResolvedValue([]);
      reports.find.mockResolvedValue([]);
      const membershipQueryBuilder = makeQueryBuilderStub({ getRawMany: [] });
      communityMembers.createQueryBuilder.mockReturnValue(
        membershipQueryBuilder,
      );

      await service.getMember('ines-martins');

      expect(membershipQueryBuilder.andWhere).toHaveBeenCalledWith(
        'community.parent_id IS NULL',
      );
    });

    describe('a staff member opening their own page (SEC-31)', () => {
      interface AuditFindArgs {
        where: { reportId?: unknown };
      }

      function seedReportAndAuditRows(): void {
        profiles.findOne.mockResolvedValue(makeProfile());
        reports.find.mockResolvedValue([makeReport()]);
        modAuditLogs.find.mockImplementation((options: AuditFindArgs) =>
          Promise.resolve(
            options.where.reportId !== undefined
              ? [
                  {
                    id: 'audit-report-scoped',
                    reportId: 'report-1',
                    actorId: null,
                    action: 'dismiss',
                    reasonCode: null,
                    note: 'Reporter says it happened twice.',
                    createdAt: daysAgo(2),
                  },
                ]
              : [
                  {
                    id: 'audit-report-sanction',
                    reportId: 'report-1',
                    actorId: null,
                    action: 'warn',
                    reasonCode: 'harassment',
                    note: null,
                    createdAt: daysAgo(1),
                  },
                  {
                    id: 'audit-role-change',
                    reportId: null,
                    actorId: null,
                    action: 'role_changed',
                    reasonCode: null,
                    note: null,
                    createdAt: daysAgo(3),
                  },
                  {
                    id: 'audit-citation',
                    reportId: null,
                    actorId: null,
                    action: 'evidence_cited',
                    reasonCode: null,
                    note: 'Cited from the trust network.',
                    createdAt: daysAgo(4),
                  },
                ],
          ),
        );
      }

      it('leaves out the reports about them and every report-linked audit row', async () => {
        seedReportAndAuditRows();

        const result = await service.getMember('ines-martins', 'user-ines');

        expect(result.openReportCount).toBe(0);
        const reportLinkedEntries = result.moderationTimeline.filter(
          (entry) => entry.reportId !== null,
        );
        expect(reportLinkedEntries).toEqual([]);
        expect(
          result.moderationTimeline.some(
            (entry) => entry.action === 'role_changed',
          ),
        ).toBe(true);
        // The withheld count makes no "no reports" claim either.
        expect(
          result.moderationTimeline.some(
            (entry) => entry.action === 'no_reports',
          ),
        ).toBe(false);
        // A citation against them is evidence too, so it stays out.
        expect(
          result.moderationTimeline.some(
            (entry) => entry.action === 'evidence_cited',
          ),
        ).toBe(false);
      });

      it('shows a colleague the same page in full', async () => {
        seedReportAndAuditRows();

        const result = await service.getMember(
          'ines-martins',
          'user-colleague',
        );

        expect(result.openReportCount).toBe(1);
        expect(
          result.moderationTimeline.filter((entry) => entry.reportId !== null)
            .length,
        ).toBe(2);
        expect(
          result.moderationTimeline.some(
            (entry) => entry.action === 'evidence_cited',
          ),
        ).toBe(true);
      });
    });

    it('defaults invite access to on with no pending invites', async () => {
      profiles.findOne.mockResolvedValue(makeProfile());

      const result = await service.getMember('ines-martins');

      expect(result.hasInviteAccess).toBe(true);
      expect(result.pendingInviteCount).toBe(0);
    });

    it('passes paused invite access and the pending invite count through', async () => {
      profiles.findOne.mockResolvedValue(makeProfile());
      users.findOne.mockResolvedValue({
        id: 'user-ines',
        role: UserRole.Member,
        isSystem: false,
        email: null,
        hasInviteAccess: false,
      });
      invites.count.mockResolvedValue(3);

      const result = await service.getMember('ines-martins');

      expect(result.hasInviteAccess).toBe(false);
      expect(result.pendingInviteCount).toBe(3);
      expect(invites.count).toHaveBeenCalledWith({
        where: expect.objectContaining({
          inviterId: 'user-ines',
          status: InviteStatus.Pending,
        }) as unknown,
      });
    });
  });

  describe('listStaffRoster', () => {
    /** A roster user as the service reads it: the tier, the state, the join
     *  date and the profile relation. */
    function makeRosterUser(
      overrides: {
        id?: string;
        role?: UserRole;
        status?: UserStatus;
        profile?: Partial<Profile> | null;
      } = {},
    ): User {
      const userId = overrides.id ?? 'user-ines';
      return {
        id: userId,
        role: overrides.role ?? UserRole.Member,
        status: overrides.status ?? UserStatus.Active,
        isSystem: false,
        createdAt: daysAgo(300),
        profile:
          overrides.profile === null
            ? null
            : makeProfile({
                userId,
                photoVisible: true,
                ...overrides.profile,
              }),
      } as unknown as User;
    }

    function makeGrantRow(userId: string, role: string, grantedDaysAgo = 10) {
      return { userId, role, grantedAt: daysAgo(grantedDaysAgo) };
    }

    it('returns one row per person across tiers and grant holders, sorted admins, moderators, members, then by name', async () => {
      staffRoles.find.mockResolvedValue([
        makeGrantRow('user-admin', 'communities'),
        makeGrantRow('user-member-zoe', 'housing_moderator'),
        makeGrantRow('user-member-ana', 'magazine_writer'),
      ]);
      users.find
        .mockResolvedValueOnce([
          makeRosterUser({
            id: 'user-moderator',
            role: UserRole.Moderator,
            profile: { slug: 'mo-reyes', firstName: 'Mo', lastName: 'Reyes' },
          }),
          makeRosterUser({
            id: 'user-admin',
            role: UserRole.Admin,
            profile: { slug: 'sam-ortiz', firstName: 'Sam', lastName: 'Ortiz' },
          }),
        ])
        .mockResolvedValueOnce([
          makeRosterUser({
            id: 'user-member-zoe',
            profile: { slug: 'zoe-lima', firstName: 'Zoe', lastName: 'Lima' },
          }),
          makeRosterUser({
            id: 'user-member-ana',
            profile: { slug: 'ana-silva', firstName: 'Ana', lastName: 'Silva' },
          }),
        ]);

      const roster = await service.listStaffRoster();

      expect(roster.map((rosterRow) => rosterRow.slug)).toEqual([
        'sam-ortiz',
        'mo-reyes',
        'ana-silva',
        'zoe-lima',
      ]);
      // The admin holding a grant matches the tier read and the grant table,
      // and still appears once, carrying both.
      expect(roster[0]).toEqual({
        id: 'user-admin',
        slug: 'sam-ortiz',
        firstName: 'Sam',
        lastName: 'Ortiz',
        avatarUrl: null,
        platformRole: 'admin',
        status: 'active',
        joinedAt: daysAgo(300).toISOString(),
        grants: [{ role: 'communities', grantedAt: daysAgo(10).toISOString() }],
      });
      // An unbadged grant (`magazine_writer`) still earns a roster row.
      expect(roster[2]!.grants).toEqual([
        { role: 'magazine_writer', grantedAt: daysAgo(10).toISOString() },
      ]);
      expect(roster[1]!.grants).toEqual([]);
    });

    it('looks up only the grant holders the tier read did not already return, in one batched query', async () => {
      staffRoles.find.mockResolvedValue([
        makeGrantRow('user-admin', 'editorial'),
        makeGrantRow('user-member', 'resource_curator'),
      ]);
      users.find
        .mockResolvedValueOnce([
          makeRosterUser({ id: 'user-admin', role: UserRole.Admin }),
        ])
        .mockResolvedValueOnce([
          makeRosterUser({
            id: 'user-member',
            profile: { slug: 'river-day' },
          }),
        ]);

      await service.listStaffRoster();

      expect(users.find).toHaveBeenCalledTimes(2);
      expect(users.find).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          where: { id: In(['user-member']), isSystem: false },
        }),
      );
    });

    it('skips the holder lookup entirely when every grant holder is already on a tier', async () => {
      staffRoles.find.mockResolvedValue([
        makeGrantRow('user-moderator', 'directory_moderator'),
      ]);
      users.find.mockResolvedValueOnce([
        makeRosterUser({ id: 'user-moderator', role: UserRole.Moderator }),
      ]);

      await service.listStaffRoster();

      expect(users.find).toHaveBeenCalledTimes(1);
    });

    it('caps each population, keeps every status, and excludes house accounts', async () => {
      await service.listStaffRoster();

      expect(staffRoles.find).toHaveBeenCalledWith(
        expect.objectContaining({ take: DEFAULT_LIST_LIMIT }),
      );
      // The exact `where` (no `status` key): a suspended or deactivated person
      // still holding power must stay visible to the admin deciding what to
      // revoke.
      expect(users.find).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            role: In([UserRole.Moderator, UserRole.Admin]),
            isSystem: false,
          },
          take: DEFAULT_LIST_LIMIT,
        }),
      );
    });

    it('serves suspended and deactivated staff with their status', async () => {
      users.find.mockResolvedValueOnce([
        makeRosterUser({
          id: 'user-suspended',
          role: UserRole.Moderator,
          status: UserStatus.Suspended,
          profile: { slug: 'kai-devon', firstName: 'Kai' },
        }),
        makeRosterUser({
          id: 'user-paused',
          role: UserRole.Moderator,
          status: UserStatus.Deactivated,
          profile: { slug: 'lee-park', firstName: 'Lee' },
        }),
      ]);

      const roster = await service.listStaffRoster();

      expect(
        roster.map((rosterRow) => [rosterRow.slug, rosterRow.status]),
      ).toEqual([
        ['kai-devon', 'suspended'],
        ['lee-park', 'deactivated'],
      ]);
    });

    it('orders grants by the registry and drops role strings this build does not know', async () => {
      staffRoles.find.mockResolvedValue([
        makeGrantRow('user-member', 'partnerships', 1),
        makeGrantRow('user-member', 'retired_role', 2),
        makeGrantRow('user-member', 'magazine_editor', 3),
        makeGrantRow('user-member', 'housing_moderator', 4),
      ]);
      users.find
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([makeRosterUser({ id: 'user-member' })]);

      const [rosterRow] = await service.listStaffRoster();

      expect(rosterRow!.grants.map((grant) => grant.role)).toEqual([
        'magazine_editor',
        'housing_moderator',
        'partnerships',
      ]);
    });

    it('leaves off a member whose only grant rows are unknown role strings', async () => {
      staffRoles.find.mockResolvedValue([
        makeGrantRow('user-member', 'retired_role'),
      ]);
      users.find.mockResolvedValueOnce([]);

      await expect(service.listStaffRoster()).resolves.toEqual([]);
      expect(users.find).toHaveBeenCalledTimes(1);
    });

    it('hides the avatar of a member who turned their photo off, and serves it otherwise', async () => {
      users.find.mockResolvedValueOnce([
        makeRosterUser({
          id: 'user-visible',
          role: UserRole.Admin,
          profile: {
            slug: 'ana-visible',
            firstName: 'Ana',
            avatarUrl: 'https://lh3.googleusercontent.com/ana',
            photoVisible: true,
          },
        }),
        makeRosterUser({
          id: 'user-hidden',
          role: UserRole.Admin,
          profile: {
            slug: 'bea-hidden',
            firstName: 'Bea',
            avatarUrl: 'https://lh3.googleusercontent.com/bea',
            photoVisible: false,
          },
        }),
      ]);

      const roster = await service.listStaffRoster();

      expect(roster.map((rosterRow) => rosterRow.avatarUrl)).toEqual([
        'https://lh3.googleusercontent.com/ana',
        null,
      ]);
    });

    it('skips anyone without a profile row', async () => {
      users.find.mockResolvedValueOnce([
        makeRosterUser({
          id: 'user-no-profile',
          role: UserRole.Admin,
          profile: null,
        }),
        makeRosterUser({ id: 'user-admin', role: UserRole.Admin }),
      ]);

      const roster = await service.listStaffRoster();

      expect(roster.map((rosterRow) => rosterRow.id)).toEqual(['user-admin']);
    });
  });

  describe('grantStaffRole', () => {
    it("inserts a user_staff_roles row and writes a 'staff_role_granted' audit log", async () => {
      profiles.findOne.mockResolvedValue(makeProfile());
      transactionUsers.findOne.mockResolvedValue({
        id: 'user-ines',
        isSystem: false,
      });
      transactionStaffRoles.findOne.mockResolvedValue(null); // not already held
      transactionStaffRoles.find.mockResolvedValue([
        { role: 'magazine_editor' },
      ]);

      const result = await service.grantStaffRole(
        'user-admin',
        'ines-martins',
        'magazine_editor',
      );

      expect(transactionStaffRoles.save).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'user-ines',
          role: 'magazine_editor',
          grantedById: 'user-admin',
        }),
      );
      expect(transactionAuditLogs.save).toHaveBeenCalledWith(
        expect.objectContaining({
          reportId: null,
          actorId: 'user-admin',
          action: 'staff_role_granted',
          note: 'magazine_editor',
        }),
      );
      expect(result).toEqual({
        userId: 'user-ines',
        slug: 'ines-martins',
        staffRoles: ['magazine_editor'],
      });
    });

    it('throws ForbiddenException for an isSystem house account, without writing anything', async () => {
      profiles.findOne.mockResolvedValue(makeProfile());
      transactionUsers.findOne.mockResolvedValue({
        id: 'user-ines',
        isSystem: true,
      });

      await expect(
        service.grantStaffRole('user-admin', 'ines-martins', 'magazine_editor'),
      ).rejects.toThrow(ForbiddenException);
      expect(transactionStaffRoles.save).not.toHaveBeenCalled();
      expect(transactionAuditLogs.save).not.toHaveBeenCalled();
    });

    it('is idempotent — granting an already-held role writes no duplicate row and no second audit entry', async () => {
      profiles.findOne.mockResolvedValue(makeProfile());
      transactionUsers.findOne.mockResolvedValue({
        id: 'user-ines',
        isSystem: false,
      });
      transactionStaffRoles.findOne.mockResolvedValue({
        id: 'grant-1',
        userId: 'user-ines',
        role: 'magazine_editor',
      });
      transactionStaffRoles.find.mockResolvedValue([
        { role: 'magazine_editor' },
      ]);

      const result = await service.grantStaffRole(
        'user-admin',
        'ines-martins',
        'magazine_editor',
      );

      expect(transactionStaffRoles.save).not.toHaveBeenCalled();
      expect(transactionAuditLogs.save).not.toHaveBeenCalled();
      expect(result.staffRoles).toEqual(['magazine_editor']);
    });

    it('refuses to grant a staff role to a member under an active restriction (SEC-146)', async () => {
      profiles.findOne.mockResolvedValue(makeProfile());
      transactionUsers.findOne.mockResolvedValue({
        id: 'user-ines',
        isSystem: false,
        restricted: true,
        restrictedUntil: new Date(Date.now() + 24 * 60 * 60 * 1000),
      });
      transactionStaffRoles.findOne.mockResolvedValue(null); // not already held

      await expect(
        service.grantStaffRole('user-admin', 'ines-martins', 'magazine_editor'),
      ).rejects.toMatchObject({
        response: { code: 'PROMOTION_TARGET_RESTRICTED' },
      });
      expect(transactionStaffRoles.save).not.toHaveBeenCalled();
      expect(transactionAuditLogs.save).not.toHaveBeenCalled();
    });

    describe('house Music co-host seats', () => {
      const removedSeatRows = [
        {
          event_id: 'event-night-one',
          event_slug: 'house-night-one',
          event_title: 'House Night One',
        },
        {
          event_id: 'event-night-two',
          event_slug: 'house-night-two',
          event_title: 'House Night Two',
        },
      ];

      function isSeatLockQuery(sql: unknown): boolean {
        return typeof sql === 'string' && sql.includes('pg_advisory_xact_lock');
      }

      function auditActionsSaved(): unknown[] {
        return transactionAuditLogs.save.mock.calls.map(
          ([savedRow]: [{ action?: string }]) => savedRow?.action,
        );
      }

      beforeEach(() => {
        profiles.findOne.mockResolvedValue(makeProfile());
        transactionUsers.findOne.mockResolvedValue({
          id: 'user-ines',
          isSystem: false,
        });
        transactionStaffRoles.find.mockResolvedValue([
          { role: 'music_manager_producer' },
        ]);
        transactionQuery.mockImplementation((sql: unknown) =>
          Promise.resolve(isSeatLockQuery(sql) ? [] : removedSeatRows),
        );
      });

      it('removes house Music co-host seats and audits each one when granting music_manager_producer', async () => {
        await service.grantStaffRole(
          'user-admin',
          'ines-martins',
          'music_manager_producer',
        );

        const removalRows = transactionAuditLogs.save.mock.calls
          .map(([savedRow]: [Partial<ModAuditLog>]) => savedRow)
          .filter(
            (savedRow) => savedRow?.action === 'music_event_cohost_removed',
          )
          .map((savedRow) => ({
            actorId: savedRow.actorId,
            targetUserId: savedRow.targetUserId,
            targetName: savedRow.targetName,
            note: savedRow.note,
          }));
        expect(removalRows).toEqual([
          {
            actorId: 'user-admin',
            targetUserId: 'user-ines',
            targetName: 'Inês Martins',
            note: 'house-night-one: seat ended by the music_manager_producer grant',
          },
          {
            actorId: 'user-admin',
            targetUserId: 'user-ines',
            targetName: 'Inês Martins',
            note: 'house-night-two: seat ended by the music_manager_producer grant',
          },
        ]);
        expect(auditActionsSaved()).toEqual([
          'staff_role_granted',
          'music_event_cohost_removed',
          'music_event_cohost_removed',
        ]);
      });

      it('takes the cohost seat lock before reading the grant', async () => {
        await service.grantStaffRole(
          'user-admin',
          'ines-martins',
          'music_manager_producer',
        );

        const lockCallIndex = transactionQuery.mock.calls.findIndex(
          ([sql]: [unknown]) => isSeatLockQuery(sql),
        );
        expect(lockCallIndex).toBe(0);
        expect(transactionQuery.mock.calls[0]?.[1]).toEqual([
          'music_event_cohost:user-ines',
        ]);
        const lockCallOrder =
          transactionQuery.mock.invocationCallOrder[lockCallIndex];
        const grantReadCallOrder =
          transactionStaffRoles.findOne.mock.invocationCallOrder[0] ?? 0;
        expect(grantReadCallOrder).toBeGreaterThan(0);
        expect(lockCallOrder).toBeLessThan(grantReadCallOrder);
      });

      it('leaves co-host seats alone when granting any other role', async () => {
        await service.grantStaffRole(
          'user-admin',
          'ines-martins',
          'magazine_editor',
        );

        expect(transactionQuery).not.toHaveBeenCalled();
        expect(auditActionsSaved()).toEqual(['staff_role_granted']);
      });

      it('writes no removal when the member already holds the grant', async () => {
        transactionStaffRoles.findOne.mockResolvedValue({
          id: 'grant-1',
          userId: 'user-ines',
          role: 'music_manager_producer',
        });

        await service.grantStaffRole(
          'user-admin',
          'ines-martins',
          'music_manager_producer',
        );

        expect(
          transactionQuery.mock.calls.filter(
            ([sql]: [unknown]) => !isSeatLockQuery(sql),
          ),
        ).toEqual([]);
        expect(transactionAuditLogs.save).not.toHaveBeenCalled();
      });
    });
  });

  describe('revokeStaffRole', () => {
    // SEC-30: a demoted editor loses the magazine desk (and any other
    // grant-gated socket) at once, with every session left signed in.
    it('drops the member live sockets once a grant is revoked', async () => {
      profiles.findOne.mockResolvedValue(makeProfile());
      transactionUsers.findOne.mockResolvedValue({
        id: 'user-ines',
        isSystem: false,
      });
      transactionStaffRoles.delete.mockResolvedValue({ affected: 1 });
      transactionStaffRoles.find.mockResolvedValue([]);

      await service.revokeStaffRole(
        'user-admin',
        'ines-martins',
        'magazine_editor',
      );

      expect(eventEmitter.emit).toHaveBeenCalledWith(USER_SESSION_REVOKED, {
        userId: 'user-ines',
      });
    });

    it('emits nothing for a revoked grant that admits no live socket', async () => {
      profiles.findOne.mockResolvedValue(makeProfile());
      transactionUsers.findOne.mockResolvedValue({
        id: 'user-ines',
        isSystem: false,
      });
      transactionStaffRoles.delete.mockResolvedValue({ affected: 1 });
      transactionStaffRoles.find.mockResolvedValue([]);

      await service.revokeStaffRole(
        'user-admin',
        'ines-martins',
        'magazine_writer',
      );

      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('emits nothing for a role the member does not hold', async () => {
      profiles.findOne.mockResolvedValue(makeProfile());
      transactionUsers.findOne.mockResolvedValue({
        id: 'user-ines',
        isSystem: false,
      });
      transactionStaffRoles.delete.mockResolvedValue({ affected: 0 });
      transactionStaffRoles.find.mockResolvedValue([]);

      await service.revokeStaffRole(
        'user-admin',
        'ines-martins',
        'magazine_editor',
      );

      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it("deletes the row and writes a 'staff_role_revoked' audit log", async () => {
      profiles.findOne.mockResolvedValue(makeProfile());
      transactionUsers.findOne.mockResolvedValue({
        id: 'user-ines',
        isSystem: false,
      });
      transactionStaffRoles.delete.mockResolvedValue({ affected: 1 });
      transactionStaffRoles.find.mockResolvedValue([]);

      const result = await service.revokeStaffRole(
        'user-admin',
        'ines-martins',
        'magazine_editor',
      );

      expect(transactionStaffRoles.delete).toHaveBeenCalledWith({
        userId: 'user-ines',
        role: 'magazine_editor',
      });
      expect(transactionAuditLogs.save).toHaveBeenCalledWith(
        expect.objectContaining({
          reportId: null,
          actorId: 'user-admin',
          action: 'staff_role_revoked',
          note: 'magazine_editor',
        }),
      );
      expect(result).toEqual({
        userId: 'user-ines',
        slug: 'ines-martins',
        staffRoles: [],
      });
    });

    it('throws ForbiddenException for an isSystem house account, without deleting anything', async () => {
      profiles.findOne.mockResolvedValue(makeProfile());
      transactionUsers.findOne.mockResolvedValue({
        id: 'user-ines',
        isSystem: true,
      });

      await expect(
        service.revokeStaffRole(
          'user-admin',
          'ines-martins',
          'magazine_editor',
        ),
      ).rejects.toThrow(ForbiddenException);
      expect(transactionStaffRoles.delete).not.toHaveBeenCalled();
      expect(transactionAuditLogs.save).not.toHaveBeenCalled();
    });

    it('is a no-op — no audit row — for a role the member does not hold', async () => {
      profiles.findOne.mockResolvedValue(makeProfile());
      transactionUsers.findOne.mockResolvedValue({
        id: 'user-ines',
        isSystem: false,
      });
      transactionStaffRoles.delete.mockResolvedValue({ affected: 0 });
      transactionStaffRoles.find.mockResolvedValue([]);

      const result = await service.revokeStaffRole(
        'user-admin',
        'ines-martins',
        'magazine_writer',
      );

      expect(transactionAuditLogs.save).not.toHaveBeenCalled();
      expect(result.staffRoles).toEqual([]);
    });

    it('releases the ambassadors circle staff seat when the partnerships grant goes (ENG-457)', async () => {
      profiles.findOne.mockResolvedValue(makeProfile());
      transactionUsers.findOne.mockResolvedValue({
        id: 'user-ines',
        isSystem: false,
      });
      transactionStaffRoles.delete.mockResolvedValue({ affected: 1 });

      await service.revokeStaffRole(
        'user-admin',
        'ines-martins',
        'partnerships',
        'Moved to the events desk',
      );

      expect(ambassadorsService.releaseStaffSeat).toHaveBeenCalledWith(
        'user-ines',
      );
    });

    it('runs the seat release again on a retried partnerships revoke, so a failed release heals', async () => {
      profiles.findOne.mockResolvedValue(makeProfile());
      transactionUsers.findOne.mockResolvedValue({
        id: 'user-ines',
        isSystem: false,
      });
      transactionStaffRoles.delete.mockResolvedValue({ affected: 0 });

      await service.revokeStaffRole(
        'user-admin',
        'ines-martins',
        'partnerships',
      );

      expect(ambassadorsService.releaseStaffSeat).toHaveBeenCalledWith(
        'user-ines',
      );
    });

    it('leaves the circle alone when another staff role is revoked', async () => {
      profiles.findOne.mockResolvedValue(makeProfile());
      transactionUsers.findOne.mockResolvedValue({
        id: 'user-ines',
        isSystem: false,
      });
      transactionStaffRoles.delete.mockResolvedValue({ affected: 1 });

      await service.revokeStaffRole(
        'user-admin',
        'ines-martins',
        'magazine_editor',
      );

      expect(ambassadorsService.releaseStaffSeat).not.toHaveBeenCalled();
    });

    describe('lead assignments', () => {
      /** The access hook's lock and DELETE calls on the transactional `query`. */
      const dropCalls = (): unknown[] =>
        transactionQuery.mock.calls.filter(
          ([sql]: [unknown]) =>
            sql === LOCK_LEADS_OF_ASSIGNEE_SQL ||
            sql === DROP_LEAD_ASSIGNMENTS_SQL,
        );
      /** Where the first call of `sql` ran in the global call order. */
      const firstCallOrderOf = (sql: string) =>
        transactionQuery.mock.invocationCallOrder[
          transactionQuery.mock.calls.findIndex(
            ([calledSql]: [unknown]) => calledSql === sql,
          )
        ] ?? 0;

      beforeEach(() => {
        profiles.findOne.mockResolvedValue(makeProfile());
      });

      it('reads the role with the target', async () => {
        transactionUsers.findOne.mockResolvedValue({
          id: 'user-ines',
          role: UserRole.Member,
          isSystem: false,
        });

        await service.revokeStaffRole(
          'user-admin',
          'ines-martins',
          'magazine_editor',
        );

        expect(transactionUsers.findOne).toHaveBeenCalledWith(
          expect.objectContaining({
            select: ['id', 'role', 'isSystem'],
            lock: { mode: 'pessimistic_read' },
          }),
        );
      });

      it('drops lead assignments in the transaction when a non-admin loses the music grant', async () => {
        transactionUsers.findOne.mockResolvedValue({
          id: 'user-ines',
          role: UserRole.Member,
          isSystem: false,
        });
        transactionStaffRoles.delete.mockResolvedValue({ affected: 1 });

        await service.revokeStaffRole(
          'user-admin',
          'ines-martins',
          'music_manager_producer',
        );

        expect(dropCalls()).toEqual([
          [LOCK_LEADS_OF_ASSIGNEE_SQL, ['user-ines']],
          [DROP_LEAD_ASSIGNMENTS_SQL, ['user-ines']],
        ]);
        const lockCallOrder = firstCallOrderOf(LOCK_LEADS_OF_ASSIGNEE_SQL);
        const dropCallOrder = firstCallOrderOf(DROP_LEAD_ASSIGNMENTS_SQL);
        const deleteCallOrder =
          transactionStaffRoles.delete.mock.invocationCallOrder[0] ?? 0;
        const holdingsReadCallOrder =
          transactionStaffRoles.find.mock.invocationCallOrder[0] ?? 0;
        expect(deleteCallOrder).toBeGreaterThan(0);
        expect(lockCallOrder).toBeGreaterThan(deleteCallOrder);
        expect(dropCallOrder).toBeGreaterThan(lockCallOrder);
        expect(holdingsReadCallOrder).toBeGreaterThan(dropCallOrder);
      });

      it('runs the cleanup on a revoke that deleted nothing', async () => {
        transactionUsers.findOne.mockResolvedValue({
          id: 'user-ines',
          role: UserRole.Member,
          isSystem: false,
        });
        transactionStaffRoles.delete.mockResolvedValue({ affected: 0 });

        await service.revokeStaffRole(
          'user-admin',
          'ines-martins',
          'music_manager_producer',
        );

        expect(dropCalls()).toEqual([
          [LOCK_LEADS_OF_ASSIGNEE_SQL, ['user-ines']],
          [DROP_LEAD_ASSIGNMENTS_SQL, ['user-ines']],
        ]);
      });

      it('keeps the assignments of an admin when the grant goes', async () => {
        transactionUsers.findOne.mockResolvedValue({
          id: 'user-ines',
          role: UserRole.Admin,
          isSystem: false,
        });
        transactionStaffRoles.delete.mockResolvedValue({ affected: 1 });

        await service.revokeStaffRole(
          'user-admin',
          'ines-martins',
          'music_manager_producer',
        );

        expect(dropCalls()).toEqual([]);
      });

      it('leaves lead assignments alone when another grant goes', async () => {
        transactionUsers.findOne.mockResolvedValue({
          id: 'user-ines',
          role: UserRole.Member,
          isSystem: false,
        });
        transactionStaffRoles.delete.mockResolvedValue({ affected: 1 });

        await service.revokeStaffRole(
          'user-admin',
          'ines-martins',
          'magazine_editor',
        );

        expect(dropCalls()).toEqual([]);
      });
    });

    describe('cultural task assignments', () => {
      /** Pins one hook call on the manager the transaction stub handed out. */
      const expectCulturalDropInTransaction = () => {
        expect(dropCulturalTaskAssignmentsMock).toHaveBeenCalledTimes(1);
        expect(dropCulturalTaskAssignmentsMock).toHaveBeenCalledWith(
          expect.objectContaining({ query: transactionQuery }),
          'user-ines',
        );
        const transactionCallOrder =
          dataSource.transaction.mock.invocationCallOrder[0] ?? 0;
        const grantDeleteCallOrder =
          transactionStaffRoles.delete.mock.invocationCallOrder[0] ?? 0;
        const hookCallOrder =
          dropCulturalTaskAssignmentsMock.mock.invocationCallOrder[0] ?? 0;
        const holdingsReadCallOrder =
          transactionStaffRoles.find.mock.invocationCallOrder[0] ?? 0;
        expect(transactionCallOrder).toBeGreaterThan(0);
        expect(grantDeleteCallOrder).toBeGreaterThan(transactionCallOrder);
        expect(hookCallOrder).toBeGreaterThan(grantDeleteCallOrder);
        expect(holdingsReadCallOrder).toBeGreaterThan(hookCallOrder);
      };

      beforeEach(() => {
        dropCulturalTaskAssignmentsMock.mockClear();
        dropCulturalTaskAssignmentsMock.mockResolvedValue([]);
        profiles.findOne.mockResolvedValue(makeProfile());
        transactionStaffRoles.delete.mockResolvedValue({ affected: 1 });
      });

      it('drops them when the last cultural grant goes', async () => {
        const culturalGrants = [
          'cultural_producer',
          'music_manager_producer',
        ] as const;

        for (const culturalGrant of culturalGrants) {
          dropCulturalTaskAssignmentsMock.mockClear();
          dataSource.transaction.mockClear();
          transactionStaffRoles.find.mockClear();
          transactionStaffRoles.delete.mockClear();
          transactionUsers.findOne.mockResolvedValue({
            id: 'user-ines',
            role: UserRole.Member,
            isSystem: false,
          });

          await service.revokeStaffRole(
            'user-admin',
            'ines-martins',
            culturalGrant,
          );

          expectCulturalDropInTransaction();
        }
      });

      it('skips the cultural hook for an unrelated grant', async () => {
        transactionUsers.findOne.mockResolvedValue({
          id: 'user-ines',
          role: UserRole.Member,
          isSystem: false,
        });

        await service.revokeStaffRole(
          'user-admin',
          'ines-martins',
          'magazine_editor',
        );

        expect(dataSource.transaction).toHaveBeenCalled();
        expect(dropCulturalTaskAssignmentsMock).not.toHaveBeenCalled();
      });

      it('skips it on a revoke for a moderator', async () => {
        transactionUsers.findOne.mockResolvedValue({
          id: 'user-ines',
          role: UserRole.Moderator,
          isSystem: false,
        });

        await service.revokeStaffRole(
          'user-admin',
          'ines-martins',
          'cultural_producer',
        );

        expect(dataSource.transaction).toHaveBeenCalled();
        expect(dropCulturalTaskAssignmentsMock).not.toHaveBeenCalled();
      });
    });
  });

  describe('updateRole', () => {
    // SEC-30: the magazine desk admits an Admin and VJ and the lockdown rule
    // read the role, so a demotion drops the member's live sockets at once.
    it.each([
      [UserRole.Admin, UserRole.Member],
      [UserRole.Admin, UserRole.Moderator],
      [UserRole.Moderator, UserRole.Member],
    ])(
      'drops the live sockets of a member moved from %s to %s',
      async (previousRole, targetRole) => {
        profiles.findOne.mockResolvedValue(makeProfile());
        transactionUsers.findOne.mockResolvedValue({
          id: 'user-ines',
          role: previousRole,
          isSystem: false,
        });

        await service.updateRole('user-admin', 'ines-martins', targetRole);

        expect(eventEmitter.emit).toHaveBeenCalledWith(USER_SESSION_REVOKED, {
          userId: 'user-ines',
        });
      },
    );

    it.each([
      [UserRole.Member, UserRole.Moderator],
      [UserRole.Moderator, UserRole.Admin],
      [UserRole.Admin, UserRole.Admin],
    ])(
      'leaves the live sockets of a member moved from %s to %s alone',
      async (previousRole, targetRole) => {
        profiles.findOne.mockResolvedValue(makeProfile());
        transactionUsers.findOne.mockResolvedValue({
          id: 'user-ines',
          role: previousRole,
          isSystem: false,
        });

        await service.updateRole('user-admin', 'ines-martins', targetRole);

        expect(eventEmitter.emit).not.toHaveBeenCalled();
      },
    );

    it('releases the ambassadors circle staff seat when an admin is demoted (ENG-457)', async () => {
      profiles.findOne.mockResolvedValue(makeProfile());
      transactionUsers.findOne.mockResolvedValue({
        id: 'user-ines',
        role: UserRole.Admin,
        isSystem: false,
      });

      await service.updateRole('user-admin', 'ines-martins', UserRole.Member);

      expect(transactionUsers.update).toHaveBeenCalledWith(
        { id: 'user-ines' },
        { role: UserRole.Member },
      );
      expect(ambassadorsService.releaseStaffSeat).toHaveBeenCalledWith(
        'user-ines',
      );
    });

    it('refuses to demote an admin when no other active admin remains (SEC-35)', async () => {
      profiles.findOne.mockResolvedValue(makeProfile());
      transactionUsers.findOne.mockResolvedValue({
        id: 'user-ines',
        role: UserRole.Admin,
        isSystem: false,
      });
      // The other admin row exists but sits in deletion grace, so it is not
      // an active admin.
      usersService.countOtherActiveAdmins.mockResolvedValue(0);

      await expect(
        service.updateRole('user-admin', 'ines-martins', UserRole.Member),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(usersService.countOtherActiveAdmins).toHaveBeenCalledWith(
        expect.anything(),
        'user-ines',
      );
      expect(transactionUsers.update).not.toHaveBeenCalled();
    });

    it('refuses to promote a member under an active restriction (SEC-146)', async () => {
      profiles.findOne.mockResolvedValue(makeProfile());
      transactionUsers.findOne.mockResolvedValue({
        id: 'user-ines',
        role: UserRole.Member,
        isSystem: false,
        restricted: true,
        restrictedUntil: new Date(Date.now() + 24 * 60 * 60 * 1000),
      });

      await expect(
        service.updateRole('user-admin', 'ines-martins', UserRole.Moderator),
      ).rejects.toMatchObject({
        response: { code: 'PROMOTION_TARGET_RESTRICTED' },
      });
      expect(transactionUsers.update).not.toHaveBeenCalled();
      expect(transactionAuditLogs.save).not.toHaveBeenCalled();
    });

    it('keeps the seat of a member promoted to admin', async () => {
      profiles.findOne.mockResolvedValue(makeProfile());
      transactionUsers.findOne.mockResolvedValue({
        id: 'user-ines',
        role: UserRole.Member,
        isSystem: false,
      });

      await service.updateRole('user-admin', 'ines-martins', UserRole.Admin);

      expect(ambassadorsService.releaseStaffSeat).not.toHaveBeenCalled();
    });

    it('re-seats the QueerPulse Team mailbox when a role changes (PRD-372)', async () => {
      profiles.findOne.mockResolvedValue(makeProfile());
      transactionUsers.findOne.mockResolvedValue({
        id: 'user-ines',
        role: UserRole.Member,
        isSystem: false,
      });

      await service.updateRole(
        'user-admin',
        'ines-martins',
        UserRole.Moderator,
      );

      expect(officialMailboxSeats.resyncStaff).toHaveBeenCalledTimes(1);
    });

    it('leaves the QueerPulse Team mailbox alone for a no-op role change', async () => {
      profiles.findOne.mockResolvedValue(makeProfile());
      transactionUsers.findOne.mockResolvedValue({
        id: 'user-ines',
        role: UserRole.Moderator,
        isSystem: false,
      });

      await service.updateRole(
        'user-admin',
        'ines-martins',
        UserRole.Moderator,
      );

      expect(officialMailboxSeats.resyncStaff).not.toHaveBeenCalled();
    });

    it('keeps a committed role change when the mailbox resync fails', async () => {
      profiles.findOne.mockResolvedValue(makeProfile());
      transactionUsers.findOne.mockResolvedValue({
        id: 'user-ines',
        role: UserRole.Moderator,
        isSystem: false,
      });
      officialMailboxSeats.resyncStaff.mockRejectedValue(new Error('down'));

      await expect(
        service.updateRole('user-admin', 'ines-martins', UserRole.Member),
      ).resolves.toMatchObject({ role: UserRole.Member });
    });

    it('removes house Music co-host seats when promoting a member to moderator', async () => {
      profiles.findOne.mockResolvedValue(makeProfile());
      transactionUsers.findOne.mockResolvedValue({
        id: 'user-ines',
        role: UserRole.Member,
        isSystem: false,
      });
      transactionQuery.mockImplementation((sql: unknown) =>
        Promise.resolve(
          typeof sql === 'string' && sql.includes('pg_advisory_xact_lock')
            ? []
            : [
                {
                  event_id: 'event-night-one',
                  event_slug: 'house-night-one',
                  event_title: 'House Night One',
                },
              ],
        ),
      );

      await service.updateRole(
        'user-admin',
        'ines-martins',
        UserRole.Moderator,
      );

      const savedRows = transactionAuditLogs.save.mock.calls.map(
        ([savedRow]: [Partial<ModAuditLog>]) => ({
          action: savedRow?.action,
          actorId: savedRow?.actorId,
          targetUserId: savedRow?.targetUserId,
          note: savedRow?.note,
        }),
      );
      expect(savedRows).toEqual([
        {
          action: 'role_changed',
          actorId: 'user-admin',
          targetUserId: 'user-ines',
          note: 'member → moderator',
        },
        {
          action: 'music_event_cohost_removed',
          actorId: 'user-admin',
          targetUserId: 'user-ines',
          note: 'house-night-one: seat ended by a staff tier',
        },
      ]);
    });

    it('leaves seats alone when demoting to member', async () => {
      profiles.findOne.mockResolvedValue(makeProfile());
      transactionUsers.findOne.mockResolvedValue({
        id: 'user-ines',
        role: UserRole.Moderator,
        isSystem: false,
      });

      await service.updateRole('user-admin', 'ines-martins', UserRole.Member);

      expect(transactionQuery).not.toHaveBeenCalled();
    });

    describe('lead assignments', () => {
      /** The access hook's lock and DELETE calls on the transactional `query`. */
      const dropCalls = (): unknown[] =>
        transactionQuery.mock.calls.filter(
          ([sql]: [unknown]) =>
            sql === LOCK_LEADS_OF_ASSIGNEE_SQL ||
            sql === DROP_LEAD_ASSIGNMENTS_SQL,
        );

      beforeEach(() => {
        profiles.findOne.mockResolvedValue(makeProfile());
      });

      it('drops lead assignments inside the transaction when an admin leaves the admin tier', async () => {
        transactionUsers.findOne.mockResolvedValue({
          id: 'user-ines',
          role: UserRole.Admin,
          isSystem: false,
        });

        await service.updateRole('user-admin', 'ines-martins', UserRole.Member);

        expect(dropCalls()).toEqual([
          [LOCK_LEADS_OF_ASSIGNEE_SQL, ['user-ines']],
          [DROP_LEAD_ASSIGNMENTS_SQL, ['user-ines']],
        ]);
        const dropCallOrder =
          transactionQuery.mock.invocationCallOrder[
            transactionQuery.mock.calls.findIndex(
              ([sql]: [unknown]) => sql === DROP_LEAD_ASSIGNMENTS_SQL,
            )
          ] ?? 0;
        const roleWriteCallOrder =
          transactionUsers.update.mock.invocationCallOrder[0] ?? 0;
        const auditSaveCallOrder =
          transactionAuditLogs.save.mock.invocationCallOrder[0] ?? 0;
        expect(roleWriteCallOrder).toBeGreaterThan(0);
        expect(auditSaveCallOrder).toBeGreaterThan(0);
        expect(dropCallOrder).toBeGreaterThan(roleWriteCallOrder);
        expect(dropCallOrder).toBeGreaterThan(auditSaveCallOrder);
      });

      it('drops them when an admin becomes a moderator', async () => {
        transactionUsers.findOne.mockResolvedValue({
          id: 'user-ines',
          role: UserRole.Admin,
          isSystem: false,
        });

        await service.updateRole(
          'user-admin',
          'ines-martins',
          UserRole.Moderator,
        );

        expect(dropCalls()).toEqual([
          [LOCK_LEADS_OF_ASSIGNEE_SQL, ['user-ines']],
          [DROP_LEAD_ASSIGNMENTS_SQL, ['user-ines']],
        ]);
      });

      it('leaves lead assignments alone outside a move down from the admin tier', async () => {
        const roleMoves: Array<[UserRole, UserRole]> = [
          [UserRole.Member, UserRole.Admin],
          [UserRole.Member, UserRole.Moderator],
          [UserRole.Moderator, UserRole.Member],
          [UserRole.Admin, UserRole.Admin],
        ];

        for (const [previousRole, targetRole] of roleMoves) {
          transactionQuery.mockClear();
          transactionUsers.findOne.mockResolvedValue({
            id: 'user-ines',
            role: previousRole,
            isSystem: false,
          });

          await service.updateRole('user-admin', 'ines-martins', targetRole);

          expect(dropCalls()).toEqual([]);
        }
      });
    });

    describe('cultural task assignments', () => {
      /** Pins one hook call on the manager the transaction stub handed out,
       *  after the role write and its audit row. */
      const expectCulturalDropInTransaction = () => {
        expect(dropCulturalTaskAssignmentsMock).toHaveBeenCalledTimes(1);
        expect(dropCulturalTaskAssignmentsMock).toHaveBeenCalledWith(
          expect.objectContaining({ query: transactionQuery }),
          'user-ines',
        );
        const transactionCallOrder =
          dataSource.transaction.mock.invocationCallOrder[0] ?? 0;
        const roleWriteCallOrder =
          transactionUsers.update.mock.invocationCallOrder[0] ?? 0;
        const auditSaveCallOrder =
          transactionAuditLogs.save.mock.invocationCallOrder[0] ?? 0;
        const hookCallOrder =
          dropCulturalTaskAssignmentsMock.mock.invocationCallOrder[0] ?? 0;
        expect(transactionCallOrder).toBeGreaterThan(0);
        expect(roleWriteCallOrder).toBeGreaterThan(transactionCallOrder);
        expect(auditSaveCallOrder).toBeGreaterThan(roleWriteCallOrder);
        expect(hookCallOrder).toBeGreaterThan(auditSaveCallOrder);
      };

      beforeEach(() => {
        dropCulturalTaskAssignmentsMock.mockClear();
        dropCulturalTaskAssignmentsMock.mockResolvedValue([]);
        profiles.findOne.mockResolvedValue(makeProfile());
      });

      it('drops cultural task assignments when a moderator becomes a member', async () => {
        transactionUsers.findOne.mockResolvedValue({
          id: 'user-ines',
          role: UserRole.Moderator,
          isSystem: false,
        });

        await service.updateRole('user-admin', 'ines-martins', UserRole.Member);

        expectCulturalDropInTransaction();
      });

      it('drops them when an admin becomes a member', async () => {
        transactionUsers.findOne.mockResolvedValue({
          id: 'user-ines',
          role: UserRole.Admin,
          isSystem: false,
        });

        await service.updateRole('user-admin', 'ines-martins', UserRole.Member);

        expectCulturalDropInTransaction();
      });

      it('keeps them when an admin becomes a moderator', async () => {
        transactionUsers.findOne.mockResolvedValue({
          id: 'user-ines',
          role: UserRole.Admin,
          isSystem: false,
        });

        await service.updateRole(
          'user-admin',
          'ines-martins',
          UserRole.Moderator,
        );

        expect(dataSource.transaction).toHaveBeenCalled();
        expect(transactionUsers.update).toHaveBeenCalled();
        expect(dropCulturalTaskAssignmentsMock).not.toHaveBeenCalled();
      });
    });
  });

  describe('updateInviteAccess', () => {
    it('pauses invites and writes an audit row', async () => {
      profiles.findOne.mockResolvedValue(makeProfile());
      transactionUsers.findOne.mockResolvedValue({
        id: 'user-ines',
        hasInviteAccess: true,
      });

      const result = await service.updateInviteAccess(
        'ines-martins',
        false,
        'user-admin',
      );

      expect(transactionUsers.update).toHaveBeenCalledWith(
        { id: 'user-ines' },
        { hasInviteAccess: false },
      );
      expect(transactionAuditLogs.save).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'invite_access_changed',
          note: 'Invites paused',
          actorId: 'user-admin',
          targetUserId: 'user-ines',
          targetName: 'Inês Martins',
          reportId: null,
          reasonCode: null,
          duration: null,
        }),
      );
      expect(result).toEqual({
        userId: 'user-ines',
        slug: 'ines-martins',
        hasInviteAccess: false,
      });
    });

    it('turns invites back on and says so in the audit note', async () => {
      profiles.findOne.mockResolvedValue(makeProfile());
      transactionUsers.findOne.mockResolvedValue({
        id: 'user-ines',
        hasInviteAccess: false,
      });

      await service.updateInviteAccess('ines-martins', true, 'user-admin');

      expect(transactionUsers.update).toHaveBeenCalledWith(
        { id: 'user-ines' },
        { hasInviteAccess: true },
      );
      expect(transactionAuditLogs.save).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'invite_access_changed',
          note: 'Invites turned back on',
        }),
      );
    });

    it('writes nothing for a no-op and still returns the state', async () => {
      profiles.findOne.mockResolvedValue(makeProfile());
      transactionUsers.findOne.mockResolvedValue({
        id: 'user-ines',
        hasInviteAccess: false,
      });

      const result = await service.updateInviteAccess(
        'ines-martins',
        false,
        'user-admin',
      );

      expect(transactionUsers.update).not.toHaveBeenCalled();
      expect(transactionAuditLogs.save).not.toHaveBeenCalled();
      expect(result).toEqual({
        userId: 'user-ines',
        slug: 'ines-martins',
        hasInviteAccess: false,
      });
    });

    it('404s on an unknown member', async () => {
      profiles.findOne.mockResolvedValue(null);

      await expect(
        service.updateInviteAccess('nobody', false, 'user-admin'),
      ).rejects.toThrow(NotFoundException);
      expect(transactionUsers.update).not.toHaveBeenCalled();
    });

    it('404s when the profile has no user row', async () => {
      profiles.findOne.mockResolvedValue(makeProfile());
      transactionUsers.findOne.mockResolvedValue(null);

      await expect(
        service.updateInviteAccess('ines-martins', false, 'user-admin'),
      ).rejects.toThrow(NotFoundException);
      expect(transactionAuditLogs.save).not.toHaveBeenCalled();
    });
  });
});
