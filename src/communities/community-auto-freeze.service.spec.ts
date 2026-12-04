import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { FindOperator } from 'typeorm';
import { NotificationsService } from '../notifications/notifications.service';
import {
  Report,
  ReportSeverity,
  ReportSubjectType,
} from '../reports/entities/report.entity';
import { ReportCreatedEvent } from '../reports/report.events';
import { Event as Gathering } from '../events/entities/event.entity';
import { EventPhoto } from '../events/entities/event-photo.entity';
import { CommunityAutoFreezeService } from './community-auto-freeze.service';
import { CommunityGovernanceLogService } from './community-governance-log.service';
import { GovernanceLogAction } from './entities/community-governance-log.entity';
import {
  CommunityMember,
  RosterRole,
} from './entities/community-member.entity';
import { CommunityPostReply } from './entities/community-post-reply.entity';
import { CommunityPost } from './entities/community-post.entity';
import { Community, CommunityFrozenReason } from './entities/community.entity';
import { SubcommunityCascadeService } from './subcommunity-cascade.service';

// The conditional `UPDATE communities SET frozen_at = now() WHERE frozen_at IS
// NULL` chain (`.createQueryBuilder().update().set().where().execute()`).
// `affected: 1` by default: this freeze won the race.
const updateQbStub = (affected = 1) => {
  const queryBuilder: Record<string, jest.Mock> = {};
  for (const method of ['update', 'set', 'where']) {
    queryBuilder[method] = jest.fn().mockReturnValue(queryBuilder);
  }
  queryBuilder.execute = jest.fn().mockResolvedValue({ affected });
  return queryBuilder;
};

// The scope-predicate builder behind `openReportCount` /
// `distinctOpenReporterCount`. `where`/`andWhere`/`select` chain; the terminals
// answer "no open reports" unless a test says otherwise.
const scopedQbStub = () => {
  const queryBuilder: Record<string, jest.Mock> = {};
  for (const method of ['where', 'andWhere', 'select']) {
    queryBuilder[method] = jest.fn().mockReturnValue(queryBuilder);
  }
  queryBuilder.getCount = jest.fn().mockResolvedValue(0);
  queryBuilder.getRawOne = jest.fn().mockResolvedValue({ count: '0' });
  return queryBuilder;
};

const COMMUNITY = {
  id: 'c1',
  slug: 'queer-devs',
  autoFreezeOnReports: true,
  frozenAt: null,
  archivedAt: null,
  ownerId: 'owner-1',
  parentId: null,
} as unknown as Community;

const PHOTO_REPORT: ReportCreatedEvent = {
  reportId: 'rep-1',
  subjectType: ReportSubjectType.EventPhoto,
  subjectId: '11111111-1111-4111-8111-111111111111',
  severity: ReportSeverity.Emergency,
  reasonCode: 'outing',
};

