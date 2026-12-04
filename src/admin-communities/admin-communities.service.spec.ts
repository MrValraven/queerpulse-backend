import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, FindManyOptions, FindOperator, In, IsNull } from 'typeorm';
import { ACCOUNT_REMOVED } from '../ban-evasion/ban-evasion.events';
import { RemovalKind } from '../ban-evasion/entities/removed-account-signal.entity';
import {
  COMMUNITY_BAN_AUDIT_ACTION,
  CommunityGovernanceLogService,
} from '../communities/community-governance-log.service';
import { CommunityBan } from '../communities/entities/community-ban.entity';
import { GovernanceLogAction } from '../communities/entities/community-governance-log.entity';
import {
  BOOK_CLUB_CANNOT_BE_FEATURED_CODE,
  BOOK_CLUB_NO_SPACES_CODE,
} from '../communities/community-kind';
import { SubcommunityCascadeService } from '../communities/subcommunity-cascade.service';
import { SUBCOMMUNITIES_NOT_ALLOWED_CODE } from '../communities/subcommunity-rules';
import { COMMUNITY_MEMBER_LEFT } from '../communities/community.events';
import {
  CommunityMember,
  CommunityNotificationLevel,
  RosterRole,
} from '../communities/entities/community-member.entity';
import { CommunityPost } from '../communities/entities/community-post.entity';
import { CommunityPostReply } from '../communities/entities/community-post-reply.entity';
import { EventPhoto } from '../events/entities/event-photo.entity';
import { Event as Gathering } from '../events/entities/event.entity';
import { NotificationType } from '../notifications/entities/notification.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { ReportSubjectResolverService } from '../moderation/report-subject-resolver.service';
import {
  AccessTier,
  Community,
  CommunityKind,
  CommunityType,
} from '../communities/entities/community.entity';
import {
  Report,
  ReportSeverity,
  ReportStatus,
  ReportSubjectType,
} from '../reports/entities/report.entity';
import { Profile } from '../users/entities/profile.entity';
import { User } from '../users/entities/user.entity';
import { AdminCommunitiesService } from './admin-communities.service';
import { SpaceRequestApprovalsService } from './space-request-approvals.service';

const DAY_MS = 24 * 60 * 60 * 1000;
const FIXED_NOW = new Date('2026-07-19T12:00:00.000Z');

// `post.id`/`reply.id` are `@PrimaryGeneratedColumn('uuid')` columns, so any
// report `subjectId` fixture that is meant to actually resolve through
// `loadPostCommunityIds`/`loadReplyCommunityIds` must be UUID-shaped —
// mirroring what `UUID_RE` in the service requires of a real one. Using
// non-UUID strings like `'post-1'` here would demonstrate the exact hazard
// the CRITICAL fix closes: a mocked query builder swallows any string, but
// real Postgres would reject it with "invalid input syntax for type uuid".
const REPORTED_POST_ID = '11111111-1111-1111-1111-111111111111';
const REPORTED_REPLY_ID = '22222222-2222-2222-2222-222222222222';
const REPORTED_POST_ID_ANOTHER_COMMUNITY =
  '33333333-3333-3333-3333-333333333333';
// TS-13: `event_photos.id` is a uuid column too, so a reported photograph's
// subject id is under the same constraint as the two above.
const REPORTED_PHOTO_ID = '44444444-4444-4444-4444-444444444444';

function daysAgo(days: number): Date {
  return new Date(FIXED_NOW.getTime() - days * DAY_MS);
}

function makeCommunity(overrides: Partial<Community> = {}): Community {
  return {
    id: 'community-1',
    slug: 'circle-of-care',
    kind: CommunityKind.Community,
    name: 'Circle of Care',
    purpose: 'A place to land softly.',
    type: CommunityType.Support,
    whoFor: 'Anyone who needs it.',
    tagline: 'Softly, together.',
    accessTier: AccessTier.Request,
    rosterVisible: true,
    requiresSecondVouch: false,
    autoFreezeOnReports: false,
    features: [],
    rules: [],
    tags: [],
    coverImageUrl: null,
    ownerId: 'user-owner',
    ref: 'CMT-0001',
    createdAt: daysAgo(400),
    updatedAt: daysAgo(400),
    archivedAt: null,
    frozenAt: null,
    isFeatured: false,
    needsOwnerReviewAt: null,
    frozenReason: null,
    frozenNote: null,
    frozenByUserId: null,
    parentId: null,
    allowsSubcommunities: false,
    archivedWithParent: false,
    givingIntro: null,
    setupChecklistDismissedAt: null,
    rulesVersion: 1,
    welcomeMessage: null,
    nowReading: null,
    avatarImageUrl: null,
    city: null,
    area: null,
    isOnline: false,
    languages: [],
    activeThisWeek: 0,
    activityCountedAt: null,
    isPubliclyListed: false,
    ...overrides,
  };
}

function makeCommunityMember(
  overrides: Partial<CommunityMember> = {},
): CommunityMember {
  return {
    id: 'member-1',
    communityId: 'community-1',
    userId: 'user-owner',
    role: RosterRole.Member,
    joinedAt: daysAgo(300),
    notificationLevel: CommunityNotificationLevel.Announcements,
    rulesAcceptedAt: null,
    rulesVersionAccepted: null,
    welcomeSeenAt: null,
    wornBadgeId: null,
    eventsAttendedCount: 0,
    ...overrides,
  };
}

