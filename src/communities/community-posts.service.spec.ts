import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import {
  resetImageUrlBaseForTesting,
  setImageUrlBase,
} from '../common/image-url';
import { MentionNotificationService } from '../mentions/mention-notification.service';
import { NotificationType } from '../notifications/entities/notification.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { BlockFilterService } from '../social/block-filter.service';
import { ContentModerationService } from '../content-moderation/content-moderation.service';
import { Event } from '../events/entities/event.entity';
import { EventPhoto } from '../events/entities/event-photo.entity';
import { ImageSlots } from '../storage/image-slot/image-slots.service';
import { InMemoryImageSlotStore } from '../storage/image-slot/in-memory-image-slot-store';
import { Profile } from '../users/entities/profile.entity';
import { CommunityGovernanceLogService } from './community-governance-log.service';
import { CommunityMembershipService } from './community-membership.service';
import {
  COMMUNITY_POST_CREATED,
  COMMUNITY_REPLY_CREATED,
} from './community.events';
import type { CommunityNameMarks } from '../community-badges/community-badge-response';
import { CommunityNameMarksService } from '../community-badges/community-name-marks.service';
import { CommunityPostsService } from './community-posts.service';
import { GovernanceLogAction } from './entities/community-governance-log.entity';
import {
  CommunityMember,
  RosterRole,
} from './entities/community-member.entity';
import { CommunityPostEdit } from './entities/community-post-edit.entity';
import {
  CommunityPostReaction,
  ReactionKey,
} from './entities/community-post-reaction.entity';
import { CommunityPostReplyEdit } from './entities/community-post-reply-edit.entity';
import { CommunityPostReply } from './entities/community-post-reply.entity';
import { CommunityPost, PostKind } from './entities/community-post.entity';
import {
  AccessTier,
  Community,
  CommunityKind,
  CommunityType,
} from './entities/community.entity';
import {
  Report,
  ReportSeverity,
  ReportStatus,
  ReportSubjectType,
} from '../reports/entities/report.entity';

// A chainable query-builder stub whose terminal methods resolve to empty
// results by default (mirrors `communities.service.spec.ts`'s `qbStub`).
const qbStub = () => {
  const qb: Record<string, jest.Mock> = {};
  for (const m of [
    'where',
    'andWhere',
    'orderBy',
    'addOrderBy',
    'skip',
    'take',
  ]) {
    qb[m] = jest.fn().mockReturnValue(qb);
  }
  qb.getManyAndCount = jest.fn().mockResolvedValue([[], 0]);
  return qb;
};

// Chainable stub for `listCommunityReports`'s `reports.createQueryBuilder()`
// (`select`-less; terminal `getMany`, default empty).
const reportsQbStub = () => {
  const qb: Record<string, jest.Mock> = {};
  for (const m of ['select', 'where', 'andWhere', 'orderBy', 'take']) {
    qb[m] = jest.fn().mockReturnValue(qb);
  }
  qb.getMany = jest.fn().mockResolvedValue([]);
  return qb;
};

// The `.insert().into().values().orIgnore().execute()` chain used by
// `addReaction` (mirrors `EventsService.addCohost`'s idiom). Also carries the
// `select/groupBy/getRawMany` chain, because `addReaction`/`likeFlatPost`
// reuse this SAME mocked `createQueryBuilder` return value for the
// `reactionAggregatesByPost` aggregate query that runs afterward while
// building the returned post DTO.
const insertQbStub = () => {
  const qb: Record<string, jest.Mock> = {};
  qb.insert = jest.fn().mockReturnValue(qb);
  qb.into = jest.fn().mockReturnValue(qb);
  qb.values = jest.fn().mockReturnValue(qb);
  qb.orIgnore = jest.fn().mockReturnValue(qb);
  qb.execute = jest.fn().mockResolvedValue({ raw: [], generatedMaps: [] });
  for (const m of ['select', 'addSelect', 'where', 'groupBy', 'addGroupBy']) {
    qb[m] = jest.fn().mockReturnValue(qb);
  }
  qb.getRawMany = jest.fn().mockResolvedValue([]);
  return qb;
};

// A raw-query-builder stub for the aggregate / `ROW_NUMBER()` window queries
// behind `topRepliesByPost`/`replyCountByPost`/`reactionAggregatesByPost`
// (terminal `getRawMany()`, default empty). `.from()` invokes its subquery
// callback (if given one) against a fresh stub of the same shape, so
// `blockFilter.excludeHidden` still gets exercised on the inner builder,
// mirroring the real subquery `topRepliesByPost` builds.
const rawQbStub = (rows: unknown[] = []) => {
  const qb: Record<string, jest.Mock> = {};
  for (const m of [
    'select',
    'addSelect',
    'where',
    'andWhere',
    'groupBy',
    'addGroupBy',
    'orderBy',
    'addOrderBy',
  ]) {
    qb[m] = jest.fn().mockReturnValue(qb);
  }
  qb.from = jest.fn((arg: unknown) => {
    // `.from()` has two forms: `.from(subQueryCallback, alias)` and
    // `.from(EntityClass, alias)`. Both an arrow callback and an entity class
    // are `typeof === 'function'`, so distinguish them: only an arrow
    // subquery callback (no `prototype`) should be invoked. An entity class
    // (e.g. `CommunityPostReply`) has a `prototype` and would otherwise be
    // called without `new` — the "cannot be invoked without 'new'" throw.
    if (typeof arg === 'function' && !('prototype' in arg)) {
      (arg as (sub: Record<string, jest.Mock>) => unknown)(rawQbStub());
    }
    return qb;
  });
  qb.getRawMany = jest.fn().mockResolvedValue(rows);
  return qb;
};

const GRINNING_FACE = '\u{1F600}';

const COMMUNITY: Community = {
  id: 'c1',
  slug: 'queer-devs',
  name: 'Queer Devs',
  purpose: 'p',
  type: CommunityType.Professional,
  whoFor: 'w',
  tagline: 't',
  accessTier: AccessTier.Public,
  rosterVisible: true,
  requiresSecondVouch: false,
  autoFreezeOnReports: false,
  features: [],
  rules: [],
  tags: [],
  coverImageUrl: null,
  ownerId: 'owner-1',
  ref: 'QP-C-0001',
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  updatedAt: new Date('2026-01-01T00:00:00.000Z'),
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
  kind: CommunityKind.Community,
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
};

const POST: CommunityPost = {
  id: 'p1',
  communityId: 'c1',
  authorId: 'author-1',
  body: 'hello',
  image: null,
  kind: PostKind.Post,
  pinned: false,
  createdAt: new Date('2026-01-02T00:00:00.000Z'),
  editedAt: null,
  deletedAt: null,
  // Live post, so nobody set a tombstone (BE-COM-01). `assertCanRestore`
  // reads this column, and `undefined` would be judged as "someone else
  // deleted it" rather than "not tombstoned".
  deletedById: null,
};

const REPLY: CommunityPostReply = {
  id: 'r1',
  postId: 'p1',
  authorId: 'author-1',
  text: 'a reply',
  createdAt: new Date('2026-01-02T12:00:00.000Z'),
  editedAt: null,
  deletedAt: null,
  deletedById: null,
};

// Marks for one flair wearer who also holds a recent gift.
const FLAIR_MARKS: CommunityNameMarks = {
  flair: { name: 'Regular', starterKey: null, iconKey: 'star', tint: 'coral' },
  hasRecentGift: true,
};

const AUTHOR_PROFILE = {
  userId: 'author-1',
  slug: 'ash',
  firstName: 'Ash',
  lastName: 'R',
  avatarUrl: null,
};