describe('CommunityAutoFreezeService', () => {
  let service: CommunityAutoFreezeService;
  let communities: {
    findOne: jest.Mock;
    createQueryBuilder: jest.Mock;
    manager: { transaction: jest.Mock };
  };
  // The manager the freeze transaction hands its callback.
  let transactionManager: { createQueryBuilder: jest.Mock };
  let subcommunityCascade: { freezeSpaces: jest.Mock };
  let posts: { findOne: jest.Mock };
  let replies: { findOne: jest.Mock };
  let eventPhotos: { findOne: jest.Mock };
  let gatherings: { findOne: jest.Mock };
  let reports: { createQueryBuilder: jest.Mock; findOne: jest.Mock };
  let members: { find: jest.Mock };
  let governanceLog: { log: jest.Mock };
  let notifications: { createForRecipients: jest.Mock };
  let updateQueryBuilder: Record<string, jest.Mock>;

  beforeEach(async () => {
    updateQueryBuilder = updateQbStub();
    transactionManager = {
      createQueryBuilder: jest.fn(() => updateQueryBuilder),
    };
    communities = {
      findOne: jest.fn().mockResolvedValue(COMMUNITY),
      createQueryBuilder: jest.fn(() => updateQueryBuilder),
      manager: {
        transaction: jest.fn(
          (callback: (manager: unknown) => Promise<unknown>) =>
            callback(transactionManager),
        ),
      },
    };
    subcommunityCascade = { freezeSpaces: jest.fn().mockResolvedValue([]) };
    posts = { findOne: jest.fn().mockResolvedValue(null) };
    replies = { findOne: jest.fn().mockResolvedValue(null) };
    eventPhotos = { findOne: jest.fn().mockResolvedValue(null) };
    gatherings = { findOne: jest.fn().mockResolvedValue(null) };
    // SEC-32: the filed row is read back for its reporter. Default: a
    // signed-in member filed it.
    reports = {
      createQueryBuilder: jest.fn(() => scopedQbStub()),
      findOne: jest
        .fn()
        .mockResolvedValue({ id: 'rep-1', reporterId: 'member-1' }),
    };
    members = { find: jest.fn().mockResolvedValue([]) };
    governanceLog = { log: jest.fn().mockResolvedValue(undefined) };
    notifications = {
      createForRecipients: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CommunityAutoFreezeService,
        { provide: getRepositoryToken(Community), useValue: communities },
        { provide: getRepositoryToken(CommunityPost), useValue: posts },
        { provide: getRepositoryToken(CommunityPostReply), useValue: replies },
        { provide: getRepositoryToken(EventPhoto), useValue: eventPhotos },
        { provide: getRepositoryToken(Gathering), useValue: gatherings },
        { provide: getRepositoryToken(Report), useValue: reports },
        { provide: getRepositoryToken(CommunityMember), useValue: members },
        {
          provide: CommunityGovernanceLogService,
          useValue: governanceLog,
        },
        { provide: NotificationsService, useValue: notifications },
        {
          provide: SubcommunityCascadeService,
          useValue: subcommunityCascade,
        },
      ],
    }).compile();
    service = module.get(CommunityAutoFreezeService);
  });

  // TS-13. `outing` and `doxxing` are the two `EMERGENCY_REASONS` codes, they
  // are why a single photograph became reportable at all, and `maybeFreeze`
  // deliberately lets ONE emergency report stop a community. Before this arm
  // existed, the subject type built for the emergency band was the one the
  // emergency trigger could not see.
  describe('an emergency photo report', () => {
    it("freezes the community hosting the photo's gathering", async () => {
      eventPhotos.findOne.mockResolvedValue({ eventId: 'ev-1' });
      gatherings.findOne.mockResolvedValue({ communityId: 'c1' });

      await service.onReportCreated(PHOTO_REPORT);

      expect(communities.findOne).toHaveBeenCalledWith({
        where: { id: 'c1' },
      });
      expect(updateQueryBuilder.set).toHaveBeenCalledWith(
        expect.objectContaining({
          frozenReason: CommunityFrozenReason.EmergencyReport,
        }),
      );
      expect(updateQueryBuilder.execute).toHaveBeenCalled();
    });

    it('freezes on its own, with no pile-up and no second reporter', async () => {
      eventPhotos.findOne.mockResolvedValue({ eventId: 'ev-1' });
      gatherings.findOne.mockResolvedValue({ communityId: 'c1' });

      await service.onReportCreated(PHOTO_REPORT);

      // The pile-up counts are never consulted for an emergency: the `||`
      // short-circuits before `isReportPileUp` runs.
      expect(reports.createQueryBuilder).not.toHaveBeenCalled();
      expect(updateQueryBuilder.execute).toHaveBeenCalled();
    });

    it('notifies the owner, a co-owner and a moderator of the freeze', async () => {
      eventPhotos.findOne.mockResolvedValue({ eventId: 'ev-1' });
      gatherings.findOne.mockResolvedValue({ communityId: 'c1' });
      members.find.mockResolvedValue([
        { userId: 'co-owner-1' },
        { userId: 'mod-1' },
      ]);

      await service.onReportCreated(PHOTO_REPORT);

      const [memberQuery] = members.find.mock.calls[0] as [
        { where: { role: FindOperator<RosterRole[]> } },
      ];
      expect(memberQuery.where.role.value).toEqual(
        expect.arrayContaining([RosterRole.CoOwner]),
      );
      const [recipientIds] = notifications.createForRecipients.mock
        .calls[0] as [string[]];
      expect(new Set(recipientIds)).toEqual(
        new Set(['owner-1', 'co-owner-1', 'mod-1']),
      );
    });

    it('freezes nothing when the gathering belongs to no community', async () => {
      eventPhotos.findOne.mockResolvedValue({ eventId: 'ev-1' });
      gatherings.findOne.mockResolvedValue({ communityId: null });

      await service.onReportCreated(PHOTO_REPORT);

      expect(updateQueryBuilder.execute).not.toHaveBeenCalled();
    });

    it('freezes nothing when the photo row is gone', async () => {
      eventPhotos.findOne.mockResolvedValue(null);

      await service.onReportCreated(PHOTO_REPORT);

      expect(gatherings.findOne).not.toHaveBeenCalled();
      expect(updateQueryBuilder.execute).not.toHaveBeenCalled();
    });

    // `reports.subject_id` is a varchar that carries slugs and `unlinked:<uuid>`
    // ids too, so a non-uuid value must never reach a uuid-typed lookup.
    it('never lets a non-uuid subject id reach the photo lookup', async () => {
      await service.onReportCreated({
        ...PHOTO_REPORT,
        subjectId: 'not-a-uuid',
      });

      expect(eventPhotos.findOne).not.toHaveBeenCalled();
      expect(updateQueryBuilder.execute).not.toHaveBeenCalled();
    });

    it('respects a community that has auto-freeze switched off', async () => {
      eventPhotos.findOne.mockResolvedValue({ eventId: 'ev-1' });
      gatherings.findOne.mockResolvedValue({ communityId: 'c1' });
      communities.findOne.mockResolvedValue({
        ...COMMUNITY,
        autoFreezeOnReports: false,
      });

      await service.onReportCreated(PHOTO_REPORT);

      expect(updateQueryBuilder.execute).not.toHaveBeenCalled();
    });
  });

  // `CommunitiesService.unfreeze` gates lifting an AUTOMATIC freeze on this
  // exact count, so a photo report that can freeze a community and cannot be
  // counted against it would be a freeze the owner could lift the same second.
  describe('openReportCount', () => {
    it("counts open photo reports against the community's own gatherings", async () => {
      const queryBuilder = scopedQbStub();
      queryBuilder.getCount!.mockResolvedValue(3);
      reports.createQueryBuilder.mockReturnValue(queryBuilder);

      await expect(service.openReportCount(COMMUNITY)).resolves.toBe(3);

      // The photo arm is one `orWhere` inside the single `Brackets` group, so
      // the predicate text is asserted through the bracket callback the
      // builder was handed.
      const andWhereCalls = queryBuilder.andWhere!.mock.calls as unknown as {
        whereFactory: (where: Record<string, jest.Mock>) => void;
      }[][];
      const bracket = andWhereCalls[0]![0]!;
      const where: Record<string, jest.Mock> = {};
      const calls: [string, Record<string, unknown>][] = [];
      where.where = jest.fn((sql: string, params: Record<string, unknown>) => {
        calls.push([sql, params]);
        return where;
      });
      where.orWhere = where.where;
      bracket.whereFactory(where);

      const photoArm = calls.find(([sql]) => sql.includes('event_photos'));
      expect(photoArm).toBeDefined();
      expect(photoArm?.[0]).toContain(
        '"__scoped_photo_event"."community_id" = :communityId',
      );
      expect(photoArm?.[1].eventPhotoType).toBe(ReportSubjectType.EventPhoto);
      expect(photoArm?.[1].communityId).toBe('c1');
    });
  });

  // R4 #6: the unfreeze gate waits on member-filed reports only, the same
  // reports SEC-32 lets start a freeze.
  describe('openMemberReportCount', () => {
    it('counts only open reports a signed-in member filed', async () => {
      const queryBuilder = scopedQbStub();
      queryBuilder.getCount!.mockResolvedValue(1);
      reports.createQueryBuilder.mockReturnValue(queryBuilder);

      await expect(service.openMemberReportCount(COMMUNITY)).resolves.toBe(1);

      expect(queryBuilder.andWhere).toHaveBeenCalledWith(
        'report.reporter_id IS NOT NULL',
      );
    });
  });

  // A space must never stay open under a parent held for review, so the
  // automatic freeze cascades inside the same transaction as its own write.
  describe('the space cascade', () => {
    const COMMUNITY_REPORT: ReportCreatedEvent = {
      reportId: 'rep-2',
      subjectType: ReportSubjectType.Community,
      subjectId: 'queer-devs',
      severity: ReportSeverity.Emergency,
      reasonCode: 'outing',
    };

    it("freezes a top-level community's spaces in the freeze transaction", async () => {
      await service.onReportCreated(COMMUNITY_REPORT);

      expect(communities.manager.transaction).toHaveBeenCalledTimes(1);
      expect(transactionManager.createQueryBuilder).toHaveBeenCalled();
      expect(subcommunityCascade.freezeSpaces).toHaveBeenCalledWith(
        transactionManager,
        'c1',
        null,
      );
    });

    it('logs a parent_frozen entry on every space the cascade froze', async () => {
      subcommunityCascade.freezeSpaces.mockResolvedValue([
        'space-a',
        'space-b',
      ]);

      await service.onReportCreated(COMMUNITY_REPORT);

      for (const spaceId of ['space-a', 'space-b']) {
        expect(governanceLog.log).toHaveBeenCalledWith({
          communityId: spaceId,
          actorUserId: null,
          action: GovernanceLogAction.Frozen,
          metadata: { reason: 'parent_frozen' },
        });
      }
    });

    it('cascades nothing when another freeze won the race', async () => {
      updateQueryBuilder.execute!.mockResolvedValue({ affected: 0 });

      await service.onReportCreated(COMMUNITY_REPORT);

      expect(subcommunityCascade.freezeSpaces).not.toHaveBeenCalled();
    });

    it('cascades nothing when the frozen community is itself a space', async () => {
      communities.findOne.mockResolvedValue({
        ...COMMUNITY,
        parentId: 'parent-1',
      });

      await service.onReportCreated(COMMUNITY_REPORT);

      expect(updateQueryBuilder.execute).toHaveBeenCalled();
      expect(subcommunityCascade.freezeSpaces).not.toHaveBeenCalled();
    });
  });

  // SEC-32. `POST /reports` takes signed-out filings, and one of those with an
  // emergency reason used to freeze a community on its own, again every day
  // from a fresh IP.
  describe('a signed-out report', () => {
    const SIGNED_OUT_EMERGENCY: ReportCreatedEvent = {
      reportId: 'rep-anon',
      subjectType: ReportSubjectType.Community,
      subjectId: 'queer-devs',
      severity: ReportSeverity.Emergency,
      reasonCode: 'outing',
    };

    beforeEach(() => {
      reports.findOne.mockResolvedValue({
        id: 'rep-anon',
        reporterId: null,
      });
    });

    it('never fires the single-report emergency freeze', async () => {
      await service.onReportCreated(SIGNED_OUT_EMERGENCY);

      expect(reports.findOne).toHaveBeenCalledWith({
        where: { id: 'rep-anon' },
        select: { id: true, reporterId: true },
      });
      expect(communities.manager.transaction).not.toHaveBeenCalled();
      expect(updateQueryBuilder.execute).not.toHaveBeenCalled();
    });

    it('falls through to the pile-up check', async () => {
      await service.onReportCreated(SIGNED_OUT_EMERGENCY);

      expect(reports.createQueryBuilder).toHaveBeenCalled();
    });

    it('freezes as a pile-up when three members already hold open reports', async () => {
      const queryBuilder = scopedQbStub();
      queryBuilder.getCount!.mockResolvedValue(10);
      queryBuilder.getRawOne!.mockResolvedValue({ count: '3' });
      reports.createQueryBuilder.mockReturnValue(queryBuilder);

      await service.onReportCreated(SIGNED_OUT_EMERGENCY);

      expect(updateQueryBuilder.set).toHaveBeenCalledWith(
        expect.objectContaining({
          frozenReason: CommunityFrozenReason.ReportPileup,
        }),
      );
    });

    it('never gets the emergency trigger when its row cannot be read back', async () => {
      reports.findOne.mockResolvedValue(null);

      await service.onReportCreated(SIGNED_OUT_EMERGENCY);

      expect(updateQueryBuilder.execute).not.toHaveBeenCalled();
    });
  });

  describe('distinctOpenReporterCount', () => {
    it('counts members only, leaving signed-out rows out', async () => {
      const queryBuilder = scopedQbStub();
      queryBuilder.getRawOne!.mockResolvedValue({ count: '2' });
      reports.createQueryBuilder.mockReturnValue(queryBuilder);

      await expect(service.distinctOpenReporterCount(COMMUNITY)).resolves.toBe(
        2,
      );

      expect(queryBuilder.select).toHaveBeenCalledWith(
        'COUNT(DISTINCT report.reporter_id)',
        'count',
      );
    });
  });

  // Community badges: a gift report goes to platform moderation only, so even
  // an emergency reason on one never freezes the community that sent it.
  it('freezes nothing for a community_gift report', async () => {
    await service.onReportCreated({
      reportId: 'rep-3',
      subjectType: ReportSubjectType.CommunityGift,
      subjectId: '22222222-2222-4222-8222-222222222222',
      severity: ReportSeverity.Emergency,
      reasonCode: 'outing',
    });

    expect(communities.findOne).not.toHaveBeenCalled();
    expect(reports.createQueryBuilder).not.toHaveBeenCalled();
    expect(communities.manager.transaction).not.toHaveBeenCalled();
    expect(updateQueryBuilder.execute).not.toHaveBeenCalled();
    expect(governanceLog.log).not.toHaveBeenCalled();
  });
});