function makeReport(overrides: Partial<Report> = {}): Report {
  return {
    id: 'report-1',
    subjectType: ReportSubjectType.Post,
    subjectId: REPORTED_POST_ID,
    reasonCode: 'harassment',
    detail: 'Repeated targeting in the thread.',
    anonymous: false,
    contactEmail: null,
    anonymousReporterKey: null,
    evidence: null,
    severity: ReportSeverity.High,
    slaDueAt: daysAgo(1),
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

/** Only the fields `toMemberRef` reads — the rest of `Profile` is irrelevant
 *  to this service and left off deliberately. */
function makeProfile(overrides: Partial<Profile> = {}): Profile {
  return {
    userId: 'user-owner',
    slug: 'ada-lovelace',
    firstName: 'Ada',
    lastName: 'Lovelace',
    avatarUrl: null,
    ...overrides,
  } as unknown as Profile;
}

type QueryBuilderStub = Record<string, jest.Mock>;

const CHAINED_BUILDER_METHODS = [
  'select',
  'addSelect',
  'innerJoin',
  'where',
  'andWhere',
  'groupBy',
  'orderBy',
];

/** Stubs the fluent `createQueryBuilder` chain: every builder method returns
 *  the builder itself, and `getRawMany` resolves the given raw rows. */
function makeQueryBuilderStub(rawRows: unknown[]): QueryBuilderStub {
  const queryBuilder: QueryBuilderStub = {};
  for (const chainedMethod of CHAINED_BUILDER_METHODS) {
    queryBuilder[chainedMethod] = jest.fn().mockReturnValue(queryBuilder);
  }
  queryBuilder.getRawMany = jest.fn().mockResolvedValue(rawRows);
  return queryBuilder;
}

/** Stubs the `reports` repository's `createQueryBuilder` chain: unlike the
 *  raw-row builders above, `loadReportScope` projects a fixed column list off
 *  an entity query builder and calls `getMany`, not `getRawMany`. Returns the
 *  builder stub so callers can assert on `.select`/`.where`/`.orderBy`. */
function stubReportsQueryBuilder(
  createQueryBuilder: jest.Mock,
  reportRows: Report[],
): QueryBuilderStub {
  const queryBuilder: QueryBuilderStub = {};
  // `.take(MAX_SCANNED_REPORTS)` is the payload-cap guard `loadReportScope`
  // applies before `getMany()` (the platform-wide report-scan safety limit),
  // so the stub must expose it as a chainable no-op alongside select/where/
  // orderBy.
  for (const chainedMethod of ['select', 'where', 'orderBy', 'take']) {
    queryBuilder[chainedMethod] = jest.fn().mockReturnValue(queryBuilder);
  }
  queryBuilder.getMany = jest.fn().mockResolvedValue(reportRows);
  createQueryBuilder.mockReturnValue(queryBuilder);
  return queryBuilder;
}

/**
 * Hands out one builder stub per query against a repository, keyed by the
 * first argument the service passes to `.select()` — `'post.id'` for the
 * reported-content-id map, `'post.community_id'` for the 56-day activity
 * window, and so on.
 *
 * Keying off the projection rather than off call order keeps this spec
 * independent of how the service groups its queries into `Promise.all`s: a
 * regrouping changes which query lands first, but never what it selects.
 *
 * Some queries (`innerJoin`) call builder methods before `.select()`, so calls
 * seen before the key is known are buffered and replayed onto the chosen stub
 * — assertions on `innerJoin` still land on the right builder.
 */
function queueQueryBuilders(
  createQueryBuilder: jest.Mock,
  rawRowsBySelectedColumn: Record<string, unknown[]>,
): Record<string, QueryBuilderStub> {
  const queryBuildersBySelectedColumn: Record<string, QueryBuilderStub> = {};
  for (const [selectedColumn, rawRows] of Object.entries(
    rawRowsBySelectedColumn,
  )) {
    queryBuildersBySelectedColumn[selectedColumn] =
      makeQueryBuilderStub(rawRows);
  }

  createQueryBuilder.mockImplementation(() => {
    const callsBeforeSelect: Array<{
      method: string;
      args: unknown[];
    }> = [];
    const dispatcher: QueryBuilderStub = {};
    for (const chainedMethod of CHAINED_BUILDER_METHODS) {
      dispatcher[chainedMethod] = jest.fn((...args: unknown[]) => {
        if (chainedMethod !== 'select') {
          callsBeforeSelect.push({ method: chainedMethod, args });
          return dispatcher;
        }
        const selectedColumn = String(args[0]);
        const queryBuilder = queryBuildersBySelectedColumn[selectedColumn];
        if (!queryBuilder) {
          throw new Error(
            `This test queued no query-builder stub for select('${selectedColumn}'); queued keys: ${Object.keys(
              queryBuildersBySelectedColumn,
            ).join(', ')}`,
          );
        }
        for (const bufferedCall of callsBeforeSelect) {
          queryBuilder[bufferedCall.method]!(...bufferedCall.args);
        }
        queryBuilder.select!(...args);
        return queryBuilder;
      });
    }
    return dispatcher;
  });

  return queryBuildersBySelectedColumn;
}

/** Stubs an `update().set().where().execute()` chain, e.g.
 *  `freeze`/`unfreeze`/`archive`'s conditional UPDATE. */
function makeUpdateQueryBuilderStub(affected: number): QueryBuilderStub {
  const queryBuilder: QueryBuilderStub = {};
  for (const chainedMethod of ['update', 'set', 'where']) {
    queryBuilder[chainedMethod] = jest.fn().mockReturnValue(queryBuilder);
  }
  queryBuilder.execute = jest.fn().mockResolvedValue({ affected });
  return queryBuilder;
}

/** Stubs `MemberLookup.userIdForSlug`'s `innerJoin().where().getMany()` chain
 *  over the `profiles` repo — distinct from `makeQueryBuilderStub`, which
 *  models the raw-row `getRawMany()` builders elsewhere in this service. */
function makeProfileSlugQueryBuilderStub(rows: Profile[]): QueryBuilderStub {
  const queryBuilder: QueryBuilderStub = {};
  for (const chainedMethod of ['innerJoin', 'where']) {
    queryBuilder[chainedMethod] = jest.fn().mockReturnValue(queryBuilder);
  }
  queryBuilder.getMany = jest.fn().mockResolvedValue(rows);
  return queryBuilder;
}

describe('AdminCommunitiesService', () => {
  let service: AdminCommunitiesService;
  let communities: {
    find: jest.Mock;
    findOne: jest.Mock;
    createQueryBuilder: jest.Mock;
    save: jest.Mock;
  };
  let communityMembers: {
    find: jest.Mock;
    findOne: jest.Mock;
    delete: jest.Mock;
    // `reassignOwner` writes both roster rows through the transaction's
    // repository, which this same mock stands in for.
    save: jest.Mock;
    createQueryBuilder: jest.Mock;
  };
  let communityPosts: { createQueryBuilder: jest.Mock };
  let communityPostReplies: { createQueryBuilder: jest.Mock };
  let reports: { createQueryBuilder: jest.Mock };
  let profiles: { find: jest.Mock; createQueryBuilder: jest.Mock };
  let users: { findOne: jest.Mock };
  let dataSource: { transaction: jest.Mock; createQueryBuilder: jest.Mock };
  let governanceLog: { log: jest.Mock; logModerationAudit: jest.Mock };
  let bans: {
    createQueryBuilder: jest.Mock;
    findOne: jest.Mock;
  };
  let banInsertValues: jest.Mock;
  let notifications: { create: jest.Mock };
  let eventEmitter: { emit: jest.Mock };
  let spaceRequestApprovals: { closeOpenAsApproved: jest.Mock };
  let subcommunityCascade: {
    removeParentMemberFromSpaces: jest.Mock;
    freezeSpaces: jest.Mock;
    unfreezeSpaces: jest.Mock;
    archiveSpaces: jest.Mock;
    unarchiveSpaces: jest.Mock;
  };

  beforeEach(async () => {
    jest.useFakeTimers().setSystemTime(FIXED_NOW);

    communities = {
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn(),
      // Default: the conditional UPDATE behind freeze/unfreeze/archive
      // affects one row — individual tests override for the idempotent
      // no-op (`affected: 0`) case.
      createQueryBuilder: jest.fn(() => makeUpdateQueryBuilderStub(1)),
      // `updateSettings`'s non-`isFeatured` write path.
      save: jest.fn((row: unknown) => Promise.resolve(row)),
    };
    communityMembers = {
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn(),
      delete: jest.fn().mockResolvedValue({ affected: 1 }),
      // `reassignOwner` promotes the incoming owner and demotes the outgoing
      // one through the transaction's own repository, which this same mock
      // stands in for.
      save: jest.fn((row: unknown) => Promise.resolve(row)),
      createQueryBuilder: jest.fn(() => makeQueryBuilderStub([])),
    };
    communityPosts = {
      createQueryBuilder: jest.fn(() => makeQueryBuilderStub([])),
    };
    communityPostReplies = {
      createQueryBuilder: jest.fn(() => makeQueryBuilderStub([])),
    };
    reports = { createQueryBuilder: jest.fn() };
    stubReportsQueryBuilder(reports.createQueryBuilder, []);
    profiles = {
      find: jest.fn().mockResolvedValue([]),
      // `MemberLookup.userIdForSlug` (`reassignOwner`/`removeMember`'s target
      // resolution) goes through `createQueryBuilder(...).getMany()`, not
      // `.find()` — default to "no match" so a test that doesn't care still
      // gets a clean 404 rather than an unmocked-chain crash.
      createQueryBuilder: jest.fn(() => makeProfileSlugQueryBuilderStub([])),
    };
    users = { findOne: jest.fn().mockResolvedValue(null) };
    dataSource = {
      transaction: jest.fn((work: (manager: unknown) => Promise<unknown>) =>
        work({
          getRepository: (entity: unknown) =>
            entity === Community
              ? {
                  update: jest.fn().mockResolvedValue(undefined),
                  find: jest.fn().mockResolvedValue([]),
                  // `freeze`/`unfreeze`/`archive`/`unarchive`'s conditional
                  // UPDATE runs through the transaction's own repository;
                  // reusing the same mock function means a test's
                  // `communities.createQueryBuilder.mockReturnValue(...)`
                  // still governs what the transacted UPDATE sees.
                  createQueryBuilder: communities.createQueryBuilder,
                }
              : communityMembers,
        }),
      ),
      // TS-13: `loadPhotoCommunityIds` reads `event_photos` joined to `events`
      // straight off the shared `DataSource`, so no events entity has to be
      // registered on this module. Defaults to "no reported photograph
      // resolves", which is what every test that is not about photos wants.
      createQueryBuilder: jest.fn(() => makeQueryBuilderStub([])),
    };
    governanceLog = {
      log: jest.fn().mockResolvedValue(undefined),
      logModerationAudit: jest.fn().mockResolvedValue(undefined),
    };
    // `removeMember`'s bar: `createQueryBuilder().insert().into().values()
    // .orIgnore().execute()`, then a read-back through `findOne`.
    banInsertValues = jest.fn();
    const banInsertBuilder = {
      insert: jest.fn(),
      into: jest.fn(),
      values: banInsertValues,
      orIgnore: jest.fn(),
      execute: jest.fn().mockResolvedValue({ identifiers: [] }),
    };
    banInsertBuilder.insert.mockReturnValue(banInsertBuilder);
    banInsertBuilder.into.mockReturnValue(banInsertBuilder);
    banInsertBuilder.values.mockReturnValue(banInsertBuilder);
    banInsertBuilder.orIgnore.mockReturnValue(banInsertBuilder);
    bans = {
      createQueryBuilder: jest.fn(() => banInsertBuilder),
      findOne: jest.fn().mockResolvedValue(null),
    };
    notifications = { create: jest.fn().mockResolvedValue(null) };
    eventEmitter = { emit: jest.fn() };
    spaceRequestApprovals = {
      closeOpenAsApproved: jest.fn().mockResolvedValue(undefined),
    };
    subcommunityCascade = {
      removeParentMemberFromSpaces: jest
        .fn()
        .mockResolvedValue({ removedSpaceIds: [], reassignedSpaceIds: [] }),
      freezeSpaces: jest.fn().mockResolvedValue([]),
      unfreezeSpaces: jest.fn().mockResolvedValue([]),
      archiveSpaces: jest.fn().mockResolvedValue([]),
      unarchiveSpaces: jest.fn().mockResolvedValue([]),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AdminCommunitiesService,
        { provide: getRepositoryToken(Community), useValue: communities },
        {
          provide: getRepositoryToken(CommunityMember),
          useValue: communityMembers,
        },
        {
          provide: getRepositoryToken(CommunityPost),
          useValue: communityPosts,
        },
        {
          provide: getRepositoryToken(CommunityPostReply),
          useValue: communityPostReplies,
        },
        { provide: getRepositoryToken(Report), useValue: reports },
        { provide: getRepositoryToken(Profile), useValue: profiles },
        { provide: getRepositoryToken(User), useValue: users },
        { provide: getRepositoryToken(CommunityBan), useValue: bans },
        { provide: DataSource, useValue: dataSource },
        { provide: CommunityGovernanceLogService, useValue: governanceLog },
        {
          provide: SubcommunityCascadeService,
          useValue: subcommunityCascade,
        },
        { provide: EventEmitter2, useValue: eventEmitter },
        {
          provide: SpaceRequestApprovalsService,
          useValue: spaceRequestApprovals,
        },
        { provide: NotificationsService, useValue: notifications },
      ],
    }).compile();
    service = module.get(AdminCommunitiesService);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  describe('listCommunities', () => {
    it('returns one card per community', async () => {
      communities.find.mockResolvedValue([
        makeCommunity(),
        makeCommunity({
          id: 'community-2',
          slug: 'loud-and-proud',
          name: 'Loud And Proud',
          type: CommunityType.Activism,
        }),
      ]);
      queueQueryBuilders(communityPosts.createQueryBuilder, {
        'post.id': [],
        'post.community_id': [],
      });
      queueQueryBuilders(communityPostReplies.createQueryBuilder, {
        'reply.id': [],
        'post.community_id': [],
      });
      queueQueryBuilders(communityMembers.createQueryBuilder, {
        'member.community_id': [
          { communityId: 'community-1', count: '12' },
          { communityId: 'community-2', count: '4' },
        ],
      });

      const { items: result } = await service.listCommunities();

      expect(result).toHaveLength(2);
      expect(result.map((card) => card.slug).sort()).toEqual([
        'circle-of-care',
        'loud-and-proud',
      ]);
      const circleOfCareCard = result.find(
        (card) => card.slug === 'circle-of-care',
      );
      expect(circleOfCareCard?.memberCount).toBe(12);
      expect(circleOfCareCard?.name).toBe('Circle of Care');
      expect(circleOfCareCard?.initials).toBe('CO');
      // One grouped member-count query for the whole set, not one per community.
      expect(communityMembers.createQueryBuilder).toHaveBeenCalledTimes(1);
    });

    it('sorts the communities that need attention first', async () => {
      communities.find.mockResolvedValue([
        makeCommunity({
          id: 'community-busy',
          slug: 'loud-and-proud',
          name: 'Loud And Proud',
        }),
        makeCommunity({
          id: 'community-quiet',
          slug: 'quiet-corner',
          name: 'Quiet Corner',
        }),
      ]);
      queueQueryBuilders(communityPosts.createQueryBuilder, {
        'post.id': [],
        'post.community_id': [
          {
            communityId: 'community-busy',
            authorId: 'user-a',
            createdAt: daysAgo(1),
          },
          {
            communityId: 'community-busy',
            authorId: 'user-b',
            createdAt: daysAgo(2),
          },
        ],
      });
      queueQueryBuilders(communityPostReplies.createQueryBuilder, {
        'reply.id': [],
        'post.community_id': [],
      });
      queueQueryBuilders(communityMembers.createQueryBuilder, {
        'member.community_id': [{ communityId: 'community-busy', count: '2' }],
      });

      const { items: result } = await service.listCommunities();

      // Quiet Corner has nobody active at all, so it scores lower and leads.
      expect(result.map((card) => card.slug)).toEqual([
        'quiet-corner',
        'loud-and-proud',
      ]);
      expect(result[0]!.healthScore).toBeLessThan(result[1]!.healthScore);
      expect(result[1]!.activePercentage).toBe(100);
      expect(result[0]!.activePercentage).toBe(0);
      expect(result[0]!.activityLabel).toBe('Quiet');
    });

    it('excludes flat posts with a null community id from post counts', async () => {
      communities.find.mockResolvedValue([makeCommunity()]);
      // Reported content ids are what drive the id-map queries now, so this
      // report is what makes those two builders run at all.
      stubReportsQueryBuilder(reports.createQueryBuilder, [
        makeReport({ subjectId: REPORTED_POST_ID }),
        makeReport({
          id: 'report-reply',
          subjectType: ReportSubjectType.Reply,
          subjectId: REPORTED_REPLY_ID,
        }),
      ]);
      const postQueryBuilders = queueQueryBuilders(
        communityPosts.createQueryBuilder,
        {
          'post.id': [
            { contentId: REPORTED_POST_ID, communityId: 'community-1' },
          ],
          'post.community_id': [
            {
              communityId: 'community-1',
              authorId: 'user-a',
              createdAt: daysAgo(1),
            },
            // A flat/global post: it belongs to no community. The IS NOT NULL
            // guard keeps it out of the query, and the service drops it too
            // rather than opening a phantom NULL bucket.
            {
              communityId: null,
              authorId: 'user-b',
              createdAt: daysAgo(1),
            },
          ],
        },
      );
      const replyQueryBuilders = queueQueryBuilders(
        communityPostReplies.createQueryBuilder,
        {
          'reply.id': [
            { contentId: REPORTED_REPLY_ID, communityId: 'community-1' },
          ],
          'post.community_id': [],
        },
      );
      queueQueryBuilders(communityMembers.createQueryBuilder, {
        'member.community_id': [{ communityId: 'community-1', count: '1' }],
      });

      const { items: result } = await service.listCommunities();

      for (const queryBuilder of [
        postQueryBuilders['post.id'],
        postQueryBuilders['post.community_id'],
        replyQueryBuilders['reply.id'],
        replyQueryBuilders['post.community_id'],
      ]) {
        expect(queryBuilder!.andWhere).toHaveBeenCalledWith(
          'post.community_id IS NOT NULL',
        );
      }
      // Replies have no community_id of their own — they join through posts.
      expect(
        replyQueryBuilders['post.community_id']!.innerJoin,
      ).toHaveBeenCalledWith(CommunityPost, 'post', 'post.id = reply.post_id');
      // Only the single non-null post is counted; no phantom NULL bucket.
      expect(
        result[0]!.activitySparkline.reduce((sum, week) => sum + week, 0),
      ).toBe(1);
    });

    it('returns eight sparkline buckets even for a community with no posts', async () => {
      communities.find.mockResolvedValue([makeCommunity()]);

      const { items: result } = await service.listCommunities();

      expect(result[0]!.activitySparkline).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
      expect(result[0]!.activityLabel).toBe('Quiet');
    });

    it('buckets fifty-six days of posts and replies into eight weeks, oldest first', async () => {
      communities.find.mockResolvedValue([makeCommunity()]);
      const postQueryBuilders = queueQueryBuilders(
        communityPosts.createQueryBuilder,
        {
          'post.id': [],
          'post.community_id': [
            {
              communityId: 'community-1',
              authorId: 'user-a',
              createdAt: daysAgo(50),
            },
          ],
        },
      );
      queueQueryBuilders(communityPostReplies.createQueryBuilder, {
        'reply.id': [],
        'post.community_id': [
          {
            communityId: 'community-1',
            authorId: 'user-b',
            createdAt: daysAgo(1),
          },
        ],
      });

      const { items: result } = await service.listCommunities();

      // The 50-day-old post lands in the oldest bucket, the 1-day-old reply in
      // the newest; the six weeks between are explicit zeros, not gaps.
      expect(result[0]!.activitySparkline).toEqual([1, 0, 0, 0, 0, 0, 0, 1]);
      expect(
        postQueryBuilders['post.community_id']!.andWhere,
      ).toHaveBeenCalledWith('post.created_at >= :sparklineWindowStart', {
        sparklineWindowStart: new Date(FIXED_NOW.getTime() - 56 * DAY_MS),
      });
    });

    it('counts a post from outside the last seven days in the sparkline but not in the weekly numbers', async () => {
      communities.find.mockResolvedValue([makeCommunity()]);
      queueQueryBuilders(communityPosts.createQueryBuilder, {
        'post.id': [],
        // Eight days old: inside the 56-day fetch window, outside the 7-day
        // in-memory window the weekly numbers are derived from.
        'post.community_id': [
          {
            communityId: 'community-1',
            authorId: 'user-a',
            createdAt: daysAgo(8),
          },
        ],
      });
      queueQueryBuilders(communityPostReplies.createQueryBuilder, {
        'reply.id': [],
        'post.community_id': [],
      });
      queueQueryBuilders(communityMembers.createQueryBuilder, {
        'member.community_id': [{ communityId: 'community-1', count: '4' }],
      });

      const { items: result } = await service.listCommunities();

      // Present in the trend line, in the second-newest bucket.
      expect(result[0]!.activitySparkline).toEqual([0, 0, 0, 0, 0, 0, 1, 0]);
      // ...but it is not this week's activity.
      expect(result[0]!.activityLabel).toBe('Quiet');
      expect(result[0]!.activePercentage).toBe(0);
      expect(result[0]!.healthBreakdown.memberActivity).toBe(0);
    });

    it('counts an author who both posted and replied this week only once as active', async () => {
      communities.find.mockResolvedValue([makeCommunity()]);
      queueQueryBuilders(communityPosts.createQueryBuilder, {
        'post.id': [],
        'post.community_id': [
          {
            communityId: 'community-1',
            authorId: 'user-prolific',
            createdAt: daysAgo(2),
          },
        ],
      });
      queueQueryBuilders(communityPostReplies.createQueryBuilder, {
        'reply.id': [],
        'post.community_id': [
          {
            communityId: 'community-1',
            authorId: 'user-prolific',
            createdAt: daysAgo(1),
          },
        ],
      });
      queueQueryBuilders(communityMembers.createQueryBuilder, {
        'member.community_id': [{ communityId: 'community-1', count: '4' }],
      });

      const { items: result } = await service.listCommunities();

      // One of four members was active, not two of four: the same author
      // showing up in both the post and the reply window is one person.
      expect(result[0]!.activePercentage).toBe(25);
      expect(result[0]!.healthBreakdown.memberActivity).toBe(25);
      // Both rows still contribute to the trend line.
      expect(
        result[0]!.activitySparkline.reduce((sum, week) => sum + week, 0),
      ).toBe(2);
    });

    it('returns an empty array when the platform has no communities yet', async () => {
      communities.find.mockResolvedValue([]);

      await expect(service.listCommunities()).resolves.toEqual({
        items: [],
        truncated: false,
      });
      expect(communityPosts.createQueryBuilder).not.toHaveBeenCalled();
      expect(communityPostReplies.createQueryBuilder).not.toHaveBeenCalled();
      expect(communityMembers.createQueryBuilder).not.toHaveBeenCalled();
      expect(reports.createQueryBuilder).not.toHaveBeenCalled();
    });

    it('is not truncated under the caps', async () => {
      communities.find.mockResolvedValue([makeCommunity()]);

      const { truncated } = await service.listCommunities();

      expect(truncated).toBe(false);
    });

    it('scans only top-level communities, excluding spaces', async () => {
      communities.find.mockResolvedValue([makeCommunity()]);

      await service.listCommunities();

      const [{ where }] = communities.find.mock.calls[0] as [
        FindManyOptions & { where: { parentId?: unknown } },
      ];
      expect(where.parentId).toEqual(IsNull());
    });

    it('reports truncated when the community scan hits MAX_LISTED_COMMUNITIES', async () => {
      const manyCommunities = Array.from({ length: 1000 }, (_, index) =>
        makeCommunity({
          id: `community-${index}`,
          slug: `community-${index}`,
          name: `Community ${index}`,
        }),
      );
      communities.find.mockResolvedValue(manyCommunities);

      const { truncated } = await service.listCommunities();

      expect(truncated).toBe(true);
    });

    it('reports truncated when the report scan hits MAX_SCANNED_REPORTS', async () => {
      communities.find.mockResolvedValue([makeCommunity()]);
      const manyReports = Array.from({ length: 2000 }, (_, index) =>
        makeReport({ id: `report-${index}`, subjectId: REPORTED_POST_ID }),
      );
      stubReportsQueryBuilder(reports.createQueryBuilder, manyReports);

      const { truncated } = await service.listCommunities();

      expect(truncated).toBe(true);
    });
  });

  describe('getCommunity', () => {
    it('404s on an unknown slug', async () => {
      communities.findOne.mockResolvedValue(null);

      await expect(service.getCommunity('no-such-place', true)).rejects.toThrow(
        NotFoundException,
      );
      expect(communities.findOne).toHaveBeenCalledWith({
        where: { slug: 'no-such-place' },
      });
    });

    it('lists owners and mods as moderators and plain members not at all', async () => {
      communities.findOne.mockResolvedValue(makeCommunity());
      const fullRoster = [
        makeCommunityMember({
          id: 'member-owner',
          userId: 'user-owner',
          role: RosterRole.Owner,
          joinedAt: daysAgo(300),
        }),
        makeCommunityMember({
          id: 'member-mod',
          userId: 'user-mod',
          role: RosterRole.Mod,
          joinedAt: daysAgo(200),
        }),
        makeCommunityMember({
          id: 'member-plain',
          userId: 'user-plain',
          role: RosterRole.Member,
          joinedAt: daysAgo(100),
        }),
      ];
      // Honour the role filter the service asks for, so a plain member is
      // excluded by the query rather than by the fixture.
      communityMembers.find.mockImplementation(
        (options: FindManyOptions<CommunityMember>) => {
          // `In(...)` holds the whole array in `value`, though `FindOperator`
          // declares it as the element type.
          const roleFilter = (
            options.where as unknown as { role: FindOperator<RosterRole[]> }
          ).role;
          return Promise.resolve(
            fullRoster.filter((member) =>
              roleFilter.value.includes(member.role),
            ),
          );
        },
      );
      profiles.find.mockResolvedValue([
        makeProfile(),
        makeProfile({
          userId: 'user-mod',
          slug: 'marsha-p',
          firstName: 'Marsha',
          lastName: 'Johnson',
        }),
        makeProfile({
          userId: 'user-plain',
          slug: 'plain-pat',
          firstName: 'Pat',
          lastName: 'Plain',
        }),
      ]);

      const result = await service.getCommunity('circle-of-care', true);

      expect(communityMembers.find).toHaveBeenCalledWith({
        where: {
          communityId: 'community-1',
          role: In([RosterRole.Owner, RosterRole.CoOwner, RosterRole.Mod]),
        },
        order: { joinedAt: 'ASC' },
      });
      expect(result.moderators).toEqual([
        {
          userId: 'user-owner',
          slug: 'ada-lovelace',
          name: 'Ada Lovelace',
          initials: 'AL',
          // The roster renders faces, falling back to initials when a
          // moderator has no avatar.
          avatarUrl: null,
          role: 'owner',
          joinedAt: daysAgo(300).toISOString(),
        },
        {
          userId: 'user-mod',
          slug: 'marsha-p',
          name: 'Marsha Johnson',
          initials: 'MJ',
          avatarUrl: null,
          role: 'mod',
          joinedAt: daysAgo(200).toISOString(),
        },
      ]);
      expect(
        result.moderators.some((moderator) => moderator.slug === 'plain-pat'),
      ).toBe(false);
      expect(result.description).toBe('A place to land softly.');
      expect(result.visibility).toBe('network');
      expect(result.foundedAt).toBe(daysAgo(400).toISOString());
    });

    it('lists a co-owner among the moderation staff', async () => {
      communities.findOne.mockResolvedValue(makeCommunity());
      const fullRoster = [
        makeCommunityMember({
          id: 'member-co-owner',
          userId: 'user-co-owner',
          role: RosterRole.CoOwner,
          joinedAt: daysAgo(250),
        }),
        makeCommunityMember({
          id: 'member-plain',
          userId: 'user-plain',
          role: RosterRole.Member,
          joinedAt: daysAgo(100),
        }),
      ];
      communityMembers.find.mockImplementation(
        (options: FindManyOptions<CommunityMember>) => {
          const roleFilter = (
            options.where as unknown as { role: FindOperator<RosterRole[]> }
          ).role;
          return Promise.resolve(
            fullRoster.filter((member) =>
              roleFilter.value.includes(member.role),
            ),
          );
        },
      );
      profiles.find.mockResolvedValue([
        makeProfile({
          userId: 'user-co-owner',
          slug: 'co-owner-casey',
          firstName: 'Casey',
          lastName: 'Co',
        }),
      ]);

      const result = await service.getCommunity('circle-of-care', true);

      expect(result.moderators.map((moderator) => moderator.userId)).toEqual([
        'user-co-owner',
      ]);
      expect(result.moderators[0]?.role).toBe('co_owner');
    });

    it('answers an unknown slug with the COMMUNITY_NOT_FOUND code', async () => {
      communities.findOne.mockResolvedValue(null);

      await expect(
        service.getCommunity('no-such-place', true),
      ).rejects.toMatchObject({
        status: 404,
        response: { code: 'COMMUNITY_NOT_FOUND' },
      });
    });

    it("scopes the queue to that community's open reports", async () => {
      communities.findOne.mockResolvedValue(makeCommunity());
      const postQueryBuilders = queueQueryBuilders(
        communityPosts.createQueryBuilder,
        {
          'post.id': [
            { contentId: REPORTED_POST_ID, communityId: 'community-1' },
          ],
          'post.community_id': [],
        },
      );
      const replyQueryBuilders = queueQueryBuilders(
        communityPostReplies.createQueryBuilder,
        {
          'reply.id': [
            { contentId: REPORTED_REPLY_ID, communityId: 'community-1' },
          ],
          'post.community_id': [],
        },
      );
      const reportsQueryBuilder = stubReportsQueryBuilder(
        reports.createQueryBuilder,
        [
          makeReport({
            id: 'report-open-post',
            subjectId: REPORTED_POST_ID,
            status: ReportStatus.Open,
            slaDueAt: daysAgo(1),
            createdAt: daysAgo(3),
          }),
          makeReport({
            id: 'report-resolved-reply',
            subjectType: ReportSubjectType.Reply,
            subjectId: REPORTED_REPLY_ID,
            status: ReportStatus.Resolved,
          }),
          makeReport({
            id: 'report-open-community',
            subjectType: ReportSubjectType.Community,
            subjectId: 'circle-of-care',
            severity: ReportSeverity.Low,
            status: ReportStatus.Open,
            slaDueAt: new Date(FIXED_NOW.getTime() + DAY_MS),
            createdAt: daysAgo(1),
            detail: null,
          }),
          // A real, UUID-shaped content id that happens to belong to a
          // different community — the mocked 'post.id' resolution above never
          // returns a row for it, so it should resolve to no community and be
          // dropped, the same as any other out-of-scope subject.
          makeReport({
            id: 'report-open-elsewhere',
            subjectId: REPORTED_POST_ID_ANOTHER_COMMUNITY,
            status: ReportStatus.Open,
          }),
        ],
      );

      const result = await service.getCommunity('circle-of-care', true);

      // Reports are fetched first, narrowed only by subject type — never by a
      // subject-id list built from every post and reply on the platform, which
      // is what used to overflow Postgres' bind-parameter cap. Only the
      // columns `scopedQueueFor`/`summariseReportsByCommunity` actually read
      // are projected (MINOR 1), not the full row.
      expect(reportsQueryBuilder.select).toHaveBeenCalledWith([
        'report.id',
        'report.subjectType',
        'report.subjectId',
        'report.severity',
        'report.reasonCode',
        'report.detail',
        'report.status',
        'report.slaDueAt',
        'report.createdAt',
      ]);
      expect(reportsQueryBuilder.where).toHaveBeenCalledWith(
        'report.subjectType IN (:...subjectTypes)',
        {
          subjectTypes: [
            ReportSubjectType.Post,
            ReportSubjectType.Reply,
            // TS-13. A photo report on a community's own gathering is
            // community-scoped, and its reason set leads with the two
            // emergency-band codes, so leaving it out of the fetch left the
            // dashboard blind to the reports it answers fastest.
            ReportSubjectType.EventPhoto,
            ReportSubjectType.Community,
          ],
        },
      );
      expect(reportsQueryBuilder.orderBy).toHaveBeenCalledWith(
        'report.createdAt',
        'DESC',
      );
      // Only the ids the reports actually reference are resolved, and the
      // `community`-subject report's slug is not among them — it resolves
      // through the slug map instead.
      const expectedReportedContentIds = [
        REPORTED_POST_ID,
        REPORTED_REPLY_ID,
        REPORTED_POST_ID_ANOTHER_COMMUNITY,
      ];
      expect(postQueryBuilders['post.id']!.where).toHaveBeenCalledWith(
        'post.id IN (:...reportedContentIds)',
        { reportedContentIds: expectedReportedContentIds },
      );
      // Reported replies resolve to their PARENT POST's community.
      expect(replyQueryBuilders['reply.id']!.where).toHaveBeenCalledWith(
        'reply.id IN (:...reportedContentIds)',
        { reportedContentIds: expectedReportedContentIds },
      );
      expect(replyQueryBuilders['reply.id']!.innerJoin).toHaveBeenCalledWith(
        CommunityPost,
        'post',
        'post.id = reply.post_id',
      );
      // Open only, newest first; the resolved one and the other community's
      // report are both dropped.
      expect(result.scopedQueue.map((queueItem) => queueItem.id)).toEqual([
        'report-open-community',
        'report-open-post',
      ]);
      expect(result.scopedQueue[0]).toEqual({
        id: 'report-open-community',
        severity: ReportSeverity.Low,
        reasonCode: 'harassment',
        detail: null,
        status: ReportStatus.Open,
        overdue: false,
        createdAt: daysAgo(1).toISOString(),
      });
      expect(result.scopedQueue[1]!.overdue).toBe(true);
      // Three reports resolved to this community, one of them resolved-status.
      expect(result.openReportCount).toBe(2);
      expect(result.resolvedPercentage).toBe(33);
    });

    // SEC-31: a staff member never reads, in a community's queue, a report
    // about something they posted; a colleague still does.
    it('drops reports about the viewing staff member from the scoped queue', async () => {
      communities.findOne.mockResolvedValue(makeCommunity());
      queueQueryBuilders(communityPosts.createQueryBuilder, {
        'post.id': [
          { contentId: REPORTED_POST_ID, communityId: 'community-1' },
        ],
        'post.community_id': [],
      });
      queueQueryBuilders(communityPostReplies.createQueryBuilder, {
        'reply.id': [],
        'post.community_id': [],
      });
      stubReportsQueryBuilder(reports.createQueryBuilder, [
        makeReport({
          id: 'report-about-staff',
          subjectId: REPORTED_POST_ID,
          status: ReportStatus.Open,
        }),
        makeReport({
          id: 'report-about-other',
          subjectId: REPORTED_POST_ID,
          status: ReportStatus.Open,
        }),
      ]);
      const resolveMany = jest
        .spyOn(ReportSubjectResolverService.prototype, 'resolveMany')
        .mockResolvedValue(
          new Map([
            [
              'report-about-staff',
              {
                authorUserId: 'user-staff',
                excerpt: null,
                communityId: 'community-1',
                isAuthorAmbiguous: false,
              },
            ],
            [
              'report-about-other',
              {
                authorUserId: 'user-other',
                excerpt: null,
                communityId: 'community-1',
                isAuthorAmbiguous: false,
              },
            ],
          ]),
        );

      const forStaff = await service.getCommunity(
        'circle-of-care',
        true,
        'user-staff',
      );
      const forColleague = await service.getCommunity(
        'circle-of-care',
        true,
        'user-colleague',
      );
      resolveMany.mockRestore();

      expect(forStaff.scopedQueue.map((queueItem) => queueItem.id)).toEqual([
        'report-about-other',
      ]);
      expect(
        forColleague.scopedQueue.map((queueItem) => queueItem.id).sort(),
      ).toEqual(['report-about-other', 'report-about-staff']);
    });

    // Regression for the CRITICAL fix: `CreateReportDto` only validates
    // `subjectId` as a 1-200 char string, so any member can `POST /reports`
    // with `subjectId: "x"`. `post.id`/`reply.id` are `uuid` columns — an
    // unfiltered non-UUID id reaching their `IN (...)` clause would 500 real
    // Postgres with "invalid input syntax for type uuid", even though a mock
    // here would happily swallow it. A non-UUID subject id must never reach
    // either lookup's bind parameters.
    it('drops a non-UUID subjectId before it can reach the post/reply id lookups', async () => {
      communities.findOne.mockResolvedValue(makeCommunity());
      const postQueryBuilders = queueQueryBuilders(
        communityPosts.createQueryBuilder,
        {
          'post.id': [
            { contentId: REPORTED_POST_ID, communityId: 'community-1' },
          ],
          'post.community_id': [],
        },
      );
      const replyQueryBuilders = queueQueryBuilders(
        communityPostReplies.createQueryBuilder,
        {
          'reply.id': [],
          'post.community_id': [],
        },
      );
      stubReportsQueryBuilder(reports.createQueryBuilder, [
        // Junk, non-UUID subjectId — exactly what an unvalidated
        // `POST /reports` body can produce.
        makeReport({
          id: 'report-junk-subject-id',
          subjectId: 'x',
          status: ReportStatus.Open,
        }),
        makeReport({
          id: 'report-real-post',
          subjectId: REPORTED_POST_ID,
          status: ReportStatus.Open,
        }),
      ]);

      const result = await service.getCommunity('circle-of-care', true);

      // Only the real, UUID-shaped id is bound into either lookup — 'x' never
      // reaches a uuid column comparison.
      expect(postQueryBuilders['post.id']!.where).toHaveBeenCalledWith(
        'post.id IN (:...reportedContentIds)',
        { reportedContentIds: [REPORTED_POST_ID] },
      );
      expect(replyQueryBuilders['reply.id']!.where).toHaveBeenCalledWith(
        'reply.id IN (:...reportedContentIds)',
        { reportedContentIds: [REPORTED_POST_ID] },
      );
      // The junk-subject report resolves to no community (its id was never
      // looked up) and is excluded from the queue; the real one is kept.
      expect(result.scopedQueue.map((queueItem) => queueItem.id)).toEqual([
        'report-real-post',
      ]);
    });

    // TS-13. A photo report is community-scoped through the GATHERING whose
    // album it is in, and its reason set leads with `outing` and `doxxing`, the
    // only two codes in the emergency band. Before this arm existed the
    // dashboard's per-community counts and its scoped queue simply had no row
    // for the subject type built for that band.
    describe('a reported gathering photograph', () => {
      it("counts toward the aggregates of the community hosting the photo's gathering", async () => {
        communities.findOne.mockResolvedValue(makeCommunity());
        queueQueryBuilders(communityPosts.createQueryBuilder, {
          'post.id': [],
          'post.community_id': [],
        });
        queueQueryBuilders(communityPostReplies.createQueryBuilder, {
          'reply.id': [],
          'post.community_id': [],
        });
        const photoQueryBuilders = queueQueryBuilders(
          dataSource.createQueryBuilder,
          {
            'photo.id': [
              { contentId: REPORTED_PHOTO_ID, communityId: 'community-1' },
            ],
          },
        );
        stubReportsQueryBuilder(reports.createQueryBuilder, [
          makeReport({
            id: 'report-open-photo',
            subjectType: ReportSubjectType.EventPhoto,
            subjectId: REPORTED_PHOTO_ID,
            reasonCode: 'outing',
            severity: ReportSeverity.Emergency,
            status: ReportStatus.Open,
            slaDueAt: daysAgo(1),
          }),
        ]);

        const result = await service.getCommunity('circle-of-care', true);

        // The photo's own id is what is bound, and the community comes off the
        // gathering rather than off the uploader's memberships.
        expect(photoQueryBuilders['photo.id']!.where).toHaveBeenCalledWith(
          'photo.id IN (:...reportedContentIds)',
          { reportedContentIds: [REPORTED_PHOTO_ID] },
        );
        expect(photoQueryBuilders['photo.id']!.innerJoin).toHaveBeenCalledWith(
          Gathering,
          'gathering',
          'gathering.id = photo.event_id',
        );
        expect(dataSource.createQueryBuilder).toHaveBeenCalledWith(
          EventPhoto,
          'photo',
        );
        // Counted in the per-community aggregates AND present in the scoped
        // queue, overdue because its one-hour window closed a day ago.
        expect(result.openReportCount).toBe(1);
        expect(result.scopedQueue.map((queueItem) => queueItem.id)).toEqual([
          'report-open-photo',
        ]);
        expect(result.scopedQueue[0]!.overdue).toBe(true);
      });

      it('is dropped when its gathering belongs to no community', async () => {
        communities.findOne.mockResolvedValue(makeCommunity());
        queueQueryBuilders(communityPosts.createQueryBuilder, {
          'post.id': [],
          'post.community_id': [],
        });
        queueQueryBuilders(communityPostReplies.createQueryBuilder, {
          'reply.id': [],
          'post.community_id': [],
        });
        // The `community_id IS NOT NULL` clause plus the inner join mean a
        // photo from a gathering nobody hosts resolves to no row at all.
        const photoQueryBuilders = queueQueryBuilders(
          dataSource.createQueryBuilder,
          { 'photo.id': [] },
        );
        stubReportsQueryBuilder(reports.createQueryBuilder, [
          makeReport({
            id: 'report-open-photo',
            subjectType: ReportSubjectType.EventPhoto,
            subjectId: REPORTED_PHOTO_ID,
            status: ReportStatus.Open,
          }),
        ]);

        const result = await service.getCommunity('circle-of-care', true);

        expect(photoQueryBuilders['photo.id']!.andWhere).toHaveBeenCalledWith(
          'gathering.community_id IS NOT NULL',
        );
        // Attributed to nobody rather than guessed onto this community.
        expect(result.openReportCount).toBe(0);
        expect(result.scopedQueue).toEqual([]);
      });

      it('never reaches the uuid-keyed photo lookup with a non-UUID subjectId', async () => {
        communities.findOne.mockResolvedValue(makeCommunity());
        queueQueryBuilders(communityPosts.createQueryBuilder, {
          'post.id': [],
          'post.community_id': [],
        });
        queueQueryBuilders(communityPostReplies.createQueryBuilder, {
          'reply.id': [],
          'post.community_id': [],
        });
        const photoQueryBuilders = queueQueryBuilders(
          dataSource.createQueryBuilder,
          {
            'photo.id': [
              { contentId: REPORTED_PHOTO_ID, communityId: 'community-1' },
            ],
          },
        );
        stubReportsQueryBuilder(reports.createQueryBuilder, [
          makeReport({
            id: 'report-junk-photo-id',
            subjectType: ReportSubjectType.EventPhoto,
            subjectId: 'x',
            status: ReportStatus.Open,
          }),
          makeReport({
            id: 'report-real-photo',
            subjectType: ReportSubjectType.EventPhoto,
            subjectId: REPORTED_PHOTO_ID,
            status: ReportStatus.Open,
          }),
        ]);

        await service.getCommunity('circle-of-care', true);

        // `event_photos.id` is a uuid column: 'x' would 500 real Postgres.
        expect(photoQueryBuilders['photo.id']!.where).toHaveBeenCalledWith(
          'photo.id IN (:...reportedContentIds)',
          { reportedContentIds: [REPORTED_PHOTO_ID] },
        );
      });
    });

    it('flags truncated when the report scan hits MAX_SCANNED_REPORTS', async () => {
      communities.findOne.mockResolvedValue(makeCommunity());
      const manyReports = Array.from({ length: 2000 }, (_, index) =>
        makeReport({ id: `report-${index}`, subjectId: REPORTED_POST_ID }),
      );
      stubReportsQueryBuilder(reports.createQueryBuilder, manyReports);

      const result = await service.getCommunity('circle-of-care', true);

      expect(result.truncated).toBe(true);
    });

    it('is not truncated under the cap', async () => {
      communities.findOne.mockResolvedValue(makeCommunity());

      const result = await service.getCommunity('circle-of-care', true);

      expect(result.truncated).toBe(false);
    });

    it('carries allowsSubcommunities, a null parent and no spaces for a plain top-level community', async () => {
      communities.findOne.mockResolvedValue(
        makeCommunity({ parentId: null, allowsSubcommunities: true }),
      );

      const result = await service.getCommunity('circle-of-care', true);

      expect(result.allowsSubcommunities).toBe(true);
      expect(result.parent).toBeNull();
      expect(result.subcommunities).toEqual([]);
    });

    it('loads the parent summary for a space', async () => {
      const space = makeCommunity({
        id: 'community-space',
        slug: 'book-club',
        name: 'Book Club',
        parentId: 'community-1',
      });
      communities.findOne.mockImplementation(
        (options: { where: { slug?: string; id?: string } }) => {
          if (options.where.slug === 'book-club') {
            return Promise.resolve(space);
          }
          if (options.where.id === 'community-1') {
            return Promise.resolve(makeCommunity());
          }
          return Promise.resolve(null);
        },
      );

      const result = await service.getCommunity('book-club', true);

      expect(result.parent).toEqual({
        slug: 'circle-of-care',
        name: 'Circle of Care',
      });
    });

    it('lists every space under a parent with its own member count', async () => {
      communities.findOne.mockResolvedValue(
        makeCommunity({ parentId: null, allowsSubcommunities: true }),
      );
      communities.find.mockResolvedValue([
        makeCommunity({
          id: 'community-space',
          slug: 'book-club',
          name: 'Book Club',
          parentId: 'community-1',
          accessTier: AccessTier.Public,
        }),
      ]);
      communityMembers.createQueryBuilder.mockReturnValue(
        makeQueryBuilderStub([{ communityId: 'community-space', count: '5' }]),
      );

      const result = await service.getCommunity('circle-of-care', true);

      expect(result.subcommunities).toEqual([
        {
          slug: 'book-club',
          name: 'Book Club',
          accessTier: AccessTier.Public,
          memberCount: 5,
        },
      ]);
    });
  });

  describe('updateSettings', () => {
    it('404s on an unknown slug', async () => {
      communities.findOne.mockResolvedValue(null);

      await expect(
        service.updateSettings(
          'no-such-place',
          { requiresSecondVouch: true },
          'user-admin',
          true,
        ),
      ).rejects.toThrow(NotFoundException);
    });

    it('409s turning allowsSubcommunities on for a space', async () => {
      communities.findOne.mockResolvedValue(
        makeCommunity({
          parentId: 'community-parent',
          allowsSubcommunities: false,
        }),
      );

      const failure = service.updateSettings(
        'circle-of-care',
        { allowsSubcommunities: true },
        'user-admin',
        true,
      );

      await expect(failure).rejects.toBeInstanceOf(ConflictException);
      await expect(failure).rejects.toMatchObject({
        response: { code: SUBCOMMUNITIES_NOT_ALLOWED_CODE },
      });
      expect(communities.save).not.toHaveBeenCalled();
    });

    it('409s featuring a space and leaves the featured community alone', async () => {
      communities.findOne.mockResolvedValue(
        makeCommunity({ parentId: 'community-parent', isFeatured: false }),
      );

      const failure = service.updateSettings(
        'circle-of-care',
        { isFeatured: true },
        'user-admin',
        true,
      );

      await expect(failure).rejects.toBeInstanceOf(ConflictException);
      await expect(failure).rejects.toMatchObject({
        response: { code: SUBCOMMUNITIES_NOT_ALLOWED_CODE },
      });
      expect(communities.save).not.toHaveBeenCalled();
      expect(governanceLog.log).not.toHaveBeenCalled();
    });

    it('turns allowsSubcommunities on for a parent and logs the diff', async () => {
      communities.findOne.mockResolvedValue(
        makeCommunity({ parentId: null, allowsSubcommunities: false }),
      );

      await service.updateSettings(
        'circle-of-care',
        { allowsSubcommunities: true },
        'user-admin',
        true,
      );

      expect(communities.save).toHaveBeenCalled();
      expect(governanceLog.log).toHaveBeenCalledWith({
        communityId: 'community-1',
        actorUserId: 'user-admin',
        action: GovernanceLogAction.SettingsChanged,
        metadata: {
          adminOverride: true,
          changes: { allowsSubcommunities: { from: false, to: true } },
        },
      });
    });

    it('allows turning the switch off on a space without a guard error', async () => {
      communities.findOne.mockResolvedValue(
        makeCommunity({
          parentId: 'community-parent',
          allowsSubcommunities: false,
        }),
      );

      await expect(
        service.updateSettings(
          'circle-of-care',
          { allowsSubcommunities: false },
          'user-admin',
          true,
        ),
      ).resolves.toBeDefined();
      expect(governanceLog.log).not.toHaveBeenCalled();
    });

    it('refuses allowsSubcommunities on a book club with book_club_no_spaces', async () => {
      communities.findOne.mockResolvedValue(
        makeCommunity({
          kind: CommunityKind.BookClub,
          allowsSubcommunities: false,
        }),
      );

      const failure = service.updateSettings(
        'circle-of-care',
        { allowsSubcommunities: true },
        'user-admin',
        true,
      );

      await expect(failure).rejects.toBeInstanceOf(ConflictException);
      await expect(failure).rejects.toMatchObject({
        response: { code: BOOK_CLUB_NO_SPACES_CODE },
      });
      expect(communities.save).not.toHaveBeenCalled();
      expect(spaceRequestApprovals.closeOpenAsApproved).not.toHaveBeenCalled();
    });

    it('refuses featuring a book club with book_club_cannot_be_featured', async () => {
      communities.findOne.mockResolvedValue(
        makeCommunity({ kind: CommunityKind.BookClub, isFeatured: false }),
      );

      const failure = service.updateSettings(
        'circle-of-care',
        { isFeatured: true },
        'user-admin',
        true,
      );

      await expect(failure).rejects.toBeInstanceOf(ConflictException);
      await expect(failure).rejects.toMatchObject({
        response: { code: BOOK_CLUB_CANNOT_BE_FEATURED_CODE },
      });
      expect(dataSource.transaction).not.toHaveBeenCalled();
      expect(communities.save).not.toHaveBeenCalled();
      expect(governanceLog.log).not.toHaveBeenCalled();
    });

    it('lets an admin switch spaces off on a book club', async () => {
      communities.findOne.mockResolvedValue(
        makeCommunity({
          kind: CommunityKind.BookClub,
          allowsSubcommunities: true,
        }),
      );

      await expect(
        service.updateSettings(
          'circle-of-care',
          { allowsSubcommunities: false },
          'user-admin',
          true,
        ),
      ).resolves.toBeDefined();
      expect(communities.save).toHaveBeenCalled();
    });

    it('closes an open space request when spaces are switched on', async () => {
      communities.findOne.mockResolvedValue(
        makeCommunity({ parentId: null, allowsSubcommunities: false }),
      );

      await service.updateSettings(
        'circle-of-care',
        { allowsSubcommunities: true },
        'admin-1',
        true,
      );

      expect(spaceRequestApprovals.closeOpenAsApproved).toHaveBeenCalledWith(
        expect.objectContaining({ slug: 'circle-of-care' }),
        'admin-1',
      );
    });

    it('closes an open space request on a re-sent true without a governance entry', async () => {
      communities.findOne.mockResolvedValue(
        makeCommunity({ parentId: null, allowsSubcommunities: true }),
      );

      await service.updateSettings(
        'circle-of-care',
        { allowsSubcommunities: true },
        'admin-1',
        true,
      );

      expect(spaceRequestApprovals.closeOpenAsApproved).toHaveBeenCalled();
      expect(governanceLog.log).not.toHaveBeenCalled();
    });

    it('leaves space requests alone when spaces are switched off', async () => {
      communities.findOne.mockResolvedValue(
        makeCommunity({ parentId: null, allowsSubcommunities: true }),
      );

      await service.updateSettings(
        'circle-of-care',
        { allowsSubcommunities: false },
        'admin-1',
        true,
      );

      expect(spaceRequestApprovals.closeOpenAsApproved).not.toHaveBeenCalled();
    });
  });

  describe('freeze', () => {
    it('404s on an unknown slug', async () => {
      communities.findOne.mockResolvedValue(null);

      await expect(
        service.freeze('no-such-place', 'user-admin'),
      ).rejects.toThrow(NotFoundException);
    });

    it('freezes the community and logs the admin override', async () => {
      communities.findOne.mockResolvedValue(makeCommunity({ frozenAt: null }));
      communities.createQueryBuilder.mockReturnValue(
        makeUpdateQueryBuilderStub(1),
      );

      await service.freeze('circle-of-care', 'user-admin');

      expect(governanceLog.log).toHaveBeenCalledWith({
        communityId: 'community-1',
        actorUserId: 'user-admin',
        action: GovernanceLogAction.Frozen,
        metadata: { adminOverride: true },
      });
    });

    it('is idempotent — no governance-log entry when already frozen', async () => {
      communities.findOne.mockResolvedValue(
        makeCommunity({ frozenAt: daysAgo(1) }),
      );
      // The conditional `WHERE frozen_at IS NULL` never matches an
      // already-frozen row, so the real UPDATE would affect 0 rows.
      communities.createQueryBuilder.mockReturnValue(
        makeUpdateQueryBuilderStub(0),
      );

      await service.freeze('circle-of-care', 'user-admin');

      expect(governanceLog.log).not.toHaveBeenCalled();
    });

    it('cascades the freeze onto every live space of a parent, in the same transaction', async () => {
      communities.findOne.mockResolvedValue(
        makeCommunity({ frozenAt: null, parentId: null }),
      );
      communities.createQueryBuilder.mockReturnValue(
        makeUpdateQueryBuilderStub(1),
      );
      subcommunityCascade.freezeSpaces.mockResolvedValue(['space-1']);

      await service.freeze('circle-of-care', 'user-admin');

      expect(subcommunityCascade.freezeSpaces).toHaveBeenCalledWith(
        expect.anything(),
        'community-1',
        'user-admin',
      );
      expect(governanceLog.log).toHaveBeenCalledWith({
        communityId: 'space-1',
        actorUserId: 'user-admin',
        action: GovernanceLogAction.Frozen,
        metadata: { adminOverride: true, reason: 'parent_frozen' },
      });
    });

    it('does not cascade when the community is itself a space', async () => {
      communities.findOne.mockResolvedValue(
        makeCommunity({ frozenAt: null, parentId: 'community-parent' }),
      );
      communities.createQueryBuilder.mockReturnValue(
        makeUpdateQueryBuilderStub(1),
      );

      await service.freeze('circle-of-care', 'user-admin');

      expect(subcommunityCascade.freezeSpaces).not.toHaveBeenCalled();
    });
  });

  describe('unfreeze', () => {
    it('404s on an unknown slug', async () => {
      communities.findOne.mockResolvedValue(null);

      await expect(
        service.unfreeze('no-such-place', 'user-admin'),
      ).rejects.toThrow(NotFoundException);
    });

    it('unfreezes the community and logs the admin override', async () => {
      communities.findOne.mockResolvedValue(
        makeCommunity({ frozenAt: daysAgo(1) }),
      );
      communities.createQueryBuilder.mockReturnValue(
        makeUpdateQueryBuilderStub(1),
      );

      await service.unfreeze('circle-of-care', 'user-admin');

      expect(governanceLog.log).toHaveBeenCalledWith({
        communityId: 'community-1',
        actorUserId: 'user-admin',
        action: GovernanceLogAction.Unfrozen,
        metadata: { adminOverride: true },
      });
    });

    it('is idempotent — no governance-log entry when not frozen', async () => {
      communities.findOne.mockResolvedValue(makeCommunity({ frozenAt: null }));
      communities.createQueryBuilder.mockReturnValue(
        makeUpdateQueryBuilderStub(0),
      );

      await service.unfreeze('circle-of-care', 'user-admin');

      expect(governanceLog.log).not.toHaveBeenCalled();
    });

    it('cascades the lift onto every space this freeze paused, in the same transaction', async () => {
      communities.findOne.mockResolvedValue(
        makeCommunity({ frozenAt: daysAgo(1), parentId: null }),
      );
      communities.createQueryBuilder.mockReturnValue(
        makeUpdateQueryBuilderStub(1),
      );
      subcommunityCascade.unfreezeSpaces.mockResolvedValue(['space-1']);

      await service.unfreeze('circle-of-care', 'user-admin');

      expect(subcommunityCascade.unfreezeSpaces).toHaveBeenCalledWith(
        expect.anything(),
        'community-1',
      );
      expect(governanceLog.log).toHaveBeenCalledWith({
        communityId: 'space-1',
        actorUserId: 'user-admin',
        action: GovernanceLogAction.Unfrozen,
        metadata: { adminOverride: true, reason: 'parent_unfrozen' },
      });
    });

    it('does not cascade when the community is itself a space', async () => {
      communities.findOne.mockResolvedValue(
        makeCommunity({ frozenAt: daysAgo(1), parentId: 'community-parent' }),
      );
      communities.createQueryBuilder.mockReturnValue(
        makeUpdateQueryBuilderStub(1),
      );

      await service.unfreeze('circle-of-care', 'user-admin');

      expect(subcommunityCascade.unfreezeSpaces).not.toHaveBeenCalled();
    });
  });

  describe('archive', () => {
    it('404s on an unknown slug', async () => {
      communities.findOne.mockResolvedValue(null);

      await expect(
        service.archive('no-such-place', 'user-admin'),
      ).rejects.toThrow(NotFoundException);
    });

    it('archives the community — even one with no current owner — and logs the admin override', async () => {
      communities.findOne.mockResolvedValue(
        makeCommunity({ ownerId: null, archivedAt: null }),
      );
      communities.createQueryBuilder.mockReturnValue(
        makeUpdateQueryBuilderStub(1),
      );

      await service.archive('circle-of-care', 'user-admin');

      expect(governanceLog.log).toHaveBeenCalledWith({
        communityId: 'community-1',
        actorUserId: 'user-admin',
        action: GovernanceLogAction.Archived,
        metadata: { adminOverride: true },
      });
    });

    it('is idempotent — no governance-log entry when already archived', async () => {
      communities.findOne.mockResolvedValue(
        makeCommunity({ archivedAt: daysAgo(1) }),
      );
      communities.createQueryBuilder.mockReturnValue(
        makeUpdateQueryBuilderStub(0),
      );

      await service.archive('circle-of-care', 'user-admin');

      expect(governanceLog.log).not.toHaveBeenCalled();
    });

    it('cascades the archive onto every live space of a parent, in the same transaction', async () => {
      communities.findOne.mockResolvedValue(
        makeCommunity({ archivedAt: null, parentId: null }),
      );
      communities.createQueryBuilder.mockReturnValue(
        makeUpdateQueryBuilderStub(1),
      );
      subcommunityCascade.archiveSpaces.mockResolvedValue(['space-1']);

      await service.archive('circle-of-care', 'user-admin');

      expect(subcommunityCascade.archiveSpaces).toHaveBeenCalledWith(
        expect.anything(),
        'community-1',
        FIXED_NOW,
      );
      expect(governanceLog.log).toHaveBeenCalledWith({
        communityId: 'space-1',
        actorUserId: 'user-admin',
        action: GovernanceLogAction.Archived,
        metadata: {
          adminOverride: true,
          reason: 'parent_archived',
          parentId: 'community-1',
        },
      });
    });

    it('does not cascade when the community is itself a space', async () => {
      communities.findOne.mockResolvedValue(
        makeCommunity({ archivedAt: null, parentId: 'community-parent' }),
      );
      communities.createQueryBuilder.mockReturnValue(
        makeUpdateQueryBuilderStub(1),
      );

      await service.archive('circle-of-care', 'user-admin');

      expect(subcommunityCascade.archiveSpaces).not.toHaveBeenCalled();
    });
  });

  describe('unarchive', () => {
    it('404s on an unknown slug', async () => {
      communities.findOne.mockResolvedValue(null);

      await expect(
        service.unarchive('no-such-place', 'user-admin'),
      ).rejects.toThrow(NotFoundException);
    });

    it('unarchives the community and logs the admin override', async () => {
      communities.findOne.mockResolvedValue(
        makeCommunity({ archivedAt: daysAgo(1) }),
      );
      communities.createQueryBuilder.mockReturnValue(
        makeUpdateQueryBuilderStub(1),
      );

      await service.unarchive('circle-of-care', 'user-admin');

      expect(governanceLog.log).toHaveBeenCalledWith({
        communityId: 'community-1',
        actorUserId: 'user-admin',
        action: GovernanceLogAction.Unarchived,
        metadata: { adminOverride: true },
      });
    });

    it('is idempotent: no governance-log entry when not archived', async () => {
      communities.findOne.mockResolvedValue(
        makeCommunity({ archivedAt: null }),
      );
      communities.createQueryBuilder.mockReturnValue(
        makeUpdateQueryBuilderStub(0),
      );

      await service.unarchive('circle-of-care', 'user-admin');

      expect(governanceLog.log).not.toHaveBeenCalled();
    });

    it('cascades the lift onto every space this archive took down, in the same transaction', async () => {
      communities.findOne.mockResolvedValue(
        makeCommunity({ archivedAt: daysAgo(1), parentId: null }),
      );
      communities.createQueryBuilder.mockReturnValue(
        makeUpdateQueryBuilderStub(1),
      );
      subcommunityCascade.unarchiveSpaces.mockResolvedValue(['space-1']);

      await service.unarchive('circle-of-care', 'user-admin');

      expect(subcommunityCascade.unarchiveSpaces).toHaveBeenCalledWith(
        expect.anything(),
        'community-1',
      );
      expect(governanceLog.log).toHaveBeenCalledWith({
        communityId: 'space-1',
        actorUserId: 'user-admin',
        action: GovernanceLogAction.Unarchived,
        metadata: { adminOverride: true, reason: 'parent_unarchived' },
      });
    });

    it('does not cascade when the community is itself a space', async () => {
      communities.findOne.mockResolvedValue(
        makeCommunity({ archivedAt: daysAgo(1), parentId: 'community-parent' }),
      );
      communities.createQueryBuilder.mockReturnValue(
        makeUpdateQueryBuilderStub(1),
      );

      await service.unarchive('circle-of-care', 'user-admin');

      expect(subcommunityCascade.unarchiveSpaces).not.toHaveBeenCalled();
    });
  });

  describe('reassignOwner', () => {
    it('404s on an unknown slug', async () => {
      communities.findOne.mockResolvedValue(null);

      await expect(
        service.reassignOwner('no-such-place', 'user-admin', 'new-owner'),
      ).rejects.toThrow(NotFoundException);
    });

    it('404s COMMUNITY_MEMBER_ACCOUNT_INACTIVE when no active account answers to the slug', async () => {
      communities.findOne.mockResolvedValue(makeCommunity());
      profiles.createQueryBuilder.mockReturnValue(
        makeProfileSlugQueryBuilderStub([]),
      );

      await expect(
        service.reassignOwner('circle-of-care', 'user-admin', 'ghost'),
      ).rejects.toMatchObject({
        status: 404,
        response: { code: 'COMMUNITY_MEMBER_ACCOUNT_INACTIVE' },
      });
    });

    it('404s COMMUNITY_MEMBER_NOT_ON_ROSTER when the target is not on the roster', async () => {
      communities.findOne.mockResolvedValue(makeCommunity());
      profiles.createQueryBuilder.mockReturnValue(
        makeProfileSlugQueryBuilderStub([
          makeProfile({ userId: 'user-elsewhere', slug: 'elsewhere' }),
        ]),
      );
      communityMembers.findOne.mockResolvedValue(null);

      await expect(
        service.reassignOwner('circle-of-care', 'user-admin', 'elsewhere'),
      ).rejects.toMatchObject({
        status: 404,
        response: { code: 'COMMUNITY_MEMBER_NOT_ON_ROSTER' },
      });
    });

    it('works even when the community currently has no owner', async () => {
      communities.findOne.mockResolvedValue(
        makeCommunity({ ownerId: null, needsOwnerReviewAt: daysAgo(1) }),
      );
      profiles.createQueryBuilder.mockReturnValue(
        makeProfileSlugQueryBuilderStub([
          makeProfile({ userId: 'user-newowner', slug: 'new-owner' }),
        ]),
      );
      communityMembers.findOne.mockResolvedValue(
        makeCommunityMember({
          id: 'member-newowner',
          userId: 'user-newowner',
          role: RosterRole.Mod,
        }),
      );

      await service.reassignOwner('circle-of-care', 'user-admin', 'new-owner');

      expect(governanceLog.log).toHaveBeenCalledWith({
        communityId: 'community-1',
        actorUserId: 'user-admin',
        action: GovernanceLogAction.OwnershipTransferred,
        targetUserId: 'user-newowner',
        metadata: { adminOverride: true, previousOwnerId: null },
      });
    });

    it('rejects the house account as a target', async () => {
      communities.findOne.mockResolvedValue(makeCommunity());
      profiles.createQueryBuilder.mockReturnValue(
        makeProfileSlugQueryBuilderStub([
          makeProfile({ userId: 'user-house', slug: 'house-account' }),
        ]),
      );
      communityMembers.findOne.mockResolvedValue(
        makeCommunityMember({ userId: 'user-house', role: RosterRole.Member }),
      );
      users.findOne.mockResolvedValue({ id: 'user-house', isSystem: true });

      await expect(
        service.reassignOwner('circle-of-care', 'user-admin', 'house-account'),
      ).rejects.toThrow(BadRequestException);
      await expect(
        service.reassignOwner('circle-of-care', 'user-admin', 'house-account'),
      ).rejects.toMatchObject({
        status: 400,
        response: { code: 'COMMUNITY_OWNER_HOUSE_ACCOUNT' },
      });
      expect(governanceLog.log).not.toHaveBeenCalled();
    });

    it('is idempotent — no write or log when the target already owns it', async () => {
      communities.findOne.mockResolvedValue(
        makeCommunity({ ownerId: 'user-owner' }),
      );
      profiles.createQueryBuilder.mockReturnValue(
        makeProfileSlugQueryBuilderStub([makeProfile()]),
      );
      communityMembers.findOne.mockResolvedValue(
        makeCommunityMember({ userId: 'user-owner', role: RosterRole.Owner }),
      );

      await service.reassignOwner(
        'circle-of-care',
        'user-admin',
        'ada-lovelace',
      );

      expect(dataSource.transaction).not.toHaveBeenCalled();
      expect(governanceLog.log).not.toHaveBeenCalled();
    });
  });

  describe('removeMember', () => {
    it('404s on an unknown slug', async () => {
      communities.findOne.mockResolvedValue(null);

      await expect(
        service.removeMember('no-such-place', 'user-admin', 'some-member'),
      ).rejects.toThrow(NotFoundException);
    });

    it('404s COMMUNITY_MEMBER_ACCOUNT_INACTIVE when no active account answers to the slug', async () => {
      communities.findOne.mockResolvedValue(makeCommunity());
      profiles.createQueryBuilder.mockReturnValue(
        makeProfileSlugQueryBuilderStub([]),
      );

      await expect(
        service.removeMember('circle-of-care', 'user-admin', 'ghost'),
      ).rejects.toMatchObject({
        status: 404,
        response: { code: 'COMMUNITY_MEMBER_ACCOUNT_INACTIVE' },
      });
    });

    it('404s COMMUNITY_MEMBER_NOT_ON_ROSTER when the target is not on the roster', async () => {
      communities.findOne.mockResolvedValue(makeCommunity());
      profiles.createQueryBuilder.mockReturnValue(
        makeProfileSlugQueryBuilderStub([
          makeProfile({ userId: 'user-elsewhere', slug: 'elsewhere' }),
        ]),
      );
      communityMembers.findOne.mockResolvedValue(null);

      await expect(
        service.removeMember('circle-of-care', 'user-admin', 'elsewhere'),
      ).rejects.toMatchObject({
        status: 404,
        response: { code: 'COMMUNITY_MEMBER_NOT_ON_ROSTER' },
      });
    });

    it('rejects removing the owner directly', async () => {
      communities.findOne.mockResolvedValue(makeCommunity());
      profiles.createQueryBuilder.mockReturnValue(
        makeProfileSlugQueryBuilderStub([makeProfile()]),
      );
      communityMembers.findOne.mockResolvedValue(
        makeCommunityMember({ userId: 'user-owner', role: RosterRole.Owner }),
      );

      await expect(
        service.removeMember('circle-of-care', 'user-admin', 'ada-lovelace'),
      ).rejects.toThrow(BadRequestException);
      await expect(
        service.removeMember('circle-of-care', 'user-admin', 'ada-lovelace'),
      ).rejects.toMatchObject({
        status: 400,
        response: { code: 'COMMUNITY_OWNER_NOT_REMOVABLE' },
      });
      expect(communityMembers.delete).not.toHaveBeenCalled();
    });

    it('removes a plain member and logs the admin override', async () => {
      communities.findOne.mockResolvedValue(makeCommunity());
      profiles.createQueryBuilder.mockReturnValue(
        makeProfileSlugQueryBuilderStub([
          makeProfile({ userId: 'user-plain', slug: 'plain-pat' }),
        ]),
      );
      communityMembers.findOne.mockResolvedValue(
        makeCommunityMember({
          id: 'member-plain',
          userId: 'user-plain',
          role: RosterRole.Member,
        }),
      );

      await service.removeMember('circle-of-care', 'user-admin', 'plain-pat');

      expect(communityMembers.delete).toHaveBeenCalledWith({
        id: 'member-plain',
      });
      expect(governanceLog.log).toHaveBeenCalledWith({
        communityId: 'community-1',
        actorUserId: 'user-admin',
        action: GovernanceLogAction.MemberRemoved,
        targetUserId: 'user-plain',
        metadata: { adminOverride: true },
      });
    });

    it('cascades onto every space of a parent, in the same transaction as the removal', async () => {
      communities.findOne.mockResolvedValue(makeCommunity({ parentId: null }));
      profiles.createQueryBuilder.mockReturnValue(
        makeProfileSlugQueryBuilderStub([
          makeProfile({ userId: 'user-plain', slug: 'plain-pat' }),
        ]),
      );
      communityMembers.findOne.mockResolvedValue(
        makeCommunityMember({
          id: 'member-plain',
          userId: 'user-plain',
          role: RosterRole.Member,
        }),
      );

      await service.removeMember('circle-of-care', 'user-admin', 'plain-pat');

      expect(
        subcommunityCascade.removeParentMemberFromSpaces,
      ).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ id: 'community-1' }),
        'user-plain',
      );
    });

    it('does not cascade when the community is itself a space', async () => {
      communities.findOne.mockResolvedValue(
        makeCommunity({ parentId: 'community-parent' }),
      );
      profiles.createQueryBuilder.mockReturnValue(
        makeProfileSlugQueryBuilderStub([
          makeProfile({ userId: 'user-plain', slug: 'plain-pat' }),
        ]),
      );
      communityMembers.findOne.mockResolvedValue(
        makeCommunityMember({
          id: 'member-plain',
          userId: 'user-plain',
          role: RosterRole.Member,
        }),
      );

      await service.removeMember('circle-of-care', 'user-admin', 'plain-pat');

      expect(
        subcommunityCascade.removeParentMemberFromSpaces,
      ).not.toHaveBeenCalled();
    });

    it("reassigns a removed member's owned spaces to the parent's owner", async () => {
      communities.findOne.mockResolvedValue(
        makeCommunity({ parentId: null, ownerId: 'user-owner' }),
      );
      profiles.createQueryBuilder.mockReturnValue(
        makeProfileSlugQueryBuilderStub([
          makeProfile({ userId: 'user-plain', slug: 'plain-pat' }),
        ]),
      );
      communityMembers.findOne.mockResolvedValue(
        makeCommunityMember({
          id: 'member-plain',
          userId: 'user-plain',
          role: RosterRole.Member,
        }),
      );
      // The cascade cleared one space row and passed that space, which the
      // removed member owned, to the parent's owner. The reassignment itself
      // is pinned in `subcommunity-cascade.service.spec.ts`.
      subcommunityCascade.removeParentMemberFromSpaces.mockResolvedValue({
        removedSpaceIds: ['space-owned-by-plain'],
        reassignedSpaceIds: ['space-owned-by-plain'],
      });

      await service.removeMember('circle-of-care', 'user-admin', 'plain-pat');

      expect(eventEmitter.emit).toHaveBeenCalledWith(COMMUNITY_MEMBER_LEFT, {
        communityId: 'space-owned-by-plain',
        userId: 'user-plain',
      });

      expect(governanceLog.log).toHaveBeenCalledWith({
        communityId: 'space-owned-by-plain',
        actorUserId: 'user-admin',
        action: GovernanceLogAction.OwnershipTransferred,
        targetUserId: 'user-owner',
        metadata: {
          adminOverride: true,
          reason: 'parent_cascade',
          previousOwnerId: 'user-plain',
        },
      });
    });

    function arrangePlainMemberRemoval(): void {
      communities.findOne.mockResolvedValue(makeCommunity());
      profiles.createQueryBuilder.mockReturnValue(
        makeProfileSlugQueryBuilderStub([
          makeProfile({ userId: 'user-plain', slug: 'plain-pat' }),
        ]),
      );
      communityMembers.findOne.mockResolvedValue(
        makeCommunityMember({
          id: 'member-plain',
          userId: 'user-plain',
          role: RosterRole.Member,
        }),
      );
    }

    function makeBan(overrides: Partial<CommunityBan> = {}): CommunityBan {
      return {
        id: 'ban-1',
        communityId: 'community-1',
        userId: 'user-plain',
        bannedByUserId: 'user-admin',
        reason: null,
        expiresAt: null,
        ruleIndex: null,
        ruleVersion: null,
        ruleText: null,
        createdAt: FIXED_NOW,
        ...overrides,
      };
    }

    it('notifies the removed member with the community name', async () => {
      arrangePlainMemberRemoval();

      await service.removeMember('circle-of-care', 'user-admin', 'plain-pat');

      expect(notifications.create).toHaveBeenCalledTimes(1);
      expect(notifications.create).toHaveBeenCalledWith(
        'user-plain',
        NotificationType.CommunityMemberRemoved,
        {
          source: 'community',
          communitySlug: 'circle-of-care',
          communityName: 'Circle of Care',
        },
      );
    });

    it('sends the removal bell with no actor so a block cannot suppress it', async () => {
      arrangePlainMemberRemoval();

      await service.removeMember('circle-of-care', 'user-admin', 'plain-pat');

      const [, , payload, ...actorArguments] = notifications.create.mock
        .calls[0] as [string, NotificationType, Record<string, unknown>];
      expect(actorArguments).toEqual([]);
      expect(payload).not.toHaveProperty('actorId');
      expect(Object.values(payload)).not.toContain('user-admin');
    });

    it('still completes the removal when the bell cannot be sent', async () => {
      arrangePlainMemberRemoval();
      notifications.create.mockRejectedValue(new Error('push down'));

      await expect(
        service.removeMember('circle-of-care', 'user-admin', 'plain-pat'),
      ).resolves.toBeUndefined();
      expect(communityMembers.delete).toHaveBeenCalledWith({
        id: 'member-plain',
      });
    });

    it('writes no bar by default', async () => {
      arrangePlainMemberRemoval();

      await service.removeMember('circle-of-care', 'user-admin', 'plain-pat');

      expect(bans.createQueryBuilder).not.toHaveBeenCalled();
      expect(eventEmitter.emit).not.toHaveBeenCalledWith(
        ACCOUNT_REMOVED,
        expect.anything(),
      );
      expect(governanceLog.logModerationAudit).not.toHaveBeenCalled();
      expect(notifications.create).not.toHaveBeenCalledWith(
        expect.anything(),
        NotificationType.CommunityBanned,
        expect.anything(),
      );
    });

    it('writes a permanent bar, a ban-evasion signal and a banned bell when barReturn is set', async () => {
      arrangePlainMemberRemoval();
      bans.findOne.mockResolvedValue(makeBan());

      await service.removeMember('circle-of-care', 'user-admin', 'plain-pat', {
        shouldBarReturn: true,
      });

      expect(banInsertValues).toHaveBeenCalledWith({
        communityId: 'community-1',
        userId: 'user-plain',
        bannedByUserId: 'user-admin',
        reason: null,
        expiresAt: null,
        ruleIndex: null,
        ruleVersion: null,
        ruleText: null,
      });
      expect(eventEmitter.emit).toHaveBeenCalledWith(ACCOUNT_REMOVED, {
        userId: 'user-plain',
        removalKind: RemovalKind.CommunityBan,
        communityId: 'community-1',
        removedAt: FIXED_NOW,
      });
      expect(governanceLog.logModerationAudit).toHaveBeenCalledWith({
        actorUserId: 'user-admin',
        action: COMMUNITY_BAN_AUDIT_ACTION,
        targetUserId: 'user-plain',
        note: null,
        duration: null,
      });
      // One bell, the banned one, with no actor argument.
      expect(notifications.create).toHaveBeenCalledTimes(1);
      expect(notifications.create).toHaveBeenCalledWith(
        'user-plain',
        NotificationType.CommunityBanned,
        {
          source: 'community',
          communitySlug: 'circle-of-care',
          communityName: 'Circle of Care',
          reason: null,
          expiresAt: null,
          ruleText: null,
          ruleIndex: null,
          ruleVersion: null,
        },
      );
    });

    it('logs MemberBanned with adminOverride when barring', async () => {
      arrangePlainMemberRemoval();
      bans.findOne.mockResolvedValue(makeBan());

      await service.removeMember('circle-of-care', 'user-admin', 'plain-pat', {
        shouldBarReturn: true,
      });

      expect(governanceLog.log).toHaveBeenCalledWith({
        communityId: 'community-1',
        actorUserId: 'user-admin',
        action: GovernanceLogAction.MemberBanned,
        targetUserId: 'user-plain',
        metadata: { adminOverride: true, banExpiresAt: null },
      });
      expect(governanceLog.log).not.toHaveBeenCalledWith(
        expect.objectContaining({ action: GovernanceLogAction.MemberRemoved }),
      );
    });

    it('keeps the ban already on file when the member is already barred', async () => {
      arrangePlainMemberRemoval();
      // The insert hit the unique (community, user) index and wrote nothing;
      // the read-back returns the timed bar a community moderator set.
      const existingExpiry = new Date('2026-08-19T12:00:00.000Z');
      bans.findOne.mockResolvedValue(
        makeBan({
          id: 'ban-existing',
          bannedByUserId: 'user-mod',
          reason: 'Spam in the welcome thread',
          expiresAt: existingExpiry,
        }),
      );

      await service.removeMember('circle-of-care', 'user-admin', 'plain-pat', {
        shouldBarReturn: true,
      });

      expect(bans.findOne).toHaveBeenCalledWith({
        where: { communityId: 'community-1', userId: 'user-plain' },
      });
      expect(governanceLog.log).toHaveBeenCalledWith(
        expect.objectContaining({
          action: GovernanceLogAction.MemberBanned,
          metadata: {
            adminOverride: true,
            banExpiresAt: existingExpiry.toISOString(),
          },
        }),
      );
      expect(notifications.create).toHaveBeenCalledWith(
        'user-plain',
        NotificationType.CommunityBanned,
        expect.objectContaining({
          reason: 'Spam in the welcome thread',
          expiresAt: existingExpiry.toISOString(),
        }),
      );
    });
  });
});
