import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { AdminCommunitiesService } from '../admin-communities/admin-communities.service';
import { CommunityMember } from '../communities/entities/community-member.entity';
import { Community } from '../communities/entities/community.entity';
import { PlatformJoinRequest } from '../membership/entities/join-request.entity';
import { Appeal } from '../moderation/entities/appeal.entity';
import { ModAuditLog } from '../moderation/entities/mod-audit-log.entity';
import {
  Report,
  ReportSeverity,
  ReportStatus,
  ReportSubjectType,
} from '../reports/entities/report.entity';
import { Profile } from '../users/entities/profile.entity';
import { UsersService } from '../users/users.service';
import { Vouch } from '../vouch/entities/vouch.entity';
import { AdminOverviewService } from './admin-overview.service';

const DAY_MS = 24 * 60 * 60 * 1000;
const FIXED_NOW = new Date('2026-07-21T12:00:00.000Z');

function daysAgo(days: number): Date {
  return new Date(FIXED_NOW.getTime() - days * DAY_MS);
}

/** Only the fields this service actually reads off a `Report` row for the
 *  open-reports / reports-by-type / feed queries — the rest is irrelevant to
 *  it and left off deliberately. */
function makeReport(overrides: Partial<Report> = {}): Report {
  return {
    id: 'report-1',
    subjectType: ReportSubjectType.Member,
    subjectId: 'user-someone',
    reasonCode: 'harassment',
    detail: null,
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

interface MockRepo {
  count: jest.Mock;
  find: jest.Mock;
}

interface MockCommunityMemberRepo extends MockRepo {
  createQueryBuilder: jest.Mock;
}

function makeMockRepo(): MockRepo {
  return {
    count: jest.fn().mockResolvedValue(0),
    find: jest.fn().mockResolvedValue([]),
  };
}

/** Chainable stub for the public-community join feed query. */
function communityJoinQueryStub(rows: unknown[] = []) {
  const queryBuilder: Record<string, jest.Mock> = {};
  for (const method of ['innerJoin', 'where', 'andWhere', 'orderBy', 'limit']) {
    queryBuilder[method] = jest.fn().mockReturnValue(queryBuilder);
  }
  queryBuilder.getMany = jest.fn().mockResolvedValue(rows);
  return queryBuilder;
}

describe('AdminOverviewService', () => {
  let service: AdminOverviewService;
  let profiles: MockRepo;
  let reports: MockRepo;
  let joinRequests: MockRepo;
  let appeals: MockRepo;
  let modAuditLogs: MockRepo;
  let vouches: MockRepo;
  let communityMembers: MockCommunityMemberRepo;
  let communities: MockRepo;
  let usersService: { countActiveMembers: jest.Mock };
  let adminCommunitiesService: { listCommunities: jest.Mock };

  beforeEach(async () => {
    jest.useFakeTimers().setSystemTime(FIXED_NOW);

    profiles = makeMockRepo();
    reports = makeMockRepo();
    joinRequests = makeMockRepo();
    appeals = makeMockRepo();
    modAuditLogs = makeMockRepo();
    vouches = makeMockRepo();
    communityMembers = {
      ...makeMockRepo(),
      createQueryBuilder: jest.fn(() => communityJoinQueryStub()),
    };
    communities = makeMockRepo();
    usersService = { countActiveMembers: jest.fn().mockResolvedValue(8412) };
    adminCommunitiesService = {
      listCommunities: jest
        .fn()
        .mockResolvedValue({ items: [], truncated: false }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AdminOverviewService,
        { provide: getRepositoryToken(Profile), useValue: profiles },
        { provide: getRepositoryToken(Report), useValue: reports },
        {
          provide: getRepositoryToken(PlatformJoinRequest),
          useValue: joinRequests,
        },
        { provide: getRepositoryToken(Appeal), useValue: appeals },
        { provide: getRepositoryToken(ModAuditLog), useValue: modAuditLogs },
        { provide: getRepositoryToken(Vouch), useValue: vouches },
        {
          provide: getRepositoryToken(CommunityMember),
          useValue: communityMembers,
        },
        { provide: getRepositoryToken(Community), useValue: communities },
        { provide: UsersService, useValue: usersService },
        { provide: AdminCommunitiesService, useValue: adminCommunitiesService },
      ],
    }).compile();

    service = module.get(AdminOverviewService);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  describe('getOverview', () => {
    it('reports communityHealth.averageScore as null with no communities yet, rather than a fabricated 0', async () => {
      const result = await service.getOverview();

      expect(result.stats.communityHealth.averageScore).toBeNull();
      expect(result.stats.communityHealth.needingSupportCount).toBe(0);
    });

    it('rolls up communityHealth from AdminCommunitiesService.listCommunities() rather than recomputing the score', async () => {
      adminCommunitiesService.listCommunities.mockResolvedValue({
        items: [
          { kind: 'community', healthScore: 90, needsSupport: false },
          { kind: 'community', healthScore: 60, needsSupport: true },
          { kind: 'community', healthScore: 30, needsSupport: true },
        ],
        truncated: false,
      });

      const result = await service.getOverview();

      expect(adminCommunitiesService.listCommunities).toHaveBeenCalledTimes(1);
      expect(result.stats.communityHealth.averageScore).toBe(60);
      expect(result.stats.communityHealth.needingSupportCount).toBe(2);
    });

    it('scores community health over communities only and counts book clubs apart', async () => {
      adminCommunitiesService.listCommunities.mockResolvedValue({
        items: [
          { kind: 'community', healthScore: 80, needsSupport: false },
          { kind: 'book_club', healthScore: 20, needsSupport: true },
        ],
        truncated: false,
      });

      const overview = await service.getOverview();

      expect(overview.stats.communityHealth).toEqual({
        averageScore: 80,
        needingSupportCount: 0,
        bookClubCount: 1,
      });
    });

    it('never fabricates churn — every member-growth point reports it as null', async () => {
      const result = await service.getOverview();

      expect(result.memberGrowth.points.length).toBeGreaterThan(0);
      for (const point of result.memberGrowth.points) {
        expect(point.churned).toBeNull();
      }
    });

    it('reports member growth as a running total: the pre-window baseline plus cumulative weekly joins', async () => {
      // Only the pre-window baseline count filters `joinedAt` with
      // LessThanOrEqual; every other profile count keeps the 0 default.
      profiles.count.mockImplementation((options: Record<string, unknown>) => {
        const where = options?.where as
          { joinedAt?: { type?: string } } | undefined;
        return Promise.resolve(
          where?.joinedAt?.type === 'lessThanOrEqual' ? 500 : 0,
        );
      });
      // Only the member-growth query filters `find` by `joinedAt`; the feed's
      // recent-profiles query and the name lookup get no rows.
      const growthWindowJoins = [
        { joinedAt: daysAgo(60) },
        { joinedAt: daysAgo(10) },
        { joinedAt: daysAgo(2) },
        { joinedAt: daysAgo(1) },
      ];
      profiles.find.mockImplementation((options: Record<string, unknown>) => {
        const where = options?.where as { joinedAt?: unknown } | undefined;
        return Promise.resolve(where?.joinedAt ? growthWindowJoins : []);
      });

      const result = await service.getOverview();

      const points = result.memberGrowth.points;
      expect(points).toHaveLength(10);
      expect(points.map((point) => point.joined)).toEqual([
        0, 1, 0, 0, 0, 0, 0, 0, 1, 2,
      ]);
      expect(points.map((point) => point.total)).toEqual([
        500, 501, 501, 501, 501, 501, 501, 501, 502, 504,
      ]);
      expect(points[points.length - 1]?.total).toBe(
        500 + growthWindowJoins.length,
      );
      for (const point of points) {
        expect(point).not.toHaveProperty('spike');
      }
    });

    it('starts the member-growth total at zero on a platform with no members yet', async () => {
      const result = await service.getOverview();

      for (const point of result.memberGrowth.points) {
        expect(point.joined).toBe(0);
        expect(point.total).toBe(0);
      }
    });

    it('always returns exactly eight reports-by-type week buckets, zero-filled with no data', async () => {
      const result = await service.getOverview();

      expect(result.reportsByType.weeks).toHaveLength(8);
      for (const week of result.reportsByType.weeks) {
        expect(week.values).toEqual([0, 0, 0, 0]);
      }
    });

    it('takes stats.activeMembers.value from the injected UsersService, not a repository count', async () => {
      const result = await service.getOverview();

      expect(result.stats.activeMembers.value).toBe(8412);
      expect(usersService.countActiveMembers).toHaveBeenCalledTimes(1);
    });

    it('computes the response-time median and buckets from resolved reports paired with their resolving audit row', async () => {
      reports.find.mockImplementation((options: Record<string, unknown>) => {
        const where = options?.where as { status?: ReportStatus } | undefined;
        if (where?.status === ReportStatus.Resolved) {
          return Promise.resolve([
            makeReport({
              id: 'report-resolved-1',
              status: ReportStatus.Resolved,
              createdAt: daysAgo(3),
            }),
          ]);
        }
        return Promise.resolve([]);
      });
      modAuditLogs.find.mockResolvedValue([
        {
          id: 'audit-1',
          reportId: 'report-resolved-1',
          actorId: 'user-mod',
          action: 'dismiss',
          reasonCode: null,
          note: null,
          duration: null,
          // Resolved two days after filing => 48 hours.
          createdAt: daysAgo(1),
        } as ModAuditLog,
      ]);

      const result = await service.getOverview();

      expect(result.responseTime).not.toBeNull();
      expect(result.responseTime?.medianHours).toBe(48);
      expect(result.stats.medianResponseHours).toBe(48);
    });

    it('reports null response time and median when no resolved report has a resolving audit row', async () => {
      const result = await service.getOverview();

      expect(result.responseTime).toBeNull();
      expect(result.stats.medianResponseHours).toBeNull();
    });

    it('keeps triage.openReports and stats.openReports.value as the same total-open count', async () => {
      reports.find.mockImplementation((options: Record<string, unknown>) => {
        const where = options?.where as { status?: unknown } | undefined;
        if (
          where?.status &&
          typeof where.status === 'object' &&
          'value' in where.status
        ) {
          // status: In([Open, Escalated])
          return Promise.resolve([
            makeReport({
              severity: ReportSeverity.Emergency,
              status: ReportStatus.Open,
            }),
            makeReport({
              severity: ReportSeverity.Low,
              status: ReportStatus.Open,
            }),
          ]);
        }
        return Promise.resolve([]);
      });

      const result = await service.getOverview();

      expect(result.stats.openReports.value).toBe(2);
      expect(result.triage.openReports).toBe(2);
      expect(result.stats.openReports.emergencies).toBe(1);
      expect(result.triage.emergencies).toBe(1);
    });

    it('only feeds joins of public, top-level, live communities', async () => {
      const queryBuilder = communityJoinQueryStub([]);
      communityMembers.createQueryBuilder = jest.fn(() => queryBuilder);

      await service.getOverview();

      expect(queryBuilder.where).toHaveBeenCalledWith(
        '"c"."access_tier" = :publicTier',
        { publicTier: 'public' },
      );
      expect(queryBuilder.andWhere).toHaveBeenCalledWith(
        '"c"."parent_id" IS NULL',
      );
      expect(queryBuilder.andWhere).toHaveBeenCalledWith(
        '"c"."archived_at" IS NULL',
      );
    });

    it('hides the voucher of an anonymous vouch', async () => {
      vouches.find.mockResolvedValueOnce([
        {
          id: 'v1',
          voucherId: 'voucher-1',
          voucheeId: 'vouchee-1',
          anonymous: true,
          withdrawnAt: null,
          createdAt: new Date('2026-10-05T10:00:00Z'),
        },
      ]);

      const overview = await service.getOverview();

      const vouchEntry = overview.feed.find((entry) => entry.id === 'vouch-v1');
      expect(vouchEntry?.actor).toBeNull();
    });
  });
});