describe('CommunityPostsService', () => {
  let service: CommunityPostsService;
  let communities: { findOne: jest.Mock };
  // `find` is the roster fan-out's single recipient projection (see
  // `notifyRosterOfPost`); `findOne` is every roster-membership gate.
  let members: { findOne: jest.Mock; find: jest.Mock };
  let posts: {
    findOne: jest.Mock;
    find: jest.Mock;
    create: jest.Mock;
    save: jest.Mock;
    createQueryBuilder: jest.Mock;
    manager: { transaction: jest.Mock };
  };
  let reactions: {
    find: jest.Mock;
    delete: jest.Mock;
    count: jest.Mock;
    createQueryBuilder: jest.Mock;
  };
  let replies: {
    findOne: jest.Mock;
    find: jest.Mock;
    create: jest.Mock;
    save: jest.Mock;
    createQueryBuilder: jest.Mock;
    manager: { createQueryBuilder: jest.Mock };
  };
  let profiles: { find: jest.Mock };
  let blockFilter: {
    excludeHidden: jest.Mock;
    hiddenUserIds: jest.Mock;
    isBlockedEitherWay: jest.Mock;
  };
  let postEdits: { create: jest.Mock; save: jest.Mock; find: jest.Mock };
  let replyEdits: { create: jest.Mock; save: jest.Mock; find: jest.Mock };
  let mentions: { notify: jest.Mock; notifyPostReply: jest.Mock };
  // Roster-wide post fan-out. Batched: `notifyRosterOfPost` calls
  // `createForRecipients` once per chunk of recipients, never once per member.
  let notifications: { createForRecipients: jest.Mock; create: jest.Mock };
  // PRD-147. A moderator takedown writes one governance entry and one
  // notification to the author; an author deleting their own writes neither.
  let governanceLog: { log: jest.Mock };
  // `statesForAnyType` returns an empty map by default (every subject falls
  // back to `CommunityPostsService.VISIBLE`); `excludeHidden` is a pass-through
  // on the query builder, mirroring the `blockFilter` stub above — the real
  // in-SQL exclusion is exercised against a live DB in e2e, not here.
  // `stateFor` backs `assertCommunityInteriorReadable`'s takedown gate
  // (ENG-426) and defaults to fully visible: `hidden: false, removed: false`.
  let contentModeration: {
    statesForAnyType: jest.Mock;
    excludeHidden: jest.Mock;
    stateFor: jest.Mock;
  };
  // SEC-160: the post photo slot runs through the real `ImageSlots` over an
  // in-memory store. A test that wants a copy seeds the source object; the
  // store logs every copy made (`copiedKeys`) and every object deleted
  // (`deletedKeys`), whether a failed write discarded it (ENG-747) or a
  // committed edit retired it (ENG-743). Nothing is referenced elsewhere
  // unless a test marks it.
  let imageSlotStore: InMemoryImageSlotStore;
  // `listCommunityReports`'s open-report query (`createQueryBuilder`, default
  // empty) — the `posts`/`replies` repos it also reads from are the same
  // mocks every other test in this file already sets up.
  let reports: { createQueryBuilder: jest.Mock };
  // The effective-role resolver. By default it reads the caller's own roster
  // row through `members.findOne`, so the top-level cases below keep seeding
  // roles there; the space cases override it with the resolved role.
  let communityMembership: { effectiveRole: jest.Mock };
  // TS-13: the `event_photo` arm of that queue. Both default to empty, so a
  // page with no photo report never touches either repository.
  let eventPhotos: { find: jest.Mock };
  let events: { find: jest.Mock };
  // `COMMUNITY_POST_CREATED`, the profile-activity fire-and-forget the
  // excerpt-boundary spec below reads back.
  let eventEmitter: { emit: jest.Mock };
  // Batched worn flair and recent-gift marks; empty by default so every
  // author maps to no marks unless a test seeds some.
  let nameMarks: { marksFor: jest.Mock; marksForPost: jest.Mock };

  beforeEach(async () => {
    communities = { findOne: jest.fn().mockResolvedValue(COMMUNITY) };
    members = {
      findOne: jest.fn().mockResolvedValue(null),
      // Empty roster by default, so the post fan-out is a no-op unless a test
      // seeds recipients for it.
      find: jest.fn().mockResolvedValue([]),
    };
    posts = {
      // Fresh clone per call: the service mutates the resolved post in place
      // (body/pinned/editedAt/deletedAt), so returning the shared `POST`
      // reference would leak those mutations across tests.
      findOne: jest.fn(() => Promise.resolve({ ...POST })),
      // Only `listCommunityReports` reads posts by a batch of ids; every
      // other path here goes through `findOne` or the query builder.
      find: jest.fn().mockResolvedValue([]),
      create: jest.fn((v: object) => v),
      save: jest.fn((v: unknown) =>
        Promise.resolve({
          id: 'post-id',
          createdAt: new Date('2026-01-02T00:00:00.000Z'),
          ...(v as object),
        }),
      ),
      createQueryBuilder: jest.fn(() => qbStub()),
      // `updatePost` now persists the edit snapshot + the mutated post together
      // inside `posts.manager.transaction`. The stub runs the callback
      // synchronously and routes each `manager.save(row)` to the same repo mock
      // the assertions target: the pre-edit snapshot (it carries `previousBody`)
      // to `postEdits.save`, everything else (the post) to `posts.save`.
      manager: {
        transaction: jest.fn(
          async (
            callback: (managerLike: {
              save: (row: Record<string, unknown>) => unknown;
            }) => Promise<unknown>,
          ) =>
            callback({
              save: (row: Record<string, unknown>): unknown =>
                'previousBody' in row ? postEdits.save(row) : posts.save(row),
            }),
        ),
      },
    };
    reactions = {
      find: jest.fn().mockResolvedValue([]),
      delete: jest.fn().mockResolvedValue({ affected: 1 }),
      count: jest.fn().mockResolvedValue(0),
      createQueryBuilder: jest.fn(() => insertQbStub()),
    };
    replies = {
      // Fresh clone per call, for the same reason `posts.findOne` clones: the
      // service mutates the resolved reply in place (text/editedAt/deletedAt),
      // and handing out the shared `REPLY` reference leaked those mutations
      // into later tests that read the same fixture.
      findOne: jest.fn(() => Promise.resolve({ ...REPLY })),
      find: jest.fn().mockResolvedValue([]),
      create: jest.fn((v: object) => v),
      save: jest.fn((v: unknown) =>
        Promise.resolve({
          id: 'r1',
          ...(v as object),
          createdAt: new Date('2026-01-03T00:00:00.000Z'),
        }),
      ),
      // `replyCountByPost`'s `GROUP BY post_id` aggregate — default empty
      // (no replies), matching the old `find.mockResolvedValue([])` default.
      createQueryBuilder: jest.fn(() => rawQbStub()),
      // `topRepliesByPost`'s `ROW_NUMBER()` window subquery — default empty.
      manager: { createQueryBuilder: jest.fn(() => rawQbStub()) },
    };
    profiles = { find: jest.fn().mockResolvedValue([]) };
    blockFilter = {
      excludeHidden: jest.fn((qb: unknown) => qb),
      hiddenUserIds: jest.fn().mockResolvedValue(new Set<string>()),
      // `assertCanInteract`'s block check; no block unless a test seeds one.
      isBlockedEitherWay: jest.fn().mockResolvedValue(false),
    };
    postEdits = {
      create: jest.fn((v: object) => v),
      save: jest.fn().mockResolvedValue(undefined),
      find: jest.fn().mockResolvedValue([]),
    };
    replyEdits = {
      create: jest.fn((v: object) => v),
      save: jest.fn().mockResolvedValue(undefined),
      find: jest.fn().mockResolvedValue([]),
    };
    // `notify` resolves to the Set of @mentioned user ids the caller checks
    // (`if (!mentioned.has(post.authorId))`) before firing the reply-notify;
    // default empty so the post-author notification always runs.
    mentions = {
      notify: jest.fn().mockResolvedValue(new Set<string>()),
      notifyPostReply: jest.fn().mockResolvedValue(undefined),
    };
    contentModeration = {
      statesForAnyType: jest.fn().mockResolvedValue(new Map()),
      excludeHidden: jest.fn((qb: unknown) => qb),
      stateFor: jest.fn().mockResolvedValue({ hidden: false, removed: false }),
    };
    imageSlotStore = new InMemoryImageSlotStore();
    notifications = {
      createForRecipients: jest.fn().mockResolvedValue(undefined),
      // `recordTakedown`'s single-recipient write (PRD-147).
      create: jest.fn().mockResolvedValue(null),
    };
    governanceLog = { log: jest.fn().mockResolvedValue(undefined) };
    reports = { createQueryBuilder: jest.fn(() => reportsQbStub()) };
    eventPhotos = { find: jest.fn().mockResolvedValue([]) };
    events = { find: jest.fn().mockResolvedValue([]) };
    eventEmitter = { emit: jest.fn() };
    nameMarks = {
      marksFor: jest.fn().mockResolvedValue(new Map()),
      marksForPost: jest.fn().mockResolvedValue(new Map()),
    };
    communityMembership = {
      effectiveRole: jest.fn(
        async (community: { id: string }, userId: string) => {
          const row = (await members.findOne({
            where: { communityId: community.id, userId },
          })) as { role?: RosterRole } | null;
          return row?.role ?? null;
        },
      ),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CommunityPostsService,
        { provide: getRepositoryToken(Community), useValue: communities },
        { provide: getRepositoryToken(CommunityMember), useValue: members },
        { provide: getRepositoryToken(CommunityPost), useValue: posts },
        {
          provide: getRepositoryToken(CommunityPostReaction),
          useValue: reactions,
        },
        { provide: getRepositoryToken(CommunityPostReply), useValue: replies },
        { provide: getRepositoryToken(Profile), useValue: profiles },
        { provide: BlockFilterService, useValue: blockFilter },
        { provide: getRepositoryToken(CommunityPostEdit), useValue: postEdits },
        {
          provide: getRepositoryToken(CommunityPostReplyEdit),
          useValue: replyEdits,
        },
        { provide: getRepositoryToken(Report), useValue: reports },
        { provide: getRepositoryToken(EventPhoto), useValue: eventPhotos },
        { provide: getRepositoryToken(Event), useValue: events },
        { provide: MentionNotificationService, useValue: mentions },
        { provide: NotificationsService, useValue: notifications },
        {
          provide: CommunityGovernanceLogService,
          useValue: governanceLog,
        },
        { provide: ContentModerationService, useValue: contentModeration },
        { provide: EventEmitter2, useValue: eventEmitter },
        {
          provide: CommunityMembershipService,
          useValue: communityMembership,
        },
        { provide: CommunityNameMarksService, useValue: nameMarks },
        { provide: ImageSlots, useValue: new ImageSlots(imageSlotStore) },
      ],
    }).compile();
    service = module.get(CommunityPostsService);
    // toCommunityPost resolves a stored photo key to a URL, which needs the
    // base that bootstrap wires in production.
    setImageUrlBase('https://api.test');
  });

  afterEach(() => {
    resetImageUrlBaseForTesting();
  });

  // Spec gate matrix: parent staff hold full mod powers in every space with
  // no space roster row, and a space row without a parent row grants nothing.
  describe('spaces (effective role)', () => {
    const PRIVATE_SPACE: Community = {
      ...COMMUNITY,
      id: 'space-1',
      slug: 'queer-devs-parents',
      accessTier: AccessTier.Private,
      parentId: 'c1',
    };

    beforeEach(() => {
      communities.findOne.mockResolvedValue(PRIVATE_SPACE);
      // No space roster row for anyone: the role comes from the resolver.
      members.findOne.mockResolvedValue(null);
    });

    it('lets a parent mod list the posts of a private space', async () => {
      communityMembership.effectiveRole.mockResolvedValue(RosterRole.Mod);
      await expect(
        service.listPosts('queer-devs-parents', 'parent-mod'),
      ).resolves.toEqual(expect.objectContaining({ items: [] }));
      expect(communityMembership.effectiveRole).toHaveBeenCalledWith(
        PRIVATE_SPACE,
        'parent-mod',
      );
    });

    it('lets a parent mod delete another member post in a private space', async () => {
      communityMembership.effectiveRole.mockResolvedValue(RosterRole.Mod);
      await service.deletePost('queer-devs-parents', 'p1', 'parent-mod');
      expect(posts.save).toHaveBeenCalledWith(
        expect.objectContaining({
          deletedAt: expect.any(Date) as unknown,
          deletedById: 'parent-mod',
        }),
      );
    });

    it('lets a parent mod open the space report queue', async () => {
      communityMembership.effectiveRole.mockResolvedValue(RosterRole.Mod);
      await expect(
        service.listCommunityReports('queer-devs-parents', 'parent-mod'),
      ).resolves.toEqual([]);
    });

    it('404s a private space to a caller with no effective role', async () => {
      communityMembership.effectiveRole.mockResolvedValue(null);
      await expect(
        service.listPosts('queer-devs-parents', 'outsider'),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('refuses createPost to a space member whose parent row is gone (403)', async () => {
      communities.findOne.mockResolvedValue({
        ...PRIVATE_SPACE,
        accessTier: AccessTier.Public,
      });
      // The leftover space row is still there, but the resolver answers null
      // because the parent row is missing.
      members.findOne.mockResolvedValue({
        userId: 'left-parent',
        role: RosterRole.Member,
      });
      communityMembership.effectiveRole.mockResolvedValue(null);
      await expect(
        service.createPost('queer-devs-parents', 'left-parent', { body: 'hi' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(posts.save).not.toHaveBeenCalled();
    });
  });

  describe('createPost', () => {
    it('rejects a non-roster-member (403)', async () => {
      members.findOne.mockResolvedValue(null);
      await expect(
        service.createPost('queer-devs', 'stranger', { body: 'hi' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(posts.save).not.toHaveBeenCalled();
    });

    it('creates a post for a roster member', async () => {
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      const res = await service.createPost('queer-devs', 'author-1', {
        body: 'hi there',
      });
      expect(posts.save).toHaveBeenCalledWith(
        expect.objectContaining({
          communityId: 'c1',
          authorId: 'author-1',
          body: 'hi there',
          pinned: false,
        }),
      );
      expect(res.body).toBe('hi there');
      expect(res.reactions).toHaveLength(4);
      expect(res.replyCount).toBe(0);
    });

    it('keeps an emoji at the 140-character mention/roster excerpt boundary whole', async () => {
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      members.find.mockResolvedValue([{ userId: 'member-2' }]);
      const body = 'a'.repeat(139) + GRINNING_FACE;
      await service.createPost('queer-devs', 'author-1', { body });

      const [, , mentionPayload] = mentions.notify.mock.calls[0] as [
        string,
        string,
        Record<string, unknown>,
      ];
      expect(mentionPayload.excerpt).toBe(body);

      const [, , rosterPayload] = notifications.createForRecipients.mock
        .calls[0] as [string[], unknown, Record<string, unknown>, string];
      expect(rosterPayload.excerpt).toBe(body);
    });

    it('keeps an emoji at the 80-character profile-activity excerpt boundary whole', async () => {
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      const body = 'a'.repeat(79) + GRINNING_FACE;
      await service.createPost('queer-devs', 'author-1', { body });

      const emittedEvent = eventEmitter.emit.mock.calls[0] as [
        string,
        Record<string, unknown>,
      ];
      expect(emittedEvent[0]).toBe(COMMUNITY_POST_CREATED);
      expect(emittedEvent[1].excerpt).toBe(body);
    });

    it('keeps a Cinema film link out of the mention, roster and profile-activity excerpts', async () => {
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      members.find.mockResolvedValue([{ userId: 'member-2' }]);
      const body =
        'watch https://queerpulse.com/cinema/films/night-swim tonight';
      await service.createPost('queer-devs', 'author-1', { body });

      const [, , mentionPayload] = mentions.notify.mock.calls[0] as [
        string,
        string,
        Record<string, unknown>,
      ];
      expect(String(mentionPayload.excerpt)).not.toContain('night-swim');
      const [, , rosterPayload] = notifications.createForRecipients.mock
        .calls[0] as [string[], unknown, Record<string, unknown>, string];
      expect(String(rosterPayload.excerpt)).not.toContain('night-swim');
      const emittedEvent = eventEmitter.emit.mock.calls[0] as [
        string,
        Record<string, unknown>,
      ];
      expect(String(emittedEvent[1].excerpt)).not.toContain('night-swim');
      expect(String(emittedEvent[1].excerpt)).toContain('watch');
    });

    it('404s an unknown community slug', async () => {
      communities.findOne.mockResolvedValue(null);
      await expect(
        service.createPost('nope', 'u1', { body: 'x' }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    // SEC-41: an outsider writing to a private community hears the same 404
    // an unknown slug answers, so a write probe cannot confirm it exists.
    it('404s an outsider posting to a private community, the same as an unknown slug', async () => {
      communities.findOne.mockResolvedValue({
        ...COMMUNITY,
        accessTier: AccessTier.Private,
      });
      members.findOne.mockResolvedValue(null);
      const error: unknown = await service
        .createPost('queer-devs', 'stranger', { body: 'hi' })
        .catch((thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(NotFoundException);
      expect((error as NotFoundException).getResponse()).toMatchObject({
        message: 'Community not found',
      });
      expect(posts.save).not.toHaveBeenCalled();
    });
  });

  describe('addReaction', () => {
    it('rejects a non-member', async () => {
      members.findOne.mockResolvedValue(null);
      await expect(
        service.addReaction('queer-devs', 'p1', 'stranger', ReactionKey.Heart),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('inserts idempotently via ON CONFLICT DO NOTHING (orIgnore)', async () => {
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      const qb = insertQbStub();
      reactions.createQueryBuilder.mockReturnValue(qb);

      await service.addReaction('queer-devs', 'p1', 'u1', ReactionKey.Heart);

      expect(qb.insert).toHaveBeenCalled();
      expect(qb.into).toHaveBeenCalledWith(CommunityPostReaction);
      expect(qb.values).toHaveBeenCalledWith({
        postId: 'p1',
        userId: 'u1',
        key: ReactionKey.Heart,
      });
      expect(qb.orIgnore).toHaveBeenCalled();
      expect(qb.execute).toHaveBeenCalled();
    });

    it('re-reacting does not change the persisted count (DB dedups on the unique key)', async () => {
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      // Simulate the post-insert DB state: exactly one row regardless of how
      // many times `addReaction` was called for the same (post,user,key).
      // `reactionAggregatesByPost` reads this via the SAME mocked
      // `createQueryBuilder` return value the insert chain uses (see
      // `insertQbStub`'s doc comment).
      const qb = insertQbStub();
      qb.getRawMany!.mockResolvedValue([
        { postId: 'p1', key: ReactionKey.Heart, count: '1' },
      ]);
      reactions.createQueryBuilder.mockReturnValue(qb);
      reactions.find.mockResolvedValue([
        { postId: 'p1', key: ReactionKey.Heart },
      ]);

      await service.addReaction('queer-devs', 'p1', 'u1', ReactionKey.Heart);
      const second = await service.addReaction(
        'queer-devs',
        'p1',
        'u1',
        ReactionKey.Heart,
      );

      const heart = second.reactions.find((r) => r.key === ReactionKey.Heart);
      expect(heart?.count).toBe(1);
      expect(heart?.mine).toBe(true);
    });

    // SEC-114: a block either way, a takedown and a tombstone all answer the
    // exact 404 a missing post gets, and nothing is written.
    it('404s a reaction across a block, exactly like a missing post', async () => {
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      blockFilter.isBlockedEitherWay.mockResolvedValue(true);
      const qb = insertQbStub();
      reactions.createQueryBuilder.mockReturnValue(qb);

      const blocked = service.addReaction(
        'queer-devs',
        'p1',
        'u1',
        ReactionKey.Heart,
      );

      await expect(blocked).rejects.toBeInstanceOf(NotFoundException);
      await expect(blocked).rejects.toThrow('Post not found');
      expect(blockFilter.isBlockedEitherWay).toHaveBeenCalledWith(
        'u1',
        'author-1',
      );
      expect(qb.insert).not.toHaveBeenCalled();
    });

    it.each([
      ['moderator-hidden', { hidden: true, removed: false }],
      ['moderator-removed', { hidden: true, removed: true }],
    ])('404s a reaction on a %s post', async (_label, state) => {
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      contentModeration.statesForAnyType.mockResolvedValue(
        new Map([['p1', state]]),
      );
      const qb = insertQbStub();
      reactions.createQueryBuilder.mockReturnValue(qb);

      await expect(
        service.addReaction('queer-devs', 'p1', 'u1', ReactionKey.Heart),
      ).rejects.toThrow('Post not found');
      expect(qb.insert).not.toHaveBeenCalled();
    });

    it('404s a reaction on a tombstoned post', async () => {
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      posts.findOne.mockResolvedValue({ ...POST, deletedAt: new Date() });

      await expect(
        service.addReaction('queer-devs', 'p1', 'u1', ReactionKey.Heart),
      ).rejects.toThrow('Post not found');
    });
  });

  describe('reaction summary', () => {
    it('returns all 4 keys with count + mine for the viewer', async () => {
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      // Two Heart reactions (someone-else + viewer), one Fire (someone-else
      // only) — `reactionAggregatesByPost`'s `GROUP BY` count plus the
      // viewer-scoped "mine" lookup, not the raw per-user rows.
      const qb = insertQbStub();
      qb.getRawMany!.mockResolvedValue([
        { postId: 'p1', key: ReactionKey.Heart, count: '2' },
        { postId: 'p1', key: ReactionKey.Fire, count: '1' },
      ]);
      reactions.createQueryBuilder.mockReturnValue(qb);
      reactions.find.mockResolvedValue([
        { postId: 'p1', key: ReactionKey.Heart },
      ]);

      const res = await service.addReaction(
        'queer-devs',
        'p1',
        'viewer',
        ReactionKey.Heart,
      );

      expect(res.reactions).toHaveLength(4);
      expect(res.reactions.map((r) => r.key).sort()).toEqual(
        [
          ReactionKey.Celebrate,
          ReactionKey.Fire,
          ReactionKey.Heart,
          ReactionKey.Support,
        ].sort(),
      );
      const heart = res.reactions.find((r) => r.key === ReactionKey.Heart);
      expect(heart).toEqual({ key: ReactionKey.Heart, count: 2, mine: true });
      const fire = res.reactions.find((r) => r.key === ReactionKey.Fire);
      expect(fire).toEqual({ key: ReactionKey.Fire, count: 1, mine: false });
      const support = res.reactions.find((r) => r.key === ReactionKey.Support);
      expect(support).toEqual({
        key: ReactionKey.Support,
        count: 0,
        mine: false,
      });
    });
  });

  describe('removeReaction', () => {
    it('rejects a non-member', async () => {
      members.findOne.mockResolvedValue(null);
      await expect(
        service.removeReaction(
          'queer-devs',
          'p1',
          'stranger',
          ReactionKey.Heart,
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('deletes by (post,user,key) for a member', async () => {
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      await service.removeReaction('queer-devs', 'p1', 'u1', ReactionKey.Fire);
      expect(reactions.delete).toHaveBeenCalledWith({
        postId: 'p1',
        userId: 'u1',
        key: ReactionKey.Fire,
      });
    });

    // The echo is the whole post DTO, so the block gate covers it too.
    it('404s across a block and echoes nothing', async () => {
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      blockFilter.isBlockedEitherWay.mockResolvedValue(true);

      await expect(
        service.removeReaction('queer-devs', 'p1', 'u1', ReactionKey.Fire),
      ).rejects.toThrow('Post not found');
      expect(reactions.delete).not.toHaveBeenCalled();
    });
  });

  describe('updatePost', () => {
    it('rejects an actor who is not a roster member at all', async () => {
      members.findOne.mockResolvedValue(null);
      await expect(
        service.updatePost('queer-devs', 'p1', 'stranger', { body: 'new' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('rejects pinning by a plain member (mod required)', async () => {
      // Even the post's own author can't pin without a mod/owner role.
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      await expect(
        service.updatePost('queer-devs', 'p1', 'author-1', { pinned: true }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(posts.save).not.toHaveBeenCalled();
    });

    it('allows a mod to pin a post they did not author', async () => {
      members.findOne.mockResolvedValue({ role: RosterRole.Mod });
      const res = await service.updatePost('queer-devs', 'p1', 'mod-1', {
        pinned: true,
      });
      expect(posts.save).toHaveBeenCalledWith(
        expect.objectContaining({ pinned: true }),
      );
      expect(res.pinned).toBe(true);
    });

    it('rejects a body/kind edit from a mod who is not the author', async () => {
      members.findOne.mockResolvedValue({ role: RosterRole.Mod });
      await expect(
        service.updatePost('queer-devs', 'p1', 'mod-1', { body: 'edited' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('allows the author to edit body/kind', async () => {
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      const res = await service.updatePost('queer-devs', 'p1', 'author-1', {
        body: 'edited',
      });
      expect(posts.save).toHaveBeenCalledWith(
        expect.objectContaining({ body: 'edited' }),
      );
      expect(res.body).toBe('edited');
    });

    it('404s an unknown post id within the community', async () => {
      posts.findOne.mockResolvedValue(null);
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      await expect(
        service.updatePost('queer-devs', 'missing', 'author-1', {
          body: 'x',
        }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('snapshots a community_post_edit revision (with the pre-edit body) before mutating the body, and stamps editedAt', async () => {
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      const res = await service.updatePost('queer-devs', 'p1', 'author-1', {
        body: 'edited body',
      });
      expect(postEdits.save).toHaveBeenCalledWith(
        expect.objectContaining({
          postId: 'p1',
          previousBody: 'hello', // POST.body, captured before the mutation
          editorId: 'author-1',
        }),
      );
      expect(posts.save).toHaveBeenCalledWith(
        expect.objectContaining({
          body: 'edited body',
          editedAt: expect.any(Date) as unknown,
        }),
      );
      expect(res.editedAt).not.toBeNull();
    });

    // BE-COM-16: `announcement` reads as the community's official voice, so
    // it is owner/mod-only on edit as well as on create — an author could
    // otherwise post a plain `post` and immediately PATCH it into a staff
    // announcement. The actor here is therefore the post's author AND a mod.
    it('does not snapshot a revision when the body is unchanged (kind-only edit)', async () => {
      members.findOne.mockResolvedValue({
        userId: 'author-1',
        role: RosterRole.Mod,
      });
      await service.updatePost('queer-devs', 'p1', 'author-1', {
        kind: PostKind.Announcement,
      });
      expect(postEdits.save).not.toHaveBeenCalled();
    });

    it('rejects a plain member promoting their own post to an announcement', async () => {
      members.findOne.mockResolvedValue({
        userId: 'author-1',
        role: RosterRole.Member,
      });
      await expect(
        service.updatePost('queer-devs', 'p1', 'author-1', {
          kind: PostKind.Announcement,
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(posts.save).not.toHaveBeenCalled();
    });
  });

  // SEC-160: copy on write. A post photo chosen from the member's library as
  // another kind is stored as the `work-image` copy the image slot makes.
  describe('post photo copy on write (SEC-160)', () => {
    const AUTHOR_ID = '11111111-1111-4111-8111-111111111111';
    const OTHER_MEMBER_ID = '22222222-2222-4222-8222-222222222222';
    const LIBRARY_STORY_COVER = `story-covers/${AUTHOR_ID}/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jpg`;
    // The shape of the `work-image` copy the in-memory store mints.
    const COPIED_WORK_IMAGE = new RegExp(
      `^work/${AUTHOR_ID}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.jpg$`,
    );
    const STORED_POST_PHOTO = `work/${AUTHOR_ID}/cccccccc-cccc-4ccc-8ccc-cccccccccccc.jpg`;
    const FOREIGN_STORY_COVER = `story-covers/${OTHER_MEMBER_ID}/dddddddd-dddd-4ddd-8ddd-dddddddddddd.jpg`;

    beforeEach(() => {
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
    });

    it('stores the work-image copy of a library photo on create', async () => {
      imageSlotStore.seedObject(LIBRARY_STORY_COVER);
      await service.createPost('queer-devs', AUTHOR_ID, {
        body: 'hi',
        image: LIBRARY_STORY_COVER,
      });
      expect(imageSlotStore.copiedKeys).toHaveLength(1);
      const copiedImage = imageSlotStore.copiedKeys[0];
      expect(copiedImage).toMatch(COPIED_WORK_IMAGE);
      expect(posts.save).toHaveBeenCalledWith(
        expect.objectContaining({ image: copiedImage }),
      );
      expect(imageSlotStore.hasObject(LIBRARY_STORY_COVER)).toBe(true);
    });

    it('refuses another member photo on create before any copy is made', async () => {
      await expect(
        service.createPost('queer-devs', AUTHOR_ID, {
          body: 'hi',
          image: FOREIGN_STORY_COVER,
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(imageSlotStore.copiedKeys).toEqual([]);
      expect(posts.save).not.toHaveBeenCalled();
    });

    it('stores the copy on an edit and deletes the post photo it replaced', async () => {
      posts.findOne.mockResolvedValue({
        ...POST,
        authorId: AUTHOR_ID,
        image: STORED_POST_PHOTO,
      });
      imageSlotStore.seedObject(LIBRARY_STORY_COVER);
      imageSlotStore.seedObject(STORED_POST_PHOTO);
      await service.updatePost('queer-devs', 'p1', AUTHOR_ID, {
        image: LIBRARY_STORY_COVER,
      });
      expect(imageSlotStore.copiedKeys).toHaveLength(1);
      const copiedImage = imageSlotStore.copiedKeys[0];
      expect(copiedImage).toMatch(COPIED_WORK_IMAGE);
      expect(posts.save).toHaveBeenCalledWith(
        expect.objectContaining({ image: copiedImage }),
      );
      expect(imageSlotStore.deletedKeys).toEqual([STORED_POST_PHOTO]);
      expect(imageSlotStore.hasObject(LIBRARY_STORY_COVER)).toBe(true);
    });

    it('leaves a stored library photo of another kind in place when it is replaced', async () => {
      posts.findOne.mockResolvedValue({
        ...POST,
        authorId: AUTHOR_ID,
        image: LIBRARY_STORY_COVER,
      });
      imageSlotStore.seedObject(LIBRARY_STORY_COVER);
      await service.updatePost('queer-devs', 'p1', AUTHOR_ID, { image: null });
      expect(posts.save).toHaveBeenCalledWith(
        expect.objectContaining({ image: null }),
      );
      expect(imageSlotStore.deletedKeys).toEqual([]);
      expect(imageSlotStore.hasObject(LIBRARY_STORY_COVER)).toBe(true);
    });

    it('never copies again when an edit resends the stored photo', async () => {
      posts.findOne.mockResolvedValue({
        ...POST,
        authorId: AUTHOR_ID,
        image: STORED_POST_PHOTO,
      });
      await service.updatePost('queer-devs', 'p1', AUTHOR_ID, {
        image: STORED_POST_PHOTO,
      });
      expect(imageSlotStore.copiedKeys).toEqual([]);
      expect(imageSlotStore.deletedKeys).toEqual([]);
    });

    it('stores the copy on the flat edit route too', async () => {
      posts.findOne.mockResolvedValue({
        ...POST,
        authorId: AUTHOR_ID,
        image: null,
      });
      imageSlotStore.seedObject(LIBRARY_STORY_COVER);
      await service.updateFlatPost('p1', AUTHOR_ID, {
        image: LIBRARY_STORY_COVER,
      });
      expect(imageSlotStore.copiedKeys).toHaveLength(1);
      const copiedImage = imageSlotStore.copiedKeys[0];
      expect(copiedImage).toMatch(COPIED_WORK_IMAGE);
      expect(posts.save).toHaveBeenCalledWith(
        expect.objectContaining({ image: copiedImage }),
      );
    });

    it('refuses another member photo on an edit before any copy is made', async () => {
      posts.findOne.mockResolvedValue({
        ...POST,
        authorId: AUTHOR_ID,
        image: null,
      });
      await expect(
        service.updatePost('queer-devs', 'p1', AUTHOR_ID, {
          image: FOREIGN_STORY_COVER,
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(imageSlotStore.copiedKeys).toEqual([]);
      expect(posts.save).not.toHaveBeenCalled();
    });

    // ENG-743: a replaced photo of the post's own kind may be a library
    // photo shown on another post or a forum post too.
    it('keeps a replaced post photo the reference check finds elsewhere', async () => {
      posts.findOne.mockResolvedValue({
        ...POST,
        authorId: AUTHOR_ID,
        image: STORED_POST_PHOTO,
      });
      imageSlotStore.seedObject(STORED_POST_PHOTO);
      imageSlotStore.markReferenced(STORED_POST_PHOTO);
      const referenceCheck = jest.spyOn(imageSlotStore, 'unreferencedValues');
      await service.updatePost('queer-devs', 'p1', AUTHOR_ID, { image: null });
      expect(referenceCheck).toHaveBeenCalledWith([STORED_POST_PHOTO]);
      expect(imageSlotStore.deletedKeys).toEqual([]);
      expect(imageSlotStore.hasObject(STORED_POST_PHOTO)).toBe(true);
    });

    it('keeps the edit when the reference check fails', async () => {
      posts.findOne.mockResolvedValue({
        ...POST,
        authorId: AUTHOR_ID,
        image: STORED_POST_PHOTO,
      });
      imageSlotStore.seedObject(STORED_POST_PHOTO);
      jest
        .spyOn(imageSlotStore, 'unreferencedValues')
        .mockRejectedValue(new Error('connection terminated'));
      await expect(
        service.updatePost('queer-devs', 'p1', AUTHOR_ID, { image: null }),
      ).resolves.toBeDefined();
      expect(imageSlotStore.deletedKeys).toEqual([]);
      expect(imageSlotStore.hasObject(STORED_POST_PHOTO)).toBe(true);
    });

    // ENG-747: a copy made for a write that then fails is removed, and the
    // write's own error still reaches the caller.
    it('discards the copy when the create save fails', async () => {
      const saveFailure = new Error('connection terminated');
      imageSlotStore.seedObject(LIBRARY_STORY_COVER);
      posts.save.mockRejectedValueOnce(saveFailure);
      await expect(
        service.createPost('queer-devs', AUTHOR_ID, {
          body: 'hi',
          image: LIBRARY_STORY_COVER,
        }),
      ).rejects.toBe(saveFailure);
      expect(imageSlotStore.copiedKeys).toHaveLength(1);
      const copiedImage = imageSlotStore.copiedKeys[0] ?? '';
      expect(imageSlotStore.deletedKeys).toEqual([copiedImage]);
      expect(imageSlotStore.hasObject(copiedImage)).toBe(false);
      expect(imageSlotStore.hasObject(LIBRARY_STORY_COVER)).toBe(true);
    });

    it('discards nothing when a failed create stored no copy', async () => {
      const saveFailure = new Error('connection terminated');
      posts.save.mockRejectedValueOnce(saveFailure);
      await expect(
        service.createPost('queer-devs', AUTHOR_ID, {
          body: 'hi',
          image: STORED_POST_PHOTO,
        }),
      ).rejects.toBe(saveFailure);
      expect(imageSlotStore.copiedKeys).toEqual([]);
      expect(imageSlotStore.deletedKeys).toEqual([]);
    });

    it('discards the copy and deletes nothing when the edit rolls back', async () => {
      const rollback = new Error('could not serialize access');
      posts.findOne.mockResolvedValue({
        ...POST,
        authorId: AUTHOR_ID,
        image: STORED_POST_PHOTO,
      });
      imageSlotStore.seedObject(LIBRARY_STORY_COVER);
      imageSlotStore.seedObject(STORED_POST_PHOTO);
      posts.manager.transaction.mockRejectedValueOnce(rollback);
      await expect(
        service.updatePost('queer-devs', 'p1', AUTHOR_ID, {
          image: LIBRARY_STORY_COVER,
        }),
      ).rejects.toBe(rollback);
      expect(imageSlotStore.copiedKeys).toHaveLength(1);
      const copiedImage = imageSlotStore.copiedKeys[0];
      expect(imageSlotStore.deletedKeys).toEqual([copiedImage]);
      expect(imageSlotStore.hasObject(STORED_POST_PHOTO)).toBe(true);
    });
  });

  // ENG-746: a community post refuses a key no public photo route serves,
  // with the reason code every other photo slot sends.
  describe('post photo public key rule (ENG-746)', () => {
    const AUTHOR_ID = '11111111-1111-4111-8111-111111111111';
    const CHAT_PHOTO = `message-images/${AUTHOR_ID}/eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee.jpg`;

    beforeEach(() => {
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
    });

    it('refuses a chat photo on create with UPLOAD_NOT_PUBLIC_PHOTO', async () => {
      const refusal = service.createPost('queer-devs', AUTHOR_ID, {
        body: 'hi',
        image: CHAT_PHOTO,
      });
      await expect(refusal).rejects.toBeInstanceOf(BadRequestException);
      await expect(refusal).rejects.toMatchObject({
        response: { code: 'UPLOAD_NOT_PUBLIC_PHOTO' },
      });
      expect(imageSlotStore.copiedKeys).toEqual([]);
      expect(posts.save).not.toHaveBeenCalled();
    });

    it('refuses a chat photo on an edit with UPLOAD_NOT_PUBLIC_PHOTO', async () => {
      posts.findOne.mockResolvedValue({
        ...POST,
        authorId: AUTHOR_ID,
        image: null,
      });
      const refusal = service.updatePost('queer-devs', 'p1', AUTHOR_ID, {
        image: CHAT_PHOTO,
      });
      await expect(refusal).rejects.toBeInstanceOf(BadRequestException);
      await expect(refusal).rejects.toMatchObject({
        response: { code: 'UPLOAD_NOT_PUBLIC_PHOTO' },
      });
      expect(posts.save).not.toHaveBeenCalled();
    });

    it('still saves an edit that resends a stored photo of that kind', async () => {
      posts.findOne.mockResolvedValue({
        ...POST,
        authorId: AUTHOR_ID,
        image: CHAT_PHOTO,
      });
      await expect(
        service.updatePost('queer-devs', 'p1', AUTHOR_ID, {
          body: 'edited',
          image: CHAT_PHOTO,
        }),
      ).resolves.toBeDefined();
    });
  });

  describe('deletePost / restorePost / listPostHistory', () => {
    it('deletePost rejects a plain member who is not the author', async () => {
      members.findOne.mockResolvedValue({
        userId: 'stranger',
        role: RosterRole.Member,
      });
      await expect(
        service.deletePost('queer-devs', 'p1', 'stranger'),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(posts.save).not.toHaveBeenCalled();
    });

    it('deletePost allows the author to tombstone their own post', async () => {
      members.findOne.mockResolvedValue({
        userId: 'author-1',
        role: RosterRole.Member,
      });
      const res = await service.deletePost('queer-devs', 'p1', 'author-1');
      // The tombstone records WHO set it — `assertCanRestore` reads it to
      // tell an author's own delete apart from a moderator takedown.
      expect(posts.save).toHaveBeenCalledWith(
        expect.objectContaining({
          deletedAt: expect.any(Date) as unknown,
          deletedById: 'author-1',
        }),
      );
      expect(res.deleted).toBe(true);
    });

    it('deletePost allows a community mod to tombstone another member post', async () => {
      members.findOne.mockResolvedValue({
        userId: 'mod-1',
        role: RosterRole.Mod,
      });
      await service.deletePost('queer-devs', 'p1', 'mod-1');
      expect(posts.save).toHaveBeenCalledWith(
        expect.objectContaining({
          deletedAt: expect.any(Date) as unknown,
          deletedById: 'mod-1',
        }),
      );
    });

    // --- PRD-147: a takedown is explained and recorded ----------------------

    it('an author deleting their own post writes no log entry and tells nobody', async () => {
      members.findOne.mockResolvedValue({
        userId: 'author-1',
        role: RosterRole.Member,
      });
      await service.deletePost('queer-devs', 'p1', 'author-1', {
        reason: 'ignored',
      });
      // Nobody needs telling what they just did, and a member deleting their
      // own words is not a governance decision. A reason sent on this path is
      // not a way to manufacture either.
      expect(governanceLog.log).not.toHaveBeenCalled();
      expect(notifications.create).not.toHaveBeenCalled();
    });

    it('a moderator takedown logs the decision and tells the author why', async () => {
      communities.findOne.mockResolvedValue({
        ...COMMUNITY,
        rules: ['Be kind', 'No recruiting'],
        rulesVersion: 4,
      });
      members.findOne.mockResolvedValue({
        userId: 'mod-1',
        role: RosterRole.Mod,
      });
      await service.deletePost('queer-devs', 'p1', 'mod-1', {
        reason: 'This is the third recruiting post today.',
        ruleIndex: 1,
        internalNote: 'Same account as the one we barred in March.',
      });

      expect(governanceLog.log).toHaveBeenCalledWith(
        expect.objectContaining({
          communityId: 'c1',
          actorUserId: 'mod-1',
          action: GovernanceLogAction.PostRemoved,
          // The author, so the community's log answers "what happened to
          // them" and not only "what did we do".
          targetUserId: 'author-1',
          metadata: expect.objectContaining({
            postId: 'p1',
            reason: 'This is the third recruiting post today.',
            internalNote: 'Same account as the one we barred in March.',
            // The cited rule is SNAPSHOTTED: index, version and the exact
            // wording, so the entry still reads after the rules are rewritten.
            ruleIndex: 1,
            ruleVersion: 4,
            ruleText: 'No recruiting',
          }) as unknown,
        }),
      );

      expect(notifications.create).toHaveBeenCalledTimes(1);
      const [recipientId, type, payload, blockGateActorId] = notifications
        .create.mock.calls[0] as [
        string,
        NotificationType,
        Record<string, unknown>,
        string | undefined,
      ];
      expect(recipientId).toBe('author-1');
      expect(type).toBe(NotificationType.CommunityPostRemoved);
      // No actor as the block/mute argument: a member who has blocked the
      // moderator they are in conflict with must still be told what happened.
      expect(blockGateActorId).toBeUndefined();
      expect(payload).toEqual(
        expect.objectContaining({
          source: 'community',
          communitySlug: 'queer-devs',
          communityName: 'Queer Devs',
          subject: 'post',
          reason: 'This is the third recruiting post today.',
          ruleIndex: 1,
          ruleVersion: 4,
          ruleText: 'No recruiting',
        }),
      );
      // The bell never names the moderator, and never carries the moderators'
      // internal note or the removed body.
      expect(payload).not.toHaveProperty('actorId');
      expect(payload).not.toHaveProperty('internalNote');
      expect(payload).not.toHaveProperty('body');
      expect(payload).not.toHaveProperty('excerpt');
      // A removed POST carries no postId, so the bell resolves to the
      // community page rather than a blank tombstone.
      expect(payload).not.toHaveProperty('postId');
    });

    it('a takedown with no reason still leaves the record', async () => {
      members.findOne.mockResolvedValue({
        userId: 'mod-1',
        role: RosterRole.Mod,
      });
      await service.deletePost('queer-devs', 'p1', 'mod-1');
      expect(governanceLog.log).toHaveBeenCalledTimes(1);
      expect(notifications.create).toHaveBeenCalledTimes(1);
      const [, , payload] = notifications.create.mock.calls[0] as [
        string,
        NotificationType,
        Record<string, unknown>,
      ];
      expect(payload).toMatchObject({ reason: null, ruleText: null });
    });

    it('re-deleting an already tombstoned post does not record a second decision', async () => {
      members.findOne.mockResolvedValue({
        userId: 'mod-1',
        role: RosterRole.Mod,
      });
      posts.findOne.mockResolvedValue({ ...POST, deletedAt: new Date() });
      await service.deletePost('queer-devs', 'p1', 'mod-1');
      expect(governanceLog.log).not.toHaveBeenCalled();
      expect(notifications.create).not.toHaveBeenCalled();
    });

    it('a failed governance write never fails the takedown, and the author is still told', async () => {
      members.findOne.mockResolvedValue({
        userId: 'mod-1',
        role: RosterRole.Mod,
      });
      governanceLog.log.mockRejectedValue(new Error('log is down'));
      await expect(
        service.deletePost('queer-devs', 'p1', 'mod-1'),
      ).resolves.toBeDefined();
      expect(notifications.create).toHaveBeenCalledTimes(1);
    });

    it('deletePost is idempotent — a second delete does not re-save', async () => {
      members.findOne.mockResolvedValue({
        userId: 'author-1',
        role: RosterRole.Member,
      });
      posts.findOne.mockResolvedValue({ ...POST, deletedAt: new Date() });
      await service.deletePost('queer-devs', 'p1', 'author-1');
      expect(posts.save).not.toHaveBeenCalled();
    });

    it('restorePost allows the author to clear a tombstone they set themselves', async () => {
      members.findOne.mockResolvedValue({
        userId: 'author-1',
        role: RosterRole.Member,
      });
      posts.findOne.mockResolvedValue({
        ...POST,
        deletedAt: new Date(),
        deletedById: 'author-1',
      });
      const res = await service.restorePost('queer-devs', 'p1', 'author-1');
      // The actor marker is cleared with the tombstone, so a later
      // delete/restore pair is judged on its own actor.
      expect(posts.save).toHaveBeenCalledWith(
        expect.objectContaining({ deletedAt: null, deletedById: null }),
      );
      expect(res.deleted).toBe(false);
    });

    // BE-COM-01: delete and restore used to share one author-OR-owner/mod
    // check, so the author of a post a community moderator had removed simply
    // undid the removal — community moderation via the delete button was
    // cosmetic. A tombstone may now only be cleared by the actor who SET it,
    // or by the community's owner/mod.
    it('restorePost refuses to let the author undo a moderator tombstone', async () => {
      members.findOne.mockResolvedValue({
        userId: 'author-1',
        role: RosterRole.Member,
      });
      posts.findOne.mockResolvedValue({
        ...POST,
        deletedAt: new Date(),
        deletedById: 'mod-1',
      });
      await expect(
        service.restorePost('queer-devs', 'p1', 'author-1'),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(posts.save).not.toHaveBeenCalled();
    });

    it('restorePost lets an owner/mod lift a tombstone somebody else set', async () => {
      members.findOne.mockResolvedValue({
        userId: 'mod-2',
        role: RosterRole.Mod,
      });
      posts.findOne.mockResolvedValue({
        ...POST,
        deletedAt: new Date(),
        deletedById: 'mod-1',
      });
      await service.restorePost('queer-devs', 'p1', 'mod-2');
      expect(posts.save).toHaveBeenCalledWith(
        expect.objectContaining({ deletedAt: null, deletedById: null }),
      );
    });

    // A tombstone written before `AddContentTombstoneActor1793520000000` has
    // no actor to compare against, so restore falls back to the caller's own
    // author-or-staff check rather than locking legacy content out entirely.
    it('restorePost still lets the author clear a legacy (actor-less) tombstone', async () => {
      members.findOne.mockResolvedValue({
        userId: 'author-1',
        role: RosterRole.Member,
      });
      posts.findOne.mockResolvedValue({
        ...POST,
        deletedAt: new Date(),
        deletedById: null,
      });
      await service.restorePost('queer-devs', 'p1', 'author-1');
      expect(posts.save).toHaveBeenCalledWith(
        expect.objectContaining({ deletedAt: null }),
      );
    });

    it('restorePost rejects a plain member who is not the author', async () => {
      members.findOne.mockResolvedValue({
        userId: 'stranger',
        role: RosterRole.Member,
      });
      posts.findOne.mockResolvedValue({ ...POST, deletedAt: new Date() });
      await expect(
        service.restorePost('queer-devs', 'p1', 'stranger'),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(posts.save).not.toHaveBeenCalled();
    });

    it('restorePost is idempotent — restoring a live post does not re-save', async () => {
      members.findOne.mockResolvedValue({
        userId: 'author-1',
        role: RosterRole.Member,
      });
      await service.restorePost('queer-devs', 'p1', 'author-1');
      expect(posts.save).not.toHaveBeenCalled();
    });

    it('listPostHistory returns revisions newest-first for the author', async () => {
      members.findOne.mockResolvedValue({
        userId: 'author-1',
        role: RosterRole.Member,
      });
      postEdits.find.mockResolvedValue([
        {
          id: 'edit-2',
          postId: 'p1',
          previousBody: 'second-to-last body',
          editorId: 'author-1',
          createdAt: new Date('2026-01-03T00:00:00.000Z'),
        },
        {
          id: 'edit-1',
          postId: 'p1',
          previousBody: 'original body',
          editorId: 'author-1',
          createdAt: new Date('2026-01-02T00:00:00.000Z'),
        },
      ]);

      const res = await service.listPostHistory('queer-devs', 'p1', 'author-1');

      expect(postEdits.find).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { postId: 'p1' },
          order: { createdAt: 'DESC' },
        }),
      );
      expect(res.revisions.map((r) => r.id)).toEqual(['edit-2', 'edit-1']);
      expect(res.revisions[0]!.previousBody).toBe('second-to-last body');
    });

    it('listPostHistory rejects a plain member who is not the author', async () => {
      members.findOne.mockResolvedValue({
        userId: 'stranger',
        role: RosterRole.Member,
      });
      await expect(
        service.listPostHistory('queer-devs', 'p1', 'stranger'),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('listPostHistory allows a community owner to view another member post history', async () => {
      members.findOne.mockResolvedValue({
        userId: 'owner-1',
        role: RosterRole.Owner,
      });
      await expect(
        service.listPostHistory('queer-devs', 'p1', 'owner-1'),
      ).resolves.toEqual({ revisions: [] });
    });
  });

  describe('addReply', () => {
    it('rejects a non-member', async () => {
      members.findOne.mockResolvedValue(null);
      await expect(
        service.addReply('queer-devs', 'p1', 'stranger', 'hi'),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(replies.save).not.toHaveBeenCalled();
    });

    it('creates a reply for a roster member', async () => {
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      profiles.find.mockResolvedValue([
        {
          userId: 'u1',
          slug: 'jo',
          firstName: 'Jo',
          lastName: 'D',
          avatarUrl: null,
        },
      ]);

      const res = await service.addReply('queer-devs', 'p1', 'u1', 'hi!');

      expect(replies.save).toHaveBeenCalledWith(
        expect.objectContaining({ postId: 'p1', authorId: 'u1', text: 'hi!' }),
      );
      expect(res.text).toBe('hi!');
      expect(res.author).toEqual(
        expect.objectContaining({ slug: 'jo', firstName: 'Jo' }),
      );
    });

    it('emits the reply event after a nested reply saves', async () => {
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      replies.save.mockResolvedValue({
        ...REPLY,
        id: 'reply-new',
        authorId: 'u1',
        text: 'see you there',
      });

      await service.addReply('queer-devs', 'p1', 'u1', 'see you there');

      expect(eventEmitter.emit).toHaveBeenCalledWith(COMMUNITY_REPLY_CREATED, {
        communityId: 'c1',
        authorId: 'u1',
        postId: 'p1',
        replyId: 'reply-new',
      });
    });

    it('emits no reply event when the reply is refused', async () => {
      members.findOne.mockResolvedValue(null);

      await expect(
        service.addReply('queer-devs', 'p1', 'stranger', 'hi'),
      ).rejects.toBeInstanceOf(ForbiddenException);

      expect(eventEmitter.emit).not.toHaveBeenCalledWith(
        COMMUNITY_REPLY_CREATED,
        expect.anything(),
      );
    });

    it('reads the author marks in the community of the post and returns them on the reply', async () => {
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      profiles.find.mockResolvedValue([{ ...AUTHOR_PROFILE, userId: 'u1' }]);
      nameMarks.marksFor.mockResolvedValue(new Map([['u1', FLAIR_MARKS]]));

      const res = await service.addReply('queer-devs', 'p1', 'u1', 'hi!');

      expect(nameMarks.marksFor).toHaveBeenCalledWith('c1', ['u1']);
      expect(res.authorFlair).toEqual(FLAIR_MARKS.flair);
      expect(res.authorHasRecentGift).toBe(true);
    });

    // SEC-114: replying under the post of someone you blocked, or who blocked
    // you, is the same 404 a missing post gets, with no row, no notification
    // and no event.
    it('404s a reply across a block and writes nothing', async () => {
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      blockFilter.isBlockedEitherWay.mockResolvedValue(true);

      await expect(
        service.addReply('queer-devs', 'p1', 'u1', 'hi'),
      ).rejects.toThrow('Post not found');
      expect(replies.save).not.toHaveBeenCalled();
      expect(mentions.notifyPostReply).not.toHaveBeenCalled();
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('404s a reply under a moderator-removed post', async () => {
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      contentModeration.statesForAnyType.mockResolvedValue(
        new Map([['p1', { hidden: true, removed: true }]]),
      );

      await expect(
        service.addReply('queer-devs', 'p1', 'u1', 'hi'),
      ).rejects.toThrow('Post not found');
      expect(replies.save).not.toHaveBeenCalled();
    });

    it('404s a reply under a tombstoned post, for staff too', async () => {
      members.findOne.mockResolvedValue({ role: RosterRole.Owner });
      posts.findOne.mockResolvedValue({ ...POST, deletedAt: new Date() });

      await expect(
        service.addReply('queer-devs', 'p1', 'u1', 'hi'),
      ).rejects.toThrow('Post not found');
      expect(replies.save).not.toHaveBeenCalled();
    });

    it('lets a member reply under a post whose author they muted', async () => {
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      // A mute shows up in `hiddenUserIds`, which the interaction gate does
      // not consult: only a block bars a reply.
      blockFilter.hiddenUserIds.mockResolvedValue(new Set(['author-1']));

      await service.addReply('queer-devs', 'p1', 'u1', 'hi!');

      expect(replies.save).toHaveBeenCalled();
    });
  });

  describe('updateReply / deleteReply / restoreReply / listReplyHistory', () => {
    it('updateReply rejects a non-author (edit is author-only, not owner/mod)', async () => {
      members.findOne.mockResolvedValue({
        userId: 'mod-1',
        role: RosterRole.Mod,
      });
      await expect(
        service.updateReply('queer-devs', 'p1', 'r1', 'mod-1', 'edited'),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(replies.save).not.toHaveBeenCalled();
    });

    it('updateReply snapshots a community_post_reply_edit revision before mutating the text, and stamps editedAt', async () => {
      members.findOne.mockResolvedValue({
        userId: 'author-1',
        role: RosterRole.Member,
      });
      const res = await service.updateReply(
        'queer-devs',
        'p1',
        'r1',
        'author-1',
        'edited reply',
      );
      expect(replyEdits.save).toHaveBeenCalledWith(
        expect.objectContaining({
          replyId: 'r1',
          previousText: 'a reply', // REPLY.text, captured before the mutation
          editorId: 'author-1',
        }),
      );
      expect(replies.save).toHaveBeenCalledWith(
        expect.objectContaining({
          text: 'edited reply',
          editedAt: expect.any(Date) as unknown,
        }),
      );
      expect(res.editedAt).not.toBeNull();
    });

    it('updateReply 404s a deleted reply', async () => {
      members.findOne.mockResolvedValue({
        userId: 'author-1',
        role: RosterRole.Member,
      });
      replies.findOne.mockResolvedValue({ ...REPLY, deletedAt: new Date() });
      await expect(
        service.updateReply('queer-devs', 'p1', 'r1', 'author-1', 'edited'),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('deleteReply rejects a plain member who is not the author', async () => {
      members.findOne.mockResolvedValue({
        userId: 'stranger',
        role: RosterRole.Member,
      });
      await expect(
        service.deleteReply('queer-devs', 'p1', 'r1', 'stranger'),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(replies.save).not.toHaveBeenCalled();
    });

    it('reads marks by post for a reply mutation echo', async () => {
      members.findOne.mockResolvedValue({
        userId: 'author-1',
        role: RosterRole.Member,
      });

      await service.deleteReply('queer-devs', 'p1', 'r1', 'author-1');

      expect(nameMarks.marksForPost).toHaveBeenCalledWith('p1', ['author-1']);
    });

    it('deleteReply allows a community mod to tombstone another member reply', async () => {
      members.findOne.mockResolvedValue({
        userId: 'mod-1',
        role: RosterRole.Mod,
      });
      const res = await service.deleteReply('queer-devs', 'p1', 'r1', 'mod-1');
      expect(replies.save).toHaveBeenCalledWith(
        expect.objectContaining({ deletedAt: expect.any(Date) as unknown }),
      );
      expect(res.deleted).toBe(true);
    });

    // PRD-147. A reply takedown was exactly as silent as a post takedown.
    it('a moderator reply takedown is logged and explained, and links to the thread', async () => {
      members.findOne.mockResolvedValue({
        userId: 'mod-1',
        role: RosterRole.Mod,
      });
      await service.deleteReply('queer-devs', 'p1', 'r1', 'mod-1', {
        reason: 'Please keep names out of this thread.',
      });
      expect(governanceLog.log).toHaveBeenCalledWith(
        expect.objectContaining({
          action: GovernanceLogAction.ReplyRemoved,
          targetUserId: 'author-1',
          metadata: expect.objectContaining({
            postId: 'p1',
            replyId: 'r1',
            reason: 'Please keep names out of this thread.',
          }) as unknown,
        }),
      );
      const [recipientId, type, payload] = notifications.create.mock
        .calls[0] as [string, NotificationType, Record<string, unknown>];
      expect(recipientId).toBe('author-1');
      expect(type).toBe(NotificationType.CommunityPostRemoved);
      // A removed REPLY deep-links to the thread it sat in, which still
      // stands and is the context the member needs.
      expect(payload).toMatchObject({ subject: 'reply', postId: 'p1' });
    });

    it('an author deleting their own reply writes no log entry and tells nobody', async () => {
      members.findOne.mockResolvedValue({
        userId: 'author-1',
        role: RosterRole.Member,
      });
      await service.deleteReply('queer-devs', 'p1', 'r1', 'author-1');
      expect(governanceLog.log).not.toHaveBeenCalled();
      expect(notifications.create).not.toHaveBeenCalled();
    });

    it('deleteReply is idempotent — a second delete does not re-save', async () => {
      members.findOne.mockResolvedValue({
        userId: 'author-1',
        role: RosterRole.Member,
      });
      replies.findOne.mockResolvedValue({ ...REPLY, deletedAt: new Date() });
      await service.deleteReply('queer-devs', 'p1', 'r1', 'author-1');
      expect(replies.save).not.toHaveBeenCalled();
    });

    it('restoreReply allows the author to clear a tombstone they set themselves', async () => {
      members.findOne.mockResolvedValue({
        userId: 'author-1',
        role: RosterRole.Member,
      });
      replies.findOne.mockResolvedValue({
        ...REPLY,
        deletedAt: new Date(),
        deletedById: 'author-1',
      });
      const res = await service.restoreReply(
        'queer-devs',
        'p1',
        'r1',
        'author-1',
      );
      expect(replies.save).toHaveBeenCalledWith(
        expect.objectContaining({ deletedAt: null, deletedById: null }),
      );
      expect(res.deleted).toBe(false);
    });

    // Same BE-COM-01 rule as `restorePost`, on the reply tier.
    it('restoreReply refuses to let the author undo a moderator tombstone', async () => {
      members.findOne.mockResolvedValue({
        userId: 'author-1',
        role: RosterRole.Member,
      });
      replies.findOne.mockResolvedValue({
        ...REPLY,
        deletedAt: new Date(),
        deletedById: 'mod-1',
      });
      await expect(
        service.restoreReply('queer-devs', 'p1', 'r1', 'author-1'),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(replies.save).not.toHaveBeenCalled();
    });

    it('listReplyHistory rejects a plain member who is not the author', async () => {
      members.findOne.mockResolvedValue({
        userId: 'stranger',
        role: RosterRole.Member,
      });
      await expect(
        service.listReplyHistory('queer-devs', 'p1', 'r1', 'stranger'),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('listReplyHistory returns revisions newest-first, tolerating a null editorId', async () => {
      members.findOne.mockResolvedValue({
        userId: 'author-1',
        role: RosterRole.Member,
      });
      replyEdits.find.mockResolvedValue([
        {
          id: 'redit-2',
          replyId: 'r1',
          previousText: 'second-to-last text',
          editorId: null,
          createdAt: new Date('2026-01-03T00:00:00.000Z'),
        },
        {
          id: 'redit-1',
          replyId: 'r1',
          previousText: 'original text',
          editorId: 'author-1',
          createdAt: new Date('2026-01-02T00:00:00.000Z'),
        },
      ]);

      const res = await service.listReplyHistory(
        'queer-devs',
        'p1',
        'r1',
        'author-1',
      );

      expect(replyEdits.find).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { replyId: 'r1' },
          order: { createdAt: 'DESC' },
        }),
      );
      expect(res.revisions.map((r) => r.id)).toEqual(['redit-2', 'redit-1']);
      expect(res.revisions[0]!.author).toBeNull();
    });
  });

  // `assertNotFrozen` gates new posts/replies/reactions while a community is
  // auto-frozen pending report review (`Community.frozenAt`) — owner/mod are
  // exempt so they can still post a note and moderate (verified against the
  // actual gate below, not assumed); reads and edits/deletes of existing
  // content are unaffected by freezing and so aren't covered here.
  describe('frozen community — assertNotFrozen gate', () => {
    const FROZEN_COMMUNITY: Community = {
      ...COMMUNITY,
      frozenAt: new Date('2026-01-05T00:00:00.000Z'),
    };

    it('rejects a new post from a plain member while frozen', async () => {
      communities.findOne.mockResolvedValue(FROZEN_COMMUNITY);
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      await expect(
        service.createPost('queer-devs', 'u1', { body: 'hi' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(posts.save).not.toHaveBeenCalled();
    });

    it('allows the owner to post while frozen', async () => {
      communities.findOne.mockResolvedValue(FROZEN_COMMUNITY);
      members.findOne.mockResolvedValue({ role: RosterRole.Owner });
      const res = await service.createPost('queer-devs', 'owner-1', {
        body: 'a note from the owner',
      });
      expect(res.body).toBe('a note from the owner');
    });

    it('allows a mod to post while frozen', async () => {
      communities.findOne.mockResolvedValue(FROZEN_COMMUNITY);
      members.findOne.mockResolvedValue({ role: RosterRole.Mod });
      const res = await service.createPost('queer-devs', 'mod-1', {
        body: 'a note from a mod',
      });
      expect(res.body).toBe('a note from a mod');
    });

    it('rejects a new reply from a plain member while frozen', async () => {
      communities.findOne.mockResolvedValue(FROZEN_COMMUNITY);
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      await expect(
        service.addReply('queer-devs', 'p1', 'u1', 'hi'),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(replies.save).not.toHaveBeenCalled();
    });

    it('allows an owner/mod to reply while frozen', async () => {
      communities.findOne.mockResolvedValue(FROZEN_COMMUNITY);
      members.findOne.mockResolvedValue({ role: RosterRole.Mod });
      const res = await service.addReply(
        'queer-devs',
        'p1',
        'mod-1',
        'moderator note',
      );
      expect(res.text).toBe('moderator note');
    });

    it('rejects a new reaction from a plain member while frozen', async () => {
      communities.findOne.mockResolvedValue(FROZEN_COMMUNITY);
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      await expect(
        service.addReaction('queer-devs', 'p1', 'u1', ReactionKey.Heart),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('allows the owner to react while frozen', async () => {
      communities.findOne.mockResolvedValue(FROZEN_COMMUNITY);
      members.findOne.mockResolvedValue({ role: RosterRole.Owner });
      const qb = insertQbStub();
      reactions.createQueryBuilder.mockReturnValue(qb);

      await service.addReaction(
        'queer-devs',
        'p1',
        'owner-1',
        ReactionKey.Heart,
      );

      expect(qb.execute).toHaveBeenCalled();
    });
  });

  // An archive shuts the community's write side for EVERYONE, its own owner
  // and moderators included, which is what separates it from a freeze. The
  // gate used to be on the flat `/community-posts*` aliases only: the
  // slug-scoped routes resolve the community through a plain `findOne` by
  // slug with no archived predicate, so every one of them kept writing into
  // archived communities.
  describe('archived community — assertNotArchived gate', () => {
    const ARCHIVED_COMMUNITY: Community = {
      ...COMMUNITY,
      archivedAt: new Date('2026-01-06T00:00:00.000Z'),
    };

    beforeEach(() => {
      communities.findOne.mockResolvedValue(ARCHIVED_COMMUNITY);
    });

    // D1: every write into an archived community answers 409
    // `COMMUNITY_ARCHIVED`.
    const ARCHIVED_REFUSAL = { response: { code: 'COMMUNITY_ARCHIVED' } };

    it('refuses a new post, from the owner as much as from a member', async () => {
      members.findOne.mockResolvedValue({ role: RosterRole.Owner });
      const refusal = service.createPost('queer-devs', 'owner-1', {
        body: 'hi',
      });
      await expect(refusal).rejects.toBeInstanceOf(ConflictException);
      await expect(refusal).rejects.toMatchObject(ARCHIVED_REFUSAL);
      expect(posts.save).not.toHaveBeenCalled();
    });

    it('refuses a reply', async () => {
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      const refusal = service.addReply('queer-devs', 'p1', 'u1', 'hi');
      await expect(refusal).rejects.toBeInstanceOf(ConflictException);
      await expect(refusal).rejects.toMatchObject(ARCHIVED_REFUSAL);
      expect(replies.save).not.toHaveBeenCalled();
    });

    it('refuses adding a reaction and taking one back', async () => {
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      const addRefusal = service.addReaction(
        'queer-devs',
        'p1',
        'u1',
        ReactionKey.Heart,
      );
      await expect(addRefusal).rejects.toBeInstanceOf(ConflictException);
      await expect(addRefusal).rejects.toMatchObject(ARCHIVED_REFUSAL);
      const removeRefusal = service.removeReaction(
        'queer-devs',
        'p1',
        'u1',
        ReactionKey.Heart,
      );
      await expect(removeRefusal).rejects.toBeInstanceOf(ConflictException);
      await expect(removeRefusal).rejects.toMatchObject(ARCHIVED_REFUSAL);
      expect(reactions.delete).not.toHaveBeenCalled();
    });

    it('refuses an edit', async () => {
      members.findOne.mockResolvedValue({
        userId: 'author-1',
        role: RosterRole.Member,
      });
      const refusal = service.updatePost('queer-devs', 'p1', 'author-1', {
        body: 'edited',
      });
      await expect(refusal).rejects.toBeInstanceOf(ConflictException);
      await expect(refusal).rejects.toMatchObject(ARCHIVED_REFUSAL);
      expect(posts.save).not.toHaveBeenCalled();
    });

    it('refuses an author deleting their own post, and a moderator takedown', async () => {
      members.findOne.mockResolvedValue({
        userId: 'author-1',
        role: RosterRole.Member,
      });
      const authorRefusal = service.deletePost('queer-devs', 'p1', 'author-1');
      await expect(authorRefusal).rejects.toBeInstanceOf(ConflictException);
      await expect(authorRefusal).rejects.toMatchObject(ARCHIVED_REFUSAL);
      members.findOne.mockResolvedValue({
        userId: 'mod-1',
        role: RosterRole.Mod,
      });
      const modRefusal = service.deletePost('queer-devs', 'p1', 'mod-1');
      await expect(modRefusal).rejects.toBeInstanceOf(ConflictException);
      await expect(modRefusal).rejects.toMatchObject(ARCHIVED_REFUSAL);
      expect(posts.save).not.toHaveBeenCalled();
      expect(governanceLog.log).not.toHaveBeenCalled();
    });

    it('refuses a restore', async () => {
      members.findOne.mockResolvedValue({
        userId: 'mod-1',
        role: RosterRole.Mod,
      });
      posts.findOne.mockResolvedValue({
        ...POST,
        deletedAt: new Date(),
        deletedById: 'mod-1',
      });
      const refusal = service.restorePost('queer-devs', 'p1', 'mod-1');
      await expect(refusal).rejects.toBeInstanceOf(ConflictException);
      await expect(refusal).rejects.toMatchObject(ARCHIVED_REFUSAL);
      expect(posts.save).not.toHaveBeenCalled();
    });

    // ENG-426: archiving closes reads to everyone off the roster (PRD-143). For
    // the roster itself it stays exactly what the doc comment above
    // promises: read-only.
    it('still serves reads to the roster: an archived community keeps its history', async () => {
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      const qb = qbStub();
      posts.createQueryBuilder.mockReturnValue(qb);
      await expect(
        service.listPosts('queer-devs', 'u1'),
      ).resolves.toBeDefined();
    });
  });

  // A moderator takedown of the community itself (hidden or removed) closes
  // its board to new writing for everyone but its own staff, with the same
  // 404 its reads answer (`assertCommunityInteriorReadable`), so a write can
  // never confirm the community exists. Deletes, restores and taking back
  // your own reaction stay open: a member may still retract what they said.
  describe('taken-down community: assertMemberForWrite gate', () => {
    beforeEach(() => {
      contentModeration.stateFor.mockResolvedValue({
        hidden: false,
        removed: true,
      });
    });

    it('404s a new post from a member, reading the takedown by community slug', async () => {
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      await expect(
        service.createPost('queer-devs', 'u1', { body: 'hi' }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(contentModeration.stateFor).toHaveBeenCalledWith(
        'community',
        'queer-devs',
      );
      expect(posts.save).not.toHaveBeenCalled();
    });

    it('404s a signed-in non-member before the roster refusal', async () => {
      members.findOne.mockResolvedValue(null);
      await expect(
        service.createPost('queer-devs', 'stranger', { body: 'hi' }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(posts.save).not.toHaveBeenCalled();
    });

    it('treats a hidden community the same as a removed one', async () => {
      contentModeration.stateFor.mockResolvedValue({
        hidden: true,
        removed: false,
      });
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      await expect(
        service.addReply('queer-devs', 'p1', 'u1', 'hi'),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(replies.save).not.toHaveBeenCalled();
    });

    it('404s a reply and a reaction from a member', async () => {
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      const qb = insertQbStub();
      reactions.createQueryBuilder.mockReturnValue(qb);
      await expect(
        service.addReply('queer-devs', 'p1', 'u1', 'hi'),
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(
        service.addReaction('queer-devs', 'p1', 'u1', ReactionKey.Heart),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(replies.save).not.toHaveBeenCalled();
      expect(qb.execute).not.toHaveBeenCalled();
    });

    it('404s the author editing a post or a reply', async () => {
      members.findOne.mockResolvedValue({
        userId: 'author-1',
        role: RosterRole.Member,
      });
      await expect(
        service.updatePost('queer-devs', 'p1', 'author-1', { body: 'edited' }),
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(
        service.updateReply('queer-devs', 'p1', 'r1', 'author-1', 'edited'),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(posts.save).not.toHaveBeenCalled();
      expect(postEdits.save).not.toHaveBeenCalled();
      expect(replies.save).not.toHaveBeenCalled();
      expect(replyEdits.save).not.toHaveBeenCalled();
    });

    it('404s the flat create, like and reply aliases', async () => {
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      const qb = insertQbStub();
      reactions.createQueryBuilder.mockReturnValue(qb);
      await expect(
        service.createFlatPost('u1', {
          body: 'hi',
          communitySlug: 'queer-devs',
        }),
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(
        service.likeFlatPost('p1', 'u1', true),
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(
        service.addFlatReply('p1', 'u1', 'hi'),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(posts.save).not.toHaveBeenCalled();
      expect(qb.execute).not.toHaveBeenCalled();
      expect(replies.save).not.toHaveBeenCalled();
    });

    it('404s the flat post and reply edits for the author', async () => {
      members.findOne.mockResolvedValue({
        userId: 'author-1',
        role: RosterRole.Member,
      });
      await expect(
        service.updateFlatPost('p1', 'author-1', { body: 'edited' }),
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(
        service.updateFlatReply('p1', 'r1', 'author-1', 'edited'),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(posts.save).not.toHaveBeenCalled();
      expect(replies.save).not.toHaveBeenCalled();
    });

    it('lets the community owner and a mod keep posting', async () => {
      members.findOne.mockResolvedValue({ role: RosterRole.Owner });
      const ownerPost = await service.createPost('queer-devs', 'owner-1', {
        body: 'a note from the owner',
      });
      expect(ownerPost.body).toBe('a note from the owner');

      members.findOne.mockResolvedValue({ role: RosterRole.Mod });
      const modPost = await service.createPost('queer-devs', 'mod-1', {
        body: 'a note from a mod',
      });
      expect(modPost.body).toBe('a note from a mod');
    });

    it('still lets the author delete their own post', async () => {
      members.findOne.mockResolvedValue({
        userId: 'author-1',
        role: RosterRole.Member,
      });
      const deleted = await service.deletePost('queer-devs', 'p1', 'author-1');
      expect(posts.save).toHaveBeenCalledWith(
        expect.objectContaining({
          deletedAt: expect.any(Date) as unknown,
          deletedById: 'author-1',
        }),
      );
      expect(deleted.deleted).toBe(true);
    });

    it('still lets a member take back a reaction and a like', async () => {
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      await service.removeReaction('queer-devs', 'p1', 'u1', ReactionKey.Heart);
      await service.likeFlatPost('p1', 'u1', false);
      expect(reactions.delete).toHaveBeenCalledWith({
        postId: 'p1',
        userId: 'u1',
        key: ReactionKey.Heart,
      });
      expect(reactions.delete).toHaveBeenCalledWith({
        postId: 'p1',
        userId: 'u1',
        key: ReactionKey.Like,
      });
    });
  });

  // SEC-39: the flat edit and restore aliases skipped the roster, so an
  // author a moderator removed or banned (a ban takes the roster row) kept
  // rewriting and restoring their own posts through `/community-posts*`.
  // They now run the nested routes' checks; staff moderation still passes.
  describe('flat edit and restore: roster gate (SEC-39)', () => {
    const ROSTER_REFUSAL = 'Only roster members can do that';

    it('refuses a removed or banned author editing a post', async () => {
      members.findOne.mockResolvedValue(null);
      await expect(
        service.updateFlatPost('p1', 'author-1', { body: 'edited' }),
      ).rejects.toThrow(ROSTER_REFUSAL);
      expect(posts.save).not.toHaveBeenCalled();
      expect(postEdits.save).not.toHaveBeenCalled();
    });

    it('refuses a removed or banned author editing a reply', async () => {
      members.findOne.mockResolvedValue(null);
      await expect(
        service.updateFlatReply('p1', 'r1', 'author-1', 'edited'),
      ).rejects.toThrow(ROSTER_REFUSAL);
      expect(replies.save).not.toHaveBeenCalled();
      expect(replyEdits.save).not.toHaveBeenCalled();
    });

    it('refuses a removed or banned author restoring their own post', async () => {
      members.findOne.mockResolvedValue(null);
      posts.findOne.mockResolvedValue({
        ...POST,
        deletedAt: new Date(),
        deletedById: 'author-1',
      });
      await expect(service.restoreFlatPost('p1', 'author-1')).rejects.toThrow(
        ROSTER_REFUSAL,
      );
      expect(posts.save).not.toHaveBeenCalled();
    });

    it('refuses a removed or banned author restoring their own reply', async () => {
      members.findOne.mockResolvedValue(null);
      replies.findOne.mockResolvedValue({
        ...REPLY,
        deletedAt: new Date(),
        deletedById: 'author-1',
      });
      await expect(
        service.restoreFlatReply('p1', 'r1', 'author-1'),
      ).rejects.toThrow(ROSTER_REFUSAL);
      expect(replies.save).not.toHaveBeenCalled();
    });

    it('lets an author still on the roster edit a post and a reply', async () => {
      members.findOne.mockResolvedValue({
        userId: 'author-1',
        role: RosterRole.Member,
      });
      const post = await service.updateFlatPost('p1', 'author-1', {
        body: 'edited',
      });
      expect(post.body).toBe('edited');
      await service.updateFlatReply('p1', 'r1', 'author-1', 'edited reply');
      expect(replies.save).toHaveBeenCalledWith(
        expect.objectContaining({ text: 'edited reply' }),
      );
    });

    it('lets an author still on the roster restore a post they deleted', async () => {
      members.findOne.mockResolvedValue({
        userId: 'author-1',
        role: RosterRole.Member,
      });
      posts.findOne.mockResolvedValue({
        ...POST,
        deletedAt: new Date(),
        deletedById: 'author-1',
      });
      const restored = await service.restoreFlatPost('p1', 'author-1');
      expect(posts.save).toHaveBeenCalledWith(
        expect.objectContaining({ deletedAt: null, deletedById: null }),
      );
      expect(restored.deleted).toBe(false);
    });

    it('lets a community mod restore a post and a reply a moderator removed', async () => {
      members.findOne.mockResolvedValue({
        userId: 'mod-2',
        role: RosterRole.Mod,
      });
      posts.findOne.mockResolvedValue({
        ...POST,
        deletedAt: new Date(),
        deletedById: 'mod-1',
      });
      replies.findOne.mockResolvedValue({
        ...REPLY,
        deletedAt: new Date(),
        deletedById: 'mod-1',
      });
      await service.restoreFlatPost('p1', 'mod-2');
      await service.restoreFlatReply('p1', 'r1', 'mod-2');
      expect(posts.save).toHaveBeenCalledWith(
        expect.objectContaining({ deletedAt: null, deletedById: null }),
      );
      expect(replies.save).toHaveBeenCalledWith(
        expect.objectContaining({ deletedAt: null, deletedById: null }),
      );
    });

    it('still refuses a roster author lifting a moderator tombstone', async () => {
      members.findOne.mockResolvedValue({
        userId: 'author-1',
        role: RosterRole.Member,
      });
      posts.findOne.mockResolvedValue({
        ...POST,
        deletedAt: new Date(),
        deletedById: 'mod-1',
      });
      await expect(
        service.restoreFlatPost('p1', 'author-1'),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(posts.save).not.toHaveBeenCalled();
    });

    it('leaves a global post to its author with no roster to read', async () => {
      posts.findOne.mockResolvedValue({
        ...POST,
        communityId: null,
        deletedAt: new Date(),
        deletedById: 'author-1',
      });
      await service.restoreFlatPost('p1', 'author-1');
      expect(communities.findOne).not.toHaveBeenCalled();
      expect(members.findOne).not.toHaveBeenCalled();
      expect(posts.save).toHaveBeenCalledWith(
        expect.objectContaining({ deletedAt: null, deletedById: null }),
      );
    });
  });

  // R3-05: every nested post write runs the act gate before it reads the
  // post, so a caller off the roster of a private community hears the
  // unknown-slug 404 for an unknown post id and a real one alike, and the
  // post table is never read on the refusal.
  describe('nested post writes: gate before the post lookup (R3-05)', () => {
    const PRIVATE_COMMUNITY: Community = {
      ...COMMUNITY,
      accessTier: AccessTier.Private,
    };
    const NOT_FOUND_REFUSAL = { response: { code: 'COMMUNITY_NOT_FOUND' } };

    beforeEach(() => {
      communities.findOne.mockResolvedValue(PRIVATE_COMMUNITY);
      members.findOne.mockResolvedValue(null);
    });

    const nestedWrites: Array<[string, (postId: string) => Promise<unknown>]> =
      [
        [
          'updatePost',
          (postId) =>
            service.updatePost('queer-devs', postId, 'outsider', {
              body: 'edited',
            }),
        ],
        [
          'addReply',
          (postId) => service.addReply('queer-devs', postId, 'outsider', 'hi'),
        ],
        [
          'addReaction',
          (postId) =>
            service.addReaction(
              'queer-devs',
              postId,
              'outsider',
              ReactionKey.Heart,
            ),
        ],
        [
          'updateReply',
          (postId) =>
            service.updateReply('queer-devs', postId, 'r1', 'outsider', 'x'),
        ],
      ];

    describe.each(nestedWrites)('%s', (_methodName, write) => {
      it('404s an unknown post id with COMMUNITY_NOT_FOUND and reads no post', async () => {
        posts.findOne.mockResolvedValue(null);
        const refusal = write('missing');
        await expect(refusal).rejects.toBeInstanceOf(NotFoundException);
        await expect(refusal).rejects.toMatchObject(NOT_FOUND_REFUSAL);
        expect(posts.findOne).not.toHaveBeenCalled();
        expect(replies.findOne).not.toHaveBeenCalled();
      });

      it('404s a real post id the same way and reads no post', async () => {
        const refusal = write('p1');
        await expect(refusal).rejects.toBeInstanceOf(NotFoundException);
        await expect(refusal).rejects.toMatchObject(NOT_FOUND_REFUSAL);
        expect(posts.findOne).not.toHaveBeenCalled();
        expect(replies.findOne).not.toHaveBeenCalled();
      });
    });

    // A delete off the roster reads the post to see whether the caller wrote
    // it (D5), so the lookup does run here; what R3-05 needs is that the
    // answer never depends on whether the post exists.
    it('deletePost gives a non-author outsider the same 404 for an unknown and a real post', async () => {
      posts.findOne.mockResolvedValueOnce(null);
      const unknownRefusal = service.deletePost(
        'queer-devs',
        'missing',
        'outsider',
      );
      await expect(unknownRefusal).rejects.toBeInstanceOf(NotFoundException);
      await expect(unknownRefusal).rejects.toMatchObject(NOT_FOUND_REFUSAL);
      const realRefusal = service.deletePost('queer-devs', 'p1', 'outsider');
      await expect(realRefusal).rejects.toBeInstanceOf(NotFoundException);
      await expect(realRefusal).rejects.toMatchObject(NOT_FOUND_REFUSAL);
      expect(posts.save).not.toHaveBeenCalled();
    });
  });

  // D5 (user decision): an author a moderator removed or banned (a ban takes
  // the roster row) may still delete their own post or reply through the
  // nested route, as the flat route already lets them. Restoring stays
  // roster-gated (SEC-39).
  describe('nested delete: an author off the roster (D5)', () => {
    const ROSTER_REFUSAL = {
      response: { code: 'COMMUNITY_ROSTER_MEMBERSHIP_REQUIRED' },
    };

    beforeEach(() => {
      members.findOne.mockResolvedValue(null);
    });

    it('lets a removed author delete their own post', async () => {
      const deleted = await service.deletePost('queer-devs', 'p1', 'author-1');
      expect(posts.save).toHaveBeenCalledWith(
        expect.objectContaining({
          deletedAt: expect.any(Date) as unknown,
          deletedById: 'author-1',
        }),
      );
      expect(deleted.deleted).toBe(true);
      // Their own delete is housekeeping and logs no takedown.
      expect(governanceLog.log).not.toHaveBeenCalled();
      expect(notifications.create).not.toHaveBeenCalled();
    });

    it('lets a removed author delete their own reply', async () => {
      await service.deleteReply('queer-devs', 'p1', 'r1', 'author-1');
      expect(replies.save).toHaveBeenCalledWith(
        expect.objectContaining({
          deletedAt: expect.any(Date) as unknown,
          deletedById: 'author-1',
        }),
      );
      expect(governanceLog.log).not.toHaveBeenCalled();
    });

    it('403s a removed non-author deleting a post, whether or not it exists', async () => {
      const realRefusal = service.deletePost('queer-devs', 'p1', 'stranger');
      await expect(realRefusal).rejects.toBeInstanceOf(ForbiddenException);
      await expect(realRefusal).rejects.toMatchObject(ROSTER_REFUSAL);
      posts.findOne.mockResolvedValue(null);
      const unknownRefusal = service.deletePost(
        'queer-devs',
        'missing',
        'stranger',
      );
      await expect(unknownRefusal).rejects.toBeInstanceOf(ForbiddenException);
      await expect(unknownRefusal).rejects.toMatchObject(ROSTER_REFUSAL);
      expect(posts.save).not.toHaveBeenCalled();
    });

    it('403s a removed non-author deleting a reply, whether or not it exists', async () => {
      const realRefusal = service.deleteReply(
        'queer-devs',
        'p1',
        'r1',
        'stranger',
      );
      await expect(realRefusal).rejects.toBeInstanceOf(ForbiddenException);
      await expect(realRefusal).rejects.toMatchObject(ROSTER_REFUSAL);
      replies.findOne.mockResolvedValue(null);
      const unknownReplyRefusal = service.deleteReply(
        'queer-devs',
        'p1',
        'missing',
        'stranger',
      );
      await expect(unknownReplyRefusal).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      await expect(unknownReplyRefusal).rejects.toMatchObject(ROSTER_REFUSAL);
      posts.findOne.mockResolvedValue(null);
      const unknownPostRefusal = service.deleteReply(
        'queer-devs',
        'missing',
        'r1',
        'stranger',
      );
      await expect(unknownPostRefusal).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      await expect(unknownPostRefusal).rejects.toMatchObject(ROSTER_REFUSAL);
      expect(replies.save).not.toHaveBeenCalled();
    });

    it('409s a removed author deleting their own post in an archived community', async () => {
      communities.findOne.mockResolvedValue({
        ...COMMUNITY,
        archivedAt: new Date('2026-01-06T00:00:00.000Z'),
      });
      const refusal = service.deletePost('queer-devs', 'p1', 'author-1');
      await expect(refusal).rejects.toBeInstanceOf(ConflictException);
      await expect(refusal).rejects.toMatchObject({
        response: { code: 'COMMUNITY_ARCHIVED' },
      });
      expect(posts.save).not.toHaveBeenCalled();
    });

    it('still refuses a removed author restoring their own post', async () => {
      posts.findOne.mockResolvedValue({
        ...POST,
        deletedAt: new Date(),
        deletedById: 'author-1',
      });
      const refusal = service.restorePost('queer-devs', 'p1', 'author-1');
      await expect(refusal).rejects.toBeInstanceOf(ForbiddenException);
      await expect(refusal).rejects.toMatchObject(ROSTER_REFUSAL);
      expect(posts.save).not.toHaveBeenCalled();
    });
  });

  // The flat delete echoes the deleted item back with the caller's flags. A
  // removed author may still delete their own item here (D5), but the server
  // refuses them its history and restore, so the echo must not offer either.
  describe('flat delete: echoed flags follow the caller role', () => {
    const EDITED_AT = new Date('2026-01-03T00:00:00.000Z');

    beforeEach(() => {
      posts.findOne.mockResolvedValue({ ...POST, editedAt: EDITED_AT });
      replies.findOne.mockResolvedValue({ ...REPLY, editedAt: EDITED_AT });
    });

    it('a removed author deleting a post hears canViewHistory and canRestore false', async () => {
      members.findOne.mockResolvedValue(null);
      const dto = await service.deleteFlatPost('p1', 'author-1');
      expect(dto.deleted).toBe(true);
      expect(dto.canViewHistory).toBe(false);
      expect(dto.canRestore).toBe(false);
    });

    it('a removed author deleting a reply hears canViewHistory and canRestore false', async () => {
      members.findOne.mockResolvedValue(null);
      const dto = await service.deleteFlatReply('p1', 'r1', 'author-1');
      expect(dto.deleted).toBe(true);
      expect(dto.canViewHistory).toBe(false);
      expect(dto.canRestore).toBe(false);
    });

    it('an author on the roster deleting a post keeps canViewHistory and canRestore true', async () => {
      members.findOne.mockResolvedValue({
        userId: 'author-1',
        role: RosterRole.Member,
      });
      const dto = await service.deleteFlatPost('p1', 'author-1');
      expect(dto.canViewHistory).toBe(true);
      expect(dto.canRestore).toBe(true);
    });

    it('an author on the roster deleting a reply keeps canViewHistory and canRestore true', async () => {
      members.findOne.mockResolvedValue({
        userId: 'author-1',
        role: RosterRole.Member,
      });
      const dto = await service.deleteFlatReply('p1', 'r1', 'author-1');
      expect(dto.canViewHistory).toBe(true);
      expect(dto.canRestore).toBe(true);
    });

    it('a global post keeps both flags true, since it has no roster to read', async () => {
      posts.findOne.mockResolvedValue({
        ...POST,
        communityId: null,
        editedAt: EDITED_AT,
      });
      const dto = await service.deleteFlatPost('p1', 'author-1');
      expect(dto.canViewHistory).toBe(true);
      expect(dto.canRestore).toBe(true);
      expect(communities.findOne).not.toHaveBeenCalled();
    });
  });

  // D5 (user decision): the flat history reads were author-only with no
  // community check, so an author a moderator removed or banned kept reading
  // the edit history. A post in a community now needs a role there first; a
  // global post keeps author-only.
  describe('flat history: roster gate (D5)', () => {
    const ROSTER_REFUSAL = {
      response: { code: 'COMMUNITY_ROSTER_MEMBERSHIP_REQUIRED' },
    };

    it('403s a removed author reading their post history', async () => {
      members.findOne.mockResolvedValue(null);
      const refusal = service.listFlatPostHistory('p1', 'author-1');
      await expect(refusal).rejects.toBeInstanceOf(ForbiddenException);
      await expect(refusal).rejects.toMatchObject(ROSTER_REFUSAL);
      expect(postEdits.find).not.toHaveBeenCalled();
    });

    it('403s a removed author reading their reply history', async () => {
      members.findOne.mockResolvedValue(null);
      const refusal = service.listFlatReplyHistory('p1', 'r1', 'author-1');
      await expect(refusal).rejects.toBeInstanceOf(ForbiddenException);
      await expect(refusal).rejects.toMatchObject(ROSTER_REFUSAL);
      expect(replyEdits.find).not.toHaveBeenCalled();
    });

    it('lets an author still on the roster read both histories', async () => {
      members.findOne.mockResolvedValue({
        userId: 'author-1',
        role: RosterRole.Member,
      });
      await expect(
        service.listFlatPostHistory('p1', 'author-1'),
      ).resolves.toEqual({ revisions: [] });
      await expect(
        service.listFlatReplyHistory('p1', 'r1', 'author-1'),
      ).resolves.toEqual({ revisions: [] });
    });

    it('leaves a global post history to its author with no roster to read', async () => {
      posts.findOne.mockResolvedValue({ ...POST, communityId: null });
      await expect(
        service.listFlatPostHistory('p1', 'author-1'),
      ).resolves.toEqual({ revisions: [] });
      await expect(
        service.listFlatReplyHistory('p1', 'r1', 'author-1'),
      ).resolves.toEqual({ revisions: [] });
      expect(communities.findOne).not.toHaveBeenCalled();
      expect(members.findOne).not.toHaveBeenCalled();
    });
  });

  describe('listPosts', () => {
    // One page, one community, one marks read for every post author and reply
    // author together.
    it('reads name marks once for a page of posts and replies', async () => {
      const qb = qbStub();
      qb.getManyAndCount!.mockResolvedValue([[{ ...POST }], 1]);
      posts.createQueryBuilder.mockReturnValue(qb);
      replies.manager.createQueryBuilder.mockReturnValue(
        rawQbStub([{ ...REPLY, authorId: 'author-2' }]),
      );

      await service.listPosts('queer-devs', 'u1');

      expect(nameMarks.marksFor).toHaveBeenCalledTimes(1);
      const [communityId, authorIds] = nameMarks.marksFor.mock.calls[0] as [
        string,
        string[],
      ];
      expect(communityId).toBe('c1');
      expect([...authorIds].sort()).toEqual(['author-1', 'author-2']);
    });

    it('carries the author flair on a listed post and its reply preview', async () => {
      const qb = qbStub();
      qb.getManyAndCount!.mockResolvedValue([[{ ...POST }], 1]);
      posts.createQueryBuilder.mockReturnValue(qb);
      replies.manager.createQueryBuilder.mockReturnValue(
        rawQbStub([{ ...REPLY, authorId: 'author-1' }]),
      );
      profiles.find.mockResolvedValue([AUTHOR_PROFILE]);
      nameMarks.marksFor.mockResolvedValue(
        new Map([['author-1', FLAIR_MARKS]]),
      );

      const page = await service.listPosts('queer-devs', 'u1');

      expect(page.items[0]!.authorFlair).toEqual(FLAIR_MARKS.flair);
      expect(page.items[0]!.authorHasRecentGift).toBe(true);
      expect(page.items[0]!.replies[0]!.authorFlair).toEqual(FLAIR_MARKS.flair);
    });

    it('orders pinned first, then newest', async () => {
      const qb = qbStub();
      posts.createQueryBuilder.mockReturnValue(qb);

      await service.listPosts('queer-devs', 'u1');

      expect(qb.orderBy).toHaveBeenCalledWith('p.pinned', 'DESC');
      expect(qb.addOrderBy).toHaveBeenCalledWith('p.created_at', 'DESC');
    });

    // In-query so that both the LIMIT/OFFSET page and `total` count only
    // visible posts — filtering the fetched rows would report a `total` the
    // caller can never page through.
    it('excludes blocked/muted authors in-query, keyed on the author column', async () => {
      const qb = qbStub();
      posts.createQueryBuilder.mockReturnValue(qb);

      await service.listPosts('queer-devs', 'u1');

      expect(blockFilter.excludeHidden).toHaveBeenCalledWith(
        qb,
        'u1',
        '"p"."author_id"',
      );
    });

    // The DTO flag mirrors `assertCanRestore` so the restore button is absent
    // rather than 403-ing on click (BE-COM-01).
    it('canRestore is false for the author of a post a moderator tombstoned', async () => {
      members.findOne.mockResolvedValue({
        userId: 'author-1',
        role: RosterRole.Member,
      });
      const qb = qbStub();
      qb.getManyAndCount!.mockResolvedValue([
        [
          {
            ...POST,
            deletedAt: new Date('2026-02-01T00:00:00.000Z'),
            deletedById: 'mod-1',
          },
        ],
        1,
      ]);
      posts.createQueryBuilder.mockReturnValue(qb);

      const page = await service.listPosts('queer-devs', 'author-1');

      expect(page.items[0]!.deleted).toBe(true);
      expect(page.items[0]!.canRestore).toBe(false);
    });

    it('canRestore is true for the author of a tombstone they set themselves', async () => {
      members.findOne.mockResolvedValue({
        userId: 'author-1',
        role: RosterRole.Member,
      });
      const qb = qbStub();
      qb.getManyAndCount!.mockResolvedValue([
        [
          {
            ...POST,
            deletedAt: new Date('2026-02-01T00:00:00.000Z'),
            deletedById: 'author-1',
          },
        ],
        1,
      ]);
      posts.createQueryBuilder.mockReturnValue(qb);

      const page = await service.listPosts('queer-devs', 'author-1');

      expect(page.items[0]!.canRestore).toBe(true);
    });

    // Blocked/muted reply authors are excluded IN-QUERY by
    // `topRepliesByPost`'s inner subquery (mirrors `listPosts`'s own posts
    // filter), so a bounded reply preview fills with visible rows instead of
    // coming back short — only what the real DB WHERE would ever return is
    // stubbed here (`blocked-1`'s reply never comes back at all).
    it('excludes blocked/muted reply authors in-query, keyed on the reply author column', async () => {
      const qb = qbStub();
      qb.getManyAndCount!.mockResolvedValue([
        [{ ...POST, id: 'post-id', authorId: 'u1' }],
        1,
      ]);
      posts.createQueryBuilder.mockReturnValue(qb);
      replies.manager.createQueryBuilder.mockReturnValue(
        rawQbStub([
          {
            id: 'r2',
            postId: 'post-id',
            authorId: 'ok-1',
            text: 'hello',
            createdAt: new Date('2026-01-03T00:00:00.000Z'),
            editedAt: null,
            deletedAt: null,
          },
        ]),
      );

      const page = await service.listPosts('queer-devs', 'u1');

      expect(page.items[0]!.replies.map((r) => r.id)).toEqual(['r2']);
      expect(blockFilter.excludeHidden).toHaveBeenCalledWith(
        expect.anything(),
        'u1',
        '"r"."author_id"',
      );
    });

    it("404s a private community's feed for a non-member", async () => {
      communities.findOne.mockResolvedValue({
        ...COMMUNITY,
        accessTier: AccessTier.Private,
      });
      members.findOne.mockResolvedValue(null);
      await expect(
        service.listPosts('queer-devs', 'stranger'),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    // THE TIER GATE on the board itself. `assertViewable` closes every tier
    // but `public` to a non-member, and answers with the same posture
    // `CommunitiesService.getBySlug` uses: 403 + the gate-card discriminator
    // where the community's existence is public knowledge (`request`,
    // `invite`), 404 where existence is the secret (`private`). Before this,
    // only `private` was gated, so a `request`-tier board handed any
    // signed-in stranger its post bodies, author `MemberRef`s, reactions and
    // replies.
    //
    // `HttpException`'s status and body are read through their getters, not
    // off instance properties, so the error is captured and inspected rather
    // than matched with `toMatchObject` (an assertion against a plain
    // `.status` property would pass vacuously against `undefined`). Mirrors
    // `communities.service.spec.ts`'s gate tests.
    it("403s a request-tier community's feed for a non-member, with the members-only code", async () => {
      communities.findOne.mockResolvedValue({
        ...COMMUNITY,
        accessTier: AccessTier.Request,
      });
      members.findOne.mockResolvedValue(null);

      const error: unknown = await service
        .listPosts('queer-devs', 'stranger')
        .catch((thrown: unknown) => thrown);

      expect(error).toBeInstanceOf(ForbiddenException);
      expect((error as ForbiddenException).getStatus()).toBe(403);
      expect((error as ForbiddenException).getResponse()).toMatchObject({
        code: 'COMMUNITY_MEMBERS_ONLY',
      });
    });

    it("404s a private community's feed for a non-member, read through the getters", async () => {
      communities.findOne.mockResolvedValue({
        ...COMMUNITY,
        accessTier: AccessTier.Private,
      });
      members.findOne.mockResolvedValue(null);

      const error: unknown = await service
        .listPosts('queer-devs', 'stranger')
        .catch((thrown: unknown) => thrown);

      expect(error).toBeInstanceOf(NotFoundException);
      expect((error as NotFoundException).getStatus()).toBe(404);
      expect((error as NotFoundException).getResponse()).toMatchObject({
        message: 'Community not found',
      });
    });

    // The other half of the gate, and the reason it is expressed as "every
    // tier but `public`" rather than "refuse a non-member": an open
    // community's board stays readable without a roster row. Over-refusing
    // here would break every public community's hub for the people it exists
    // to reach.
    it("serves a public community's feed to a non-member", async () => {
      communities.findOne.mockResolvedValue({
        ...COMMUNITY,
        accessTier: AccessTier.Public,
      });
      members.findOne.mockResolvedValue(null);

      const page = await service.listPosts('queer-devs', 'stranger');

      expect(page.items).toEqual([]);
      expect(page.total).toBe(0);
    });

    // ENG-426: a moderator takedown closes the board to everyone off the
    // community's own staff, even on the `public` tier where the tier gate
    // alone would otherwise let any signed-in stranger straight in.
    it('listPosts 404s a taken-down public community to a signed-in non-member', async () => {
      communities.findOne.mockResolvedValue({
        ...COMMUNITY,
        accessTier: AccessTier.Public,
      });
      members.findOne.mockResolvedValue(null);
      contentModeration.stateFor.mockResolvedValue({
        hidden: true,
        removed: false,
      });

      await expect(
        service.listPosts('queer-devs', 'stranger'),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('getPost', () => {
    // ENG-426: an archive closes a community's interior to everyone off its
    // roster (PRD-143), even on the `public` tier.
    it('getPost 404s an archived public community to a non-member', async () => {
      communities.findOne.mockResolvedValue({
        ...COMMUNITY,
        accessTier: AccessTier.Public,
        archivedAt: new Date('2026-01-06T00:00:00.000Z'),
      });
      members.findOne.mockResolvedValue(null);

      await expect(
        service.getPost('queer-devs', 'p1', 'stranger'),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('listReplies', () => {
    // H2: `listReplies` must gate on `assertViewable` exactly like `listPosts`
    // above — a non-member of a PRIVATE community who still holds a post id
    // (e.g. from an old mention notification, or after being removed from the
    // roster) must not be able to read the thread.
    it("404s a private community's replies for a non-member", async () => {
      communities.findOne.mockResolvedValue({
        ...COMMUNITY,
        accessTier: AccessTier.Private,
      });
      members.findOne.mockResolvedValue(null);
      await expect(
        service.listReplies('queer-devs', 'p1', 'stranger'),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('reads the reply author marks on a replies page', async () => {
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      const qb = qbStub();
      qb.getManyAndCount!.mockResolvedValue([[{ ...REPLY }], 1]);
      replies.createQueryBuilder.mockReturnValue(qb);
      profiles.find.mockResolvedValue([AUTHOR_PROFILE]);
      nameMarks.marksFor.mockResolvedValue(
        new Map([['author-1', FLAIR_MARKS]]),
      );

      const page = await service.listReplies('queer-devs', 'p1', 'member-1');

      expect(nameMarks.marksFor).toHaveBeenCalledWith('c1', ['author-1']);
      expect(page.items[0]!.authorFlair).toEqual(FLAIR_MARKS.flair);
    });

    it('serves replies to a member of a private community', async () => {
      communities.findOne.mockResolvedValue({
        ...COMMUNITY,
        accessTier: AccessTier.Private,
      });
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      // `listReplies` paginates via `.skip().take().getManyAndCount()`, so it
      // needs the page-shaped builder (default empty), not the raw-aggregate
      // one this file's `replies` mock returns for the window/count queries.
      replies.createQueryBuilder.mockReturnValue(qbStub());
      const page = await service.listReplies('queer-devs', 'p1', 'member-1');
      expect(page.items).toEqual([]);
    });

    // ENG-426/PRD-143: an archive closes a board to everyone off the roster.
    // Reads stay open for the roster itself, the same promise
    // `assertNotArchived`'s doc comment makes for posts, extended to replies.
    it('listReplies keeps serving an archived community to its roster', async () => {
      communities.findOne.mockResolvedValue({
        ...COMMUNITY,
        archivedAt: new Date('2026-01-06T00:00:00.000Z'),
      });
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      replies.createQueryBuilder.mockReturnValue(qbStub());

      const page = await service.listReplies('queer-devs', 'p1', 'member-1');

      expect(page.items).toEqual([]);
    });

    // SEC-115: the thread answers exactly what the post's permalink answers.
    it('404s the thread of a post whose author is blocked or muted, like getPost', async () => {
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      blockFilter.hiddenUserIds.mockResolvedValue(new Set(['author-1']));
      const qb = qbStub();
      replies.createQueryBuilder.mockReturnValue(qb);

      await expect(
        service.listReplies('queer-devs', 'p1', 'member-1'),
      ).rejects.toThrow('Post not found');
      await expect(
        service.getPost('queer-devs', 'p1', 'member-1'),
      ).rejects.toThrow('Post not found');
      expect(qb.getManyAndCount).not.toHaveBeenCalled();
    });

    it('404s the thread of a moderator-hidden post for a plain member', async () => {
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      contentModeration.statesForAnyType.mockResolvedValue(
        new Map([['p1', { hidden: true, removed: false }]]),
      );
      replies.createQueryBuilder.mockReturnValue(qbStub());

      await expect(
        service.listReplies('queer-devs', 'p1', 'member-1'),
      ).rejects.toThrow('Post not found');
    });

    it('serves the thread of a moderator-hidden post to staff', async () => {
      members.findOne.mockResolvedValue({ role: RosterRole.Mod });
      contentModeration.statesForAnyType.mockResolvedValue(
        new Map([['p1', { hidden: true, removed: false }]]),
      );
      replies.createQueryBuilder.mockReturnValue(qbStub());

      const page = await service.listReplies('queer-devs', 'p1', 'mod-1');

      expect(page.items).toEqual([]);
    });

    // `getPost` still answers a tombstoned post with its tombstone DTO, so
    // the thread under it stays readable on the same terms.
    it('serves the thread of a tombstoned post, matching getPost', async () => {
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      posts.findOne.mockResolvedValue({ ...POST, deletedAt: new Date() });
      replies.createQueryBuilder.mockReturnValue(qbStub());

      const page = await service.listReplies('queer-devs', 'p1', 'member-1');

      expect(page.items).toEqual([]);
    });
  });

  // --- flat aliases (`POST /community-posts*`) ---

  describe('createFlatPost', () => {
    it('creates a global post (no communitySlug) without touching community/member lookups', async () => {
      const res = await service.createFlatPost('u1', { body: 'hello world' });

      expect(communities.findOne).not.toHaveBeenCalled();
      expect(members.findOne).not.toHaveBeenCalled();
      expect(posts.save).toHaveBeenCalledWith(
        expect.objectContaining({
          communityId: null,
          authorId: 'u1',
          body: 'hello world',
        }),
      );
      expect(res).toEqual({ id: 'post-id' });
    });

    it('creates a post scoped to a community when communitySlug is given', async () => {
      members.findOne.mockResolvedValue({ role: RosterRole.Member });

      const res = await service.createFlatPost('author-1', {
        body: 'hi there',
        communitySlug: 'queer-devs',
      });

      expect(communities.findOne).toHaveBeenCalled();
      expect(posts.save).toHaveBeenCalledWith(
        expect.objectContaining({ communityId: 'c1', authorId: 'author-1' }),
      );
      expect(res).toEqual({ id: 'post-id' });
    });

    it('rejects a non-roster-member posting into a specific community', async () => {
      members.findOne.mockResolvedValue(null);
      await expect(
        service.createFlatPost('stranger', {
          body: 'hi',
          communitySlug: 'queer-devs',
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(posts.save).not.toHaveBeenCalled();
    });

    it('404s an unknown communitySlug', async () => {
      communities.findOne.mockResolvedValue(null);
      await expect(
        service.createFlatPost('u1', { body: 'x', communitySlug: 'nope' }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    // SEC-41: the flat route answers an outsider of a private community with
    // the unknown-slug 404 as well.
    it('404s an outsider posting into a private community, the same as an unknown slug', async () => {
      communities.findOne.mockResolvedValue({
        ...COMMUNITY,
        accessTier: AccessTier.Private,
      });
      members.findOne.mockResolvedValue(null);
      const error: unknown = await service
        .createFlatPost('stranger', { body: 'hi', communitySlug: 'queer-devs' })
        .catch((thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(NotFoundException);
      expect((error as NotFoundException).getResponse()).toMatchObject({
        message: 'Community not found',
      });
      expect(posts.save).not.toHaveBeenCalled();
    });

    // BE-COM-02: the flat aliases used to run `assertMember` only, so a frozen
    // community (including one auto-frozen over an outing/doxxing report)
    // still took new posts through `POST /community-posts` — exactly what a
    // freeze exists to stop.
    it('rejects a plain member posting into a frozen community', async () => {
      communities.findOne.mockResolvedValue({
        ...COMMUNITY,
        frozenAt: new Date('2026-02-01T00:00:00.000Z'),
      });
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      await expect(
        service.createFlatPost('author-1', {
          body: 'hi',
          communitySlug: 'queer-devs',
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(posts.save).not.toHaveBeenCalled();
    });

    it('still lets an owner/mod post into a frozen community', async () => {
      communities.findOne.mockResolvedValue({
        ...COMMUNITY,
        frozenAt: new Date('2026-02-01T00:00:00.000Z'),
      });
      members.findOne.mockResolvedValue({ role: RosterRole.Mod });
      await expect(
        service.createFlatPost('mod-1', {
          body: 'a moderation note',
          communitySlug: 'queer-devs',
        }),
      ).resolves.toEqual({ id: 'post-id' });
    });

    it('rejects posting into an archived community, even for an owner/mod', async () => {
      communities.findOne.mockResolvedValue({
        ...COMMUNITY,
        archivedAt: new Date('2026-02-01T00:00:00.000Z'),
      });
      members.findOne.mockResolvedValue({ role: RosterRole.Mod });
      const refusal = service.createFlatPost('mod-1', {
        body: 'hi',
        communitySlug: 'queer-devs',
      });
      await expect(refusal).rejects.toBeInstanceOf(ConflictException);
      await expect(refusal).rejects.toMatchObject({
        response: { code: 'COMMUNITY_ARCHIVED' },
      });
      expect(posts.save).not.toHaveBeenCalled();
    });
  });

  describe('likeFlatPost', () => {
    it('likes a community-scoped post as a roster member, via the reserved Like key', async () => {
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      const qb = insertQbStub();
      reactions.createQueryBuilder.mockReturnValue(qb);
      reactions.count.mockResolvedValue(3);

      const res = await service.likeFlatPost('p1', 'u1', true);

      expect(qb.insert).toHaveBeenCalled();
      expect(qb.values).toHaveBeenCalledWith({
        postId: 'p1',
        userId: 'u1',
        key: ReactionKey.Like,
      });
      expect(reactions.count).toHaveBeenCalledWith({
        where: { postId: 'p1', key: ReactionKey.Like },
      });
      expect(res).toEqual({ liked: true, likeCount: 3 });
    });

    it('unlikes by deleting the (post,user,Like) row', async () => {
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      reactions.count.mockResolvedValue(0);

      const res = await service.likeFlatPost('p1', 'u1', false);

      expect(reactions.delete).toHaveBeenCalledWith({
        postId: 'p1',
        userId: 'u1',
        key: ReactionKey.Like,
      });
      expect(res).toEqual({ liked: false, likeCount: 0 });
    });

    it('rejects a non-roster-member liking a community-scoped post', async () => {
      members.findOne.mockResolvedValue(null);
      await expect(
        service.likeFlatPost('p1', 'stranger', true),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('lets any active member like a global post (no community roster to check)', async () => {
      posts.findOne.mockResolvedValue({ ...POST, communityId: null });
      members.findOne.mockResolvedValue(null); // would 403 if a roster check ran

      const res = await service.likeFlatPost('p1', 'u1', true);

      expect(members.findOne).not.toHaveBeenCalled();
      expect(res.liked).toBe(true);
    });

    it('404s an unknown post id', async () => {
      posts.findOne.mockResolvedValue(null);
      await expect(
        service.likeFlatPost('missing', 'u1', true),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    // SEC-114, in both directions: the answer carries the like count.
    it.each([true, false])(
      '404s a like toggle (liked=%s) across a block, exactly like an unknown id',
      async (liked) => {
        members.findOne.mockResolvedValue({ role: RosterRole.Member });
        blockFilter.isBlockedEitherWay.mockResolvedValue(true);

        await expect(service.likeFlatPost('p1', 'u1', liked)).rejects.toThrow(
          'Post not found',
        );
        expect(reactions.delete).not.toHaveBeenCalled();
        expect(reactions.count).not.toHaveBeenCalled();
      },
    );

    it('404s a like on a moderator-hidden post', async () => {
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      contentModeration.statesForAnyType.mockResolvedValue(
        new Map([['p1', { hidden: true, removed: false }]]),
      );

      await expect(service.likeFlatPost('p1', 'u1', true)).rejects.toThrow(
        'Post not found',
      );
    });
  });

  describe('addFlatReply', () => {
    it('rejects a non-roster-member replying to a community-scoped post', async () => {
      members.findOne.mockResolvedValue(null);
      await expect(
        service.addFlatReply('p1', 'stranger', 'hi'),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(replies.save).not.toHaveBeenCalled();
    });

    it('replies to a community-scoped post as a roster member', async () => {
      members.findOne.mockResolvedValue({ role: RosterRole.Member });

      const res = await service.addFlatReply('p1', 'u1', 'hi!');

      expect(replies.save).toHaveBeenCalledWith(
        expect.objectContaining({ postId: 'p1', authorId: 'u1', text: 'hi!' }),
      );
      expect(res).toEqual({ id: 'r1' });
    });

    it('emits the reply event for a flat reply in a community and stays quiet for a global post', async () => {
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      replies.save.mockResolvedValue({ ...REPLY, id: 'reply-new' });

      await service.addFlatReply('p1', 'u1', 'hi!');

      expect(eventEmitter.emit).toHaveBeenCalledWith(COMMUNITY_REPLY_CREATED, {
        communityId: 'c1',
        authorId: 'u1',
        postId: 'p1',
        replyId: 'reply-new',
      });

      eventEmitter.emit.mockClear();
      posts.findOne.mockResolvedValue({ ...POST, communityId: null });

      await service.addFlatReply('p1', 'u1', 'hi!');

      expect(eventEmitter.emit).not.toHaveBeenCalledWith(
        COMMUNITY_REPLY_CREATED,
        expect.anything(),
      );
    });

    it('lets any active member reply to a global post (no community roster to check)', async () => {
      posts.findOne.mockResolvedValue({ ...POST, communityId: null });
      members.findOne.mockResolvedValue(null); // would 403 if a roster check ran

      const res = await service.addFlatReply('p1', 'u1', 'hi!');

      expect(members.findOne).not.toHaveBeenCalled();
      expect(res).toEqual({ id: 'r1' });
    });

    it('404s an unknown post id', async () => {
      posts.findOne.mockResolvedValue(null);
      await expect(
        service.addFlatReply('missing', 'u1', 'hi'),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('404s a flat reply across a block and writes nothing', async () => {
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      blockFilter.isBlockedEitherWay.mockResolvedValue(true);

      await expect(service.addFlatReply('p1', 'u1', 'hi')).rejects.toThrow(
        'Post not found',
      );
      expect(replies.save).not.toHaveBeenCalled();
      expect(mentions.notifyPostReply).not.toHaveBeenCalled();
    });

    it('404s a flat reply under a tombstoned global post', async () => {
      posts.findOne.mockResolvedValue({
        ...POST,
        communityId: null,
        deletedAt: new Date(),
      });

      await expect(service.addFlatReply('p1', 'u1', 'hi')).rejects.toThrow(
        'Post not found',
      );
      expect(replies.save).not.toHaveBeenCalled();
    });

    // Same `assertFlatWriteAllowed` gate as `createFlatPost` (BE-COM-02) —
    // the flat reply route resolves the post's community and applies the
    // roster/archive/freeze trio the slug-scoped routes always had.
    it('rejects a plain member replying inside a frozen community', async () => {
      communities.findOne.mockResolvedValue({
        ...COMMUNITY,
        frozenAt: new Date('2026-02-01T00:00:00.000Z'),
      });
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      await expect(
        service.addFlatReply('p1', 'u1', 'hi'),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(replies.save).not.toHaveBeenCalled();
    });
  });

  describe('likeFlatPost (community gate)', () => {
    it('rejects a plain member reacting inside a frozen community', async () => {
      communities.findOne.mockResolvedValue({
        ...COMMUNITY,
        frozenAt: new Date('2026-02-01T00:00:00.000Z'),
      });
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      await expect(
        service.likeFlatPost('p1', 'u1', true),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });
  // TS-01: the community queue used to hand a moderator a reason code and a
  // timestamp. These cover what it now resolves alongside each report, and
  // that resolving it stays batched.
  describe('listCommunityReports', () => {
    const OPEN_POST_REPORT = {
      id: 'rep-1',
      subjectType: ReportSubjectType.Post,
      subjectId: 'p1',
      reasonCode: 'harassment',
      severity: ReportSeverity.High,
      status: ReportStatus.Open,
      createdAt: new Date('2026-02-01T00:00:00.000Z'),
      slaDueAt: new Date('2026-02-01T04:00:00.000Z'),
    } as Report;
    const OPEN_REPLY_REPORT = {
      ...OPEN_POST_REPORT,
      id: 'rep-2',
      subjectType: ReportSubjectType.Reply,
      subjectId: 'r1',
      slaDueAt: new Date('2999-01-01T00:00:00.000Z'),
    } as Report;
    // TS-13. `outing` is one of the two `EMERGENCY_REASONS` codes the photo
    // subject type exists for, so the fixture files under it.
    const OPEN_PHOTO_REPORT = {
      ...OPEN_POST_REPORT,
      id: 'rep-4',
      subjectType: ReportSubjectType.EventPhoto,
      subjectId: 'photo-1',
      reasonCode: 'outing',
      severity: ReportSeverity.Emergency,
      slaDueAt: new Date('2999-01-01T00:00:00.000Z'),
    } as Report;
    const PHOTO = {
      id: 'photo-1',
      eventId: 'ev-1',
      storageKey: 'gathering-photos/author-1/abc.jpg',
      uploaderId: 'author-1',
      caption: 'the back room',
      createdAt: new Date('2026-01-20T18:00:00.000Z'),
    };
    const GATHERING = {
      id: 'ev-1',
      title: 'Trans Joy Night',
      slug: 'trans-joy-night',
    };

    const queueOf = (rows: Report[]) => {
      const qb = reportsQbStub();
      qb.getMany!.mockResolvedValue(rows);
      reports.createQueryBuilder.mockReturnValue(qb);
    };

    beforeEach(() => {
      members.findOne.mockResolvedValue({ role: RosterRole.Mod });
      profiles.find.mockResolvedValue([
        {
          userId: 'author-1',
          slug: 'ana',
          firstName: 'Ana',
          lastName: 'Reis',
          pronouns: 'she/her',
          avatarUrl: null,
          photoVisible: true,
        },
      ]);
    });

    it('refuses a plain member', async () => {
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      await expect(
        service.listCommunityReports('slug', 'u1'),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('carries the reported post excerpt, author, thread id and overdue flag', async () => {
      queueOf([OPEN_POST_REPORT]);
      posts.find.mockResolvedValue([{ ...POST, body: '<b>hello</b> there' }]);

      const row = (await service.listCommunityReports('slug', 'u1'))[0]!;

      expect(row.severity).toBe(ReportSeverity.High);
      // The SLA closed in Feb 2026 and the report is still open.
      expect(row.isOverdue).toBe(true);
      expect(row.content).toMatchObject({
        kind: 'post',
        id: 'p1',
        postId: 'p1',
        excerpt: 'hello there',
        isExcerptTruncated: false,
        isDeleted: false,
        isHidden: false,
        isRemoved: false,
      });
      expect(row.content?.author?.slug).toBe('ana');
    });

    it("points a reply report at its parent post and reports the reply's own body", async () => {
      queueOf([OPEN_REPLY_REPORT]);
      replies.find.mockResolvedValue([REPLY]);

      const row = (await service.listCommunityReports('slug', 'u1'))[0]!;

      expect(row.isOverdue).toBe(false);
      expect(row.content).toMatchObject({
        kind: 'reply',
        id: 'r1',
        postId: 'p1',
        excerpt: 'a reply',
      });
    });

    it('surfaces content a moderator has already hidden', async () => {
      queueOf([OPEN_POST_REPORT]);
      posts.find.mockResolvedValue([{ ...POST }]);
      contentModeration.statesForAnyType.mockResolvedValue(
        new Map([['p1', { hidden: true, removed: false }]]),
      );

      const row = (await service.listCommunityReports('slug', 'u1'))[0]!;

      expect(row.content?.isHidden).toBe(true);
      expect(row.content?.excerpt).toBe('hello');
    });

    it('resolves a whole page in one query per table, never one per report', async () => {
      queueOf([
        OPEN_POST_REPORT,
        { ...OPEN_POST_REPORT, id: 'rep-3' },
        OPEN_REPLY_REPORT,
      ]);
      posts.find.mockResolvedValue([{ ...POST }]);
      replies.find.mockResolvedValue([REPLY]);

      const rows = await service.listCommunityReports('slug', 'u1');

      expect(rows).toHaveLength(3);
      expect(posts.find).toHaveBeenCalledTimes(1);
      expect(replies.find).toHaveBeenCalledTimes(1);
      expect(profiles.find).toHaveBeenCalledTimes(1);
      expect(contentModeration.statesForAnyType).toHaveBeenCalledTimes(1);
    });

    it('keeps the report when the content row is gone', async () => {
      queueOf([OPEN_POST_REPORT]);
      posts.find.mockResolvedValue([]);

      const row = (await service.listCommunityReports('slug', 'u1'))[0]!;

      expect(row.id).toBe('rep-1');
      expect(row.content).toBeNull();
    });

    // TS-13: a photograph in a community-hosted gathering's album is now
    // reportable, a community moderator may act on that report, and until now
    // this queue was the missing half: they could action a report they had no
    // permitted read of.
    it('carries a photo report with its album excerpt, uploader and no thread id', async () => {
      queueOf([OPEN_PHOTO_REPORT]);
      eventPhotos.find.mockResolvedValue([PHOTO]);
      events.find.mockResolvedValue([GATHERING]);

      const row = (await service.listCommunityReports('slug', 'u1'))[0]!;

      expect(row.subjectType).toBe('event_photo');
      expect(row.subjectId).toBe('photo-1');
      expect(row.content).toMatchObject({
        kind: 'event_photo',
        id: 'photo-1',
        // The shape `EVENT_PHOTO_SQL` in
        // `reports/subjects/report-subject-lookup-statements.ts` produces,
        // mirrored so there is one description of a photograph.
        excerpt:
          '(photo in the album for: Trans Joy Night) caption: the back room',
        isExcerptTruncated: false,
        isDeleted: false,
        isHidden: false,
        isRemoved: false,
      });
      // The uploader, the only member `event_photos` records.
      expect(row.content?.author?.slug).toBe('ana');
      // A photo lives in an album, so there is no thread to open.
      expect(row.content?.postId).toBeUndefined();
    });

    it('names an uncaptioned photo by its gathering alone', async () => {
      queueOf([OPEN_PHOTO_REPORT]);
      eventPhotos.find.mockResolvedValue([{ ...PHOTO, caption: '   ' }]);
      events.find.mockResolvedValue([GATHERING]);

      const row = (await service.listCommunityReports('slug', 'u1'))[0]!;

      expect(row.content?.excerpt).toBe(
        '(photo in the album for: Trans Joy Night) no caption',
      );
    });

    it('surfaces a photo a moderator has already taken down', async () => {
      queueOf([OPEN_PHOTO_REPORT]);
      eventPhotos.find.mockResolvedValue([PHOTO]);
      events.find.mockResolvedValue([GATHERING]);
      contentModeration.statesForAnyType.mockResolvedValue(
        new Map([['photo-1', { hidden: false, removed: true }]]),
      );

      const row = (await service.listCommunityReports('slug', 'u1'))[0]!;

      expect(row.content?.isRemoved).toBe(true);
      // ONE takedown lookup for the whole page, spanning all three codes.
      expect(contentModeration.statesForAnyType).toHaveBeenCalledTimes(1);
      expect(contentModeration.statesForAnyType).toHaveBeenCalledWith(
        ['post', 'reply', 'event_photo'],
        ['photo-1'],
      );
    });

    it('keeps a photo report whose photo has since been deleted', async () => {
      queueOf([OPEN_PHOTO_REPORT]);
      eventPhotos.find.mockResolvedValue([]);

      const row = (await service.listCommunityReports('slug', 'u1'))[0]!;

      expect(row.id).toBe('rep-4');
      expect(row.content).toBeNull();
      // No photo rows, so nothing to look a gathering up for.
      expect(events.find).not.toHaveBeenCalled();
    });

    // The scoping predicate is what keeps a community out of
    // another room's business: a gathering with no community satisfies neither
    // `events.community_id = :communityId` nor the INNER join behind it, so the
    // report never reaches this page at all. Asserted on the SQL because the
    // predicate is the whole guarantee.
    it("scopes photo reports to the community's OWN gatherings", async () => {
      const qb = reportsQbStub();
      qb.getMany!.mockResolvedValue([]);
      reports.createQueryBuilder.mockReturnValue(qb);

      await service.listCommunityReports('slug', 'u1');

      const [sql, params] = qb.andWhere!.mock.calls[0] as [
        string,
        Record<string, unknown>,
      ];
      expect(sql).toContain('"event_photos" "__scoped_photo"');
      expect(sql).toContain(
        '"__scoped_photo_event"."community_id" = :communityId',
      );
      expect(params.eventPhotoType).toBe(ReportSubjectType.EventPhoto);
      expect(params.communityId).toBe('c1');
    });

    it('never queries photos for a page that holds none', async () => {
      queueOf([OPEN_POST_REPORT, OPEN_REPLY_REPORT]);
      posts.find.mockResolvedValue([{ ...POST }]);
      replies.find.mockResolvedValue([REPLY]);

      await service.listCommunityReports('slug', 'u1');

      expect(eventPhotos.find).not.toHaveBeenCalled();
      expect(events.find).not.toHaveBeenCalled();
    });

    it('resolves a mixed page in one query per table', async () => {
      queueOf([
        OPEN_POST_REPORT,
        OPEN_REPLY_REPORT,
        OPEN_PHOTO_REPORT,
        { ...OPEN_PHOTO_REPORT, id: 'rep-5' },
      ]);
      posts.find.mockResolvedValue([{ ...POST }]);
      replies.find.mockResolvedValue([REPLY]);
      eventPhotos.find.mockResolvedValue([PHOTO]);
      events.find.mockResolvedValue([GATHERING]);

      const rows = await service.listCommunityReports('slug', 'u1');

      expect(rows).toHaveLength(4);
      expect(eventPhotos.find).toHaveBeenCalledTimes(1);
      expect(events.find).toHaveBeenCalledTimes(1);
      expect(profiles.find).toHaveBeenCalledTimes(1);
      expect(contentModeration.statesForAnyType).toHaveBeenCalledTimes(1);
    });
  });
});
