import { mediaReferenceVersion } from '../storage/media-reference-version';
import { PublicCopySurface } from '../public-copies/entities/public-copy.entity';
import { PublicCopiesService } from '../public-copies/public-copies.service';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  resetImageUrlBaseForTesting,
  setImageUrlBase,
} from '../common/image-url';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, In, IsNull } from 'typeorm';
import { AdminQueueNotificationsService } from '../admin-queue-notifications/admin-queue-notifications.service';
import { AdminQueueKey } from '../admin-queue-notifications/admin-queue.registry';
import { ConnectionsService } from '../connections/connections.service';
import { DEFAULT_LIST_LIMIT } from '../common/pagination';
import { inactiveMemberRef, MemberLookup } from '../common/member-ref';
import { ContentModerationService } from '../content-moderation/content-moderation.service';
import { MediaCropService } from '../media-crops/media-crops.service';
import { NotificationType } from '../notifications/entities/notification.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { Profile } from '../users/entities/profile.entity';
import { User, UserStatus } from '../users/entities/user.entity';
import {
  CommunitiesService,
  CreateCommunityInput,
} from './communities.service';
import { CommunityAutoFreezeService } from './community-auto-freeze.service';
import { COMMUNITY_MEMBERS_ONLY_CODE } from './community-gate';
import {
  MARK_SETUP_CHECKLIST_DISMISSED_SQL,
  SETUP_CHECKLIST_UNAVAILABLE_FOR_SPACES_CODE,
} from './community-setup-checklist';
import { COMMUNITY_MEMBER_LEFT } from './community.events';
import { CommunityMembershipService } from './community-membership.service';
import { SubcommunityCascadeService } from './subcommunity-cascade.service';
import {
  PARENT_MEMBERSHIP_REQUIRED_CODE,
  resolveEffectiveRole,
  SUBCOMMUNITY_TIER_TOO_OPEN_CODE,
} from './subcommunity-rules';
import { CommunityBanRatificationService } from './community-ban-ratification.service';
import { COMMUNITY_BAN_UNRATIFIED_FALLBACK_DAYS } from './community-ban-ratification-window';
import { CommunityBanEvasionService } from '../ban-evasion/community-ban-evasion.service';
import { BlockFilterService } from '../social/block-filter.service';
import { COMMUNITY_BADGE_STARTER_INSERT_SQL } from '../community-badges/community-badge-starters';
import { CommunityNameMarksService } from '../community-badges/community-name-marks.service';
import { findLivePendingInvite } from './community-invite-liveness';
import { assertCommunityInteriorReadable } from './community-read-gate';
import { CommunityBan } from './entities/community-ban.entity';
import { CommunityGivingMethod } from './entities/community-giving-method.entity';
import {
  CommunityInvite,
  CommunityInviteStatus,
} from './entities/community-invite.entity';
import {
  COMMUNITY_BAN_AUDIT_ACTION,
  COMMUNITY_REMOVAL_AUDIT_ACTION,
  CommunityGovernanceLogService,
} from './community-governance-log.service';
import {
  CommunityJoinRequest,
  JoinRequestStatus,
} from './entities/community-join-request.entity';
import {
  CommunityMember,
  RosterRole,
} from './entities/community-member.entity';
import { GovernanceLogAction } from './entities/community-governance-log.entity';
import { CommunityPostReply } from './entities/community-post-reply.entity';
import {
  CommunityTagRequest,
  CommunityTagRequestStatus,
} from './entities/community-tag-request.entity';
import { CommunityPost } from './entities/community-post.entity';
import {
  CommunityOwnershipOffer,
  CommunityOwnershipOfferStatus,
} from './entities/community-ownership-offer.entity';
import {
  AccessTier,
  Community,
  CommunityFrozenReason,
  CommunityKind,
  CommunityType,
} from './entities/community.entity';

// Whether an invitation is still spendable (pending, unexpired, from somebody
// still on staff, no block between the two people) is the shared liveness
// helper's call, and whether a community's interior is readable is the shared
// read gate's. This file checks that the service asks them and acts on the
// answer. Defaults, set in `beforeEach`: nobody holds a live invitation, and
// every interior is readable.
jest.mock('./community-invite-liveness');
jest.mock('./community-read-gate');
const findLivePendingInviteMock = findLivePendingInvite as jest.MockedFunction<
  typeof findLivePendingInvite
>;
const assertCommunityInteriorReadableMock =
  assertCommunityInteriorReadable as jest.MockedFunction<
    typeof assertCommunityInteriorReadable
  >;

// A live invitation row as `findLivePendingInvite` hands it back.
const liveInvite = (overrides: Partial<CommunityInvite> = {}) =>
  ({
    id: 'inv-1',
    communityId: 'c1',
    invitedUserId: 'u1',
    status: CommunityInviteStatus.Pending,
    createdAt: new Date('2026-02-02T00:00:00.000Z'),
    expiresAt: new Date('2026-03-04T00:00:00.000Z'),
    ...overrides,
  }) as CommunityInvite;

// The reason `code` a refusal carries, or undefined when the call did not
// throw an HTTP refusal at all.
const refusalCode = async (pending: Promise<unknown>): Promise<unknown> => {
  const error: unknown = await pending.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof HttpException)) return undefined;
  const response = error.getResponse();
  return typeof response === 'object' && 'code' in response
    ? response.code
    : undefined;
};

// A chainable query-builder stub whose terminal methods resolve to empty
// results by default (mirrors `profiles.service.spec.ts`'s `qbStub`).
const qbStub = () => {
  const qb: Record<string, jest.Mock> = {};
  for (const m of [
    'select',
    'addSelect',
    'innerJoin',
    'leftJoin',
    'where',
    'andWhere',
    'groupBy',
    'orderBy',
    'addOrderBy',
    'skip',
    'take',
    'limit',
    'offset',
    // Singular, and distinct from `setParameters`: the tag facet count query
    // binds one parameter per tag as it builds the select
    // (`countByFilterClauses`), same as `profiles.service.spec.ts`'s stub.
    'setParameter',
  ]) {
    qb[m] = jest.fn().mockReturnValue(qb);
  }
  qb.getMany = jest.fn().mockResolvedValue([]);
  qb.getRawMany = jest.fn().mockResolvedValue([]);
  // The tag facet count reads one aggregate row. `undefined` is the honest
  // stub: `countByFilterClauses` treats a missing row as zero for every tag.
  qb.getRawOne = jest.fn().mockResolvedValue(undefined);
  qb.getManyAndCount = jest.fn().mockResolvedValue([[], 0]);
  // `getFeatured`'s single-row read (`GET /communities/featured`).
  qb.getOne = jest.fn().mockResolvedValue(null);
  return qb;
};

// The predicate `ofKind` appends. A listing that applies it once per query
// leaves one call per query builder it ran.
const KIND_FILTER_SQL = 'c.kind = :communityKindFilter';
const kindCalls = (andWhere: jest.Mock): unknown[][] =>
  (andWhere.mock.calls as unknown[][]).filter(
    (call) => call[0] === KIND_FILTER_SQL,
  );

// The `.insert().into().values().orIgnore().execute()` chain used by
// `join`'s public-tier instant-add and `triageJoinRequest`'s approve-upsert
// (mirrors `community-posts.service.spec.ts`'s `insertQbStub`, itself
// mirroring `EventsService.addCohost`'s idiom).
const insertQbStub = () => {
  const qb: Record<string, jest.Mock> = {};
  qb.insert = jest.fn().mockReturnValue(qb);
  qb.into = jest.fn().mockReturnValue(qb);
  qb.values = jest.fn().mockReturnValue(qb);
  qb.orIgnore = jest.fn().mockReturnValue(qb);
  qb.execute = jest.fn().mockResolvedValue({ raw: [], generatedMaps: [] });
  return qb;
};

// `community_invites` is driven through BOTH chains: `create`/`invite` insert
// pending rows (`.insert().into().values().orIgnore().execute()`) and
// `acceptInvite` claims one (`.update().set().where().execute()`). One stub
// answers both, so a test never has to know which the path under test picks.
const inviteQbStub = () => {
  const qb: Record<string, jest.Mock> = {};
  for (const method of [
    'insert',
    'into',
    'values',
    'orIgnore',
    'update',
    'set',
    'where',
  ]) {
    qb[method] = jest.fn().mockReturnValue(qb);
  }
  qb.execute = jest
    .fn()
    .mockResolvedValue({ affected: 1, raw: [], generatedMaps: [] });
  return qb;
};

// The `.update().set().where().execute()` chain `triageJoinRequest` uses for
// its atomic conditional claim (flip pending -> approved/declined only while
// still pending). Defaults to `affected: 1` — the claim succeeded — so the
// approve branch proceeds to the roster upsert.
const updateQbStub = () => {
  const qb: Record<string, jest.Mock> = {};
  qb.update = jest.fn().mockReturnValue(qb);
  qb.set = jest.fn().mockReturnValue(qb);
  qb.where = jest.fn().mockReturnValue(qb);
  qb.execute = jest.fn().mockResolvedValue({ affected: 1, raw: [] });
  return qb;
};

describe('CommunitiesService', () => {
  let service: CommunitiesService;
  let communities: {
    findOne: jest.Mock;
    find: jest.Mock;
    update: jest.Mock;
    exists: jest.Mock;
    count: jest.Mock;
    create: jest.Mock;
    save: jest.Mock;
    createQueryBuilder: jest.Mock;
  };
  let members: {
    findOne: jest.Mock;
    find: jest.Mock;
    create: jest.Mock;
    save: jest.Mock;
    delete: jest.Mock;
    createQueryBuilder: jest.Mock;
    count: jest.Mock;
  };
  let posts: { createQueryBuilder: jest.Mock; count: jest.Mock };
  let replies: { createQueryBuilder: jest.Mock };
  let joinRequests: {
    findOne: jest.Mock;
    find: jest.Mock;
    create: jest.Mock;
    save: jest.Mock;
    delete: jest.Mock;
    createQueryBuilder: jest.Mock;
  };
  let profiles: {
    findOne: jest.Mock;
    find: jest.Mock;
    createQueryBuilder: jest.Mock;
  };
  let users: { findOne: jest.Mock; find: jest.Mock };
  // `getBySlug` consults the moderation state before returning a detail; a
  // VISIBLE (`hidden:false, removed:false`) default keeps every non-moderation
  // test on the normal path. `notifications` is fire-and-forget on join/triage
  // flows, so a no-op stub suffices.
  let contentModeration: { stateFor: jest.Mock; statesFor: jest.Mock };
  let notifications: { create: jest.Mock; createForRecipients: jest.Mock };
  let governanceLog: { log: jest.Mock; logModerationAudit: jest.Mock };
  // `suggestedCommunities`'s social-graph signal and `unfreeze`'s
  // automatic-freeze gate (BE-COM-04). Neither is exercised by the flows
  // below beyond needing to resolve, so both default to the permissive
  // answer: no connections, and zero open reports. `resolveInvitees` also
  // asks which founding invitees are the creator's connections
  // (`acceptedConnectionsAmong`); the create tests that invite somebody
  // answer it themselves.
  let connections: {
    allAcceptedConnectionUserIds: jest.Mock;
    acceptedConnectionsAmong: jest.Mock;
  };
  let autoFreeze: { openMemberReportCount: jest.Mock };
  let bans: {
    exists: jest.Mock;
    findOne: jest.Mock;
    createQueryBuilder: jest.Mock;
  };
  let tagRequests: { create: jest.Mock; save: jest.Mock; find: jest.Mock };
  // The door gate for the `private` and `invite` tiers (PRD-140/PRD-141).
  // Default: nobody holds an invitation, which is the ordinary case and the
  // one every pre-existing test below was written against.
  let invites: {
    findOne: jest.Mock;
    find: jest.Mock;
    createQueryBuilder: jest.Mock;
  };
  // `buildDetail` counts the community's giving methods for
  // `givingMethodCount`. Default: none listed.
  let givingMethods: { count: jest.Mock };
  // Fire-and-forget roster-membership domain events
  // (`COMMUNITY_MEMBER_JOINED` / `COMMUNITY_MEMBER_LEFT`).
  let eventEmitter: { emit: jest.Mock };
  let banRatifications: { proposePermanentBar: jest.Mock };
  let adminQueueNotifications: { announce: jest.Mock };
  // ENG-428. Default: the joiner correlates with nobody this community
  // banned, the ordinary case and the one every pre-existing join test assumes.
  let communityBanEvasion: { isMatchingCommunityBan: jest.Mock };
  // Decision 8. `roster` hands its query to `excludeBlocked` for a viewer
  // below staff. Default: the builder passes through untouched, so a roster
  // test that stages no blocks reads every row it staged.
  // `offerOwnership` also asks `isBlockedEitherWay`. Default: no block.
  let blockFilter: { excludeBlocked: jest.Mock; isBlockedEitherWay: jest.Mock };
  // Flair and the recent-gift mark for roster rows. Default: no marks.
  let nameMarks: { marksFor: jest.Mock; marksForPost: jest.Mock };
  // Members-only images: `update` drops the teaser's outdated public copies
  // after commit. Default: nothing to drop.
  let publicCopies: { discard: jest.Mock; discardStale: jest.Mock };
  // Effective roles. The stand-in resolves through `members.findOne` (own
  // row, then the parent row for a space) and `members.find` for the batched
  // form, so every pre-existing test that stages roster rows on those two
  // mocks keeps reading the role it always read.
  let membership: { effectiveRole: jest.Mock; effectiveRolesFor: jest.Mock };
  let subcommunityCascade: {
    removeParentMemberFromSpaces: jest.Mock;
    freezeSpaces: jest.Mock;
    unfreezeSpaces: jest.Mock;
    archiveSpaces: jest.Mock;
    unarchiveSpaces: jest.Mock;
    raiseSpaceTiers: jest.Mock;
  };
  // PRD-514. The ownership offer table, reached through the data source and
  // the transaction manager alike. Default: no offer on file, and every
  // conditional update lands.
  let ownershipOffers: {
    findOne: jest.Mock;
    find: jest.Mock;
    update: jest.Mock;
    create: jest.Mock;
    save: jest.Mock;
  };
  // The transaction manager `createWithUniqueRef` runs inside; `query` is the
  // raw `SELECT nextval('communities_ref_seq')` ref allocation.
  let manager: { query: jest.Mock; getRepository: jest.Mock };

  beforeEach(async () => {
    communities = {
      findOne: jest.fn(),
      // `removeMember`'s cascade looks up spaces the leaving member owned.
      // Default: none.
      find: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      exists: jest.fn().mockResolvedValue(false),
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn((v: object) => v),
      save: jest.fn((c: unknown) => Promise.resolve(c)),
      createQueryBuilder: jest.fn(() => qbStub()),
    };
    members = {
      findOne: jest.fn().mockResolvedValue(null),
      find: jest.fn().mockResolvedValue([]),
      create: jest.fn((v: object) => v),
      // Synthesizes generated columns (`id`, `joinedAt`) so a mapper reading
      // them off a `save()` result never sees `undefined` (the A4 lesson:
      // a bare-passthrough mock caused an `undefined.toISOString()` throw).
      save: jest.fn((v: unknown) =>
        Promise.resolve({
          id: 'member-id',
          joinedAt: new Date('2026-01-01T00:00:00.000Z'),
          ...(v as object),
        }),
      ),
      delete: jest.fn().mockResolvedValue({ affected: 1 }),
      createQueryBuilder: jest.fn(() => qbStub()),
      // The setup checklist staff count for staff viewers. Default: a
      // founder alone on the roster.
      count: jest.fn().mockResolvedValue(1),
    };
    posts = {
      createQueryBuilder: jest.fn(() => qbStub()),
      // The setup checklist post count for staff viewers. Default: no posts
      // yet.
      count: jest.fn().mockResolvedValue(0),
    };
    replies = { createQueryBuilder: jest.fn(() => qbStub()) };
    joinRequests = {
      findOne: jest.fn().mockResolvedValue(null),
      find: jest.fn().mockResolvedValue([]),
      create: jest.fn((v: object) => v),
      save: jest.fn((v: unknown) =>
        Promise.resolve({
          id: 'jr-id',
          status: JoinRequestStatus.Pending,
          createdAt: new Date('2026-01-01T00:00:00.000Z'),
          ...(v as object),
        }),
      ),
      // `withdrawMyJoinRequest` deletes the caller's own pending row and reads
      // `affected` back. Default: one row went, the ordinary withdrawal.
      delete: jest.fn().mockResolvedValue({ affected: 1 }),
      createQueryBuilder: jest.fn(() => updateQbStub()),
    };
    profiles = {
      findOne: jest.fn().mockResolvedValue(null),
      find: jest.fn().mockResolvedValue([]),
      createQueryBuilder: jest.fn(() => qbStub()),
    };
    // `resolveInvitees` batches a house-account (`isSystem`) exclusion
    // lookup over every resolved invitee; an empty result means "none of
    // them is a system account".
    users = {
      findOne: jest.fn().mockResolvedValue(null),
      find: jest.fn().mockResolvedValue([]),
    };
    contentModeration = {
      stateFor: jest.fn().mockResolvedValue({ hidden: false, removed: false }),
      // `buildDetail`'s viewer-aware `subcommunityCount`: no takedowns.
      statesFor: jest.fn().mockResolvedValue(new Map()),
    };
    notifications = {
      create: jest.fn().mockResolvedValue(undefined),
      createForRecipients: jest.fn().mockResolvedValue(undefined),
    };
    governanceLog = {
      log: jest.fn().mockResolvedValue(undefined),
      // `removeMember` now also writes a `mod_audit_logs` row, which is what
      // makes a community ban appealable at all.
      logModerationAudit: jest.fn().mockResolvedValue(undefined),
    };
    connections = {
      allAcceptedConnectionUserIds: jest.fn().mockResolvedValue([]),
      acceptedConnectionsAmong: jest.fn().mockResolvedValue(new Set<string>()),
    };
    autoFreeze = {
      openMemberReportCount: jest.fn().mockResolvedValue(0),
    };
    // `join` asks whether the applicant is barred (`exists`), and
    // `removeMember` writes the bar through an insert chain then READS IT BACK
    // (`barReturn` trusts the row on file, never the values it just sent, so
    // the conflict path describes the ban actually in force). Default: nobody
    // is banned, and the read-back finds nothing.
    bans = {
      exists: jest.fn().mockResolvedValue(false),
      findOne: jest.fn().mockResolvedValue(null),
      createQueryBuilder: jest.fn(() => insertQbStub()),
    };
    tagRequests = {
      create: jest.fn((v: object) => v),
      save: jest.fn((v: unknown) => Promise.resolve(v)),
      find: jest.fn().mockResolvedValue([]),
    };
    invites = {
      findOne: jest.fn().mockResolvedValue(null),
      find: jest.fn().mockResolvedValue([]),
      createQueryBuilder: jest.fn(() => inviteQbStub()),
    };
    givingMethods = { count: jest.fn().mockResolvedValue(0) };
    eventEmitter = { emit: jest.fn() };
    // PRD-25. A permanent bar opens a hold for a second owner, co-owner or
    // moderator. The DEFAULT here is "this community has somebody else who
    // could sign", because that is the ordinary case; the solo-owner fallback
    // is the null return, exercised explicitly below.
    banRatifications = {
      proposePermanentBar: jest.fn().mockResolvedValue({
        id: 'hold-1',
        expiresAt: new Date('2026-01-04T00:00:00.000Z'),
      }),
    };
    blockFilter = {
      excludeBlocked: jest.fn(
        (queryBuilder: Record<string, jest.Mock>) => queryBuilder,
      ),
      isBlockedEitherWay: jest.fn().mockResolvedValue(false),
    };
    nameMarks = {
      marksFor: jest.fn().mockResolvedValue(new Map()),
      marksForPost: jest.fn().mockResolvedValue(new Map()),
    };
    publicCopies = {
      discard: jest.fn().mockResolvedValue(0),
      discardStale: jest.fn().mockResolvedValue(0),
    };
    adminQueueNotifications = {
      announce: jest.fn().mockResolvedValue(undefined),
    };
    communityBanEvasion = {
      isMatchingCommunityBan: jest.fn().mockResolvedValue(false),
    };
    findLivePendingInviteMock.mockReset();
    findLivePendingInviteMock.mockResolvedValue(null);
    assertCommunityInteriorReadableMock.mockReset();
    assertCommunityInteriorReadableMock.mockResolvedValue(undefined);
    membership = {
      effectiveRole: jest.fn(
        async (
          community: { id: string; parentId?: string | null },
          userId: string,
        ) => {
          const ownRow = (await members.findOne({
            where: { communityId: community.id, userId },
          })) as { role?: RosterRole } | null;
          const ownRole = ownRow?.role ?? null;
          if (!community.parentId) return ownRole;
          const parentRow = (await members.findOne({
            where: { communityId: community.parentId, userId },
          })) as { role?: RosterRole } | null;
          return resolveEffectiveRole({
            isSpace: true,
            ownRole,
            parentRole: parentRow?.role ?? null,
          });
        },
      ),
      effectiveRolesFor: jest.fn(
        async (communityList: { id: string }[], userId: string) => {
          const rows = (await members.find({
            where: {
              communityId: In(communityList.map((community) => community.id)),
              userId,
            },
          })) as { communityId: string; role: RosterRole }[];
          return new Map(rows.map((row) => [row.communityId, row.role]));
        },
      ),
    };
    subcommunityCascade = {
      removeParentMemberFromSpaces: jest
        .fn()
        .mockResolvedValue({ removedSpaceIds: [], reassignedSpaceIds: [] }),
      freezeSpaces: jest.fn().mockResolvedValue([]),
      unfreezeSpaces: jest.fn().mockResolvedValue([]),
      archiveSpaces: jest.fn().mockResolvedValue([]),
      unarchiveSpaces: jest.fn().mockResolvedValue([]),
      raiseSpaceTiers: jest.fn().mockResolvedValue([]),
    };

    // `manager.getRepository(Entity)` routes to the same mocks the outer
    // `@InjectRepository` tokens use, so `communities.save`/`members.save`
    // assertions work whether the code path runs inside the transaction or
    // not — the transaction is otherwise opaque to the caller.
    // `communities_ref_seq` (BE-COM-23) — `createWithUniqueRef` allocates the
    // `QP-C-####` ref with a raw `SELECT nextval(...)` through the transaction
    // manager instead of `COUNT(*) + 1`. Returns a string, like the pg driver
    // does for a bigint.
    ownershipOffers = {
      findOne: jest.fn().mockResolvedValue(null),
      find: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      create: jest.fn((v: object) => v),
      save: jest.fn((v: object) => Promise.resolve({ id: 'offer-new', ...v })),
    };
    let nextCommunityRefNumber = 0;
    manager = {
      query: jest.fn(() => {
        nextCommunityRefNumber += 1;
        return Promise.resolve([{ refNumber: String(nextCommunityRefNumber) }]);
      }),
      getRepository: jest.fn((entity: unknown) => {
        if (entity === Community) return communities;
        if (entity === CommunityMember) return members;
        if (entity === CommunityJoinRequest) return joinRequests;
        if (entity === CommunityInvite) return invites;
        if (entity === Profile) return profiles;
        if (entity === CommunityOwnershipOffer) return ownershipOffers;
        throw new Error(
          `unexpected entity in getRepository: ${String(entity)}`,
        );
      }),
    };
    const dataSource = {
      transaction: jest.fn(
        async (cb: (m: typeof manager) => Promise<unknown>) => cb(manager),
      ),
      getRepository: jest.fn((entity: unknown): unknown =>
        manager.getRepository(entity),
      ),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CommunitiesService,
        { provide: getRepositoryToken(Community), useValue: communities },
        { provide: getRepositoryToken(CommunityMember), useValue: members },
        { provide: getRepositoryToken(CommunityPost), useValue: posts },
        { provide: getRepositoryToken(CommunityPostReply), useValue: replies },
        {
          provide: getRepositoryToken(CommunityJoinRequest),
          useValue: joinRequests,
        },
        {
          provide: getRepositoryToken(CommunityTagRequest),
          useValue: tagRequests,
        },
        { provide: getRepositoryToken(CommunityBan), useValue: bans },
        { provide: getRepositoryToken(CommunityInvite), useValue: invites },
        {
          provide: getRepositoryToken(CommunityGivingMethod),
          useValue: givingMethods,
        },
        { provide: getRepositoryToken(Profile), useValue: profiles },
        { provide: getRepositoryToken(User), useValue: users },
        { provide: DataSource, useValue: dataSource },
        {
          provide: ContentModerationService,
          useValue: contentModeration,
        },
        { provide: NotificationsService, useValue: notifications },
        {
          provide: MediaCropService,
          useValue: { getMany: jest.fn().mockResolvedValue(new Map()) },
        },
        {
          provide: CommunityGovernanceLogService,
          useValue: governanceLog,
        },
        { provide: ConnectionsService, useValue: connections },
        { provide: CommunityAutoFreezeService, useValue: autoFreeze },
        { provide: EventEmitter2, useValue: eventEmitter },
        {
          provide: CommunityBanRatificationService,
          useValue: banRatifications,
        },
        {
          provide: AdminQueueNotificationsService,
          useValue: adminQueueNotifications,
        },
        { provide: CommunityMembershipService, useValue: membership },
        {
          provide: SubcommunityCascadeService,
          useValue: subcommunityCascade,
        },
        {
          provide: CommunityBanEvasionService,
          useValue: communityBanEvasion,
        },
        { provide: BlockFilterService, useValue: blockFilter },
        { provide: CommunityNameMarksService, useValue: nameMarks },
        { provide: PublicCopiesService, useValue: publicCopies },
      ],
    }).compile();
    service = module.get(CommunitiesService);
    // `toCommunityDetail` resolves `coverImageUrl` through `toImageUrl`, which
    // throws `Service temporarily unavailable` when the base was never wired.
    // Only fixtures carrying a storage-key cover hit it (the M1 foreign-cover
    // cases), which is why it bites those and not the rest.
    setImageUrlBase('https://api.test');
  });

  afterEach(() => {
    resetImageUrlBaseForTesting();
  });

  interface SavedRosterRow {
    id: string;
    role: RosterRole;
  }

  // Records each roster row as it is saved, role and all, so an assertion
  // can read the order of a demotion and a promotion.
  const captureSavedRosterRows = (): SavedRosterRow[] => {
    const savedRows: SavedRosterRow[] = [];
    members.save.mockImplementation((row: SavedRosterRow) => {
      savedRows.push({ id: row.id, role: row.role });
      return Promise.resolve(row);
    });
    return savedRows;
  };

  describe('create', () => {
    it('creates a community: owner roster row, ref assigned, slug from handle', async () => {
      communities.save.mockImplementation((c: Partial<Community>) => ({
        ...c,
        id: 'c1',
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      }));
      members.save.mockImplementation((m: Partial<CommunityMember>) => m);
      const dto = {
        name: 'Queer Devs',
        handle: 'queer-devs',
        type: 'professional',
        accessTier: 'public',
        rosterVisible: true,
        features: [],
        rules: [],
        purpose: 'x',
        whoFor: 'y',
        tagline: 'z',
      };
      const res = await service.create('u1', dto as CreateCommunityInput);
      expect(res.slug).toBe('queer-devs');
      expect(res.ref).toBe('QP-C-0001');
      expect(members.save).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'u1', role: RosterRole.Owner }),
      );
      // BE-COM-23: the ref comes from `communities_ref_seq`, never
      // `COUNT(*) + 1` — a hard-deleted community used to make every later
      // create collide on `UQ_communities_ref`.
      expect(manager.query).toHaveBeenCalledWith(
        expect.stringContaining("nextval('communities_ref_seq')"),
      );
      // `buildDetail` looks up this fresh top-level community's live spaces
      // for its viewer-aware `subcommunityCount`.
      expect(communities.find).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            parentId: 'c1',
            archivedAt: expect.anything() as unknown,
          },
        }),
      );
    });

    describe('kind', () => {
      const validInput = {
        name: 'Page Turners',
        handle: 'page-turners',
        type: CommunityType.Social,
        accessTier: AccessTier.Public,
        rosterVisible: true,
        features: [],
        rules: [],
        purpose: 'x',
        whoFor: 'y',
        tagline: 'z',
      } as CreateCommunityInput;

      beforeEach(() => {
        communities.save.mockImplementation(
          (communityInput: Partial<Community>) => ({
            ...communityInput,
            id: 'c1',
            createdAt: new Date('2026-01-01T00:00:00.000Z'),
          }),
        );
        members.save.mockImplementation(
          (memberInput: Partial<CommunityMember>) => memberInput,
        );
      });

      it('creates a book club with its kind and spaces switched off', async () => {
        await service.create('u1', {
          ...validInput,
          kind: CommunityKind.BookClub,
          nowReading: 'Stone Butch Blues',
        });

        expect(communities.create).toHaveBeenCalledWith(
          expect.objectContaining({
            kind: 'book_club',
            allowsSubcommunities: false,
            nowReading: 'Stone Butch Blues',
          }),
        );
      });

      it('creates a community by default', async () => {
        await service.create('u1', validInput);

        expect(communities.create).toHaveBeenCalledWith(
          expect.objectContaining({
            kind: 'community',
            allowsSubcommunities: false,
          }),
        );
      });

      it.each([undefined, null, '', '   ', '<b></b>'])(
        'refuses a book club with nowReading %p before writing anything',
        async (nowReading) => {
          const thrown = await service
            .create('u1', {
              ...validInput,
              kind: CommunityKind.BookClub,
              nowReading,
            })
            .catch((error: unknown) => error);

          expect(thrown).toBeInstanceOf(BadRequestException);
          expect((thrown as BadRequestException).getResponse()).toEqual({
            message: 'Add the book your club is reading',
            code: 'book_club_now_reading_required',
          });
          // The create transaction allocates the ref through `manager.query`
          // before saving, so neither running means nothing was written.
          expect(manager.query).not.toHaveBeenCalled();
          expect(communities.save).not.toHaveBeenCalled();
          expect(members.save).not.toHaveBeenCalled();
        },
      );
    });

    it('seeds the four starter badges inside the create transaction', async () => {
      communities.save.mockImplementation((c: Partial<Community>) => ({
        ...c,
        id: 'c1',
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      }));
      members.save.mockImplementation((m: Partial<CommunityMember>) => m);
      const dto = {
        name: 'Queer Devs',
        handle: 'queer-devs',
        type: 'professional',
        accessTier: 'public',
        rosterVisible: true,
        features: [],
        rules: [],
        purpose: 'x',
        whoFor: 'y',
        tagline: 'z',
      };

      await service.create('u1', dto as CreateCommunityInput);

      expect(manager.query).toHaveBeenCalledWith(
        COMMUNITY_BADGE_STARTER_INSERT_SQL,
        expect.arrayContaining(['c1']),
      );
    });

    it('carries an open setup checklist on the detail create returns', async () => {
      communities.save.mockImplementation(
        (communityInput: Partial<Community>) => ({
          ...communityInput,
          id: 'c1',
          createdAt: new Date('2026-01-01T00:00:00.000Z'),
        }),
      );
      members.save.mockImplementation(
        (memberInput: Partial<CommunityMember>) => memberInput,
      );
      const dto = {
        name: 'Queer Devs',
        handle: 'queer-devs',
        type: 'professional',
        accessTier: 'public',
        rosterVisible: true,
        features: [],
        rules: [],
        purpose: 'x',
        whoFor: 'y',
        tagline: 'z',
      };

      const created = await service.create('u1', dto as CreateCommunityInput);

      expect(created.setupChecklist).toEqual({
        isDismissed: false,
        staffCount: 1,
        postCount: 0,
      });
    });

    // BE-COM-06: `stewards` used to be seeded straight into the roster as
    // `mod` inside the create transaction — no notification, no accept step,
    // no way to decline. Any member could make up to 50 other members
    // moderators of a community they never agreed to. A steward is now only
    // INVITED (a `CommunityInviteReceived` carrying `proposedRole: 'mod'`),
    // and the owner promotes them with `setMemberRole` once they join.
    it('invites stewards with proposedRole=mod instead of seeding roster rows', async () => {
      communities.save.mockImplementation((c: Partial<Community>) => ({
        ...c,
        id: 'c1',
        slug: 'queer-devs',
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      }));
      members.save.mockImplementation((m: Partial<CommunityMember>) => m);
      const qb = qbStub();
      qb.getMany!.mockResolvedValue([{ slug: 'jo', userId: 'steward-1' }]);
      profiles.createQueryBuilder.mockReturnValue(qb);
      // A steward is one of the creator's connections; anyone else is
      // dropped before any invitation is written.
      connections.acceptedConnectionsAmong.mockResolvedValue(
        new Set(['steward-1']),
      );

      const dto = {
        name: 'Queer Devs',
        handle: 'queer-devs',
        type: 'professional',
        accessTier: 'public',
        rosterVisible: true,
        features: [],
        rules: [],
        purpose: 'x',
        whoFor: 'y',
        tagline: 'z',
        stewards: ['jo'],
      };
      await service.create('u1', dto as CreateCommunityInput);

      // The creator's own `owner` row is the only membership written.
      expect(members.save).toHaveBeenCalledTimes(1);
      expect(members.save).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'u1', role: RosterRole.Owner }),
      );
      expect(members.save).not.toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'steward-1' }),
      );
      expect(notifications.createForRecipients).toHaveBeenCalledWith(
        ['steward-1'],
        NotificationType.CommunityInviteReceived,
        expect.objectContaining({
          actorId: 'u1',
          communitySlug: 'queer-devs',
          proposedRole: RosterRole.Mod,
        }),
        'u1',
      );
    });

    it('does not enroll invites onto the roster (no membership without consent)', async () => {
      communities.save.mockImplementation((c: Partial<Community>) => ({
        ...c,
        id: 'c1',
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      }));
      members.save.mockImplementation((m: Partial<CommunityMember>) => m);
      // Even when the invited slug resolves to a real, active profile, no
      // CommunityMember row should ever be created for it.
      const qb = qbStub();
      qb.getMany!.mockResolvedValue([{ slug: 'invitee', userId: 'invitee-1' }]);
      profiles.createQueryBuilder.mockReturnValue(qb);
      connections.acceptedConnectionsAmong.mockResolvedValue(
        new Set(['invitee-1']),
      );

      const dto = {
        name: 'Queer Devs',
        handle: 'queer-devs',
        type: 'professional',
        accessTier: 'public',
        rosterVisible: true,
        features: [],
        rules: [],
        purpose: 'x',
        whoFor: 'y',
        tagline: 'z',
        invites: ['invitee'],
      };
      await service.create('u1', dto as CreateCommunityInput);

      // Only the owner roster row is ever saved — no extra `members.save`
      // call (and thus no roster row) for the invited slug.
      expect(members.save).toHaveBeenCalledTimes(1);
      expect(members.save).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'u1', role: RosterRole.Owner }),
      );
      expect(members.save).not.toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'invitee-1' }),
      );
      // A plain invite carries no `proposedRole` — that field is what
      // distinguishes a steward ask from an ordinary one.
      expect(notifications.createForRecipients).toHaveBeenCalledWith(
        ['invitee-1'],
        NotificationType.CommunityInviteReceived,
        expect.not.objectContaining({
          proposedRole: expect.anything() as unknown,
        }),
        'u1',
      );
    });

    it('invites both stewards and invites, and writes no roster row for either', async () => {
      communities.save.mockImplementation((c: Partial<Community>) => ({
        ...c,
        id: 'c1',
        slug: 'queer-devs',
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      }));
      members.save.mockImplementation((m: Partial<CommunityMember>) => m);
      const qb = qbStub();
      qb.getMany!.mockResolvedValue([
        { slug: 'jo', userId: 'steward-1' },
        { slug: 'invitee', userId: 'invitee-1' },
      ]);
      profiles.createQueryBuilder.mockReturnValue(qb);
      connections.acceptedConnectionsAmong.mockResolvedValue(
        new Set(['steward-1', 'invitee-1']),
      );

      const dto = {
        name: 'Queer Devs',
        handle: 'queer-devs',
        type: 'professional',
        accessTier: 'public',
        rosterVisible: true,
        features: [],
        rules: [],
        purpose: 'x',
        whoFor: 'y',
        tagline: 'z',
        stewards: ['jo'],
        invites: ['invitee'],
      };
      await service.create('u1', dto as CreateCommunityInput);

      // One roster write only: the creator's `owner` row.
      expect(members.save).toHaveBeenCalledTimes(1);
      expect(members.save).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'u1', role: RosterRole.Owner }),
      );

      // Two fan-outs, not one — the steward's carries `proposedRole: 'mod'`
      // so the client can say "asked you to help moderate".
      expect(notifications.createForRecipients).toHaveBeenCalledWith(
        ['invitee-1'],
        NotificationType.CommunityInviteReceived,
        expect.not.objectContaining({
          proposedRole: expect.anything() as unknown,
        }),
        'u1',
      );
      expect(notifications.createForRecipients).toHaveBeenCalledWith(
        ['steward-1'],
        NotificationType.CommunityInviteReceived,
        expect.objectContaining({ proposedRole: RosterRole.Mod }),
        'u1',
      );
    });

    it('drops founding invitees and stewards who are not connected to the creator', async () => {
      communities.save.mockImplementation((c: Partial<Community>) => ({
        ...c,
        id: 'c1',
        slug: 'queer-devs',
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      }));
      members.save.mockImplementation((m: Partial<CommunityMember>) => m);
      const qb = qbStub();
      qb.getMany!.mockResolvedValue([
        { slug: 'jo', userId: 'steward-1' },
        { slug: 'stranger-steward', userId: 'stranger-steward-1' },
        { slug: 'invitee', userId: 'invitee-1' },
        { slug: 'stranger', userId: 'stranger-1' },
      ]);
      profiles.createQueryBuilder.mockReturnValue(qb);
      // Only `jo` and `invitee` are the creator's connections.
      connections.acceptedConnectionsAmong.mockResolvedValue(
        new Set(['steward-1', 'invitee-1']),
      );

      const dto = {
        name: 'Queer Devs',
        handle: 'queer-devs',
        type: 'professional',
        accessTier: 'public',
        rosterVisible: true,
        features: [],
        rules: [],
        purpose: 'x',
        whoFor: 'y',
        tagline: 'z',
        stewards: ['jo', 'stranger-steward'],
        invites: ['invitee', 'stranger'],
      };
      await service.create('u1', dto as CreateCommunityInput);

      // One batched lookup over every resolved person, asked from the
      // creator's side.
      expect(connections.acceptedConnectionsAmong).toHaveBeenCalledTimes(1);
      expect(connections.acceptedConnectionsAmong).toHaveBeenCalledWith('u1', [
        'steward-1',
        'stranger-steward-1',
        'invitee-1',
        'stranger-1',
      ]);
      // The strangers are dropped silently, like an unknown slug: no bell,
      // and the create still succeeds.
      expect(notifications.createForRecipients).toHaveBeenCalledWith(
        ['invitee-1'],
        NotificationType.CommunityInviteReceived,
        expect.anything(),
        'u1',
      );
      expect(notifications.createForRecipients).toHaveBeenCalledWith(
        ['steward-1'],
        NotificationType.CommunityInviteReceived,
        expect.objectContaining({ proposedRole: RosterRole.Mod }),
        'u1',
      );
      const notifiedUserIds = (
        notifications.createForRecipients.mock.calls as Array<[string[]]>
      ).flatMap(([recipientUserIds]) => recipientUserIds);
      expect(notifiedUserIds).not.toContain('stranger-steward-1');
      expect(notifiedUserIds).not.toContain('stranger-1');
    });

    it('retries ref/slug allocation on a unique-violation race and eventually succeeds', async () => {
      communities.save
        .mockRejectedValueOnce({ code: '23505' })
        .mockImplementationOnce((c: Partial<Community>) =>
          Promise.resolve({
            ...c,
            id: 'c1',
            createdAt: new Date('2026-01-01T00:00:00.000Z'),
          }),
        );
      members.save.mockImplementation((m: Partial<CommunityMember>) => m);

      const dto = {
        name: 'Queer Devs',
        handle: 'queer-devs',
        type: 'professional',
        accessTier: 'public',
        rosterVisible: true,
        features: [],
        rules: [],
        purpose: 'x',
        whoFor: 'y',
        tagline: 'z',
      };
      const res = await service.create('u1', dto as CreateCommunityInput);

      expect(res.ref).toMatch(/^QP-C-\d{4}$/);
      expect(communities.save).toHaveBeenCalledTimes(2);
    });

    it('gives up after exhausting retries on a persistent unique violation', async () => {
      communities.save.mockRejectedValue({ code: '23505' });

      const dto = {
        name: 'Queer Devs',
        handle: 'queer-devs',
        type: 'professional',
        accessTier: 'public',
        rosterVisible: true,
        features: [],
        rules: [],
        purpose: 'x',
        whoFor: 'y',
        tagline: 'z',
      };
      await expect(
        service.create('u1', dto as CreateCommunityInput),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(communities.save).toHaveBeenCalledTimes(5);
    });
  });

  describe('getBySlug', () => {
    it('404s a private community for a non-member', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'p',
        accessTier: AccessTier.Private,
      });
      members.findOne.mockResolvedValue(null);
      await expect(service.getBySlug('p', 'u2')).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('shows a private community to one of its roster members', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'p',
        accessTier: AccessTier.Private,
        ownerId: 'owner-1',
        name: 'Priv',
        type: CommunityType.Social,
        tagline: 't',
        ref: 'QP-C-0001',
        purpose: 'purpose',
        whoFor: 'who',
        rosterVisible: true,
        features: [],
        rules: [],
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      });
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      const detail = await service.getBySlug('p', 'u2');
      expect(detail.myRole).toBe(RosterRole.Member);
    });

    it('getBySlug reports how many giving methods the community lists', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'p',
        accessTier: AccessTier.Public,
        ownerId: 'owner-1',
        name: 'Pub',
        type: CommunityType.Social,
        tagline: 't',
        ref: 'QP-C-0001',
        purpose: 'purpose',
        whoFor: 'who',
        rosterVisible: true,
        features: [],
        rules: [],
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      });
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      givingMethods.count.mockResolvedValue(2);

      const detail = await service.getBySlug('p', 'u2');

      expect(detail.givingMethodCount).toBe(2);
      expect(givingMethods.count).toHaveBeenCalledWith({
        where: { communityId: 'c1' },
      });
    });

    // PRD-507. The owner card resolves through `MemberLookup`, so a paused
    // owner shows as the anonymous stand-in with no name, slug or photo.
    it('shows a paused owner on the owner card as the anonymous stand-in', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'p',
        accessTier: AccessTier.Public,
        ownerId: 'owner-1',
        name: 'Pub',
        type: CommunityType.Social,
        tagline: 't',
        ref: 'QP-C-0001',
        purpose: 'purpose',
        whoFor: 'who',
        rosterVisible: true,
        features: [],
        rules: [],
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      });
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      profiles.find.mockResolvedValue([
        {
          userId: 'owner-1',
          slug: 'paused-owner',
          firstName: 'Paused',
          lastName: 'Owner',
          pronouns: null,
          avatarUrl: null,
          photoVisible: true,
          user: { id: 'owner-1', status: UserStatus.Deactivated },
        },
      ]);

      const detail = await service.getBySlug('p', 'u2');

      expect(profiles.find).toHaveBeenCalledWith(
        MemberLookup.findOptionsFor(['owner-1']),
      );
      expect(detail.owner).toEqual(inactiveMemberRef());
      expect(JSON.stringify(detail.owner)).not.toContain('paused-owner');
    });

    // PRD-507 and PRD-508. The member count on the card follows the roster
    // rule: active accounts only, and nobody inside a 24-hour self-hide.
    it('counts only active, unhidden members in the community stats', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'p',
        accessTier: AccessTier.Public,
        ownerId: 'owner-1',
        name: 'Pub',
        type: CommunityType.Social,
        tagline: 't',
        ref: 'QP-C-0001',
        purpose: 'purpose',
        whoFor: 'who',
        rosterVisible: true,
        features: [],
        rules: [],
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      });
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      interface CountClause {
        sql: unknown;
        parameters: unknown;
      }
      const countClauses: CountClause[] = [];
      const statsQb = qbStub();
      statsQb.andWhere = jest.fn((sql: unknown, parameters: unknown) => {
        countClauses.push({ sql, parameters });
        return statsQb;
      });
      members.createQueryBuilder.mockReturnValue(statsQb);

      await service.getBySlug('p', 'u2');

      const activeClause = countClauses.find(
        (clause) =>
          typeof clause.sql === 'string' &&
          clause.sql.includes('"count_user"."status" = :countActiveStatus'),
      );
      expect(activeClause?.parameters).toEqual({
        countActiveStatus: UserStatus.Active,
      });
      const sql = typeof activeClause?.sql === 'string' ? activeClause.sql : '';
      expect(sql).toContain('"count_profile"."hidden_until" <= now()');
    });

    // The public-community fixture of the giving methods test above, reused
    // by the setup checklist specs below.
    const setupChecklistCommunity = (
      overrides: Record<string, unknown> = {},
    ) => ({
      id: 'c1',
      slug: 'p',
      accessTier: AccessTier.Public,
      ownerId: 'owner-1',
      name: 'Pub',
      type: CommunityType.Social,
      tagline: 't',
      ref: 'QP-C-0001',
      purpose: 'purpose',
      whoFor: 'who',
      rosterVisible: true,
      features: [],
      rules: [],
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      ...overrides,
    });

    it('gives the owner of a top-level community the checklist with staff and post counts', async () => {
      communities.findOne.mockResolvedValue(setupChecklistCommunity());
      members.findOne.mockResolvedValue({ role: RosterRole.Owner });
      members.count.mockResolvedValue(2);
      posts.count.mockResolvedValue(5);

      const detail = await service.getBySlug('p', 'owner-1');

      expect(detail.setupChecklist).toEqual({
        isDismissed: false,
        staffCount: 2,
        postCount: 5,
      });
      expect(members.count).toHaveBeenCalledTimes(1);
      expect(members.count).toHaveBeenCalledWith({
        where: {
          communityId: 'c1',
          role: In([RosterRole.Owner, RosterRole.CoOwner, RosterRole.Mod]),
        },
      });
      expect(posts.count).toHaveBeenCalledTimes(1);
      expect(posts.count).toHaveBeenCalledWith({
        where: { communityId: 'c1', deletedAt: IsNull() },
      });
    });

    it.each([RosterRole.CoOwner, RosterRole.Mod])(
      'gives a %s the checklist',
      async (role) => {
        communities.findOne.mockResolvedValue(setupChecklistCommunity());
        members.findOne.mockResolvedValue({ role });

        const detail = await service.getBySlug('p', 'staff-1');

        expect(detail.setupChecklist).toEqual({
          isDismissed: false,
          staffCount: 1,
          postCount: 0,
        });
      },
    );

    it('reads a stamped dismissal as dismissed', async () => {
      communities.findOne.mockResolvedValue(
        setupChecklistCommunity({
          setupChecklistDismissedAt: new Date('2026-11-20T10:00:00.000Z'),
        }),
      );
      members.findOne.mockResolvedValue({ role: RosterRole.Owner });

      const detail = await service.getBySlug('p', 'owner-1');

      expect(detail.setupChecklist?.isDismissed).toBe(true);
    });

    it('leaves the key off for a plain member and runs no checklist count', async () => {
      communities.findOne.mockResolvedValue(setupChecklistCommunity());
      members.findOne.mockResolvedValue({ role: RosterRole.Member });

      const detail = await service.getBySlug('p', 'u2');

      expect(Object.keys(detail)).not.toContain('setupChecklist');
      expect(members.count).not.toHaveBeenCalled();
      expect(posts.count).not.toHaveBeenCalled();
    });

    it('leaves the key off for a visitor with no role', async () => {
      communities.findOne.mockResolvedValue(setupChecklistCommunity());
      members.findOne.mockResolvedValue(null);

      const detail = await service.getBySlug('p', 'visitor-1');

      expect(Object.keys(detail)).not.toContain('setupChecklist');
      expect(members.count).not.toHaveBeenCalled();
      expect(posts.count).not.toHaveBeenCalled();
    });

    // The tier gate. A community that is not `public` is closed to anyone off
    // its roster: not just its posts (which were already member-only) but its
    // rules, its owner, its activity and the hub shell around them.
    it('403s a request-tier community for a non-member, with the members-only code', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'p',
        accessTier: AccessTier.Request,
      });
      members.findOne.mockResolvedValue(null);
      findLivePendingInviteMock.mockResolvedValue(null);

      // `HttpException`'s status and body are read through their getters, not
      // off instance properties, so the error is captured and inspected rather
      // than matched with `toMatchObject`.
      const error: unknown = await service
        .getBySlug('p', 'u2')
        .catch((thrown: unknown) => thrown);

      expect(error).toBeInstanceOf(ForbiddenException);
      expect((error as ForbiddenException).getStatus()).toBe(403);
      expect((error as ForbiddenException).getResponse()).toMatchObject({
        code: 'COMMUNITY_MEMBERS_ONLY',
      });
    });

    it('403s an invite-tier community for a non-member', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'p',
        accessTier: AccessTier.Invite,
      });
      members.findOne.mockResolvedValue(null);
      findLivePendingInviteMock.mockResolvedValue(null);

      await expect(service.getBySlug('p', 'u2')).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });

    // PRD-140's invitation still opens the door, and the door is now the gate
    // card rather than everything inside it. 403 and not 404 is the point: the
    // invitee must be told the community is there, or their notification
    // deep-links into nothing. What they no longer get is its rules, its owner
    // and its activity before they have accepted anything.
    it('403s a private community for a non-member holding a pending invitation, rather than 404ing or serving the detail', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'p',
        accessTier: AccessTier.Private,
      });
      members.findOne.mockResolvedValue(null);
      findLivePendingInviteMock.mockResolvedValue(
        liveInvite({ invitedUserId: 'u2' }),
      );

      await expect(service.getBySlug('p', 'u2')).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(findLivePendingInviteMock).toHaveBeenCalledWith(
        invites,
        'c1',
        'u2',
      );
    });

    // ENG-429. An invitation from somebody who has since left the mod team is
    // dead, so the liveness helper answers null and the private community is
    // as invisible to its holder as it is to any stranger.
    it('getBySlug 404s a private community whose invitation came from a demoted inviter', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'p',
        accessTier: AccessTier.Private,
      });
      members.findOne.mockResolvedValue(null);
      findLivePendingInviteMock.mockResolvedValue(null);

      await expect(service.getBySlug('p', 'u2')).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(findLivePendingInviteMock).toHaveBeenCalledWith(
        invites,
        'c1',
        'u2',
      );
    });

    it('still serves a public community in full to a non-member', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'p',
        accessTier: AccessTier.Public,
        ownerId: 'owner-1',
        name: 'Open',
        type: CommunityType.Social,
        tagline: 't',
        ref: 'QP-C-0001',
        purpose: 'purpose',
        whoFor: 'who',
        rosterVisible: true,
        features: [],
        rules: [],
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      });
      members.findOne.mockResolvedValue(null);
      findLivePendingInviteMock.mockResolvedValue(null);

      const detail = await service.getBySlug('p', 'u2');

      expect(detail.myRole).toBeNull();
      expect(detail.purpose).toBe('purpose');
    });

    // PRD-143. The owner-facing archive copy promises the community "stays
    // visible as read-only", and the archive notification every member gets
    // deep-links straight here. Gating this on staff took every post and
    // resource a member wrote there away from them.
    it('shows an archived community to a plain member, flagged archived', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'p',
        accessTier: AccessTier.Public,
        archivedAt: new Date('2026-03-01T00:00:00.000Z'),
        ownerId: 'owner-1',
        name: 'Closed',
        type: CommunityType.Social,
        tagline: 't',
        ref: 'QP-C-0001',
        purpose: 'purpose',
        whoFor: 'who',
        rosterVisible: true,
        features: [],
        rules: [],
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      });
      members.findOne.mockResolvedValue({ role: RosterRole.Member });

      const detail = await service.getBySlug('p', 'u2');

      expect(detail.archived).toBe(true);
      expect(detail.myRole).toBe(RosterRole.Member);
    });

    it('404s an archived community for a non-member', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'p',
        accessTier: AccessTier.Public,
        archivedAt: new Date('2026-03-01T00:00:00.000Z'),
      });
      members.findOne.mockResolvedValue(null);

      await expect(service.getBySlug('p', 'u2')).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('404s an unknown slug', async () => {
      communities.findOne.mockResolvedValue(null);
      await expect(service.getBySlug('nope', 'u1')).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    // A top-level community (`parentId: null`) has no parent to summarise and
    // never inherits rules, but it does carry its own space count.
    it('a top-level community has no parent/inheritedRules and counts only the spaces its viewer can see', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'p',
        parentId: null,
        accessTier: AccessTier.Public,
        ownerId: 'owner-1',
        name: 'Open',
        type: CommunityType.Social,
        tagline: 't',
        ref: 'QP-C-0001',
        purpose: 'purpose',
        whoFor: 'who',
        rosterVisible: true,
        features: [],
        rules: [],
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        allowsSubcommunities: true,
      });
      members.findOne.mockResolvedValue(null);
      findLivePendingInviteMock.mockResolvedValue(null);
      // Two open spaces, one private space the viewer holds no role in, and
      // one open space under a moderator takedown.
      communities.find.mockImplementation(
        (options: { where?: { parentId?: string } }) =>
          Promise.resolve(
            options.where?.parentId === 'c1'
              ? [
                  {
                    id: 's1',
                    slug: 's1',
                    parentId: 'c1',
                    accessTier: AccessTier.Public,
                  },
                  {
                    id: 's2',
                    slug: 's2',
                    parentId: 'c1',
                    accessTier: AccessTier.Request,
                  },
                  {
                    id: 's3',
                    slug: 's3',
                    parentId: 'c1',
                    accessTier: AccessTier.Private,
                  },
                  {
                    id: 's4',
                    slug: 's4',
                    parentId: 'c1',
                    accessTier: AccessTier.Public,
                  },
                ]
              : [],
          ),
      );
      contentModeration.statesFor.mockResolvedValue(
        new Map([['s4', { hidden: true, removed: false }]]),
      );

      const detail = await service.getBySlug('p', 'u2');

      expect(detail.parent).toBeNull();
      expect(detail.inheritedRules).toBeNull();
      expect(detail.allowsSubcommunities).toBe(true);
      expect(detail.subcommunityCount).toBe(2);
      expect(detail.isRosterMember).toBe(false);
      expect(communities.find).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            parentId: 'c1',
            archivedAt: expect.anything() as unknown,
          },
        }),
      );
    });

    it('marks the viewer as a roster member only off their own row', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'p',
        parentId: null,
        accessTier: AccessTier.Public,
        ownerId: 'owner-1',
        name: 'Open',
        type: CommunityType.Social,
        tagline: 't',
        ref: 'QP-C-0001',
        purpose: 'purpose',
        whoFor: 'who',
        rosterVisible: true,
        features: [],
        rules: [],
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        allowsSubcommunities: false,
      });
      members.findOne.mockResolvedValue({
        communityId: 'c1',
        userId: 'u2',
        role: RosterRole.Member,
      });
      findLivePendingInviteMock.mockResolvedValue(null);

      const detail = await service.getBySlug('p', 'u2');

      expect(detail.isRosterMember).toBe(true);
    });
  });

  // The existence-oracle fix: `GET /communities/:slug/related` used to run
  // `loadOr404` with no visibility check at all, so it answered 200 for a
  // complete stranger to a `private` slug (and 404 for an unknown one),
  // confirming existence through the status code alone even though the
  // response body itself carried nothing sensitive.
  describe('relatedCommunities', () => {
    it('404s a private community for a non-member, instead of confirming it exists', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'p',
        accessTier: AccessTier.Private,
        tags: ['queer-book-club'],
      });
      members.findOne.mockResolvedValue(null);

      await expect(
        service.relatedCommunities('p', 'stranger'),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('still returns related communities to one of the private community`s own roster members', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'p',
        accessTier: AccessTier.Private,
        tags: ['queer-book-club'],
      });
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      const qb = qbStub();
      qb.getMany!.mockResolvedValue([
        {
          id: 'c2',
          slug: 'b',
          name: 'B',
          type: CommunityType.Social,
          tagline: 't',
          accessTier: AccessTier.Public,
          ref: 'QP-C-0002',
        },
      ]);
      communities.createQueryBuilder.mockReturnValue(qb);

      const result = await service.relatedCommunities('p', 'member-1');

      expect(result).toHaveLength(1);
      expect(result[0]!.slug).toBe('b');
    });

    // A `request`-tier community is already listed in discover and carries
    // its tier on its card, so its existence is not secret. A non-member
    // must keep getting the ordinary result, not a new 404.
    it('leaves a request-tier community unaffected: a non-member still gets a result', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'r',
        accessTier: AccessTier.Request,
        tags: ['queer-book-club'],
      });
      members.findOne.mockResolvedValue(null);
      const qb = qbStub();
      qb.getMany!.mockResolvedValue([
        {
          id: 'c3',
          slug: 'c',
          name: 'C',
          type: CommunityType.Social,
          tagline: 't',
          accessTier: AccessTier.Public,
          ref: 'QP-C-0003',
        },
      ]);
      communities.createQueryBuilder.mockReturnValue(qb);

      const result = await service.relatedCommunities('r', 'stranger');

      expect(result).toHaveLength(1);
      expect(result[0]!.slug).toBe('c');
    });

    // R3-09. The source community is gated like `roster` gates its own read:
    // the shared interior gate, asked with the viewer's effective role,
    // 404s a taken-down slug for anyone but staff and an archived slug for
    // anyone off the roster, before any candidate is read.
    it('404s a taken-down slug for a non-staff viewer, through the interior gate', async () => {
      const community = {
        id: 'c1',
        slug: 'x',
        accessTier: AccessTier.Public,
        archivedAt: null,
        parentId: null,
        tags: ['queer-book-club'],
      };
      communities.findOne.mockResolvedValue(community);
      members.findOne.mockResolvedValue(null);
      assertCommunityInteriorReadableMock.mockRejectedValue(
        new NotFoundException('Community not found'),
      );

      await expect(
        service.relatedCommunities('x', 'stranger'),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(assertCommunityInteriorReadableMock).toHaveBeenCalledWith({
        community,
        viewerRole: null,
        communities,
        contentModeration,
      });
      expect(communities.createQueryBuilder).not.toHaveBeenCalled();
    });

    it('404s an archived slug for a viewer off its roster, through the interior gate', async () => {
      const community = {
        id: 'c1',
        slug: 'x',
        accessTier: AccessTier.Public,
        archivedAt: new Date('2026-03-01T00:00:00.000Z'),
        parentId: null,
        tags: ['queer-book-club'],
      };
      communities.findOne.mockResolvedValue(community);
      members.findOne.mockResolvedValue(null);
      assertCommunityInteriorReadableMock.mockRejectedValue(
        new NotFoundException('Community not found'),
      );

      await expect(
        service.relatedCommunities('x', 'stranger'),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(assertCommunityInteriorReadableMock).toHaveBeenCalledWith(
        expect.objectContaining({ community, viewerRole: null }),
      );
      expect(communities.createQueryBuilder).not.toHaveBeenCalled();
    });

    it('still returns the list to staff, asking the interior gate with their role', async () => {
      const community = {
        id: 'c1',
        slug: 'x',
        accessTier: AccessTier.Public,
        archivedAt: null,
        parentId: null,
        tags: ['queer-book-club'],
      };
      communities.findOne.mockResolvedValue(community);
      members.findOne.mockResolvedValue({ role: RosterRole.Mod });
      const qb = qbStub();
      qb.getMany!.mockResolvedValue([
        {
          id: 'c2',
          slug: 'b',
          name: 'B',
          type: CommunityType.Social,
          tagline: 't',
          accessTier: AccessTier.Public,
          ref: 'QP-C-0002',
        },
      ]);
      communities.createQueryBuilder.mockReturnValue(qb);

      const result = await service.relatedCommunities('x', 'mod-1');

      expect(assertCommunityInteriorReadableMock).toHaveBeenCalledWith(
        expect.objectContaining({ community, viewerRole: RosterRole.Mod }),
      );
      expect(result).toHaveLength(1);
    });

    it('excludes spaces (parent_id IS NULL) from the candidate pool', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'p',
        accessTier: AccessTier.Public,
        tags: ['queer-book-club'],
      });
      members.findOne.mockResolvedValue(null);
      const qb = qbStub();
      communities.createQueryBuilder.mockReturnValue(qb);

      await service.relatedCommunities('p', 'stranger');

      expect(qb.andWhere).toHaveBeenCalledWith('c.parent_id IS NULL');
    });

    it('relates a book club to other book clubs only', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'page-turners',
        kind: CommunityKind.BookClub,
        accessTier: AccessTier.Public,
        tags: ['virtual-online'],
      });
      members.findOne.mockResolvedValue(null);
      const communitiesQueryBuilder = qbStub();
      communities.createQueryBuilder.mockReturnValue(communitiesQueryBuilder);

      await service.relatedCommunities('page-turners', 'stranger');

      expect(kindCalls(communitiesQueryBuilder.andWhere as jest.Mock)).toEqual([
        [KIND_FILTER_SQL, { communityKindFilter: 'book_club' }],
      ]);
    });

    it('relates a community to communities only', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'trans-joy',
        kind: CommunityKind.Community,
        accessTier: AccessTier.Public,
        tags: ['trans-nonbinary'],
      });
      members.findOne.mockResolvedValue(null);
      const communitiesQueryBuilder = qbStub();
      communities.createQueryBuilder.mockReturnValue(communitiesQueryBuilder);

      await service.relatedCommunities('trans-joy', 'stranger');

      expect(kindCalls(communitiesQueryBuilder.andWhere as jest.Mock)).toEqual([
        [KIND_FILTER_SQL, { communityKindFilter: 'community' }],
      ]);
    });
  });

  describe('getFeatured', () => {
    it('excludes spaces (parent_id IS NULL) from the hero candidate', async () => {
      const qb = qbStub();
      communities.createQueryBuilder.mockReturnValue(qb);

      await service.getFeatured('u1');

      expect(qb.andWhere).toHaveBeenCalledWith('c.parent_id IS NULL');
    });

    it('never features a book club on the hub hero', async () => {
      const communitiesQueryBuilder = qbStub();
      communities.createQueryBuilder.mockReturnValue(communitiesQueryBuilder);

      await service.getFeatured('u1');

      expect(communitiesQueryBuilder.andWhere).toHaveBeenCalledWith(
        KIND_FILTER_SQL,
        {
          communityKindFilter: 'community',
        },
      );
    });

    it('returns null when no community is currently featured', async () => {
      const qb = qbStub();
      communities.createQueryBuilder.mockReturnValue(qb);

      await expect(service.getFeatured('u1')).resolves.toBeNull();
    });
  });

  describe('searchByText', () => {
    it('excludes spaces (parent_id IS NULL) from the match set', async () => {
      const qb = qbStub();
      communities.createQueryBuilder.mockReturnValue(qb);

      await service.searchByText('u1', 'book club', 10);

      expect(qb.andWhere).toHaveBeenCalledWith('c.parent_id IS NULL');
    });

    it('searches both kinds so a book club is findable by name', async () => {
      const communitiesQueryBuilder = qbStub();
      communities.createQueryBuilder.mockReturnValue(communitiesQueryBuilder);

      await service.searchByText('u1', 'book club', 10);

      expect(
        kindCalls(communitiesQueryBuilder.andWhere as jest.Mock),
      ).toHaveLength(0);
    });
  });

  describe('suggestedCommunities', () => {
    it('excludes spaces (parent_id IS NULL) from the suggestion pool', async () => {
      connections.allAcceptedConnectionUserIds.mockResolvedValue(['friend-1']);
      const qb = qbStub();
      communities.createQueryBuilder.mockReturnValue(qb);

      await service.suggestedCommunities('u1');

      expect(qb.andWhere).toHaveBeenCalledWith('c.parent_id IS NULL');
    });

    it('suggests communities only', async () => {
      connections.allAcceptedConnectionUserIds.mockResolvedValue(['friend-1']);
      const communitiesQueryBuilder = qbStub();
      communities.createQueryBuilder.mockReturnValue(communitiesQueryBuilder);

      await service.suggestedCommunities('u1');

      expect(kindCalls(communitiesQueryBuilder.andWhere as jest.Mock)).toEqual([
        [KIND_FILTER_SQL, { communityKindFilter: 'community' }],
      ]);
    });

    it('returns nothing when the viewer has no accepted connections', async () => {
      connections.allAcceptedConnectionUserIds.mockResolvedValue([]);

      await expect(service.suggestedCommunities('u1')).resolves.toEqual([]);
      expect(communities.createQueryBuilder).not.toHaveBeenCalled();
    });
  });

  describe('list', () => {
    it("filter='mine' inner-joins on the viewer's own membership and returns only those rows", async () => {
      const qb = qbStub();
      const row = {
        id: 'c1',
        slug: 'a',
        name: 'A',
        type: CommunityType.Social,
        tagline: 't',
        accessTier: AccessTier.Public,
        ref: 'QP-C-0001',
      };
      qb.getManyAndCount!.mockResolvedValue([[row], 1]);
      communities.createQueryBuilder.mockReturnValue(qb);
      members.find.mockResolvedValue([
        { communityId: 'c1', userId: 'u1', role: RosterRole.Member },
      ]);

      const result = await service.list('u1', { filter: 'mine' });

      expect(qb.innerJoin).toHaveBeenCalledWith(
        CommunityMember,
        'm',
        'm.community_id = c.id AND m.user_id = :viewerId',
        { viewerId: 'u1' },
      );
      expect(qb.leftJoin).not.toHaveBeenCalled();
      expect(result.items).toHaveLength(1);
      expect(result.items[0]!.slug).toBe('a');
      expect(result.items[0]!.myRole).toBe(RosterRole.Member);
    });

    it("filter='not_joined' left-joins the viewer's membership and keeps only public-facing rows without one", async () => {
      const qb = qbStub();
      communities.createQueryBuilder.mockReturnValue(qb);

      await service.list('u1', { filter: 'not_joined' });

      expect(qb.leftJoin).toHaveBeenCalledWith(
        CommunityMember,
        'm',
        'm.community_id = c.id AND m.user_id = :viewerId',
        { viewerId: 'u1' },
      );
      expect(qb.innerJoin).not.toHaveBeenCalled();
      expect(qb.andWhere).toHaveBeenCalledWith('m.user_id IS NULL');
      expect(qb.andWhere).toHaveBeenCalledWith(
        'c.access_tier != :privateTier',
        {
          privateTier: AccessTier.Private,
        },
      );
      expect(qb.andWhere).not.toHaveBeenCalledWith(
        '(c.access_tier != :privateTier OR m.user_id = :viewerId)',
        expect.anything(),
      );
    });

    it("default filter='discover' left-joins membership and excludes private for non-members", async () => {
      const qb = qbStub();
      communities.createQueryBuilder.mockReturnValue(qb);

      await service.list('u1', {});

      expect(qb.leftJoin).toHaveBeenCalledWith(
        CommunityMember,
        'm',
        'm.community_id = c.id AND m.user_id = :viewerId',
        { viewerId: 'u1' },
      );
      expect(qb.andWhere).toHaveBeenCalledWith(
        '(c.access_tier != :privateTier OR m.user_id = :viewerId)',
        { privateTier: AccessTier.Private, viewerId: 'u1' },
      );
    });

    it('defaults to newest-first (created_at DESC) when sort is omitted', async () => {
      const qb = qbStub();
      communities.createQueryBuilder.mockReturnValue(qb);

      await service.list('u1', {});

      expect(qb.orderBy).toHaveBeenCalledWith('c.createdAt', 'DESC');
      // `created_at` ties are common, so `id` makes the page order total.
      expect(qb.addOrderBy).toHaveBeenCalledTimes(1);
      expect(qb.addOrderBy).toHaveBeenCalledWith('c.id', 'ASC');
    });

    it("sort='newest' orders by created_at DESC (same as the default)", async () => {
      const qb = qbStub();
      communities.createQueryBuilder.mockReturnValue(qb);

      await service.list('u1', { sort: 'newest' });

      expect(qb.orderBy).toHaveBeenCalledWith('c.createdAt', 'DESC');
      // `created_at` ties are common, so `id` makes the page order total.
      expect(qb.addOrderBy).toHaveBeenCalledTimes(1);
      expect(qb.addOrderBy).toHaveBeenCalledWith('c.id', 'ASC');
    });

    it("sort='name' orders alphabetically with a stable id tiebreaker", async () => {
      const qb = qbStub();
      communities.createQueryBuilder.mockReturnValue(qb);

      await service.list('u1', { sort: 'name' });

      expect(qb.orderBy).toHaveBeenCalledWith('c.name', 'ASC');
      expect(qb.addOrderBy).toHaveBeenCalledWith('c.id', 'ASC');
    });

    // A space never surfaces in the top-level grid or its facet counters;
    // it is reached through its parent's own subcommunities listing.
    it('excludes spaces (parent_id IS NULL) from the page and every facet query', async () => {
      const communitiesQueryBuilder = qbStub();
      communities.createQueryBuilder.mockReturnValue(communitiesQueryBuilder);

      await service.list('u1', {});

      expect(communitiesQueryBuilder.andWhere).toHaveBeenCalledWith(
        'c.parent_id IS NULL',
      );
      // Four independent `browseBaseQuery` calls back this endpoint (the
      // page, and each of the three facet aggregates: tags, toggles and
      // type). `qbStub()` types its
      // return as `Record<string, jest.Mock>`, so with
      // `noUncheckedIndexedAccess` on, the property read is typed
      // `jest.Mock | undefined`; asserting the mock type at the access site
      // is what lets `.mock.calls` chain off it.
      const andWhereMock = communitiesQueryBuilder.andWhere as jest.Mock;
      expect(
        andWhereMock.mock.calls.filter(
          (call: unknown[]) => call[0] === 'c.parent_id IS NULL',
        ),
      ).toHaveLength(4);
    });

    // A book club has its own listing, so a request that names no kind
    // lists communities only, on the page and in all three facet counts.
    it('lists communities only by default, on the page and every facet query', async () => {
      const communitiesQueryBuilder = qbStub();
      communities.createQueryBuilder.mockReturnValue(communitiesQueryBuilder);

      await service.list('u1', {});

      expect(kindCalls(communitiesQueryBuilder.andWhere as jest.Mock)).toEqual(
        Array(4).fill([KIND_FILTER_SQL, { communityKindFilter: 'community' }]),
      );
    });

    it('lists book clubs for kind book_club', async () => {
      const communitiesQueryBuilder = qbStub();
      communities.createQueryBuilder.mockReturnValue(communitiesQueryBuilder);

      await service.list('u1', { kind: CommunityKind.BookClub });

      expect(kindCalls(communitiesQueryBuilder.andWhere as jest.Mock)).toEqual(
        Array(4).fill([KIND_FILTER_SQL, { communityKindFilter: 'book_club' }]),
      );
    });

    it('lists both kinds for kind any', async () => {
      const communitiesQueryBuilder = qbStub();
      communities.createQueryBuilder.mockReturnValue(communitiesQueryBuilder);

      await service.list('u1', { kind: 'any' });

      expect(
        kindCalls(communitiesQueryBuilder.andWhere as jest.Mock),
      ).toHaveLength(0);
    });
  });

  describe('update', () => {
    it('rejects a non-owner/non-mod', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        archivedAt: null,
        ownerId: 'owner-1',
      });
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      await expect(
        service.update('x', 'intruder', { name: 'new' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    // Existence-oracle fix: `PATCH /communities/:slug` ran `loadOr404` then
    // `assertOwnerOrMod` with no tier check between them, so a real `private`
    // slug answered 403 (confirming it exists) where an unknown slug
    // answered 404.
    it('404s a private community for a non-member, not 403', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'p',
        archivedAt: null,
        ownerId: 'owner-1',
        accessTier: AccessTier.Private,
      });
      members.findOne.mockResolvedValue(null);

      const error: unknown = await service
        .update('p', 'stranger', { name: 'new' })
        .catch((thrown: unknown) => thrown);

      expect(error).toBeInstanceOf(NotFoundException);
      expect(error).not.toBeInstanceOf(ForbiddenException);
    });

    it('leaves a public-tier community unaffected: a non-member still gets ForbiddenException', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        archivedAt: null,
        ownerId: 'owner-1',
        accessTier: AccessTier.Public,
      });
      members.findOne.mockResolvedValue(null);

      await expect(
        service.update('x', 'stranger', { name: 'new' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('persists a partial update for the owner', async () => {
      const community = {
        id: 'c1',
        slug: 'x',
        archivedAt: null,
        ownerId: 'u1',
        name: 'Old',
        purpose: 'p',
        type: CommunityType.Social,
        whoFor: 'w',
        tagline: 't',
        accessTier: AccessTier.Public,
        rosterVisible: true,
        features: [],
        rules: [],
        ref: 'QP-C-0001',
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      };
      communities.findOne.mockResolvedValue(community);
      members.findOne.mockResolvedValue({ role: RosterRole.Owner });

      const res = await service.update('x', 'u1', { name: 'New name' });
      expect(res.name).toBe('New name');
      expect(communities.save).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'New name' }),
      );
    });

    // Members-only images: the signed-out teaser emits public copies of the
    // cover and avatar. The files route stops serving an outdated copy on its
    // own; these hooks free the objects before the nightly prune.
    describe('teaser public copy hygiene', () => {
      const STORED_COVER = 'https://images.unsplash.com/photo-stored-cover.jpg';
      const STORED_AVATAR =
        'https://images.unsplash.com/photo-stored-avatar.jpg';
      const listedCommunity = (overrides: Record<string, unknown> = {}) => ({
        id: 'c1',
        slug: 'x',
        archivedAt: null,
        ownerId: 'u1',
        name: 'Old',
        purpose: 'p',
        type: CommunityType.Social,
        whoFor: 'w',
        tagline: 't',
        accessTier: AccessTier.Public,
        rosterVisible: true,
        isPubliclyListed: true,
        coverImageUrl: STORED_COVER,
        avatarImageUrl: STORED_AVATAR,
        features: [],
        rules: [],
        ref: 'QP-C-0001',
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        ...overrides,
      });
      const coverTarget = {
        surface: PublicCopySurface.CommunityCover,
        communityId: 'c1',
      };
      const avatarTarget = {
        surface: PublicCopySurface.CommunityAvatar,
        communityId: 'c1',
      };

      it('drops the outdated cover copy when the cover is replaced', async () => {
        const nextCover = 'https://images.unsplash.com/photo-next-cover.jpg';
        communities.findOne.mockResolvedValue(listedCommunity());
        members.findOne.mockResolvedValue({ role: RosterRole.Owner });

        await service.update('x', 'u1', { coverImageUrl: nextCover });

        expect(publicCopies.discardStale).toHaveBeenCalledTimes(1);
        expect(publicCopies.discardStale).toHaveBeenCalledWith(
          coverTarget,
          nextCover,
        );
        expect(publicCopies.discard).not.toHaveBeenCalled();
      });

      it('drops the avatar copy when the avatar is cleared', async () => {
        communities.findOne.mockResolvedValue(listedCommunity());
        members.findOne.mockResolvedValue({ role: RosterRole.Owner });

        await service.update('x', 'u1', { avatarImageUrl: '' });

        expect(publicCopies.discardStale).toHaveBeenCalledWith(
          avatarTarget,
          null,
        );
      });

      it('drops both copies when the owner unlists the community', async () => {
        communities.findOne.mockResolvedValue(listedCommunity());
        members.findOne.mockResolvedValue({ role: RosterRole.Owner });

        await service.update('x', 'u1', { isPubliclyListed: false });

        expect(publicCopies.discard).toHaveBeenCalledWith(coverTarget);
        expect(publicCopies.discard).toHaveBeenCalledWith(avatarTarget);
      });

      it('drops both copies when a tier change forces the unlisting', async () => {
        communities.findOne.mockResolvedValue(listedCommunity());
        members.findOne.mockResolvedValue({ role: RosterRole.Owner });

        await service.update('x', 'u1', { accessTier: AccessTier.Private });

        expect(publicCopies.discard).toHaveBeenCalledWith(coverTarget);
        expect(publicCopies.discard).toHaveBeenCalledWith(avatarTarget);
      });

      it('touches no copy for an edit that leaves the images and listing alone', async () => {
        communities.findOne.mockResolvedValue(listedCommunity());
        members.findOne.mockResolvedValue({ role: RosterRole.Owner });

        await service.update('x', 'u1', { name: 'New name' });

        expect(publicCopies.discard).not.toHaveBeenCalled();
        expect(publicCopies.discardStale).not.toHaveBeenCalled();
      });

      it('still answers the saved edit when dropping a copy fails', async () => {
        communities.findOne.mockResolvedValue(listedCommunity());
        members.findOne.mockResolvedValue({ role: RosterRole.Owner });
        publicCopies.discard.mockRejectedValue(new Error('storage down'));

        const result = await service.update('x', 'u1', {
          isPubliclyListed: false,
        });

        expect(result).toBeDefined();
        expect(communities.save).toHaveBeenCalled();
      });
    });

    describe('nowReading by kind', () => {
      const storedKindRow = (kind: CommunityKind) => ({
        id: 'c1',
        slug: 'x',
        archivedAt: null,
        ownerId: 'u1',
        kind,
        name: 'Old',
        purpose: 'p',
        type: CommunityType.Social,
        whoFor: 'w',
        tagline: 't',
        accessTier: AccessTier.Public,
        rosterVisible: true,
        features: [],
        rules: [],
        nowReading: 'Stone Butch Blues',
        ref: 'QP-C-0001',
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      });

      beforeEach(() => {
        members.findOne.mockResolvedValue({ role: RosterRole.Owner });
      });

      it.each(['  ', '<b></b>', '', null])(
        'refuses blanking nowReading on a book club with %p',
        async (nowReading) => {
          communities.findOne.mockResolvedValue(
            storedKindRow(CommunityKind.BookClub),
          );

          const thrown = await service
            .update('x', 'u1', { nowReading })
            .catch((error: unknown) => error);

          expect(thrown).toBeInstanceOf(BadRequestException);
          expect((thrown as BadRequestException).getResponse()).toEqual({
            message: 'Add the book your club is reading',
            code: 'book_club_now_reading_required',
          });
          expect(communities.save).not.toHaveBeenCalled();
        },
      );

      it('lets a community clear nowReading', async () => {
        communities.findOne.mockResolvedValue(
          storedKindRow(CommunityKind.Community),
        );

        await service.update('x', 'u1', { nowReading: '  ' });

        expect(communities.save).toHaveBeenCalledWith(
          expect.objectContaining({ nowReading: null }),
        );
      });

      it('edits nowReading on a book club', async () => {
        communities.findOne.mockResolvedValue(
          storedKindRow(CommunityKind.BookClub),
        );

        await service.update('x', 'u1', { nowReading: "Giovanni's Room" });

        expect(communities.save).toHaveBeenCalledWith(
          expect.objectContaining({ nowReading: "Giovanni's Room" }),
        );
      });

      it('leaves the book alone when a book club patch does not name it', async () => {
        communities.findOne.mockResolvedValue(
          storedKindRow(CommunityKind.BookClub),
        );

        await service.update('x', 'u1', { tagline: 'New tagline' });

        expect(communities.save).toHaveBeenCalledWith(
          expect.objectContaining({ nowReading: 'Stone Butch Blues' }),
        );
      });
    });

    it('allows a mod (not just the owner) to update', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        archivedAt: null,
        ownerId: 'owner-1',
        name: 'Old',
        purpose: 'p',
        type: CommunityType.Social,
        whoFor: 'w',
        tagline: 't',
        accessTier: AccessTier.Public,
        rosterVisible: true,
        features: [],
        rules: [],
        ref: 'QP-C-0001',
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      });
      members.findOne.mockResolvedValue({ role: RosterRole.Mod });
      await expect(
        service.update('x', 'mod-1', { tagline: 'new tagline' }),
      ).resolves.toMatchObject({ tagline: 'new tagline' });
    });

    // BE-COM-22: `PATCH /communities/:slug` was the only mutating community
    // route with no audit entry, so an access-tier change left nothing behind
    // for a member asking "who made this public?".
    it('writes a settings_changed governance entry carrying the before/after diff', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        ownerId: 'u1',
        name: 'Old',
        purpose: 'p',
        type: CommunityType.Social,
        whoFor: 'w',
        tagline: 't',
        accessTier: AccessTier.Public,
        rosterVisible: true,
        features: [],
        rules: [],
        ref: 'QP-C-0001',
        archivedAt: null,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      });
      members.findOne.mockResolvedValue({ role: RosterRole.Owner });

      await service.update('x', 'u1', { name: 'New name', tagline: 't' });

      expect(governanceLog.log).toHaveBeenCalledWith(
        expect.objectContaining({
          communityId: 'c1',
          actorUserId: 'u1',
          action: GovernanceLogAction.SettingsChanged,
          // Only the field that actually moved — an echoed-back unchanged
          // `tagline` is diffed out rather than logged as a change.
          metadata: { changes: { name: { from: 'Old', to: 'New name' } } },
        }),
      );
    });

    it('logs nothing when the patch changes no field', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        ownerId: 'u1',
        name: 'Old',
        purpose: 'p',
        type: CommunityType.Social,
        whoFor: 'w',
        tagline: 't',
        accessTier: AccessTier.Public,
        rosterVisible: true,
        features: [],
        rules: [],
        ref: 'QP-C-0001',
        archivedAt: null,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      });
      members.findOne.mockResolvedValue({ role: RosterRole.Owner });

      await service.update('x', 'u1', { name: 'Old' });

      expect(governanceLog.log).not.toHaveBeenCalled();
    });

    // `accessTier`/`rosterVisible` are the community's privacy promise —
    // flipping `private` to `public` exposes the roster and every post at
    // once, the same class of act as archiving or transferring it. Owner-only,
    // even though a mod may edit everything else.
    it('forbids a mod from changing accessTier (owner-only)', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        ownerId: 'owner-1',
        name: 'Old',
        purpose: 'p',
        type: CommunityType.Social,
        whoFor: 'w',
        tagline: 't',
        accessTier: AccessTier.Private,
        rosterVisible: true,
        features: [],
        rules: [],
        ref: 'QP-C-0001',
        archivedAt: null,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      });
      members.findOne.mockResolvedValue({ role: RosterRole.Mod });

      await expect(
        service.update('x', 'mod-1', { accessTier: AccessTier.Public }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(communities.save).not.toHaveBeenCalled();
    });

    it('lets a mod re-send an unchanged accessTier (no-op, not a privacy change)', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        ownerId: 'owner-1',
        name: 'Old',
        purpose: 'p',
        type: CommunityType.Social,
        whoFor: 'w',
        tagline: 't',
        accessTier: AccessTier.Public,
        rosterVisible: true,
        features: [],
        rules: [],
        ref: 'QP-C-0001',
        archivedAt: null,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      });
      members.findOne.mockResolvedValue({ role: RosterRole.Mod });

      await expect(
        service.update('x', 'mod-1', {
          accessTier: AccessTier.Public,
          tagline: 'new tagline',
        }),
      ).resolves.toMatchObject({ tagline: 'new tagline' });
    });

    // D1: the act gate's 409 `COMMUNITY_ARCHIVED`, after the role checks.
    // One archived answer for every write, update included.
    it('refuses to edit an archived community with COMMUNITY_ARCHIVED', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        ownerId: 'u1',
        name: 'Old',
        purpose: 'p',
        type: CommunityType.Social,
        whoFor: 'w',
        tagline: 't',
        accessTier: AccessTier.Public,
        rosterVisible: true,
        features: [],
        rules: [],
        ref: 'QP-C-0001',
        archivedAt: new Date('2026-02-01T00:00:00.000Z'),
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      });
      members.findOne.mockResolvedValue({ role: RosterRole.Owner });

      expect(
        await refusalCode(service.update('x', 'u1', { name: 'New name' })),
      ).toBe('COMMUNITY_ARCHIVED');
      expect(communities.save).not.toHaveBeenCalled();
    });

    // M1 (storage-key impersonation): the community cover is a shared-upload
    // surface (any owner/moderator edits the same community), so the interceptor
    // exempts it and the service draws the line — a foreign cover key is allowed
    // only when it is already the stored value (a co-editor's no-op re-save);
    // pointing the field at a NEW foreign upload is refused.
    describe('foreign cover ownership (M1)', () => {
      const OTHER_ID = '22222222-2222-2222-2222-222222222222';
      const FILE_SEGMENT = '33333333-3333-3333-3333-333333333333';
      const FOREIGN_COVER = `community-covers/${OTHER_ID}/${FILE_SEGMENT}.jpg`;
      const baseCommunity = {
        id: 'c1',
        slug: 'x',
        archivedAt: null,
        ownerId: 'owner-1',
        name: 'Old',
        purpose: 'p',
        type: CommunityType.Social,
        whoFor: 'w',
        tagline: 't',
        accessTier: AccessTier.Public,
        rosterVisible: true,
        features: [],
        rules: [],
        ref: 'QP-C-0001',
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      };

      it('lets a moderator re-save the unchanged foreign cover already stored', async () => {
        communities.findOne.mockResolvedValue({
          ...baseCommunity,
          coverImageUrl: FOREIGN_COVER,
        });
        members.findOne.mockResolvedValue({ role: RosterRole.Mod });
        await expect(
          service.update('x', 'mod-1', { coverImageUrl: FOREIGN_COVER }),
        ).resolves.toBeDefined();
      });

      it('rejects introducing a new foreign cover key', async () => {
        communities.findOne.mockResolvedValue({
          ...baseCommunity,
          coverImageUrl: null,
        });
        members.findOne.mockResolvedValue({ role: RosterRole.Mod });
        await expect(
          service.update('x', 'mod-1', { coverImageUrl: FOREIGN_COVER }),
        ).rejects.toBeInstanceOf(ForbiddenException);
      });
    });

    // The dismissal rides the settings PATCH but sits outside the settings
    // diff: it writes through one guarded UPDATE and logs nothing.
    describe('setup checklist dismissal', () => {
      const dismissalCommunity = (overrides: Record<string, unknown> = {}) => ({
        id: 'c1',
        slug: 'x',
        ownerId: 'u1',
        name: 'Old',
        purpose: 'p',
        type: CommunityType.Social,
        whoFor: 'w',
        tagline: 't',
        accessTier: AccessTier.Public,
        rosterVisible: true,
        features: [],
        rules: [],
        rulesVersion: 1,
        ref: 'QP-C-0001',
        archivedAt: null as Date | null,
        setupChecklistDismissedAt: null as Date | null,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        ...overrides,
      });

      it('stamps the dismissal through the guarded update for a mod', async () => {
        communities.findOne.mockResolvedValue(dismissalCommunity());
        members.findOne.mockResolvedValue({ role: RosterRole.Mod });

        const result = await service.update('x', 'mod-1', {
          setupChecklistDismissed: true,
        });

        expect(manager.query).toHaveBeenCalledWith(
          MARK_SETUP_CHECKLIST_DISMISSED_SQL,
          ['c1'],
        );
        expect(result.setupChecklist?.isDismissed).toBe(true);
      });

      it('writes no settings_changed entry and keeps rulesVersion for a dismissal alone', async () => {
        communities.findOne.mockResolvedValue(dismissalCommunity());
        members.findOne.mockResolvedValue({ role: RosterRole.Owner });

        const result = await service.update('x', 'u1', {
          setupChecklistDismissed: true,
        });

        expect(governanceLog.log).not.toHaveBeenCalled();
        expect(result.rulesVersion).toBe(1);
      });

      it('logs only the edited field when a dismissal rides with a name change', async () => {
        communities.findOne.mockResolvedValue(dismissalCommunity());
        members.findOne.mockResolvedValue({ role: RosterRole.Owner });

        await service.update('x', 'u1', {
          name: 'New name',
          setupChecklistDismissed: true,
        });

        expect(governanceLog.log).toHaveBeenCalledTimes(1);
        expect(governanceLog.log).toHaveBeenCalledWith(
          expect.objectContaining({
            action: GovernanceLogAction.SettingsChanged,
            metadata: { changes: { name: { from: 'Old', to: 'New name' } } },
          }),
        );
        expect(manager.query).toHaveBeenCalledWith(
          MARK_SETUP_CHECKLIST_DISMISSED_SQL,
          ['c1'],
        );
      });

      it('answers a repeat dismissal as dismissed and stamps nothing', async () => {
        communities.findOne.mockResolvedValue(
          dismissalCommunity({
            setupChecklistDismissedAt: new Date('2026-11-19T09:00:00.000Z'),
          }),
        );
        members.findOne.mockResolvedValue({ role: RosterRole.Owner });

        const result = await service.update('x', 'u1', {
          setupChecklistDismissed: true,
        });

        expect(manager.query).not.toHaveBeenCalledWith(
          MARK_SETUP_CHECKLIST_DISMISSED_SQL,
          expect.anything(),
        );
        expect(governanceLog.log).not.toHaveBeenCalled();
        expect(result.setupChecklist?.isDismissed).toBe(true);
      });

      it('refuses a plain member with the existing forbidden response', async () => {
        communities.findOne.mockResolvedValue(dismissalCommunity());
        members.findOne.mockResolvedValue({ role: RosterRole.Member });

        await expect(
          service.update('x', 'u2', { setupChecklistDismissed: true }),
        ).rejects.toBeInstanceOf(ForbiddenException);
        expect(manager.query).not.toHaveBeenCalledWith(
          MARK_SETUP_CHECKLIST_DISMISSED_SQL,
          expect.anything(),
        );
      });

      it('refuses a dismissal on an archived community with the archived conflict', async () => {
        communities.findOne.mockResolvedValue(
          dismissalCommunity({
            archivedAt: new Date('2026-11-01T00:00:00.000Z'),
          }),
        );
        members.findOne.mockResolvedValue({ role: RosterRole.Owner });

        await expect(
          service.update('x', 'u1', { setupChecklistDismissed: true }),
        ).rejects.toBeInstanceOf(ConflictException);
        expect(manager.query).not.toHaveBeenCalledWith(
          MARK_SETUP_CHECKLIST_DISMISSED_SQL,
          expect.anything(),
        );
      });
    });
  });

  describe('join', () => {
    it('joins a public-tier community instantly via an idempotent (orIgnore) insert', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        accessTier: AccessTier.Public,
        // `rules` is NOT NULL with a `{}` default on the entity, so a real
        // row always carries an array here. The join/approve paths read it to
        // decide whether house rules must be agreed to at the door.
        rules: [],
        rulesVersion: 1,
      });
      members.findOne.mockResolvedValue(null);
      const insertQb = insertQbStub();
      members.createQueryBuilder.mockReturnValue(insertQb);

      const res = await service.join('x', 'u1', {});

      expect(res).toEqual({
        outcome: 'joined',
        role: RosterRole.Member,
        request: null,
      });
      expect(insertQb.insert).toHaveBeenCalled();
      expect(insertQb.into).toHaveBeenCalledWith(CommunityMember);
      expect(insertQb.values).toHaveBeenCalledWith({
        communityId: 'c1',
        userId: 'u1',
        role: RosterRole.Member,
      });
      expect(insertQb.orIgnore).toHaveBeenCalled();
    });

    it('creates a pending join request for a request-tier community; a second pending request conflicts', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        accessTier: AccessTier.Request,
        rules: [],
        rulesVersion: 1,
      });
      members.findOne.mockResolvedValue(null);
      profiles.find.mockResolvedValue([
        {
          userId: 'u1',
          slug: 'jo',
          firstName: 'Jo',
          lastName: 'D',
          avatarUrl: null,
        },
      ]);

      const res = await service.join('x', 'u1', { note: 'let me in' });

      expect(res.outcome).toBe('requested');
      expect(res.role).toBeNull();
      expect(res.request).toMatchObject({
        status: JoinRequestStatus.Pending,
        note: 'let me in',
      });
      expect(res.request?.member.slug).toBe('jo');

      // The partial-unique index on (community_id, user_id) WHERE
      // status='pending' backstops a double-request race — a hit surfaces
      // here as 23505, which must map to Conflict, not a 500.
      joinRequests.save.mockRejectedValueOnce({ code: '23505' });
      await expect(service.join('x', 'u1', {})).rejects.toBeInstanceOf(
        ConflictException,
      );
    });

    // BE-COM-17: `join` used to check `frozenAt` and nothing else, so a caller
    // could confirm a private community exists purely from the status code
    // (201 here vs 404 on the detail), and staff of a private or archived
    // community received join-request notifications from people who should
    // never have known it was there. Everything `getBySlug` 404s, this route
    // 404s too.
    it('404s a private community for a non-member', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        accessTier: AccessTier.Private,
        archivedAt: null,
      });
      members.findOne.mockResolvedValue(null);

      await expect(service.join('x', 'u1', {})).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(joinRequests.save).not.toHaveBeenCalled();
      expect(notifications.createForRecipients).not.toHaveBeenCalled();
    });

    it('404s an archived community', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        accessTier: AccessTier.Public,
        archivedAt: new Date('2026-02-01T00:00:00.000Z'),
      });
      members.findOne.mockResolvedValue(null);

      await expect(service.join('x', 'u1', {})).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(members.createQueryBuilder).not.toHaveBeenCalled();
    });

    it('404s a community a moderator has taken down', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        accessTier: AccessTier.Public,
        archivedAt: null,
      });
      members.findOne.mockResolvedValue(null);
      contentModeration.stateFor.mockResolvedValue({
        hidden: false,
        removed: true,
      });

      await expect(service.join('x', 'u1', {})).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(members.createQueryBuilder).not.toHaveBeenCalled();
    });

    // PRD-140. A pending invitation admits its holder straight to the roster
    // and is spent doing it: without this a `private` community could never
    // gain a second member, because every other door into it 404s.
    it('join spends a live invitation on the private tier', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        accessTier: AccessTier.Private,
        archivedAt: null,
        rules: [],
        rulesVersion: 1,
      });
      members.findOne.mockResolvedValue(null);
      findLivePendingInviteMock.mockResolvedValue(liveInvite());
      const claimQb = inviteQbStub();
      invites.createQueryBuilder.mockReturnValue(claimQb);
      const insertQb = insertQbStub();
      members.createQueryBuilder.mockReturnValue(insertQb);

      const res = await service.join('x', 'u1', {});

      expect(res).toEqual({
        outcome: 'joined',
        role: RosterRole.Member,
        request: null,
      });
      expect(findLivePendingInviteMock).toHaveBeenCalledWith(
        invites,
        'c1',
        'u1',
      );
      // The flip is a GUARDED update: a revoke, or the expiry passing,
      // between the read and this write must win and leave the row unspent.
      expect(claimQb.where).toHaveBeenCalledWith(
        'id = :id AND status = :pending AND expires_at > now()',
        { id: 'inv-1', pending: CommunityInviteStatus.Pending },
      );
      expect(insertQb.values).toHaveBeenCalledWith({
        communityId: 'c1',
        userId: 'u1',
        role: RosterRole.Member,
      });
      expect(joinRequests.save).not.toHaveBeenCalled();
    });

    // ENG-429. The row still says `pending`, but its 30 days are up, so the
    // liveness helper answers null. The holder is answered exactly as an
    // uninvited stranger is, and nothing is spent.
    it('join treats an expired invitation as absent on the private tier', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        accessTier: AccessTier.Private,
        archivedAt: null,
        rules: [],
        rulesVersion: 1,
      });
      members.findOne.mockResolvedValue(null);
      findLivePendingInviteMock.mockResolvedValue(null);
      const insertQb = insertQbStub();
      members.createQueryBuilder.mockReturnValue(insertQb);

      await expect(service.join('x', 'u1', {})).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(invites.createQueryBuilder).not.toHaveBeenCalled();
      expect(insertQb.execute).not.toHaveBeenCalled();
      expect(joinRequests.save).not.toHaveBeenCalled();
    });

    // The invitation was revoked between the read and the write, so the claim
    // matches nothing. A private community must answer exactly as it answers
    // anybody uninvited rather than quietly honouring a withdrawn invitation.
    it('404s a private-tier caller whose invitation was revoked mid-join', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        accessTier: AccessTier.Private,
        archivedAt: null,
        rules: [],
        rulesVersion: 1,
      });
      members.findOne.mockResolvedValue(null);
      findLivePendingInviteMock.mockResolvedValue(liveInvite());
      const claimQb = inviteQbStub();
      claimQb.execute!.mockResolvedValue({ affected: 0, raw: [] });
      invites.createQueryBuilder.mockReturnValue(claimQb);
      const insertQb = insertQbStub();
      members.createQueryBuilder.mockReturnValue(insertQb);

      await expect(service.join('x', 'u1', {})).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(insertQb.execute).not.toHaveBeenCalled();
      expect(joinRequests.save).not.toHaveBeenCalled();
    });

    // PRD-141. The `invite` tier used to create an ordinary pending request
    // from anyone, so "only people you've invited can get in" gated nothing
    // and behaved exactly like `request`. The tier is publicly listed, so the
    // refusal names its reason instead of 404ing.
    it('refuses an uninvited caller on the invite tier with invite_required, writing no request', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        accessTier: AccessTier.Invite,
        archivedAt: null,
        rules: [],
        rulesVersion: 1,
      });
      members.findOne.mockResolvedValue(null);
      findLivePendingInviteMock.mockResolvedValue(null);

      const res = await service.join('x', 'u1', {});

      expect(res).toEqual({
        outcome: 'invite_required',
        role: null,
        request: null,
      });
      expect(joinRequests.save).not.toHaveBeenCalled();
      expect(notifications.createForRecipients).not.toHaveBeenCalled();
    });

    it('admits an invite-tier invitee at once', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        accessTier: AccessTier.Invite,
        archivedAt: null,
        rules: [],
        rulesVersion: 1,
      });
      members.findOne.mockResolvedValue(null);
      findLivePendingInviteMock.mockResolvedValue(liveInvite({ id: 'inv-2' }));
      members.createQueryBuilder.mockReturnValue(insertQbStub());

      const res = await service.join('x', 'u1', {});

      expect(res.outcome).toBe('joined');
      expect(joinRequests.save).not.toHaveBeenCalled();
    });

    // I-3. The gate offers an invitee Accept on every tier but `public`. On
    // `request` the join used to file a request and leave the invitation
    // live, so the gate kept offering Accept and a second press hit the
    // pending-request 409. The invitation now admits its holder here too.
    it('an invited caller to a request-tier community is admitted and the invitation is spent', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        accessTier: AccessTier.Request,
        archivedAt: null,
        rules: [],
        rulesVersion: 1,
      });
      members.findOne.mockResolvedValue(null);
      findLivePendingInviteMock.mockResolvedValue(liveInvite());
      const claimQb = inviteQbStub();
      invites.createQueryBuilder.mockReturnValue(claimQb);
      const insertQb = insertQbStub();
      members.createQueryBuilder.mockReturnValue(insertQb);

      const res = await service.join('x', 'u1', {});

      expect(res).toEqual({
        outcome: 'joined',
        role: RosterRole.Member,
        request: null,
      });
      expect(findLivePendingInviteMock).toHaveBeenCalledWith(
        invites,
        'c1',
        'u1',
      );
      expect(claimQb.set).toHaveBeenCalledWith(
        expect.objectContaining({ status: CommunityInviteStatus.Accepted }),
      );
      expect(claimQb.where).toHaveBeenCalledWith(
        'id = :id AND status = :pending AND expires_at > now()',
        { id: 'inv-1', pending: CommunityInviteStatus.Pending },
      );
      expect(insertQb.values).toHaveBeenCalledWith({
        communityId: 'c1',
        userId: 'u1',
        role: RosterRole.Member,
      });
      expect(joinRequests.save).not.toHaveBeenCalled();
    });

    it('a request-tier caller without a live invitation still files a request', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        accessTier: AccessTier.Request,
        archivedAt: null,
        rules: [],
        rulesVersion: 1,
      });
      members.findOne.mockResolvedValue(null);
      profiles.find.mockResolvedValue([
        {
          userId: 'u1',
          slug: 'jo',
          firstName: 'Jo',
          lastName: 'D',
          avatarUrl: null,
        },
      ]);
      findLivePendingInviteMock.mockResolvedValue(null);
      const insertQb = insertQbStub();
      members.createQueryBuilder.mockReturnValue(insertQb);

      const res = await service.join('x', 'u1', {});

      expect(findLivePendingInviteMock).toHaveBeenCalledWith(
        invites,
        'c1',
        'u1',
      );
      expect(res.outcome).toBe('requested');
      expect(res.role).toBeNull();
      expect(res.request).toMatchObject({ status: JoinRequestStatus.Pending });
      expect(invites.createQueryBuilder).not.toHaveBeenCalled();
      expect(insertQb.execute).not.toHaveBeenCalled();
      expect(joinRequests.save).toHaveBeenCalled();
    });

    // The invitation was live at the read and gone by the spend (revoked, or
    // expired in between), so the claim matches nothing. The `request` tier
    // answers an uninvited caller with an ordinary join request, so that is
    // exactly what this caller gets. The private-only 404 stays with the
    // private tier.
    it('files an ordinary request for a request-tier caller whose invitation lapsed mid-join', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        accessTier: AccessTier.Request,
        archivedAt: null,
        rules: [],
        rulesVersion: 1,
      });
      members.findOne.mockResolvedValue(null);
      profiles.find.mockResolvedValue([
        {
          userId: 'u1',
          slug: 'jo',
          firstName: 'Jo',
          lastName: 'D',
          avatarUrl: null,
        },
      ]);
      findLivePendingInviteMock.mockResolvedValue(liveInvite());
      const claimQb = inviteQbStub();
      claimQb.execute!.mockResolvedValue({ affected: 0, raw: [] });
      invites.createQueryBuilder.mockReturnValue(claimQb);
      const insertQb = insertQbStub();
      members.createQueryBuilder.mockReturnValue(insertQb);

      const res = await service.join('x', 'u1', {});

      expect(claimQb.execute).toHaveBeenCalled();
      expect(res.outcome).toBe('requested');
      expect(res.role).toBeNull();
      expect(res.request).toMatchObject({ status: JoinRequestStatus.Pending });
      expect(insertQb.execute).not.toHaveBeenCalled();
      expect(joinRequests.save).toHaveBeenCalled();
    });

    // An invitation opens a door. It is not a way past a ban, a takedown, a
    // freeze or the house rules, every one of which still binds an invitee.
    it('still refuses an invitee of a frozen community', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        accessTier: AccessTier.Invite,
        archivedAt: null,
        frozenAt: new Date('2026-02-01T00:00:00.000Z'),
        rules: [],
        rulesVersion: 1,
      });
      members.findOne.mockResolvedValue(null);
      findLivePendingInviteMock.mockResolvedValue(liveInvite({ id: 'inv-2' }));

      await expect(service.join('x', 'u1', {})).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(invites.createQueryBuilder).not.toHaveBeenCalled();
    });

    // DES-407. The refusal is coded and carries the reason, so the join panel
    // can explain the pause in the member's own language.
    it('join refuses a frozen community with COMMUNITY_FROZEN and the manual reason', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        accessTier: AccessTier.Public,
        archivedAt: null,
        frozenAt: new Date('2026-02-01T00:00:00.000Z'),
        frozenReason: CommunityFrozenReason.Manual,
        rules: [],
        rulesVersion: 1,
      });
      members.findOne.mockResolvedValue(null);

      const error: unknown = await service
        .join('x', 'u1', {})
        .catch((thrown: unknown) => thrown);

      expect(error).toBeInstanceOf(ForbiddenException);
      expect((error as ForbiddenException).getResponse()).toMatchObject({
        code: 'COMMUNITY_FROZEN',
        frozenReason: CommunityFrozenReason.Manual,
      });
      expect(members.createQueryBuilder).not.toHaveBeenCalled();
      expect(joinRequests.save).not.toHaveBeenCalled();
    });

    it('join refuses a report-frozen community with the report_pileup reason', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        accessTier: AccessTier.Request,
        archivedAt: null,
        frozenAt: new Date('2026-02-01T00:00:00.000Z'),
        frozenReason: CommunityFrozenReason.ReportPileup,
        rules: [],
        rulesVersion: 1,
      });
      members.findOne.mockResolvedValue(null);

      const error: unknown = await service
        .join('x', 'u1', {})
        .catch((thrown: unknown) => thrown);

      expect(error).toBeInstanceOf(ForbiddenException);
      expect((error as ForbiddenException).getResponse()).toMatchObject({
        code: 'COMMUNITY_FROZEN',
        frozenReason: 'report_pileup',
      });
      expect(joinRequests.save).not.toHaveBeenCalled();
    });

    // PRD-411. The partial-unique pending index is the backstop; its 23505
    // now reaches the client as a coded 409 the join panel can name.
    it('join answers COMMUNITY_JOIN_REQUEST_PENDING when the pending index rejects a second request', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        accessTier: AccessTier.Request,
        archivedAt: null,
        rules: [],
        rulesVersion: 1,
      });
      members.findOne.mockResolvedValue(null);
      joinRequests.save.mockRejectedValueOnce({ code: '23505' });

      const error: unknown = await service
        .join('x', 'u1', {})
        .catch((thrown: unknown) => thrown);

      expect(error).toBeInstanceOf(ConflictException);
      expect((error as ConflictException).getStatus()).toBe(409);
      expect((error as ConflictException).getResponse()).toMatchObject({
        code: 'COMMUNITY_JOIN_REQUEST_PENDING',
      });
    });

    // ENG-428. An open door used to readmit a returning banned member in one
    // tap. A joiner who correlates with one of THIS community's bans lands in
    // the same reviewable queue the second-vouch gate uses, and staff are rung.
    it('join holds a public-tier joiner who matches a ban here for review', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        accessTier: AccessTier.Public,
        archivedAt: null,
        ownerId: 'owner-1',
        rules: [],
        rulesVersion: 1,
      });
      members.findOne.mockResolvedValue(null);
      profiles.find.mockResolvedValue([
        {
          userId: 'u1',
          slug: 'jo',
          firstName: 'Jo',
          lastName: 'D',
          avatarUrl: null,
        },
      ]);
      communityBanEvasion.isMatchingCommunityBan.mockResolvedValue(true);
      const insertQb = insertQbStub();
      members.createQueryBuilder.mockReturnValue(insertQb);

      const res = await service.join('x', 'u1', {});

      expect(communityBanEvasion.isMatchingCommunityBan).toHaveBeenCalledWith(
        'c1',
        'u1',
      );
      expect(res.outcome).toBe('requested');
      expect(res.role).toBeNull();
      expect(res.request).toMatchObject({ status: JoinRequestStatus.Pending });
      expect(insertQb.execute).not.toHaveBeenCalled();
      expect(joinRequests.save).toHaveBeenCalled();
      expect(notifications.createForRecipients).toHaveBeenCalledWith(
        expect.arrayContaining(['owner-1']),
        NotificationType.JoinRequestReceived,
        expect.anything(),
        'u1',
      );
    });

    it('join admits a public-tier joiner with no ban match', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        accessTier: AccessTier.Public,
        archivedAt: null,
        rules: [],
        rulesVersion: 1,
      });
      members.findOne.mockResolvedValue(null);
      communityBanEvasion.isMatchingCommunityBan.mockResolvedValue(false);
      const insertQb = insertQbStub();
      members.createQueryBuilder.mockReturnValue(insertQb);

      const res = await service.join('x', 'u1', {});

      expect(communityBanEvasion.isMatchingCommunityBan).toHaveBeenCalledWith(
        'c1',
        'u1',
      );
      expect(res).toEqual({
        outcome: 'joined',
        role: RosterRole.Member,
        request: null,
      });
      expect(insertQb.execute).toHaveBeenCalled();
      expect(joinRequests.save).not.toHaveBeenCalled();
    });

    it('is idempotent for an already-existing member: resolves joined, never throws', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        accessTier: AccessTier.Request,
        rules: [],
        rulesVersion: 1,
      });
      members.findOne.mockResolvedValue({
        id: 'm1',
        communityId: 'c1',
        userId: 'u1',
        role: RosterRole.Member,
      });

      const res = await service.join('x', 'u1', {});

      expect(res).toEqual({
        outcome: 'joined',
        role: RosterRole.Member,
        request: null,
      });
    });
  });

  describe('roster', () => {
    it('forbids a non-member from viewing the roster when rosterVisible=false', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        accessTier: AccessTier.Public,
        rosterVisible: false,
      });
      members.findOne.mockResolvedValue(null);
      await expect(service.roster('x', 'stranger')).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });

    // The leak this closes. `rosterVisible` was the only gate on a non-member,
    // so a `request`-tier community that left it on handed its whole roster
    // (names, slugs, avatars, roles, join dates) to any signed-in stranger who
    // opened its URL. The tier now decides for every tier but `public`.
    it('forbids a non-member from viewing a request-tier roster even when rosterVisible=true', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        accessTier: AccessTier.Request,
        rosterVisible: true,
      });
      members.findOne.mockResolvedValue(null);

      await expect(service.roster('x', 'stranger')).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });

    it('forbids a non-member from viewing an invite-tier roster even when rosterVisible=true', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        accessTier: AccessTier.Invite,
        rosterVisible: true,
      });
      members.findOne.mockResolvedValue(null);

      await expect(service.roster('x', 'stranger')).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });

    it('404s a private community for a non-member, even though rosterVisible defaults true', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        accessTier: AccessTier.Private,
        rosterVisible: true,
      });
      members.findOne.mockResolvedValue(null);
      await expect(service.roster('x', 'stranger')).rejects.toBeInstanceOf(
        NotFoundException,
      );
      // The private 404 answers first, so the interior gate is never asked.
      expect(assertCommunityInteriorReadableMock).not.toHaveBeenCalled();
    });

    // ENG-426. Posts and replies already closed on a takedown; the roster
    // now follows the same interior rule, asked with the viewer's role.
    it('roster 404s a taken-down community to a non-staff viewer', async () => {
      const community = {
        id: 'c1',
        slug: 'x',
        accessTier: AccessTier.Public,
        rosterVisible: true,
      };
      communities.findOne.mockResolvedValue(community);
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      assertCommunityInteriorReadableMock.mockRejectedValue(
        new NotFoundException('Community not found'),
      );

      await expect(service.roster('x', 'u2')).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(assertCommunityInteriorReadableMock).toHaveBeenCalledWith({
        community,
        viewerRole: RosterRole.Member,
        communities,
        contentModeration,
      });
      expect(members.createQueryBuilder).not.toHaveBeenCalled();
    });

    // Decision 8: rosters honour blocks for everyone below staff. Four people
    // share one public roster: the viewer, someone the viewer blocked,
    // someone who blocked the viewer, and a bystander with no block either
    // way.
    it('carries flair and the gift mark on each roster row from one batched read', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        parentId: null,
        accessTier: AccessTier.Public,
        rosterVisible: true,
      });
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      const rosterRows = ['u1', 'u2'].map((userId) => ({
        communityId: 'c1',
        userId,
        role: RosterRole.Member,
        joinedAt: new Date('2026-01-01T00:00:00.000Z'),
      }));
      profiles.find.mockResolvedValue(
        rosterRows.map((row) => ({
          userId: row.userId,
          slug: row.userId,
          firstName: row.userId,
          lastName: 'L',
          avatarUrl: null,
        })),
      );
      const rosterQb = qbStub();
      rosterQb.getManyAndCount!.mockResolvedValue([rosterRows, 2]);
      members.createQueryBuilder.mockReturnValue(rosterQb);
      nameMarks.marksFor.mockResolvedValue(
        new Map([
          [
            'u2',
            {
              flair: {
                name: 'Regular',
                starterKey: 'regular',
                iconKey: 'calendar',
                tint: 'jade',
              },
              hasRecentGift: true,
            },
          ],
        ]),
      );

      const page = await service.roster('x', 'u1');

      expect(nameMarks.marksFor).toHaveBeenCalledTimes(1);
      expect(nameMarks.marksFor).toHaveBeenCalledWith('c1', ['u1', 'u2']);
      expect(page.items[1]).toEqual(
        expect.objectContaining({
          flair: expect.objectContaining({ name: 'Regular' }) as unknown,
          hasRecentGift: true,
        }),
      );
      expect(page.items[0]).toEqual(
        expect.objectContaining({ flair: null, hasRecentGift: false }),
      );
    });

    // PRD-507 and PRD-508. A paused, suspended or deletion-grace account and
    // a member hiding for 24 hours leave the roster inside the query, for
    // staff as much as for members, so the count never points at them.
    describe('inactive and self-hidden members', () => {
      const stageRoster = (viewerRole: RosterRole) => {
        communities.findOne.mockResolvedValue({
          id: 'c1',
          slug: 'x',
          parentId: null,
          accessTier: AccessTier.Public,
          rosterVisible: true,
        });
        members.findOne.mockResolvedValue({ role: viewerRole });
        const rosterQb = qbStub();
        rosterQb.andWhere = jest.fn((sql: unknown, parameters: unknown) => {
          rosterClauses.push({ sql, parameters });
          return rosterQb;
        });
        members.createQueryBuilder.mockReturnValue(rosterQb);
        return rosterQb;
      };

      interface RosterClause {
        sql: unknown;
        parameters: unknown;
      }
      let rosterClauses: RosterClause[] = [];
      beforeEach(() => {
        rosterClauses = [];
      });

      const activeAndVisibleClause = (): RosterClause | undefined =>
        rosterClauses.find(
          (clause) =>
            typeof clause.sql === 'string' &&
            clause.sql.includes('"roster_user"."status"'),
        );

      it.each([RosterRole.Member, RosterRole.Mod, RosterRole.Owner])(
        'filters the roster query to active, unhidden members for a %s viewer',
        async (viewerRole) => {
          stageRoster(viewerRole);

          await service.roster('x', 'viewer');

          const clause = activeAndVisibleClause();
          expect(clause).toBeDefined();
          const sql = typeof clause?.sql === 'string' ? clause.sql : '';
          const parameters = clause?.parameters;
          expect(sql).toContain('"roster_profile"."hidden_until" IS NULL');
          expect(sql).toContain('"roster_profile"."hidden_until" <= now()');
          // The member themself still sees their own row while hidden.
          expect(sql).toContain('"roster_user"."id" = :rosterViewerId');
          expect(parameters).toEqual({
            rosterActiveStatus: UserStatus.Active,
            rosterViewerId: 'viewer',
          });
        },
      );

      it('drops a member whose account went inactive between the page read and the profile read', async () => {
        const rosterQb = stageRoster(RosterRole.Member);
        const rosterRows = ['still-here', 'just-paused'].map((userId) => ({
          communityId: 'c1',
          userId,
          role: RosterRole.Member,
          joinedAt: new Date('2026-01-01T00:00:00.000Z'),
        }));
        rosterQb.getManyAndCount!.mockResolvedValue([rosterRows, 2]);
        profiles.find.mockResolvedValue([
          {
            userId: 'still-here',
            slug: 'still-here',
            firstName: 'Still',
            lastName: 'Here',
            avatarUrl: null,
            user: { id: 'still-here', status: UserStatus.Active },
          },
          {
            userId: 'just-paused',
            slug: 'just-paused',
            firstName: 'Just',
            lastName: 'Paused',
            avatarUrl: null,
            user: { id: 'just-paused', status: UserStatus.Deactivated },
          },
        ]);

        const page = await service.roster('x', 'viewer');

        expect(page.items.map((entry) => entry.member.slug)).toEqual([
          'still-here',
        ]);
        expect(JSON.stringify(page.items)).not.toContain('just-paused');
      });
    });

    describe('block severance', () => {
      const blockRows = [
        { blockerId: 'viewer', blockedId: 'blocked-by-viewer' },
        { blockerId: 'blocker-of-viewer', blockedId: 'viewer' },
      ];
      const rosterRow = (userId: string, role: RosterRole) => ({
        communityId: 'c1',
        userId,
        role,
        joinedAt: new Date('2026-01-01T00:00:00.000Z'),
      });

      // Answers the roster query the way Postgres answers it: once
      // `excludeBlocked` has been applied for a viewer, every row blocked
      // either way with that viewer leaves the page and the count together.
      const stageBlockedRoster = (viewerRole: RosterRole) => {
        communities.findOne.mockResolvedValue({
          id: 'c1',
          slug: 'x',
          parentId: null,
          accessTier: AccessTier.Public,
          rosterVisible: true,
        });
        members.findOne.mockResolvedValue({ role: viewerRole });
        const rosterRows = [
          rosterRow('viewer', viewerRole),
          rosterRow('blocked-by-viewer', RosterRole.Member),
          rosterRow('blocker-of-viewer', RosterRole.Member),
          rosterRow('bystander', RosterRole.Member),
        ];
        profiles.find.mockResolvedValue(
          rosterRows.map((row) => ({
            userId: row.userId,
            slug: row.userId,
            firstName: row.userId,
            lastName: 'L',
            avatarUrl: null,
          })),
        );
        let filteredForViewerId: string | null = null;
        blockFilter.excludeBlocked.mockImplementation(
          (queryBuilder: Record<string, jest.Mock>, actorId: string) => {
            filteredForViewerId = actorId;
            return queryBuilder;
          },
        );
        const rosterQb = qbStub();
        rosterQb.getManyAndCount!.mockImplementation(() => {
          const visibleRows = rosterRows.filter(
            (row) =>
              filteredForViewerId === null ||
              !blockRows.some(
                (block) =>
                  (block.blockerId === filteredForViewerId &&
                    block.blockedId === row.userId) ||
                  (block.blockedId === filteredForViewerId &&
                    block.blockerId === row.userId),
              ),
          );
          return Promise.resolve([visibleRows, visibleRows.length]);
        });
        members.createQueryBuilder.mockReturnValue(rosterQb);
        return rosterQb;
      };

      const visibleSlugs = (rosterPage: {
        items: { member: { slug: string } }[];
      }) => rosterPage.items.map((entry) => entry.member.slug);

      it('hides someone a plain member blocked from their roster', async () => {
        const rosterQb = stageBlockedRoster(RosterRole.Member);

        const rosterPage = await service.roster('x', 'viewer');

        expect(blockFilter.excludeBlocked).toHaveBeenCalledWith(
          rosterQb,
          'viewer',
          '"m"."user_id"',
        );
        expect(visibleSlugs(rosterPage)).not.toContain('blocked-by-viewer');
        expect(visibleSlugs(rosterPage)).toContain('bystander');
      });

      it('hides someone who blocked a plain member from their roster', async () => {
        stageBlockedRoster(RosterRole.Member);

        const rosterPage = await service.roster('x', 'viewer');

        expect(visibleSlugs(rosterPage)).not.toContain('blocker-of-viewer');
        expect(visibleSlugs(rosterPage)).toContain('bystander');
      });

      it('shows a moderator the full roster, blocks in both directions included', async () => {
        stageBlockedRoster(RosterRole.Mod);

        const rosterPage = await service.roster('x', 'viewer');

        expect(blockFilter.excludeBlocked).not.toHaveBeenCalled();
        expect(visibleSlugs(rosterPage)).toEqual([
          'viewer',
          'blocked-by-viewer',
          'blocker-of-viewer',
          'bystander',
        ]);
        expect(rosterPage.total).toBe(4);
      });

      // Staff standing is the EFFECTIVE role: a plain member of a space who
      // moderates its parent inherits moderator standing in the space, and
      // reads the space's full roster with it.
      it('shows a parent moderator the full roster of a space', async () => {
        stageBlockedRoster(RosterRole.Member);
        communities.findOne.mockResolvedValue({
          id: 'c1',
          slug: 'x',
          parentId: 'parent-1',
          accessTier: AccessTier.Public,
          rosterVisible: true,
        });
        members.findOne.mockImplementation(
          ({ where }: { where: { communityId: string } }) =>
            Promise.resolve({
              role:
                where.communityId === 'parent-1'
                  ? RosterRole.Mod
                  : RosterRole.Member,
            }),
        );

        const rosterPage = await service.roster('x', 'viewer');

        expect(blockFilter.excludeBlocked).not.toHaveBeenCalled();
        expect(visibleSlugs(rosterPage)).toContain('blocked-by-viewer');
        expect(visibleSlugs(rosterPage)).toContain('blocker-of-viewer');
        expect(rosterPage.total).toBe(4);
      });

      // A count that ran ahead of the list would point at the person hidden.
      it('counts only the members a plain member can see', async () => {
        stageBlockedRoster(RosterRole.Member);

        const rosterPage = await service.roster('x', 'viewer');

        expect(visibleSlugs(rosterPage)).toEqual(['viewer', 'bystander']);
        expect(rosterPage.total).toBe(rosterPage.items.length);
      });
    });
  });

  // The existence-oracle fix: `GET /communities/:slug/join-requests` ran
  // `loadOr404` then `assertOwnerOrMod` with no tier check between them, so a
  // real `private` slug answered 403 (confirming it exists) where an unknown
  // slug answered 404. The 404 now wins over the role check for a private
  // outsider.
  describe('listJoinRequests', () => {
    it('404s a private community for a non-member, not 403, so the role check never confirms it exists', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        accessTier: AccessTier.Private,
      });
      members.findOne.mockResolvedValue(null);

      const error: unknown = await service
        .listJoinRequests('x', 'stranger')
        .catch((thrown: unknown) => thrown);

      expect(error).toBeInstanceOf(NotFoundException);
      expect(error).not.toBeInstanceOf(ForbiddenException);
    });

    // `public` is listed in discover and already carries its tier on its
    // card, so its existence is not secret. A non-member must keep getting
    // the ordinary owner/mod refusal.
    it('leaves a public-tier community unaffected: a non-member still gets ForbiddenException', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        accessTier: AccessTier.Public,
      });
      members.findOne.mockResolvedValue(null);

      await expect(
        service.listJoinRequests('x', 'stranger'),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  describe('triageJoinRequest', () => {
    it('requires owner/mod; approving adds a roster row and marks the request approved', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        archivedAt: null,
        ownerId: 'owner-1',
        rules: [],
        rulesVersion: 1,
      });

      // A plain member cannot triage.
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      await expect(
        service.triageJoinRequest('x', 'jr1', 'intruder', {
          action: 'approve',
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);

      // A mod can: approving flips the status and upserts the roster row.
      members.findOne.mockResolvedValue({ role: RosterRole.Mod });
      joinRequests.findOne.mockResolvedValue({
        id: 'jr1',
        communityId: 'c1',
        userId: 'applicant-1',
        note: 'hi',
        status: JoinRequestStatus.Pending,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      });
      profiles.find.mockResolvedValue([
        {
          userId: 'applicant-1',
          slug: 'applicant',
          firstName: 'A',
          lastName: 'P',
          avatarUrl: null,
        },
      ]);
      const insertQb = insertQbStub();
      members.createQueryBuilder.mockReturnValue(insertQb);

      const res = await service.triageJoinRequest('x', 'jr1', 'mod-1', {
        action: 'approve',
      });

      expect(res.status).toBe(JoinRequestStatus.Approved);
      expect(insertQb.insert).toHaveBeenCalled();
      expect(insertQb.into).toHaveBeenCalledWith(CommunityMember);
      expect(insertQb.values).toHaveBeenCalledWith({
        communityId: 'c1',
        userId: 'applicant-1',
        role: RosterRole.Member,
      });
      expect(insertQb.orIgnore).toHaveBeenCalled();
    });

    it('rejects triaging an already-resolved (approved) request', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        archivedAt: null,
        ownerId: 'owner-1',
      });
      members.findOne.mockResolvedValue({ role: RosterRole.Mod });
      joinRequests.findOne.mockResolvedValue({
        id: 'jr1',
        communityId: 'c1',
        userId: 'applicant-1',
        note: 'hi',
        status: JoinRequestStatus.Approved,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      });

      await expect(
        service.triageJoinRequest('x', 'jr1', 'mod-1', { action: 'decline' }),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    // Existence-oracle fix: the owner/mod check used to fire (403) before the
    // request id was even looked up, so a stranger could learn a private
    // slug exists with a throwaway id and no real request in hand.
    it('404s a private community for a non-member, before the role check ever runs', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'p',
        archivedAt: null,
        accessTier: AccessTier.Private,
        ownerId: 'owner-1',
      });
      members.findOne.mockResolvedValue(null);

      await expect(
        service.triageJoinRequest('p', 'jr1', 'stranger', {
          action: 'approve',
        }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('leaves a public-tier community unaffected: a non-member still gets ForbiddenException', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        archivedAt: null,
        accessTier: AccessTier.Public,
        ownerId: 'owner-1',
      });
      members.findOne.mockResolvedValue(null);

      await expect(
        service.triageJoinRequest('x', 'jr1', 'stranger', {
          action: 'approve',
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  describe('removeMember', () => {
    it('refuses to remove the owner (self-leave or mod-remove alike)', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        archivedAt: null,
        ownerId: 'owner-1',
      });
      const qb = qbStub();
      qb.getMany!.mockResolvedValue([
        { slug: 'owner-slug', userId: 'owner-1' },
      ]);
      profiles.createQueryBuilder.mockReturnValue(qb);
      members.findOne.mockResolvedValue({ id: 'm1', role: RosterRole.Owner });

      await expect(
        service.removeMember('x', 'owner-1', 'owner-slug'),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(members.delete).not.toHaveBeenCalled();
    });

    it('answers COMMUNITY_MEMBER_NOT_ON_ROSTER for an unknown slug and for a member off this roster', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        archivedAt: null,
        accessTier: AccessTier.Public,
        ownerId: 'owner-1',
      });
      // The actor is the owner, so the role check (now first, R3-01) passes
      // and the roster answer is the one this case is about.
      members.findOne.mockImplementation(
        ({ where }: { where: { userId: string } }) =>
          Promise.resolve(
            where.userId === 'owner-1'
              ? { id: 'm-owner', role: RosterRole.Owner, userId: 'owner-1' }
              : null,
          ),
      );
      profiles.createQueryBuilder.mockReturnValue(qbStub());
      await expect(
        service.removeMember('x', 'owner-1', 'ghost'),
      ).rejects.toMatchObject({
        status: 404,
        response: { code: 'COMMUNITY_MEMBER_NOT_ON_ROSTER' },
      });

      const knownMemberQueryBuilder = qbStub();
      knownMemberQueryBuilder.getMany!.mockResolvedValue([
        { slug: 'elsewhere-slug', userId: 'elsewhere-1' },
      ]);
      profiles.createQueryBuilder.mockReturnValue(knownMemberQueryBuilder);
      await expect(
        service.removeMember('x', 'owner-1', 'elsewhere-slug'),
      ).rejects.toMatchObject({
        status: 404,
        response: { code: 'COMMUNITY_MEMBER_NOT_ON_ROSTER' },
      });
      expect(members.delete).not.toHaveBeenCalled();
    });

    // R3-01. On the staff branch the role check runs before anything reads
    // the target's roster row, so a caller off the staff tier hears the same
    // 403 whether or not the slug names somebody on this roster.
    describe('a caller off the staff tier learns nothing about the roster', () => {
      const targetRosterRead = {
        where: { communityId: 'c1', userId: 'target-1' },
      };
      const stageGatedCommunity = (accessTier: AccessTier) => {
        communities.findOne.mockResolvedValue({
          id: 'c1',
          slug: 'x',
          archivedAt: null,
          accessTier,
          ownerId: 'owner-1',
        });
        const qb = qbStub();
        qb.getMany!.mockResolvedValue([
          { slug: 'target-slug', userId: 'target-1' },
        ]);
        profiles.createQueryBuilder.mockReturnValue(qb);
      };
      // `target-1` is on the roster only when `isTargetOnRoster`; the caller
      // `outsider-1` holds no row either way.
      const stageRoster = (isTargetOnRoster: boolean) => {
        members.findOne.mockImplementation(
          ({ where }: { where: { userId: string } }) =>
            Promise.resolve(
              isTargetOnRoster && where.userId === 'target-1'
                ? {
                    id: 'm-target',
                    role: RosterRole.Member,
                    userId: 'target-1',
                  }
                : null,
            ),
        );
      };

      it.each([AccessTier.Request, AccessTier.Invite])(
        'answers 403 COMMUNITY_STAFF_ROLE_REQUIRED for a slug that is NOT on the roster of a %s community',
        async (accessTier) => {
          stageGatedCommunity(accessTier);
          stageRoster(false);

          expect(
            await refusalCode(
              service.removeMember('x', 'outsider-1', 'target-slug'),
            ),
          ).toBe('COMMUNITY_STAFF_ROLE_REQUIRED');
          expect(members.findOne).not.toHaveBeenCalledWith(targetRosterRead);
          expect(members.delete).not.toHaveBeenCalled();
        },
      );

      it.each([AccessTier.Request, AccessTier.Invite])(
        'answers the same 403 for a slug that IS on the roster of a %s community',
        async (accessTier) => {
          stageGatedCommunity(accessTier);
          stageRoster(true);

          expect(
            await refusalCode(
              service.removeMember('x', 'outsider-1', 'target-slug'),
            ),
          ).toBe('COMMUNITY_STAFF_ROLE_REQUIRED');
          expect(members.findOne).not.toHaveBeenCalledWith(targetRosterRead);
          expect(members.delete).not.toHaveBeenCalled();
        },
      );

      it('answers the same 403 for a slug that names no profile at all', async () => {
        stageGatedCommunity(AccessTier.Request);
        stageRoster(false);
        profiles.createQueryBuilder.mockReturnValue(qbStub());

        expect(
          await refusalCode(service.removeMember('x', 'outsider-1', 'ghost')),
        ).toBe('COMMUNITY_STAFF_ROLE_REQUIRED');
      });
    });

    // R3-11. Removing a co-owner reads the owner of record
    // (`Community.ownerId`), the owner of record, decides it.
    it('lets the owner of record remove a co-owner', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        archivedAt: null,
        accessTier: AccessTier.Public,
        ownerId: 'owner-1',
      });
      const qb = qbStub();
      qb.getMany!.mockResolvedValue([
        { slug: 'co-owner-slug', userId: 'co-owner-1' },
      ]);
      profiles.createQueryBuilder.mockReturnValue(qb);
      members.findOne
        // actor first, then target (R3-01)
        .mockResolvedValueOnce({ role: RosterRole.Owner, userId: 'owner-1' })
        .mockResolvedValueOnce({
          id: 'm-co',
          role: RosterRole.CoOwner,
          userId: 'co-owner-1',
        });

      await service.removeMember('x', 'owner-1', 'co-owner-slug', {
        allowReturn: true,
      });

      expect(members.delete).toHaveBeenCalledWith({ id: 'm-co' });
    });

    it('refuses a co-owner removing another co-owner with COMMUNITY_CO_OWNER_REMOVAL_OWNER_ONLY', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        archivedAt: null,
        accessTier: AccessTier.Public,
        ownerId: 'owner-1',
      });
      const qb = qbStub();
      qb.getMany!.mockResolvedValue([
        { slug: 'co-owner-slug', userId: 'co-owner-2' },
      ]);
      profiles.createQueryBuilder.mockReturnValue(qb);
      members.findOne
        .mockResolvedValueOnce({
          role: RosterRole.CoOwner,
          userId: 'co-owner-1',
        })
        .mockResolvedValueOnce({
          id: 'm-co',
          role: RosterRole.CoOwner,
          userId: 'co-owner-2',
        });

      expect(
        await refusalCode(
          service.removeMember('x', 'co-owner-1', 'co-owner-slug'),
        ),
      ).toBe('COMMUNITY_CO_OWNER_REMOVAL_OWNER_ONLY');
      expect(members.delete).not.toHaveBeenCalled();
    });

    // Existence-oracle fix: the actor's own roster status is now checked
    // right after the community loads, before the target member is even
    // resolved, so a stranger cannot learn a private slug exists by pairing
    // it with a known member's slug and reading the 403 off `assertOwnerOrMod`.
    it('404s a private community for a non-member actor, before the target is resolved', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'p',
        archivedAt: null,
        accessTier: AccessTier.Private,
        ownerId: 'owner-1',
      });
      members.findOne.mockResolvedValue(null);

      await expect(
        service.removeMember('p', 'stranger', 'some-member-slug'),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(profiles.createQueryBuilder).not.toHaveBeenCalled();
    });

    it('leaves a public-tier community unaffected: a non-member removing someone else still gets ForbiddenException', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        archivedAt: null,
        accessTier: AccessTier.Public,
        ownerId: 'owner-1',
      });
      const qb = qbStub();
      qb.getMany!.mockResolvedValue([
        { slug: 'member-slug', userId: 'member-1' },
      ]);
      profiles.createQueryBuilder.mockReturnValue(qb);
      members.findOne
        // actor's own roster row (none: a stranger), read first (R3-01)
        .mockResolvedValueOnce(null)
        // target's roster row, which the call does not reach
        .mockResolvedValueOnce({
          id: 'm2',
          role: RosterRole.Member,
          userId: 'member-1',
        });

      await expect(
        service.removeMember('x', 'stranger', 'member-slug'),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    // Mirrors `setMemberRole`'s peer-mod rule: a mod cannot remove another
    // mod, only the owner can. Otherwise one moderator could quietly clear the
    // rest of the moderation team off the roster.
    it('forbids a mod from removing a peer mod (only the owner can)', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        archivedAt: null,
        ownerId: 'owner-1',
      });
      const qb = qbStub();
      qb.getMany!.mockResolvedValue([{ slug: 'peer-slug', userId: 'peer-1' }]);
      profiles.createQueryBuilder.mockReturnValue(qb);
      members.findOne
        // actor's own roster row, read first by `assertOwnerOrMod` (R3-01)
        .mockResolvedValueOnce({ role: RosterRole.Mod, userId: 'mod-1' })
        // target's roster row
        .mockResolvedValueOnce({
          id: 'm3',
          role: RosterRole.Mod,
          userId: 'peer-1',
        });

      await expect(
        service.removeMember('x', 'mod-1', 'peer-slug'),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(members.delete).not.toHaveBeenCalled();
    });

    it('lets the owner remove a mod', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        archivedAt: null,
        ownerId: 'owner-1',
      });
      const qb = qbStub();
      qb.getMany!.mockResolvedValue([{ slug: 'peer-slug', userId: 'peer-1' }]);
      profiles.createQueryBuilder.mockReturnValue(qb);
      members.findOne
        // actor first, then target (R3-01)
        .mockResolvedValueOnce({ role: RosterRole.Owner, userId: 'owner-1' })
        .mockResolvedValueOnce({
          id: 'm3',
          role: RosterRole.Mod,
          userId: 'peer-1',
        });

      await service.removeMember('x', 'owner-1', 'peer-slug');

      expect(members.delete).toHaveBeenCalledWith({ id: 'm3' });
      expect(governanceLog.log).toHaveBeenCalledWith(
        expect.objectContaining({
          communityId: 'c1',
          actorUserId: 'owner-1',
          action: GovernanceLogAction.MemberRemoved,
          targetUserId: 'peer-1',
        }),
      );
    });

    // PRD-28. The removal used to write the community's own governance log and
    // stop there, so the decision existed nowhere `POST /appeals` could see it
    // (it resolves an appeal's target out of `mod_audit_logs`). Both rows now.
    it('mirrors a staff removal that allows the return into mod_audit_logs', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        archivedAt: null,
        ownerId: 'owner-1',
      });
      const qb = qbStub();
      qb.getMany!.mockResolvedValue([
        { slug: 'member-slug', userId: 'member-1' },
      ]);
      profiles.createQueryBuilder.mockReturnValue(qb);
      members.findOne
        // actor first, then target (R3-01)
        .mockResolvedValueOnce({ role: RosterRole.Mod, userId: 'mod-1' })
        .mockResolvedValueOnce({
          id: 'm5',
          role: RosterRole.Member,
          userId: 'member-1',
        });

      await service.removeMember('x', 'mod-1', 'member-slug', {
        allowReturn: true,
        reason: 'Kept derailing the welcome thread',
      });

      expect(governanceLog.log).toHaveBeenCalledWith(
        expect.objectContaining({
          communityId: 'c1',
          actorUserId: 'mod-1',
          action: GovernanceLogAction.MemberRemoved,
          targetUserId: 'member-1',
        }),
      );
      expect(governanceLog.logModerationAudit).toHaveBeenCalledWith({
        actorUserId: 'mod-1',
        action: COMMUNITY_REMOVAL_AUDIT_ACTION,
        targetUserId: 'member-1',
        note: 'Kept derailing the welcome thread',
        // A removal serves no term: the member may come back at once.
        duration: null,
      });
    });

    // PRD-413. The bell names the community so the member can read which one
    // let them go, and leaves the moderator who acted unnamed. The actor still
    // travels as the block/mute argument.
    it('staff removal bell carries the community name', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        archivedAt: null,
        name: 'Queer Hikers',
        ownerId: 'owner-1',
      });
      const qb = qbStub();
      qb.getMany!.mockResolvedValue([
        { slug: 'member-slug', userId: 'member-1' },
      ]);
      profiles.createQueryBuilder.mockReturnValue(qb);
      members.findOne
        // actor first, then target (R3-01)
        .mockResolvedValueOnce({ role: RosterRole.Mod, userId: 'mod-1' })
        .mockResolvedValueOnce({
          id: 'm6',
          role: RosterRole.Member,
          userId: 'member-1',
        });

      await service.removeMember('x', 'mod-1', 'member-slug', {
        allowReturn: true,
      });

      expect(notifications.create).toHaveBeenCalledWith(
        'member-1',
        NotificationType.CommunityMemberRemoved,
        {
          source: 'community',
          communitySlug: 'x',
          communityName: 'Queer Hikers',
        },
        'mod-1',
      );
    });

    // The guard that matters most. A member leaving takes the same code path,
    // and an audit row here would put "you appealed leaving your own
    // community" in front of them.
    it('writes the governance entry but no audit row for a self-leave', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        archivedAt: null,
        ownerId: 'owner-1',
      });
      const qb = qbStub();
      qb.getMany!.mockResolvedValue([
        { slug: 'member-slug', userId: 'member-1' },
      ]);
      profiles.createQueryBuilder.mockReturnValue(qb);
      members.findOne.mockResolvedValue({
        id: 'm5',
        role: RosterRole.Member,
        userId: 'member-1',
      });

      await service.removeMember('x', 'member-1', 'member-slug', {
        allowReturn: true,
      });

      expect(governanceLog.log).toHaveBeenCalledWith(
        expect.objectContaining({
          action: GovernanceLogAction.MemberRemoved,
          targetUserId: 'member-1',
        }),
      );
      const loggedEntry = governanceLog.log.mock.calls[0]?.[0] as {
        metadata?: { removedBySelf?: boolean };
      };
      expect(loggedEntry.metadata?.removedBySelf).toBe(true);
      expect(governanceLog.logModerationAudit).not.toHaveBeenCalled();
      // Nor the "you were removed" notification, for the same reason.
      expect(notifications.create).not.toHaveBeenCalled();
    });

    // The two are different acts and the appeals queue reads them apart by
    // action alone, so a bar must never arrive under the removal's code.
    it('records a bar under the ban action alone, never the removal action', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        archivedAt: null,
        name: 'Trans Joy',
        ownerId: 'owner-1',
      });
      const qb = qbStub();
      qb.getMany!.mockResolvedValue([
        { slug: 'member-slug', userId: 'member-1' },
      ]);
      profiles.createQueryBuilder.mockReturnValue(qb);
      members.findOne
        // actor first, then target (R3-01)
        .mockResolvedValueOnce({ role: RosterRole.Mod, userId: 'mod-1' })
        .mockResolvedValueOnce({
          id: 'm5',
          role: RosterRole.Member,
          userId: 'member-1',
        });
      // The read-back `barReturn` does after the insert: the bar now on file.
      bans.findOne.mockResolvedValue({
        userId: 'member-1',
        reason: 'Harassment',
        expiresAt: null,
        ruleIndex: null,
        ruleVersion: null,
        ruleText: null,
      });

      await service.removeMember('x', 'mod-1', 'member-slug', {
        reason: 'Harassment',
      });

      expect(governanceLog.log).toHaveBeenCalledWith(
        expect.objectContaining({
          action: GovernanceLogAction.MemberBanned,
          targetUserId: 'member-1',
        }),
      );
      expect(governanceLog.logModerationAudit).toHaveBeenCalledWith(
        expect.objectContaining({ action: COMMUNITY_BAN_AUDIT_ACTION }),
      );
      expect(governanceLog.logModerationAudit).not.toHaveBeenCalledWith(
        expect.objectContaining({ action: COMMUNITY_REMOVAL_AUDIT_ACTION }),
      );
    });

    // PRD-25. The finding: one moderator could bar a member from a community
    // forever with no second signature, while the platform-level equivalent has
    // needed one since TS-12.
    describe('permanent bar needs a second signature (PRD-25)', () => {
      // The `expiresAt` the insert chain was actually given.
      const insertedBanExpiresAt = (): Date | null => {
        const insertQb = bans.createQueryBuilder.mock.results[0]?.value as
          { values: jest.Mock } | undefined;
        const values = insertQb?.values.mock.calls[0]?.[0] as
          { expiresAt: Date | null } | undefined;
        return values?.expiresAt ?? null;
      };

      // Puts a staff removal of an ordinary member on the happy path, with the
      // ban read-back returning whatever `barReturn` just wrote.
      const arrangeStaffRemoval = () => {
        communities.findOne.mockResolvedValue({
          id: 'c1',
          slug: 'x',
          archivedAt: null,
          name: 'Trans Joy',
          ownerId: 'owner-1',
          rules: [],
          rulesVersion: 1,
        });
        const qb = qbStub();
        qb.getMany!.mockResolvedValue([
          { slug: 'member-slug', userId: 'member-1' },
        ]);
        profiles.createQueryBuilder.mockReturnValue(qb);
        members.findOne
          // actor first, then target (R3-01)
          .mockResolvedValueOnce({ role: RosterRole.Mod, userId: 'mod-1' })
          .mockResolvedValueOnce({
            id: 'm5',
            role: RosterRole.Member,
            userId: 'member-1',
          });
        // The read-back: whatever the insert chain was handed is what comes
        // back, so the 30-day term the service computed is observable here.
        bans.findOne.mockImplementation(() =>
          Promise.resolve({
            id: 'ban-1',
            userId: 'member-1',
            reason: 'Harassment',
            expiresAt: insertedBanExpiresAt(),
            ruleIndex: null,
            ruleVersion: null,
            ruleText: null,
          }),
        );
      };

      const THIRTY_DAYS_MS =
        COMMUNITY_BAN_UNRATIFIED_FALLBACK_DAYS * 24 * 60 * 60 * 1000;

      it('removes the member at once and leaves the bar pending at 30 days', async () => {
        arrangeStaffRemoval();

        const before = Date.now();
        const outcome = await service.removeMember(
          'x',
          'mod-1',
          'member-slug',
          {
            reason: 'Harassment',
          },
        );

        // The removal never waits on anybody.
        expect(members.delete).toHaveBeenCalledWith({ id: 'm5' });
        // Nor does the bar: it lands at the 30-day fallback, not as permanent.
        const writtenExpiry = insertedBanExpiresAt();
        expect(writtenExpiry).not.toBeNull();
        expect(writtenExpiry!.getTime()).toBeGreaterThanOrEqual(
          before + THIRTY_DAYS_MS - 5000,
        );
        // And a second signature is now being waited on.
        expect(banRatifications.proposePermanentBar).toHaveBeenCalledWith(
          expect.objectContaining({
            proposerUserId: 'mod-1',
            reason: 'Harassment',
          }),
        );
        expect(outcome.isRemoved).toBe(true);
        expect(outcome.hasBarredReturn).toBe(true);
        expect(outcome.isPendingRatification).toBe(true);
        expect(outcome.ratificationId).toBe('hold-1');
        expect(outcome.hasNoSecondSignatory).toBe(false);
      });

      // The case the finding is most worried about, and the one with no
      // exemption: a solo owner cannot bar anybody permanently alone.
      it('falls back to 30 days with no hold when nobody else could sign', async () => {
        arrangeStaffRemoval();
        banRatifications.proposePermanentBar.mockResolvedValue(null);

        const outcome = await service.removeMember(
          'x',
          'mod-1',
          'member-slug',
          {
            reason: 'Harassment',
          },
        );

        expect(insertedBanExpiresAt()).not.toBeNull();
        expect(outcome.hasBarredReturn).toBe(true);
        expect(outcome.isPendingRatification).toBe(false);
        expect(outcome.ratificationId).toBeNull();
        expect(outcome.hasNoSecondSignatory).toBe(true);
        // Said in words, because a caller told nothing believes they got the
        // permanent bar they asked for.
        expect(outcome.message).toContain('30 days');
      });

      // A bounded bar was never one person's forever, so it needs nobody.
      it('leaves a banDays-bounded bar alone and asks for no signature', async () => {
        arrangeStaffRemoval();

        const before = Date.now();
        const outcome = await service.removeMember(
          'x',
          'mod-1',
          'member-slug',
          {
            reason: 'Harassment',
            banDays: 7,
          },
        );

        const writtenExpiry = insertedBanExpiresAt();
        expect(writtenExpiry).not.toBeNull();
        // Seven days, not the thirty a permanent request would have settled at.
        expect(writtenExpiry!.getTime()).toBeLessThan(
          before + THIRTY_DAYS_MS - 5000,
        );
        expect(banRatifications.proposePermanentBar).not.toHaveBeenCalled();
        expect(outcome.isPendingRatification).toBe(false);
        expect(outcome.hasNoSecondSignatory).toBe(false);
      });

      // The guard that matters most, restated against the new code path: a
      // member leaving writes no bar, so there is nothing to countersign.
      it('bars nothing and proposes nothing on a self-leave', async () => {
        communities.findOne.mockResolvedValue({
          id: 'c1',
          slug: 'x',
          archivedAt: null,
          ownerId: 'owner-1',
          rules: [],
          rulesVersion: 1,
        });
        const qb = qbStub();
        qb.getMany!.mockResolvedValue([
          { slug: 'member-slug', userId: 'member-1' },
        ]);
        profiles.createQueryBuilder.mockReturnValue(qb);
        members.findOne.mockResolvedValue({
          id: 'm5',
          role: RosterRole.Member,
          userId: 'member-1',
        });

        const outcome = await service.removeMember(
          'x',
          'member-1',
          'member-slug',
        );

        expect(bans.createQueryBuilder).not.toHaveBeenCalled();
        expect(banRatifications.proposePermanentBar).not.toHaveBeenCalled();
        expect(outcome.hasBarredReturn).toBe(false);
        expect(outcome.isPendingRatification).toBe(false);
        expect(governanceLog.logModerationAudit).not.toHaveBeenCalled();
      });
    });
  });

  describe('myCommunities', () => {
    it('returns a bare, unpaginated array of the caller`s roster rows', async () => {
      const qb = qbStub();
      // `cardProgramId` is a selected alias on the left join, so every raw row
      // carries the key: the id when the community runs a card program, null
      // when it does not. It is what `hasCardProgram` is derived from.
      qb.getRawMany!.mockResolvedValue([
        {
          slug: 'trans-joy',
          name: 'Trans Joy',
          kind: CommunityKind.Community,
          role: RosterRole.Mod,
          joinedAt: new Date('2026-02-02T00:00:00.000Z'),
          cardProgramId: 'cp-1',
          parentId: null,
        },
        {
          slug: 'book-club',
          name: 'Book Club',
          kind: CommunityKind.BookClub,
          role: RosterRole.Member,
          joinedAt: new Date('2026-01-01T00:00:00.000Z'),
          cardProgramId: null,
          parentId: null,
        },
      ]);
      members.createQueryBuilder.mockReturnValue(qb);

      const res = await service.myCommunities('me-1');

      // A plain array — no `items`/`page`/`total` envelope. Paginating this
      // is the defect the endpoint exists to fix.
      expect(Array.isArray(res)).toBe(true);
      expect(res).toEqual([
        {
          slug: 'trans-joy',
          name: 'Trans Joy',
          kind: CommunityKind.Community,
          role: RosterRole.Mod,
          joinedAt: '2026-02-02T00:00:00.000Z',
          // The raw id is never handed out; only whether there is one.
          hasCardProgram: true,
          parentSlug: null,
        },
        {
          slug: 'book-club',
          name: 'Book Club',
          kind: CommunityKind.BookClub,
          role: RosterRole.Member,
          joinedAt: '2026-01-01T00:00:00.000Z',
          hasCardProgram: false,
          parentSlug: null,
        },
      ]);
      expect(qb.skip).not.toHaveBeenCalled();
      expect(qb.take).not.toHaveBeenCalled();
      expect(qb.where).toHaveBeenCalledWith('m.user_id = :userId', {
        userId: 'me-1',
      });
    });

    it('returns both kinds from myCommunities with kind set', async () => {
      const membersQueryBuilder = qbStub();
      membersQueryBuilder.getRawMany!.mockResolvedValue([
        {
          slug: 'page-turners',
          name: 'Page Turners',
          kind: CommunityKind.BookClub,
          role: RosterRole.Member,
          joinedAt: new Date('2026-01-01T00:00:00.000Z'),
          cardProgramId: null,
          parentId: null,
        },
      ]);
      members.createQueryBuilder.mockReturnValue(membersQueryBuilder);

      const myCommunityRows = await service.myCommunities('me-1');

      expect(membersQueryBuilder.addSelect).toHaveBeenCalledWith(
        'c.kind',
        'kind',
      );
      expect(myCommunityRows[0]!.kind).toBe('book_club');
      // No kind predicate: the membership index keeps both kinds.
      expect(membersQueryBuilder.andWhere).not.toHaveBeenCalledWith(
        'c.kind = :communityKindFilter',
        expect.anything(),
      );
    });

    it('is sourced from community_members only, so a pending join request is never a membership', async () => {
      const qb = qbStub();
      members.createQueryBuilder.mockReturnValue(qb);

      await expect(service.myCommunities('applicant-1')).resolves.toEqual([]);

      // The join-requests table is never consulted: a pending request has no
      // roster row, so it is excluded structurally rather than by a filter.
      expect(joinRequests.find).not.toHaveBeenCalled();
      expect(joinRequests.findOne).not.toHaveBeenCalled();
    });

    // Spaces are deliberately KEPT in this listing (unlike the top-level-only
    // browse/search/related listings): a caller's own space memberships are
    // as real as their top-level ones.
    it("resolves a space row's parentSlug through one batched lookup over the distinct parent ids", async () => {
      const qb = qbStub();
      qb.getRawMany!.mockResolvedValue([
        {
          slug: 'trans-joy-events',
          name: 'Trans Joy Events',
          role: RosterRole.Member,
          joinedAt: new Date('2026-02-02T00:00:00.000Z'),
          cardProgramId: null,
          parentId: 'parent-1',
        },
        {
          slug: 'book-club',
          name: 'Book Club',
          role: RosterRole.Member,
          joinedAt: new Date('2026-01-01T00:00:00.000Z'),
          cardProgramId: null,
          parentId: null,
        },
      ]);
      members.createQueryBuilder.mockReturnValue(qb);
      communities.find.mockResolvedValue([
        { id: 'parent-1', slug: 'trans-joy' },
      ]);

      const res = await service.myCommunities('me-1');

      expect(res[0]).toEqual(
        expect.objectContaining({
          slug: 'trans-joy-events',
          parentSlug: 'trans-joy',
        }),
      );
      expect(res[1]).toEqual(
        expect.objectContaining({ slug: 'book-club', parentSlug: null }),
      );
      // A single batched lookup covers every distinct parent id.
      expect(communities.find).toHaveBeenCalledTimes(1);
      expect(communities.find).toHaveBeenCalledWith({
        where: { id: In(['parent-1']) },
      });
    });
  });

  describe('setMemberRole', () => {
    const community = {
      id: 'c1',
      slug: 'x',
      ownerId: 'owner-1',
      archivedAt: null,
    };

    // Resolves `memberSlug` -> userId through `MemberLookup.userIdForSlug`,
    // which runs on the profiles query builder.
    const resolveSlug = (slug: string, userId: string) => {
      const qb = qbStub();
      qb.getMany!.mockResolvedValue([{ slug, userId }]);
      profiles.createQueryBuilder.mockReturnValue(qb);
    };

    beforeEach(() => {
      communities.findOne.mockResolvedValue(community);
    });

    it('lets the owner promote a member to mod', async () => {
      resolveSlug('target-slug', 'target-1');
      members.findOne
        .mockResolvedValueOnce({ role: RosterRole.Owner, userId: 'owner-1' }) // actor
        .mockResolvedValueOnce({
          id: 'm2',
          role: RosterRole.Member,
          userId: 'target-1',
        }); // target

      const res = await service.setMemberRole(
        'x',
        'owner-1',
        'target-slug',
        RosterRole.Mod,
      );

      expect(res).toEqual({
        slug: 'x',
        memberSlug: 'target-slug',
        role: RosterRole.Mod,
      });
      expect(members.save).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'm2', role: RosterRole.Mod }),
      );
    });

    // R3-11. Appointing a co-owner is owner-only, read from the owner of
    // record (`Community.ownerId`) through `isCommunityOwnerOfRecord`.
    it('lets the owner of record appoint a co-owner', async () => {
      resolveSlug('target-slug', 'target-1');
      members.findOne
        .mockResolvedValueOnce({ role: RosterRole.Owner, userId: 'owner-1' })
        .mockResolvedValueOnce({
          id: 'm2',
          role: RosterRole.Member,
          userId: 'target-1',
        });

      await expect(
        service.setMemberRole(
          'x',
          'owner-1',
          'target-slug',
          RosterRole.CoOwner,
        ),
      ).resolves.toEqual({
        slug: 'x',
        memberSlug: 'target-slug',
        role: RosterRole.CoOwner,
      });
    });

    it('refuses a co-owner appointing a co-owner with COMMUNITY_CO_OWNER_APPOINT_OWNER_ONLY', async () => {
      resolveSlug('target-slug', 'target-1');
      members.findOne
        .mockResolvedValueOnce({ role: RosterRole.CoOwner, userId: 'co-1' })
        .mockResolvedValueOnce({
          id: 'm2',
          role: RosterRole.Member,
          userId: 'target-1',
        });

      expect(
        await refusalCode(
          service.setMemberRole('x', 'co-1', 'target-slug', RosterRole.CoOwner),
        ),
      ).toBe('COMMUNITY_CO_OWNER_APPOINT_OWNER_ONLY');
      expect(members.save).not.toHaveBeenCalled();
    });

    // R3-11 reads the owner of record from `Community.ownerId`. A roster row
    // that says Owner is not enough: this actor holds one while the community
    // names someone else, so the appointment is refused.
    it('refuses an Owner roster row appointing a co-owner when Community.ownerId names someone else', async () => {
      communities.findOne.mockResolvedValue({
        ...community,
        ownerId: 'someone-else',
        frozenAt: null,
      });
      resolveSlug('target-slug', 'target-1');
      members.findOne
        .mockResolvedValueOnce({ role: RosterRole.Owner, userId: 'owner-1' })
        .mockResolvedValueOnce({
          id: 'm2',
          role: RosterRole.Member,
          userId: 'target-1',
        });

      expect(
        await refusalCode(
          service.setMemberRole(
            'x',
            'owner-1',
            'target-slug',
            RosterRole.CoOwner,
          ),
        ),
      ).toBe('COMMUNITY_CO_OWNER_APPOINT_OWNER_ONLY');
      expect(members.save).not.toHaveBeenCalled();
    });

    it('lets a mod promote a plain member to mod', async () => {
      resolveSlug('target-slug', 'target-1');
      members.findOne
        .mockResolvedValueOnce({ role: RosterRole.Mod, userId: 'mod-1' })
        .mockResolvedValueOnce({
          id: 'm2',
          role: RosterRole.Member,
          userId: 'target-1',
        });

      await expect(
        service.setMemberRole('x', 'mod-1', 'target-slug', RosterRole.Mod),
      ).resolves.toEqual({
        slug: 'x',
        memberSlug: 'target-slug',
        role: RosterRole.Mod,
      });
    });

    it('forbids a plain member from changing anyone`s role', async () => {
      members.findOne.mockResolvedValue({
        role: RosterRole.Member,
        userId: 'nobody-1',
      });

      await expect(
        service.setMemberRole('x', 'nobody-1', 'target-slug', RosterRole.Mod),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(members.save).not.toHaveBeenCalled();
      // Authorization runs before the target is resolved, so an unauthorized
      // caller learns nothing about who is on the roster.
      expect(profiles.createQueryBuilder).not.toHaveBeenCalled();
    });

    it('forbids a non-member (stranger) from changing anyone`s role', async () => {
      members.findOne.mockResolvedValue(null);

      await expect(
        service.setMemberRole('x', 'stranger', 'target-slug', RosterRole.Mod),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(members.save).not.toHaveBeenCalled();
    });

    // Existence-oracle fix: a private community's own doc comment already
    // promises the owner/mod check "learns nothing about who is on the
    // roster" for an unauthorized caller, but it still confirmed the
    // COMMUNITY itself existed via 403-vs-404. Closed the same way as the
    // other staff-gated routes.
    it('404s a private community for a non-member, instead of confirming it exists via 403', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'p',
        archivedAt: null,
        ownerId: 'owner-1',
        accessTier: AccessTier.Private,
      });
      members.findOne.mockResolvedValue(null);

      await expect(
        service.setMemberRole('p', 'stranger', 'target-slug', RosterRole.Mod),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(profiles.createQueryBuilder).not.toHaveBeenCalled();
    });

    it('leaves a public-tier community unaffected: a non-member still gets ForbiddenException', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        archivedAt: null,
        ownerId: 'owner-1',
        accessTier: AccessTier.Public,
      });
      members.findOne.mockResolvedValue(null);

      await expect(
        service.setMemberRole('x', 'stranger', 'target-slug', RosterRole.Mod),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(members.save).not.toHaveBeenCalled();
    });

    it('refuses to demote the owner, even when a mod asks', async () => {
      resolveSlug('owner-slug', 'owner-1');
      members.findOne
        .mockResolvedValueOnce({ role: RosterRole.Mod, userId: 'mod-1' })
        .mockResolvedValueOnce({
          id: 'm1',
          role: RosterRole.Owner,
          userId: 'owner-1',
        });

      await expect(
        service.setMemberRole('x', 'mod-1', 'owner-slug', RosterRole.Member),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(members.save).not.toHaveBeenCalled();
    });

    it('refuses to demote the owner even when the owner asks (ownership is immutable here)', async () => {
      resolveSlug('owner-slug', 'owner-1');
      members.findOne
        .mockResolvedValueOnce({ role: RosterRole.Owner, userId: 'owner-1' })
        .mockResolvedValueOnce({
          id: 'm1',
          role: RosterRole.Owner,
          userId: 'owner-1',
        });

      await expect(
        service.setMemberRole('x', 'owner-1', 'owner-slug', RosterRole.Member),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(members.save).not.toHaveBeenCalled();
    });

    it('forbids a mod from demoting a peer mod (only the owner can)', async () => {
      resolveSlug('peer-slug', 'peer-1');
      members.findOne
        .mockResolvedValueOnce({ role: RosterRole.Mod, userId: 'mod-1' })
        .mockResolvedValueOnce({
          id: 'm3',
          role: RosterRole.Mod,
          userId: 'peer-1',
        });

      await expect(
        service.setMemberRole('x', 'mod-1', 'peer-slug', RosterRole.Member),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(members.save).not.toHaveBeenCalled();
    });

    it('lets the owner demote a mod back to member', async () => {
      resolveSlug('peer-slug', 'peer-1');
      members.findOne
        .mockResolvedValueOnce({ role: RosterRole.Owner, userId: 'owner-1' })
        .mockResolvedValueOnce({
          id: 'm3',
          role: RosterRole.Mod,
          userId: 'peer-1',
        });

      await expect(
        service.setMemberRole('x', 'owner-1', 'peer-slug', RosterRole.Member),
      ).resolves.toEqual({
        slug: 'x',
        memberSlug: 'peer-slug',
        role: RosterRole.Member,
      });
      expect(members.save).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'm3', role: RosterRole.Member }),
      );
    });

    it('forbids a mod from changing their own role', async () => {
      resolveSlug('mod-slug', 'mod-1');
      members.findOne
        .mockResolvedValueOnce({ role: RosterRole.Mod, userId: 'mod-1' })
        .mockResolvedValueOnce({
          id: 'm2',
          role: RosterRole.Mod,
          userId: 'mod-1',
        });

      await expect(
        service.setMemberRole('x', 'mod-1', 'mod-slug', RosterRole.Member),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(members.save).not.toHaveBeenCalled();
    });

    it('404s an unknown member slug, and a member of a different community', async () => {
      // Unknown slug -> MemberLookup resolves nothing.
      const emptyQb = qbStub();
      profiles.createQueryBuilder.mockReturnValue(emptyQb);
      members.findOne.mockResolvedValue({
        role: RosterRole.Owner,
        userId: 'owner-1',
      });
      // Both causes carry one code, so the answer never reveals whether an
      // account exists behind the slug.
      await expect(
        service.setMemberRole('x', 'owner-1', 'ghost', RosterRole.Mod),
      ).rejects.toMatchObject({
        status: 404,
        response: { code: 'COMMUNITY_MEMBER_NOT_ON_ROSTER' },
      });

      // Known member, but no roster row in *this* community.
      resolveSlug('elsewhere-slug', 'elsewhere-1');
      members.findOne
        .mockResolvedValueOnce({ role: RosterRole.Owner, userId: 'owner-1' })
        .mockResolvedValueOnce(null);
      await expect(
        service.setMemberRole('x', 'owner-1', 'elsewhere-slug', RosterRole.Mod),
      ).rejects.toMatchObject({
        status: 404,
        response: { code: 'COMMUNITY_MEMBER_NOT_ON_ROSTER' },
      });

      expect(members.save).not.toHaveBeenCalled();
    });

    it('404s an unknown community before any authorization work', async () => {
      communities.findOne.mockResolvedValue(null);
      await expect(
        service.setMemberRole('nope', 'owner-1', 'target-slug', RosterRole.Mod),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('is idempotent: re-promoting an existing mod as the owner writes nothing', async () => {
      resolveSlug('peer-slug', 'peer-1');
      members.findOne
        .mockResolvedValueOnce({ role: RosterRole.Owner, userId: 'owner-1' })
        .mockResolvedValueOnce({
          id: 'm3',
          role: RosterRole.Mod,
          userId: 'peer-1',
        });

      await expect(
        service.setMemberRole('x', 'owner-1', 'peer-slug', RosterRole.Mod),
      ).resolves.toEqual({
        slug: 'x',
        memberSlug: 'peer-slug',
        role: RosterRole.Mod,
      });
      expect(members.save).not.toHaveBeenCalled();
    });
  });

  describe('archive', () => {
    const community = {
      id: 'c1',
      slug: 'x',
      ownerId: 'owner-1',
      archivedAt: null as Date | null,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    };

    beforeEach(() => {
      communities.findOne.mockResolvedValue({ ...community });
    });

    // `assertOwner` gates purely on `Community.ownerId` — no roster lookup —
    // so a mod is rejected exactly like any other non-owner, per the
    // docstring's "OWNER-ONLY, deliberately stricter than the owner/mod gate".
    it('rejects a mod (owner-only, stricter than update/roster routes)', async () => {
      await expect(service.archive('x', 'mod-1')).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(communities.save).not.toHaveBeenCalled();
    });

    it('rejects a non-member stranger', async () => {
      await expect(service.archive('x', 'stranger')).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });

    // Existence-oracle fix: `assertOwner` throws Forbidden purely off
    // `Community.ownerId`, with no roster lookup at all, so a real `private`
    // slug used to answer 403 (confirming it exists) for any stranger, where
    // an unknown slug answered 404.
    it('404s a private community for a non-member, not 403', async () => {
      communities.findOne.mockResolvedValue({
        ...community,
        accessTier: AccessTier.Private,
      });
      members.findOne.mockResolvedValue(null);

      const error: unknown = await service
        .archive('x', 'stranger')
        .catch((thrown: unknown) => thrown);

      expect(error).toBeInstanceOf(NotFoundException);
      expect(error).not.toBeInstanceOf(ForbiddenException);
      expect(communities.save).not.toHaveBeenCalled();
    });

    it('leaves a public-tier community unaffected: a non-member still gets ForbiddenException', async () => {
      communities.findOne.mockResolvedValue({
        ...community,
        accessTier: AccessTier.Public,
      });
      members.findOne.mockResolvedValue(null);

      await expect(service.archive('x', 'stranger')).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });

    it('archives for the owner: sets archivedAt, logs governance, notifies the whole roster', async () => {
      members.find.mockResolvedValue([
        { userId: 'owner-1' },
        { userId: 'member-1' },
      ]);

      const detail = await service.archive('x', 'owner-1');

      expect(detail.myRole).toBe(RosterRole.Owner);
      expect(communities.save).toHaveBeenCalledWith(
        expect.objectContaining({ archivedAt: expect.any(Date) as unknown }),
      );
      expect(governanceLog.log).toHaveBeenCalledWith(
        expect.objectContaining({
          communityId: 'c1',
          actorUserId: 'owner-1',
          action: GovernanceLogAction.Archived,
        }),
      );
      expect(notifications.createForRecipients).toHaveBeenCalledWith(
        ['owner-1', 'member-1'],
        NotificationType.CommunityArchived,
        expect.objectContaining({ actorId: 'owner-1', communitySlug: 'x' }),
        'owner-1',
      );
    });

    // D11: a taken-down community cannot be archived. The takedown answer
    // comes before the private-tier 404 and the owner check, so staff hear
    // 403 and everyone else hears the 404 an unknown slug answers.
    it('D11: answers the owner of a taken-down community with COMMUNITY_TAKEN_DOWN and archives nothing', async () => {
      contentModeration.stateFor.mockResolvedValue({
        hidden: true,
        removed: false,
      });

      expect(await refusalCode(service.archive('x', 'owner-1'))).toBe(
        'COMMUNITY_TAKEN_DOWN',
      );
      expect(communities.save).not.toHaveBeenCalled();
      expect(governanceLog.log).not.toHaveBeenCalled();
      expect(notifications.createForRecipients).not.toHaveBeenCalled();
    });

    it('D11: answers an outsider of a taken-down community with COMMUNITY_NOT_FOUND and archives nothing', async () => {
      contentModeration.stateFor.mockResolvedValue({
        hidden: false,
        removed: true,
      });
      members.findOne.mockResolvedValue(null);

      expect(await refusalCode(service.archive('x', 'stranger'))).toBe(
        'COMMUNITY_NOT_FOUND',
      );
      expect(communities.save).not.toHaveBeenCalled();
    });

    // Also pins D11's idempotent half: the community here is archived and
    // live (stateFor reports no takedown), so the answer stays a 200.
    it('is idempotent: archiving an already-archived community is a no-op', async () => {
      communities.findOne.mockResolvedValue({
        ...community,
        archivedAt: new Date('2026-01-01T00:00:00.000Z'),
      });

      const detail = await service.archive('x', 'owner-1');

      expect(detail.myRole).toBe(RosterRole.Owner);
      expect(communities.save).not.toHaveBeenCalled();
      expect(governanceLog.log).not.toHaveBeenCalled();
      expect(notifications.createForRecipients).not.toHaveBeenCalled();
    });
  });

  // PRD-143. Archiving closes a room and leaves everything written in it
  // standing. `getBySlug` now serves it to everybody on the roster, which is
  // only safe because every write into it is refused — for its staff as much
  // as for its members.
  // D1. Every staff write answers 409 `COMMUNITY_ARCHIVED` from the act gate,
  // AFTER the role checks, so a caller off the staff tier still hears the
  // staff-role 403 and a private outsider still hears the 404.
  describe('an archived community is read-only', () => {
    const archived = {
      id: 'c1',
      slug: 'x',
      ownerId: 'owner-1',
      accessTier: AccessTier.Public,
      archivedAt: new Date('2026-03-01T00:00:00.000Z'),
      rules: [],
      rulesVersion: 1,
    };
    // Roster rows keyed by user id: the owner, and `u1` as a plain member.
    const stageArchivedRoster = () => {
      const rolesByUserId: Record<string, RosterRole> = {
        'owner-1': RosterRole.Owner,
        u1: RosterRole.Member,
      };
      members.findOne.mockImplementation(
        ({ where }: { where: { userId: string } }) => {
          const role = rolesByUserId[where.userId];
          return Promise.resolve(
            role
              ? { id: `m-${where.userId}`, role, userId: where.userId }
              : null,
          );
        },
      );
    };
    const stageMemberSlugJo = () => {
      const profilesQb = qbStub();
      profilesQb.getMany!.mockResolvedValue([{ slug: 'jo', userId: 'u1' }]);
      profiles.createQueryBuilder.mockReturnValue(profilesQb);
    };

    beforeEach(() => {
      communities.findOne.mockResolvedValue(archived);
      stageArchivedRoster();
    });

    it('refuses a settings edit by staff with COMMUNITY_ARCHIVED', async () => {
      expect(
        await refusalCode(service.update('x', 'owner-1', { name: 'New' })),
      ).toBe('COMMUNITY_ARCHIVED');
      expect(communities.save).not.toHaveBeenCalled();
    });

    it('refuses a role change with COMMUNITY_ARCHIVED, before the target is resolved', async () => {
      stageMemberSlugJo();

      expect(
        await refusalCode(
          service.setMemberRole('x', 'owner-1', 'jo', RosterRole.Mod),
        ),
      ).toBe('COMMUNITY_ARCHIVED');
      expect(profiles.createQueryBuilder).not.toHaveBeenCalled();
      expect(members.save).not.toHaveBeenCalled();
    });

    it('refuses to triage a join request left in the queue with COMMUNITY_ARCHIVED', async () => {
      expect(
        await refusalCode(
          service.triageJoinRequest('x', 'jr-1', 'owner-1', {
            action: 'approve',
          }),
        ),
      ).toBe('COMMUNITY_ARCHIVED');
      expect(joinRequests.findOne).not.toHaveBeenCalled();
    });

    it('refuses a tag request with COMMUNITY_ARCHIVED', async () => {
      expect(
        await refusalCode(
          service.createTagRequest('x', 'owner-1', { label: 'book club' }),
        ),
      ).toBe('COMMUNITY_ARCHIVED');
      expect(tagRequests.save).not.toHaveBeenCalled();
    });

    it('refuses a staff removal with COMMUNITY_ARCHIVED', async () => {
      stageMemberSlugJo();

      expect(
        await refusalCode(service.removeMember('x', 'owner-1', 'jo')),
      ).toBe('COMMUNITY_ARCHIVED');
      expect(members.delete).not.toHaveBeenCalled();
    });

    // The role check runs first: a plain member learns nothing about the
    // archive from a write they could never make.
    it('answers a plain member with the staff-role 403 before the archive', async () => {
      expect(
        await refusalCode(service.update('x', 'u1', { name: 'New' })),
      ).toBe('COMMUNITY_STAFF_ROLE_REQUIRED');
    });

    it('still 404s a caller off the roster of a private archived community', async () => {
      communities.findOne.mockResolvedValue({
        ...archived,
        accessTier: AccessTier.Private,
      });
      stageMemberSlugJo();

      expect(
        await refusalCode(service.update('x', 'stranger', { name: 'New' })),
      ).toBe('COMMUNITY_NOT_FOUND');
      expect(
        await refusalCode(service.removeMember('x', 'stranger', 'jo')),
      ).toBe('COMMUNITY_NOT_FOUND');
      expect(members.delete).not.toHaveBeenCalled();
    });

    // The one write that stays open, deliberately: walking out is always the
    // member's own to do, and a community they can no longer leave would be a
    // room that closed with them still listed in it.
    it('still lets a member leave', async () => {
      communities.findOne.mockResolvedValue(archived);
      const profilesQb = qbStub();
      profilesQb.getMany!.mockResolvedValue([{ slug: 'jo', userId: 'u1' }]);
      profiles.createQueryBuilder.mockReturnValue(profilesQb);
      members.findOne.mockResolvedValue({
        id: 'm1',
        role: RosterRole.Member,
        userId: 'u1',
      });

      await service.removeMember('x', 'u1', 'jo');

      expect(members.delete).toHaveBeenCalledWith({ id: 'm1' });
    });

    // The same exception, for the same reason: an applicant queued outside a
    // room that has since closed is exactly the person this endpoint exists
    // for, and taking back your own request writes nothing the archive is
    // protecting (PRD-148).
    it('still lets an applicant take back their own join request', async () => {
      communities.findOne.mockResolvedValue(archived);

      await service.withdrawMyJoinRequest('x', 'applicant-1');

      expect(joinRequests.delete).toHaveBeenCalledWith({
        communityId: 'c1',
        userId: 'applicant-1',
        status: JoinRequestStatus.Pending,
      });
    });
  });

  // D3. Nobody acts in the name of a community a QueerPulse moderator took
  // down: its staff hear 403 `COMMUNITY_TAKEN_DOWN`, and anyone else hears
  // the 404 an unknown slug answers.
  describe('a taken-down community takes no staff write', () => {
    const takenDown = {
      id: 'c1',
      slug: 'x',
      ownerId: 'owner-1',
      accessTier: AccessTier.Public,
      archivedAt: null,
      frozenAt: null,
      rules: [],
      rulesVersion: 1,
    };

    beforeEach(() => {
      communities.findOne.mockResolvedValue(takenDown);
      contentModeration.stateFor.mockResolvedValue({
        hidden: true,
        removed: false,
      });
    });

    it('answers staff update, triage and freeze with COMMUNITY_TAKEN_DOWN', async () => {
      members.findOne.mockResolvedValue({
        role: RosterRole.Owner,
        userId: 'owner-1',
      });

      expect(
        await refusalCode(service.update('x', 'owner-1', { name: 'New' })),
      ).toBe('COMMUNITY_TAKEN_DOWN');
      expect(
        await refusalCode(
          service.triageJoinRequest('x', 'jr-1', 'owner-1', {
            action: 'decline',
          }),
        ),
      ).toBe('COMMUNITY_TAKEN_DOWN');
      expect(await refusalCode(service.freeze('x', 'owner-1'))).toBe(
        'COMMUNITY_TAKEN_DOWN',
      );
      expect(communities.save).not.toHaveBeenCalled();
      expect(joinRequests.findOne).not.toHaveBeenCalled();
      expect(governanceLog.log).not.toHaveBeenCalled();
    });

    it('answers a plain member with the unknown-slug 404', async () => {
      members.findOne.mockResolvedValue({
        role: RosterRole.Member,
        userId: 'member-1',
      });

      expect(
        await refusalCode(service.update('x', 'member-1', { name: 'New' })),
      ).toBe('COMMUNITY_NOT_FOUND');
      expect(
        await refusalCode(
          service.triageJoinRequest('x', 'jr-1', 'member-1', {
            action: 'decline',
          }),
        ),
      ).toBe('COMMUNITY_NOT_FOUND');
      expect(await refusalCode(service.freeze('x', 'member-1'))).toBe(
        'COMMUNITY_NOT_FOUND',
      );
    });

    // Like an archived community, a taken-down one keeps the one write that
    // is the member's own: walking out.
    it('still lets a member leave', async () => {
      const profilesQb = qbStub();
      profilesQb.getMany!.mockResolvedValue([{ slug: 'jo', userId: 'u1' }]);
      profiles.createQueryBuilder.mockReturnValue(profilesQb);
      members.findOne.mockResolvedValue({
        id: 'm1',
        role: RosterRole.Member,
        userId: 'u1',
      });

      await service.removeMember('x', 'u1', 'jo');

      expect(members.delete).toHaveBeenCalledWith({ id: 'm1' });
    });
  });

  // D2. A frozen community admits nobody new, staff included: an approval
  // waits for the unfreeze and writes nothing. Declining stays open.
  describe('a frozen community admits nobody new', () => {
    const frozen = {
      id: 'c1',
      slug: 'x',
      ownerId: 'owner-1',
      accessTier: AccessTier.Request,
      archivedAt: null,
      frozenAt: new Date('2026-03-01T00:00:00.000Z'),
      frozenReason: CommunityFrozenReason.Manual,
      rules: [],
      rulesVersion: 1,
    };
    const pendingRequest = () => ({
      id: 'jr1',
      communityId: 'c1',
      userId: 'applicant-1',
      note: 'hi',
      status: JoinRequestStatus.Pending,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    });

    beforeEach(() => {
      communities.findOne.mockResolvedValue(frozen);
      members.findOne.mockResolvedValue({
        role: RosterRole.Owner,
        userId: 'owner-1',
      });
    });

    it('refuses an approval with COMMUNITY_FROZEN_NO_APPROVALS and writes no roster row', async () => {
      joinRequests.findOne.mockResolvedValue(pendingRequest());
      const insertQb = insertQbStub();
      members.createQueryBuilder.mockReturnValue(insertQb);

      expect(
        await refusalCode(
          service.triageJoinRequest('x', 'jr1', 'owner-1', {
            action: 'approve',
          }),
        ),
      ).toBe('COMMUNITY_FROZEN_NO_APPROVALS');
      expect(joinRequests.findOne).not.toHaveBeenCalled();
      expect(joinRequests.createQueryBuilder).not.toHaveBeenCalled();
      expect(insertQb.insert).not.toHaveBeenCalled();
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('still lets staff decline a request', async () => {
      joinRequests.findOne.mockResolvedValue(pendingRequest());
      profiles.find.mockResolvedValue([
        {
          userId: 'applicant-1',
          slug: 'applicant',
          firstName: 'A',
          lastName: 'P',
          avatarUrl: null,
        },
      ]);
      const insertQb = insertQbStub();
      members.createQueryBuilder.mockReturnValue(insertQb);

      const result = await service.triageJoinRequest('x', 'jr1', 'owner-1', {
        action: 'decline',
      });

      expect(result.status).toBe(JoinRequestStatus.Declined);
      expect(insertQb.insert).not.toHaveBeenCalled();
    });
  });

  // Existence-oracle fix: `freeze` ran `loadOr404` then the `isStaffRole`
  // check with no tier check between them, so a real `private` slug answered
  // 403 (confirming it exists) where an unknown slug answered 404.
  describe('freeze', () => {
    it('404s a private community for a non-member, not 403', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'p',
        ownerId: 'owner-1',
        accessTier: AccessTier.Private,
      });
      members.findOne.mockResolvedValue(null);

      const error: unknown = await service
        .freeze('p', 'stranger')
        .catch((thrown: unknown) => thrown);

      expect(error).toBeInstanceOf(NotFoundException);
      expect(error).not.toBeInstanceOf(ForbiddenException);
      expect(communities.save).not.toHaveBeenCalled();
    });

    it('leaves a public-tier community unaffected: a non-member still gets ForbiddenException', async () => {
      communities.findOne.mockResolvedValue({
        id: 'c1',
        slug: 'x',
        ownerId: 'owner-1',
        accessTier: AccessTier.Public,
      });
      members.findOne.mockResolvedValue(null);

      await expect(service.freeze('x', 'stranger')).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });
  });

  describe('unfreeze', () => {
    const community = {
      id: 'c1',
      slug: 'x',
      ownerId: 'owner-1',
      frozenAt: new Date('2026-01-01T00:00:00.000Z') as Date | null,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    };

    beforeEach(() => {
      communities.findOne.mockResolvedValue({ ...community });
    });

    it('rejects a plain member', async () => {
      members.findOne.mockResolvedValue({ role: RosterRole.Member });
      await expect(service.unfreeze('x', 'member-1')).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(communities.save).not.toHaveBeenCalled();
    });

    it('rejects a non-member stranger', async () => {
      members.findOne.mockResolvedValue(null);
      await expect(service.unfreeze('x', 'stranger')).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });

    // Existence-oracle fix: same shape as `freeze`. A real `private` slug
    // used to answer 403 for a non-member, confirming it exists.
    it('404s a private community for a non-member, not 403', async () => {
      communities.findOne.mockResolvedValue({
        ...community,
        accessTier: AccessTier.Private,
      });
      members.findOne.mockResolvedValue(null);

      const error: unknown = await service
        .unfreeze('x', 'stranger')
        .catch((thrown: unknown) => thrown);

      expect(error).toBeInstanceOf(NotFoundException);
      expect(error).not.toBeInstanceOf(ForbiddenException);
      expect(communities.save).not.toHaveBeenCalled();
    });

    it('leaves a public-tier community unaffected: a non-member still gets ForbiddenException', async () => {
      communities.findOne.mockResolvedValue({
        ...community,
        accessTier: AccessTier.Public,
      });
      members.findOne.mockResolvedValue(null);

      await expect(service.unfreeze('x', 'stranger')).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });

    it('lets a mod (not just the owner) unfreeze: clears frozenAt, logs governance, notifies staff', async () => {
      members.findOne.mockResolvedValue({ role: RosterRole.Mod });
      members.find.mockResolvedValue([{ userId: 'mod-1' }]);

      const detail = await service.unfreeze('x', 'mod-1');

      expect(detail.myRole).toBe(RosterRole.Mod);
      expect(communities.save).toHaveBeenCalledWith(
        expect.objectContaining({ frozenAt: null }),
      );
      expect(governanceLog.log).toHaveBeenCalledWith(
        expect.objectContaining({
          communityId: 'c1',
          actorUserId: 'mod-1',
          action: GovernanceLogAction.Unfrozen,
        }),
      );
      expect(notifications.createForRecipients).toHaveBeenCalledWith(
        expect.arrayContaining(['owner-1', 'mod-1']),
        NotificationType.CommunityUnfrozen,
        expect.objectContaining({ actorId: 'mod-1', communitySlug: 'x' }),
        'mod-1',
      );
    });

    // R4 #6: an automatic freeze waits on member-filed reports only, the
    // reports SEC-32 lets start a freeze.
    it('keeps an automatic freeze while a member-filed report is still open', async () => {
      communities.findOne.mockResolvedValue({
        ...community,
        frozenReason: CommunityFrozenReason.EmergencyReport,
      });
      members.findOne.mockResolvedValue({ role: RosterRole.Owner });
      autoFreeze.openMemberReportCount.mockResolvedValue(1);

      await expect(service.unfreeze('x', 'owner-1')).rejects.toBeInstanceOf(
        ConflictException,
      );
      expect(communities.save).not.toHaveBeenCalled();
    });

    it('lifts an automatic freeze once only signed-out reports remain open', async () => {
      communities.findOne.mockResolvedValue({
        ...community,
        frozenReason: CommunityFrozenReason.EmergencyReport,
      });
      members.findOne.mockResolvedValue({ role: RosterRole.Owner });
      autoFreeze.openMemberReportCount.mockResolvedValue(0);

      await service.unfreeze('x', 'owner-1');

      expect(autoFreeze.openMemberReportCount).toHaveBeenCalledTimes(1);
      expect(communities.save).toHaveBeenCalledWith(
        expect.objectContaining({ frozenAt: null }),
      );
    });

    it('is idempotent: unfreezing a community that is not frozen is a no-op', async () => {
      communities.findOne.mockResolvedValue({ ...community, frozenAt: null });
      members.findOne.mockResolvedValue({ role: RosterRole.Owner });

      const detail = await service.unfreeze('x', 'owner-1');

      expect(detail.myRole).toBe(RosterRole.Owner);
      expect(communities.save).not.toHaveBeenCalled();
      expect(governanceLog.log).not.toHaveBeenCalled();
      expect(notifications.createForRecipients).not.toHaveBeenCalled();
    });
  });

  // PRD-514. Handing a community on is an offer the member accepts or
  // declines. Nothing about ownership moves until they accept.
  describe('ownership offers', () => {
    const DAY_MS = 24 * 60 * 60 * 1000;
    const community = {
      id: 'c1',
      slug: 'x',
      name: 'X',
      ownerId: 'owner-1',
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    };

    const resolveSlug = (slug: string, userId: string) => {
      const qb = qbStub();
      qb.getMany!.mockResolvedValue([{ slug, userId }]);
      profiles.createQueryBuilder.mockReturnValue(qb);
    };

    const openOfferRow = (overrides: Record<string, unknown> = {}) => ({
      id: 'offer-1',
      communityId: 'c1',
      offereeId: 'target-1',
      offeredByUserId: 'owner-1',
      fromOwnerId: 'owner-1',
      status: CommunityOwnershipOfferStatus.Offered,
      offeredAt: new Date(Date.now() - DAY_MS),
      expiresAt: new Date(Date.now() + 13 * DAY_MS),
      respondedAt: null as Date | null,
      ...overrides,
    });

    // D11: the hand-over acts stay open in a community a moderator took down
    // and in an archived one, so someone can still take responsibility for it.
    const stageTakenDownCommunity = () => {
      communities.findOne.mockResolvedValue({
        ...community,
        archivedAt: null,
        frozenAt: null,
      });
      contentModeration.stateFor.mockResolvedValue({
        hidden: true,
        removed: false,
      });
    };
    const stageArchivedCommunity = () => {
      communities.findOne.mockResolvedValue({
        ...community,
        archivedAt: new Date('2026-03-01T00:00:00.000Z'),
        frozenAt: null,
      });
    };

    // Roster rows by user id, fresh objects on every read.
    const stageRosterRows = (rolesByUserId: Record<string, RosterRole>) => {
      members.findOne.mockImplementation(
        ({ where }: { where: { userId: string } }) => {
          const role = rolesByUserId[where.userId];
          return Promise.resolve(
            role
              ? { id: `m-${where.userId}`, userId: where.userId, role }
              : null,
          );
        },
      );
    };

    beforeEach(() => {
      communities.findOne.mockResolvedValue({ ...community });
    });

    describe('offerOwnership', () => {
      it('rejects a mod making an offer (owner-only)', async () => {
        resolveSlug('target-slug', 'target-1');
        members.findOne.mockResolvedValue({ role: RosterRole.Mod });

        await expect(
          service.offerOwnership('x', 'mod-1', 'target-slug'),
        ).rejects.toBeInstanceOf(ForbiddenException);
        expect(ownershipOffers.save).not.toHaveBeenCalled();
      });

      // Existence oracle: a real `private` slug answers the same 404 an
      // unknown slug does.
      it('404s a private community for a non-member', async () => {
        communities.findOne.mockResolvedValue({
          ...community,
          accessTier: AccessTier.Private,
        });
        members.findOne.mockResolvedValue(null);

        const error: unknown = await service
          .offerOwnership('x', 'stranger', 'target-slug')
          .catch((thrown: unknown) => thrown);

        expect(error).toBeInstanceOf(NotFoundException);
        expect(profiles.createQueryBuilder).not.toHaveBeenCalled();
      });

      it('refuses an offer to yourself with its own code', async () => {
        resolveSlug('owner-slug', 'owner-1');

        expect(
          await refusalCode(
            service.offerOwnership('x', 'owner-1', 'owner-slug'),
          ),
        ).toBe('OWNERSHIP_OFFER_SELF');
      });

      it('404s a member slug that resolves to nobody', async () => {
        profiles.createQueryBuilder.mockReturnValue(qbStub());

        expect(
          await refusalCode(service.offerOwnership('x', 'owner-1', 'ghost')),
        ).toBe('OWNERSHIP_OFFER_MEMBER_NOT_FOUND');
      });

      it('404s a member who is not on this roster', async () => {
        resolveSlug('target-slug', 'target-1');
        stageRosterRows({ 'owner-1': RosterRole.Owner });

        expect(
          await refusalCode(
            service.offerOwnership('x', 'owner-1', 'target-slug'),
          ),
        ).toBe('OWNERSHIP_OFFER_MEMBER_NOT_FOUND');
      });

      // A block either way answers exactly like a member who is not on the
      // roster, so the owner never learns that a block exists.
      it('masks a block either way as a member who is not on the roster', async () => {
        resolveSlug('target-slug', 'target-1');
        stageRosterRows({ 'target-1': RosterRole.Member });
        users.findOne.mockResolvedValue({ id: 'target-1', isSystem: false });
        blockFilter.isBlockedEitherWay.mockResolvedValue(true);

        expect(
          await refusalCode(
            service.offerOwnership('x', 'owner-1', 'target-slug'),
          ),
        ).toBe('OWNERSHIP_OFFER_MEMBER_NOT_FOUND');
        expect(blockFilter.isBlockedEitherWay).toHaveBeenCalledWith(
          'owner-1',
          'target-1',
        );
        expect(ownershipOffers.save).not.toHaveBeenCalled();
        expect(notifications.create).not.toHaveBeenCalled();
      });

      it('refuses an offer to the house account', async () => {
        resolveSlug('target-slug', 'target-1');
        stageRosterRows({ 'target-1': RosterRole.Member });
        users.findOne.mockResolvedValue({ id: 'target-1', isSystem: true });

        expect(
          await refusalCode(
            service.offerOwnership('x', 'owner-1', 'target-slug'),
          ),
        ).toBe('OWNERSHIP_OFFER_HOUSE_ACCOUNT');
        expect(ownershipOffers.save).not.toHaveBeenCalled();
      });

      it('records an open offer, moves nothing and notifies the member offered it', async () => {
        resolveSlug('target-slug', 'target-1');
        stageRosterRows({ 'target-1': RosterRole.Member });
        users.findOne.mockResolvedValue({ id: 'target-1', isSystem: false });
        let savedOffer: { offeredAt: Date; expiresAt: Date } | undefined;
        ownershipOffers.save.mockImplementation(
          (row: { offeredAt: Date; expiresAt: Date }) => {
            savedOffer = row;
            return Promise.resolve({ id: 'offer-new', ...row });
          },
        );

        const offer = await service.offerOwnership(
          'x',
          'owner-1',
          'target-slug',
        );

        expect(ownershipOffers.save).toHaveBeenCalledWith(
          expect.objectContaining({
            communityId: 'c1',
            offereeId: 'target-1',
            offeredByUserId: 'owner-1',
            fromOwnerId: 'owner-1',
            status: CommunityOwnershipOfferStatus.Offered,
          }),
        );
        expect(
          (savedOffer?.expiresAt.getTime() ?? 0) -
            (savedOffer?.offeredAt.getTime() ?? 0),
        ).toBe(14 * DAY_MS);
        expect(offer.status).toBe(CommunityOwnershipOfferStatus.Offered);
        expect(offer.communitySlug).toBe('x');
        // Ownership is untouched until the member answers.
        expect(communities.save).not.toHaveBeenCalled();
        expect(members.save).not.toHaveBeenCalled();
        expect(governanceLog.log).not.toHaveBeenCalled();
        expect(notifications.create).toHaveBeenCalledWith(
          'target-1',
          NotificationType.CommunityOwnershipOffered,
          expect.objectContaining({ communitySlug: 'x', communityName: 'X' }),
          'owner-1',
        );
      });

      it('refuses a second offer while one is open', async () => {
        resolveSlug('target-slug', 'target-1');
        stageRosterRows({ 'target-1': RosterRole.Member });
        users.findOne.mockResolvedValue({ id: 'target-1', isSystem: false });
        ownershipOffers.findOne.mockResolvedValue(
          openOfferRow({ offereeId: 'someone-else' }),
        );

        expect(
          await refusalCode(
            service.offerOwnership('x', 'owner-1', 'target-slug'),
          ),
        ).toBe('OWNERSHIP_OFFER_OPEN');
        expect(ownershipOffers.save).not.toHaveBeenCalled();
      });

      it.each([
        ['taken-down', stageTakenDownCommunity],
        ['archived', stageArchivedCommunity],
      ])(
        'D11: still records the offer in a %s community',
        async (_state, stageCommunity) => {
          stageCommunity();
          resolveSlug('target-slug', 'target-1');
          stageRosterRows({ 'target-1': RosterRole.Member });
          users.findOne.mockResolvedValue({ id: 'target-1', isSystem: false });
          ownershipOffers.save.mockImplementation((row: object) =>
            Promise.resolve({ id: 'offer-new', ...row }),
          );

          const offer = await service.offerOwnership(
            'x',
            'owner-1',
            'target-slug',
          );

          expect(ownershipOffers.save).toHaveBeenCalledWith(
            expect.objectContaining({
              communityId: 'c1',
              offereeId: 'target-1',
              status: CommunityOwnershipOfferStatus.Offered,
            }),
          );
          expect(offer.status).toBe(CommunityOwnershipOfferStatus.Offered);
        },
      );

      it('closes a lapsed offer still holding the open slot, then records the new one', async () => {
        resolveSlug('target-slug', 'target-1');
        stageRosterRows({ 'target-1': RosterRole.Member });
        users.findOne.mockResolvedValue({ id: 'target-1', isSystem: false });
        ownershipOffers.findOne.mockResolvedValue(
          openOfferRow({
            id: 'lapsed-offer',
            expiresAt: new Date(Date.now() - DAY_MS),
          }),
        );

        await service.offerOwnership('x', 'owner-1', 'target-slug');

        expect(ownershipOffers.update).toHaveBeenCalledWith(
          {
            id: 'lapsed-offer',
            status: CommunityOwnershipOfferStatus.Offered,
          },
          { status: CommunityOwnershipOfferStatus.Expired },
        );
        expect(ownershipOffers.save).toHaveBeenCalledTimes(1);
      });

      it('answers a lost race for the open slot with the same 409', async () => {
        resolveSlug('target-slug', 'target-1');
        stageRosterRows({ 'target-1': RosterRole.Member });
        users.findOne.mockResolvedValue({ id: 'target-1', isSystem: false });
        ownershipOffers.save.mockRejectedValue({
          code: '23505',
          constraint: 'UQ_community_ownership_offers_open',
        });

        expect(
          await refusalCode(
            service.offerOwnership('x', 'owner-1', 'target-slug'),
          ),
        ).toBe('OWNERSHIP_OFFER_OPEN');
      });
    });

    describe('cancelOwnershipOffer', () => {
      it('withdraws the open offer only while it is still open, and tells nobody', async () => {
        ownershipOffers.findOne.mockResolvedValue(openOfferRow());

        const offer = await service.cancelOwnershipOffer('x', 'owner-1');

        expect(ownershipOffers.update).toHaveBeenCalledWith(
          { id: 'offer-1', status: CommunityOwnershipOfferStatus.Offered },
          expect.objectContaining({
            status: CommunityOwnershipOfferStatus.Cancelled,
          }),
        );
        expect(offer.status).toBe(CommunityOwnershipOfferStatus.Cancelled);
        expect(notifications.create).not.toHaveBeenCalled();
      });

      it.each([
        ['taken-down', stageTakenDownCommunity],
        ['archived', stageArchivedCommunity],
      ])(
        'D11: still withdraws the open offer in a %s community',
        async (_state, stageCommunity) => {
          stageCommunity();
          ownershipOffers.findOne.mockResolvedValue(openOfferRow());

          const offer = await service.cancelOwnershipOffer('x', 'owner-1');

          expect(ownershipOffers.update).toHaveBeenCalledWith(
            { id: 'offer-1', status: CommunityOwnershipOfferStatus.Offered },
            expect.objectContaining({
              status: CommunityOwnershipOfferStatus.Cancelled,
            }),
          );
          expect(offer.status).toBe(CommunityOwnershipOfferStatus.Cancelled);
        },
      );

      it('404s with its own code when there is no open offer', async () => {
        expect(
          await refusalCode(service.cancelOwnershipOffer('x', 'owner-1')),
        ).toBe('OWNERSHIP_OFFER_NOT_FOUND');
      });

      it('answers OWNERSHIP_OFFER_ANSWERED when the member declined in the meantime', async () => {
        ownershipOffers.findOne
          .mockResolvedValueOnce(openOfferRow())
          .mockResolvedValueOnce(
            openOfferRow({ status: CommunityOwnershipOfferStatus.Declined }),
          );
        ownershipOffers.update.mockResolvedValue({ affected: 0 });

        const error: unknown = await service
          .cancelOwnershipOffer('x', 'owner-1')
          .catch((thrown: unknown) => thrown);

        expect(error).toBeInstanceOf(ConflictException);
        expect((error as ConflictException).getResponse()).toMatchObject({
          code: 'OWNERSHIP_OFFER_ANSWERED',
        });
      });

      it('keeps 404 when the race was lost to something other than an answer', async () => {
        ownershipOffers.findOne
          .mockResolvedValueOnce(openOfferRow())
          .mockResolvedValueOnce(
            openOfferRow({ status: CommunityOwnershipOfferStatus.Cancelled }),
          );
        ownershipOffers.update.mockResolvedValue({ affected: 0 });

        expect(
          await refusalCode(service.cancelOwnershipOffer('x', 'owner-1')),
        ).toBe('OWNERSHIP_OFFER_NOT_FOUND');
      });

      // With nothing open, an old accepted or declined offer is history: the
      // owner asked to cancel an offer that does not exist.
      it('keeps 404 with nothing open, whatever older offers are on file', async () => {
        ownershipOffers.findOne.mockImplementation(
          ({ where }: { where: { status?: CommunityOwnershipOfferStatus } }) =>
            Promise.resolve(
              where.status === CommunityOwnershipOfferStatus.Offered
                ? null
                : openOfferRow({
                    status: CommunityOwnershipOfferStatus.Declined,
                  }),
            ),
        );

        expect(
          await refusalCode(service.cancelOwnershipOffer('x', 'owner-1')),
        ).toBe('OWNERSHIP_OFFER_NOT_FOUND');
        expect(ownershipOffers.update).not.toHaveBeenCalled();
      });

      // The member accepted, so ownership moved and the owner gate would
      // refuse the former owner. The accepted offer is the real reason.
      it('answers OWNERSHIP_OFFER_ANSWERED to the former owner once the member accepted', async () => {
        communities.findOne.mockResolvedValue({
          ...community,
          ownerId: 'target-1',
        });
        members.findOne.mockResolvedValue({ role: RosterRole.Mod });
        ownershipOffers.findOne.mockResolvedValue(
          openOfferRow({ status: CommunityOwnershipOfferStatus.Accepted }),
        );

        expect(
          await refusalCode(service.cancelOwnershipOffer('x', 'owner-1')),
        ).toBe('OWNERSHIP_OFFER_ANSWERED');
        expect(ownershipOffers.update).not.toHaveBeenCalled();
      });

      it('keeps the owner-only 403 for a mod who did not make the accepted offer', async () => {
        communities.findOne.mockResolvedValue({
          ...community,
          ownerId: 'target-1',
        });
        members.findOne.mockResolvedValue({ role: RosterRole.Mod });
        ownershipOffers.findOne.mockResolvedValue(
          openOfferRow({ status: CommunityOwnershipOfferStatus.Accepted }),
        );

        await expect(
          service.cancelOwnershipOffer('x', 'mod-1'),
        ).rejects.toBeInstanceOf(ForbiddenException);
      });

      it('rejects a mod cancelling the offer (owner-only)', async () => {
        members.findOne.mockResolvedValue({ role: RosterRole.Mod });

        await expect(
          service.cancelOwnershipOffer('x', 'mod-1'),
        ).rejects.toBeInstanceOf(ForbiddenException);
        expect(ownershipOffers.update).not.toHaveBeenCalled();
      });
    });

    describe('getOpenOwnershipOffer', () => {
      it('answers null for an open offer past its expiry', async () => {
        ownershipOffers.findOne.mockResolvedValue(
          openOfferRow({ expiresAt: new Date(Date.now() - DAY_MS) }),
        );

        expect(await service.getOpenOwnershipOffer('x', 'owner-1')).toBeNull();
      });

      it('returns the live open offer to the owner', async () => {
        ownershipOffers.findOne.mockResolvedValue(openOfferRow());

        const offer = await service.getOpenOwnershipOffer('x', 'owner-1');

        expect(offer?.id).toBe('offer-1');
        expect(offer?.status).toBe(CommunityOwnershipOfferStatus.Offered);
      });
    });

    describe('respondToOwnershipOffer', () => {
      it('on accept, hands the community over, demotes the outgoing owner first, logs it and tells the owner', async () => {
        ownershipOffers.findOne.mockResolvedValue(openOfferRow());
        stageRosterRows({
          'owner-1': RosterRole.Owner,
          'target-1': RosterRole.Member,
        });
        const savedRows = captureSavedRosterRows();

        const offer = await service.respondToOwnershipOffer(
          'offer-1',
          'target-1',
          true,
        );

        expect(ownershipOffers.findOne).toHaveBeenCalledWith({
          where: { id: 'offer-1', offereeId: 'target-1' },
        });
        expect(ownershipOffers.update).toHaveBeenCalledWith(
          { id: 'offer-1', status: CommunityOwnershipOfferStatus.Offered },
          expect.objectContaining({
            status: CommunityOwnershipOfferStatus.Accepted,
          }),
        );
        expect(offer.status).toBe(CommunityOwnershipOfferStatus.Accepted);
        expect(communities.save).toHaveBeenCalledWith(
          expect.objectContaining({ id: 'c1', ownerId: 'target-1' }),
        );
        const demotionIndex = savedRows.findIndex(
          (row) => row.id === 'm-owner-1' && row.role === RosterRole.Mod,
        );
        const promotionIndex = savedRows.findIndex(
          (row) => row.id === 'm-target-1' && row.role === RosterRole.Owner,
        );
        expect(demotionIndex).toBeGreaterThanOrEqual(0);
        expect(promotionIndex).toBeGreaterThan(demotionIndex);
        expect(governanceLog.log).toHaveBeenCalledWith(
          expect.objectContaining({
            communityId: 'c1',
            actorUserId: 'owner-1',
            action: GovernanceLogAction.OwnershipTransferred,
            targetUserId: 'target-1',
            metadata: { fromOwnerId: 'owner-1', ownershipOfferId: 'offer-1' },
          }),
        );
        expect(notifications.create).toHaveBeenCalledTimes(1);
        expect(notifications.create).toHaveBeenCalledWith(
          'owner-1',
          NotificationType.CommunityOwnershipTransferred,
          expect.objectContaining({ youAreNowOwner: false }),
          'target-1',
        );
      });

      it.each([
        ['taken-down', stageTakenDownCommunity],
        ['archived', stageArchivedCommunity],
      ])(
        'D11: still hands the community over on accept in a %s community',
        async (_state, stageCommunity) => {
          stageCommunity();
          ownershipOffers.findOne.mockResolvedValue(openOfferRow());
          stageRosterRows({
            'owner-1': RosterRole.Owner,
            'target-1': RosterRole.Member,
          });

          const offer = await service.respondToOwnershipOffer(
            'offer-1',
            'target-1',
            true,
          );

          expect(offer.status).toBe(CommunityOwnershipOfferStatus.Accepted);
          expect(communities.save).toHaveBeenCalledWith(
            expect.objectContaining({ id: 'c1', ownerId: 'target-1' }),
          );
          expect(members.save).toHaveBeenCalledWith(
            expect.objectContaining({
              id: 'm-target-1',
              role: RosterRole.Owner,
            }),
          );
        },
      );

      it('does not demote the outgoing owner a second time if their row already moved', async () => {
        ownershipOffers.findOne.mockResolvedValue(openOfferRow());
        stageRosterRows({
          'owner-1': RosterRole.Mod,
          'target-1': RosterRole.Member,
        });

        await service.respondToOwnershipOffer('offer-1', 'target-1', true);

        expect(members.save).toHaveBeenCalledWith(
          expect.objectContaining({ id: 'm-target-1', role: RosterRole.Owner }),
        );
        expect(members.save).not.toHaveBeenCalledWith(
          expect.objectContaining({ id: 'm-owner-1' }),
        );
      });

      it('on decline, moves nothing and tells the owner who offered it', async () => {
        ownershipOffers.findOne.mockResolvedValue(openOfferRow());
        stageRosterRows({
          'owner-1': RosterRole.Owner,
          'target-1': RosterRole.Member,
        });

        const offer = await service.respondToOwnershipOffer(
          'offer-1',
          'target-1',
          false,
        );

        expect(offer.status).toBe(CommunityOwnershipOfferStatus.Declined);
        expect(communities.save).not.toHaveBeenCalled();
        expect(members.save).not.toHaveBeenCalled();
        expect(governanceLog.log).not.toHaveBeenCalled();
        expect(notifications.create).toHaveBeenCalledWith(
          'owner-1',
          NotificationType.CommunityOwnershipOfferDeclined,
          expect.objectContaining({ communitySlug: 'x' }),
          'target-1',
        );
      });

      it('404s an offer addressed to somebody else', async () => {
        expect(
          await refusalCode(
            service.respondToOwnershipOffer('offer-1', 'intruder', true),
          ),
        ).toBe('OWNERSHIP_OFFER_NOT_FOUND');
        expect(communities.save).not.toHaveBeenCalled();
      });

      it.each([
        CommunityOwnershipOfferStatus.Accepted,
        CommunityOwnershipOfferStatus.Declined,
      ])('refuses an offer already %s as answered', async (status) => {
        ownershipOffers.findOne.mockResolvedValue(openOfferRow({ status }));

        expect(
          await refusalCode(
            service.respondToOwnershipOffer('offer-1', 'target-1', true),
          ),
        ).toBe('OWNERSHIP_OFFER_ANSWERED');
      });

      it('refuses an offer the owner withdrew with its own code', async () => {
        ownershipOffers.findOne.mockResolvedValue(
          openOfferRow({ status: CommunityOwnershipOfferStatus.Cancelled }),
        );

        expect(
          await refusalCode(
            service.respondToOwnershipOffer('offer-1', 'target-1', true),
          ),
        ).toBe('OWNERSHIP_OFFER_CANCELLED');
        expect(communities.save).not.toHaveBeenCalled();
      });

      // A newer offer closes a lapsed one to `expired` on the send path.
      it('refuses an offer a newer offer closed as expired', async () => {
        ownershipOffers.findOne.mockResolvedValue(
          openOfferRow({ status: CommunityOwnershipOfferStatus.Expired }),
        );

        expect(
          await refusalCode(
            service.respondToOwnershipOffer('offer-1', 'target-1', true),
          ),
        ).toBe('OWNERSHIP_OFFER_EXPIRED');
      });

      it('names the owner cancel that won a race with the accept', async () => {
        ownershipOffers.findOne
          .mockResolvedValueOnce(openOfferRow())
          .mockResolvedValueOnce(
            openOfferRow({ status: CommunityOwnershipOfferStatus.Cancelled }),
          );
        ownershipOffers.update.mockResolvedValue({ affected: 0 });

        expect(
          await refusalCode(
            service.respondToOwnershipOffer('offer-1', 'target-1', true),
          ),
        ).toBe('OWNERSHIP_OFFER_CANCELLED');
        expect(communities.save).not.toHaveBeenCalled();
      });

      it('refuses an offer past its expiry', async () => {
        ownershipOffers.findOne.mockResolvedValue(
          openOfferRow({ expiresAt: new Date(Date.now() - DAY_MS) }),
        );

        expect(
          await refusalCode(
            service.respondToOwnershipOffer('offer-1', 'target-1', true),
          ),
        ).toBe('OWNERSHIP_OFFER_EXPIRED');
        expect(communities.save).not.toHaveBeenCalled();
      });

      it('refuses an accept once the community has changed hands', async () => {
        ownershipOffers.findOne.mockResolvedValue(openOfferRow());
        communities.findOne.mockResolvedValue({
          ...community,
          ownerId: 'someone-new',
        });
        stageRosterRows({ 'target-1': RosterRole.Member });

        expect(
          await refusalCode(
            service.respondToOwnershipOffer('offer-1', 'target-1', true),
          ),
        ).toBe('OWNERSHIP_OFFER_OWNER_CHANGED');
        // The flip ran first under the lock; the refusal rolls it back with
        // the transaction, and nothing about ownership moved.
        expect(communities.save).not.toHaveBeenCalled();
        expect(members.save).not.toHaveBeenCalled();
      });

      // R4 #4: `from_owner_id` is ON DELETE SET NULL, so an owner erased
      // after making the offer leaves it null, and an ownerless community
      // reads null as well. Null matching null must not hand the community
      // over.
      it('refuses an accept once the owner who made the offer was erased', async () => {
        ownershipOffers.findOne.mockResolvedValue(
          openOfferRow({ fromOwnerId: null }),
        );
        communities.findOne.mockResolvedValue({ ...community, ownerId: null });
        stageRosterRows({ 'target-1': RosterRole.Member });

        expect(
          await refusalCode(
            service.respondToOwnershipOffer('offer-1', 'target-1', true),
          ),
        ).toBe('OWNERSHIP_OFFER_OWNER_CHANGED');
        expect(communities.save).not.toHaveBeenCalled();
        expect(members.save).not.toHaveBeenCalled();
      });

      it('clears an open owner-review flag when an accept hands the community over', async () => {
        ownershipOffers.findOne.mockResolvedValue(openOfferRow());
        communities.findOne.mockResolvedValue({
          ...community,
          needsOwnerReviewAt: new Date('2026-11-01T00:00:00.000Z'),
        });
        stageRosterRows({
          'owner-1': RosterRole.Owner,
          'target-1': RosterRole.Member,
        });

        await service.respondToOwnershipOffer('offer-1', 'target-1', true);

        expect(communities.save).toHaveBeenCalledWith(
          expect.objectContaining({
            ownerId: 'target-1',
            needsOwnerReviewAt: null,
          }),
        );
      });

      // Two simultaneous accepts: the second waits on the community lock,
      // then finds the row already answered. The flip runs before the owner
      // and roster checks, so it is the flip that turns the second one away.
      it('turns the losing simultaneous accept away as already answered, ahead of the owner check', async () => {
        ownershipOffers.findOne.mockResolvedValue(openOfferRow());
        ownershipOffers.update.mockResolvedValue({ affected: 0 });
        communities.findOne.mockResolvedValue({
          ...community,
          ownerId: 'target-1',
        });

        expect(
          await refusalCode(
            service.respondToOwnershipOffer('offer-1', 'target-1', true),
          ),
        ).toBe('OWNERSHIP_OFFER_ANSWERED');
        expect(members.findOne).not.toHaveBeenCalled();
        expect(communities.save).not.toHaveBeenCalled();
      });

      it('refuses an accept from a member who has left the roster', async () => {
        ownershipOffers.findOne.mockResolvedValue(openOfferRow());
        stageRosterRows({ 'owner-1': RosterRole.Owner });

        expect(
          await refusalCode(
            service.respondToOwnershipOffer('offer-1', 'target-1', true),
          ),
        ).toBe('OWNERSHIP_OFFER_RECIPIENT_NOT_MEMBER');
        expect(communities.save).not.toHaveBeenCalled();
      });

      it('lets a member decline an offer whose owner has since changed', async () => {
        ownershipOffers.findOne.mockResolvedValue(openOfferRow());
        communities.findOne.mockResolvedValue({
          ...community,
          ownerId: 'someone-new',
        });

        const offer = await service.respondToOwnershipOffer(
          'offer-1',
          'target-1',
          false,
        );

        expect(offer.status).toBe(CommunityOwnershipOfferStatus.Declined);
      });

      it('loses a race with the owner cancelling and swaps nothing', async () => {
        ownershipOffers.findOne.mockResolvedValue(openOfferRow());
        ownershipOffers.update.mockResolvedValue({ affected: 0 });
        stageRosterRows({
          'owner-1': RosterRole.Owner,
          'target-1': RosterRole.Member,
        });

        expect(
          await refusalCode(
            service.respondToOwnershipOffer('offer-1', 'target-1', true),
          ),
        ).toBe('OWNERSHIP_OFFER_ANSWERED');
        expect(communities.save).not.toHaveBeenCalled();
      });
    });

    describe('listMyOwnershipOffers', () => {
      it('reads only open, unexpired offers addressed to the caller', async () => {
        ownershipOffers.find.mockResolvedValue([openOfferRow()]);
        communities.find.mockResolvedValue([{ ...community }]);
        members.find.mockResolvedValue([{ communityId: 'c1' }]);

        const offers = await service.listMyOwnershipOffers('target-1');

        expect(ownershipOffers.find).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({
              offereeId: 'target-1',
              status: CommunityOwnershipOfferStatus.Offered,
              expiresAt: expect.anything() as unknown,
            }) as unknown,
          }),
        );
        expect(offers).toEqual([
          expect.objectContaining({
            id: 'offer-1',
            communitySlug: 'x',
            communityName: 'X',
          }),
        ]);
      });

      it('skips an offer whose community no longer exists', async () => {
        ownershipOffers.find.mockResolvedValue([openOfferRow()]);
        communities.find.mockResolvedValue([]);

        expect(await service.listMyOwnershipOffers('target-1')).toEqual([]);
      });

      // R4 #3: the list shows only offers an accept would still honour, so
      // a reassignment, an orphan promotion, an erased owner, or the member
      // leaving or being banned each take the offer off the list.
      it('skips an offer whose community has changed hands since it was made', async () => {
        ownershipOffers.find.mockResolvedValue([openOfferRow()]);
        communities.find.mockResolvedValue([
          { ...community, ownerId: 'someone-new' },
        ]);
        members.find.mockResolvedValue([{ communityId: 'c1' }]);

        expect(await service.listMyOwnershipOffers('target-1')).toEqual([]);
      });

      it('skips an offer whose owner of record was erased', async () => {
        ownershipOffers.find.mockResolvedValue([
          openOfferRow({ fromOwnerId: null }),
        ]);
        communities.find.mockResolvedValue([{ ...community, ownerId: null }]);
        members.find.mockResolvedValue([{ communityId: 'c1' }]);

        expect(await service.listMyOwnershipOffers('target-1')).toEqual([]);
      });

      it('skips an offer once the member has left or been banned from the roster', async () => {
        ownershipOffers.find.mockResolvedValue([openOfferRow()]);
        communities.find.mockResolvedValue([{ ...community }]);
        members.find.mockResolvedValue([]);

        expect(await service.listMyOwnershipOffers('target-1')).toEqual([]);
        expect(members.find).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({
              userId: 'target-1',
            }) as unknown,
          }),
        );
      });
    });
  });

  describe('createTagRequest', () => {
    const community = { id: 'c1', slug: 'x', archivedAt: null };

    it('tells the community-tag-request queue that a suggestion landed', async () => {
      communities.findOne.mockResolvedValue(community);
      members.findOne.mockResolvedValue({
        role: RosterRole.Mod,
        userId: 'mod-1',
      });
      // `status` and `createdAt` are column defaults, so a real saved row
      // carries both; the response mapper reads them straight back out.
      tagRequests.save.mockResolvedValue({
        id: 'tag-request-1',
        communityId: 'c1',
        requestedByUserId: 'mod-1',
        label: 'polyamory',
        note: null,
        status: CommunityTagRequestStatus.Pending,
        createdAt: new Date('2026-08-01T00:00:00.000Z'),
      });

      await service.createTagRequest('x', 'mod-1', {
        label: 'polyamory',
        note: undefined,
      });

      expect(adminQueueNotifications.announce).toHaveBeenCalledWith(
        AdminQueueKey.CommunityTagRequests,
        'tag-request-1',
      );
    });

    it('tells nobody when the requester is not an owner or mod', async () => {
      communities.findOne.mockResolvedValue(community);
      members.findOne.mockResolvedValue(null);

      await expect(
        service.createTagRequest('x', 'outsider-1', {
          label: 'polyamory',
          note: undefined,
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);

      expect(tagRequests.save).not.toHaveBeenCalled();
      expect(adminQueueNotifications.announce).not.toHaveBeenCalled();
    });

    // Existence-oracle fix: `loadOr404` then `assertOwnerOrMod` with no tier
    // check between them, so a real `private` slug used to answer 403
    // (confirming it exists) where an unknown slug answered 404.
    it('404s a private community for a non-member, not 403', async () => {
      communities.findOne.mockResolvedValue({
        ...community,
        accessTier: AccessTier.Private,
      });
      members.findOne.mockResolvedValue(null);

      const error: unknown = await service
        .createTagRequest('x', 'stranger', {
          label: 'polyamory',
          note: undefined,
        })
        .catch((thrown: unknown) => thrown);

      expect(error).toBeInstanceOf(NotFoundException);
      expect(error).not.toBeInstanceOf(ForbiddenException);
      expect(tagRequests.save).not.toHaveBeenCalled();
    });

    it('leaves a public-tier community unaffected: a non-member still gets ForbiddenException', async () => {
      communities.findOne.mockResolvedValue({
        ...community,
        accessTier: AccessTier.Public,
      });
      members.findOne.mockResolvedValue(null);

      await expect(
        service.createTagRequest('x', 'stranger', {
          label: 'polyamory',
          note: undefined,
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  // PRD-150. The owner who filed a suggestion could see nothing at all
  // afterwards; this is the read that closes that loop. Reading it still
  // changes no vocabulary: `COMMUNITY_TAGS` stays a hardcoded array.
  describe('listTagRequests', () => {
    const community = {
      id: 'c1',
      slug: 'x',
      archivedAt: null,
      accessTier: AccessTier.Request,
    };
    const requestRow = {
      id: 'tag-request-1',
      communityId: 'c1',
      requestedByUserId: 'mod-1',
      label: 'polyamory',
      note: 'three of us asked for it',
      status: CommunityTagRequestStatus.Resolved,
      createdAt: new Date('2026-08-01T00:00:00.000Z'),
      resolvedAt: new Date('2026-08-04T00:00:00.000Z'),
      resolvedByUserId: 'admin-1',
    };

    it('returns the log for this community only, newest first and capped', async () => {
      communities.findOne.mockResolvedValue(community);
      members.findOne.mockResolvedValue({
        role: RosterRole.CoOwner,
        userId: 'co-owner-1',
      });
      tagRequests.find.mockResolvedValue([requestRow]);
      profiles.find.mockResolvedValue([
        {
          userId: 'mod-1',
          slug: 'ines',
          firstName: 'Ines',
          lastName: 'Rocha',
          pronouns: 'ela/dela',
          avatarUrl: null,
          photoVisible: true,
        },
      ]);

      const result = await service.listTagRequests('x', 'co-owner-1');

      expect(tagRequests.find).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { communityId: 'c1' },
          order: { createdAt: 'DESC', id: 'DESC' },
          take: DEFAULT_LIST_LIMIT,
        }),
      );
      expect(result.items).toEqual([
        {
          id: 'tag-request-1',
          label: 'polyamory',
          note: 'three of us asked for it',
          status: CommunityTagRequestStatus.Resolved,
          createdAt: '2026-08-01T00:00:00.000Z',
          resolvedAt: '2026-08-04T00:00:00.000Z',
          requestedBy: {
            slug: 'ines',
            firstName: 'Ines',
            lastName: 'Rocha',
            pronouns: 'ela/dela',
            avatarUrl: null,
          },
        },
      ]);
    });

    it('resolves every requester in ONE lookup, never one per row', async () => {
      communities.findOne.mockResolvedValue(community);
      members.findOne.mockResolvedValue({
        role: RosterRole.Mod,
        userId: 'mod-1',
      });
      tagRequests.find.mockResolvedValue([
        requestRow,
        { ...requestRow, id: 'tag-request-2', requestedByUserId: 'mod-2' },
        { ...requestRow, id: 'tag-request-3', requestedByUserId: 'mod-1' },
      ]);

      await service.listTagRequests('x', 'mod-1');

      expect(profiles.find).toHaveBeenCalledTimes(1);
    });

    it('refuses a plain member', async () => {
      communities.findOne.mockResolvedValue(community);
      members.findOne.mockResolvedValue({
        role: RosterRole.Member,
        userId: 'member-1',
      });

      await expect(
        service.listTagRequests('x', 'member-1'),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(tagRequests.find).not.toHaveBeenCalled();
    });

    // The staff READ resolver: a live community only (an archived slug
    // 404s), and staff keep reading a taken-down one.
    it('reads a live community only, through the staff read resolver', async () => {
      communities.findOne.mockResolvedValue(community);
      members.findOne.mockResolvedValue({ role: RosterRole.Mod });

      await service.listTagRequests('x', 'mod-1');

      expect(communities.findOne).toHaveBeenCalledWith({
        where: { slug: 'x', archivedAt: IsNull() },
      });
    });

    it('keeps the log readable to staff of a taken-down community', async () => {
      communities.findOne.mockResolvedValue(community);
      members.findOne.mockResolvedValue({ role: RosterRole.Mod });
      contentModeration.stateFor.mockResolvedValue({
        hidden: true,
        removed: false,
      });

      await expect(service.listTagRequests('x', 'mod-1')).resolves.toEqual({
        items: [],
      });
    });
  });

  // PRD-148. A request filed by mistake used to be unleavable: the hero showed
  // a disabled "Requested" button, and the only way out was a decline that
  // would have written a 30 or 180 day reapply lock.
  describe('withdrawMyJoinRequest', () => {
    const community = {
      id: 'c1',
      slug: 'x',
      accessTier: AccessTier.Request,
      archivedAt: null,
    };

    it('deletes only the pending row belonging to the caller, and tells nobody', async () => {
      communities.findOne.mockResolvedValue(community);

      await service.withdrawMyJoinRequest('x', 'applicant-1');

      expect(joinRequests.delete).toHaveBeenCalledWith({
        communityId: 'c1',
        userId: 'applicant-1',
        status: JoinRequestStatus.Pending,
      });
      // Silent by design: nobody acted on the request, so there is nothing to
      // retract and no reason to tell the room she changed her mind.
      expect(notifications.createForRecipients).not.toHaveBeenCalled();
      expect(notifications.create).not.toHaveBeenCalled();
    });

    // The point of deleting rather than adding a fourth status: a withdrawal
    // writes no `reapplyAfter`, so the member may apply again at once.
    it('leaves no reapply lock behind', async () => {
      communities.findOne.mockResolvedValue(community);

      await service.withdrawMyJoinRequest('x', 'applicant-1');

      expect(joinRequests.save).not.toHaveBeenCalled();
      expect(joinRequests.createQueryBuilder).not.toHaveBeenCalled();
    });

    it('answers a second tap with 204 rather than an error', async () => {
      communities.findOne.mockResolvedValue(community);
      joinRequests.delete.mockResolvedValue({ affected: 0 });
      members.findOne.mockResolvedValue(null);
      joinRequests.findOne.mockResolvedValue(null);

      await expect(
        service.withdrawMyJoinRequest('x', 'applicant-1'),
      ).resolves.toBeUndefined();
    });

    it('says so when the request was approved first', async () => {
      communities.findOne.mockResolvedValue(community);
      joinRequests.delete.mockResolvedValue({ affected: 0 });
      members.findOne.mockResolvedValue({
        role: RosterRole.Member,
        userId: 'applicant-1',
      });
      joinRequests.findOne.mockResolvedValue(null);

      await expect(
        service.withdrawMyJoinRequest('x', 'applicant-1'),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('says so when a decline landed first, and carries the reapply date', async () => {
      communities.findOne.mockResolvedValue(community);
      joinRequests.delete.mockResolvedValue({ affected: 0 });
      members.findOne.mockResolvedValue(null);
      joinRequests.findOne.mockResolvedValue({
        id: 'jr-1',
        status: JoinRequestStatus.Declined,
        reapplyAfter: new Date('2026-10-01T00:00:00.000Z'),
      });

      await expect(
        service.withdrawMyJoinRequest('x', 'applicant-1'),
      ).rejects.toMatchObject({
        response: {
          code: 'JOIN_REQUEST_ALREADY_ANSWERED',
          reapplyAfter: '2026-10-01T00:00:00.000Z',
        },
      });
    });

    // The existence posture `getBySlug` draws: a private community is never
    // confirmed to somebody with no standing in it.
    it('404s a private community for a caller with no request and no roster row', async () => {
      communities.findOne.mockResolvedValue({
        ...community,
        accessTier: AccessTier.Private,
      });
      members.findOne.mockResolvedValue(null);
      joinRequests.findOne.mockResolvedValue(null);

      await expect(
        service.withdrawMyJoinRequest('x', 'stranger-1'),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(joinRequests.delete).not.toHaveBeenCalled();
    });
  });

  // Subcommunities ("spaces"). A space is a `Community` row with `parentId`
  // set; roles inside it are effective roles (parent staff inherit standing),
  // and a parent's leave, ban, freeze, archive and tier change cascade onto
  // its spaces through `SubcommunityCascadeService`.
  describe('spaces', () => {
    // A uuid, so the parent's avatar can be addressed by reference (SEC-04).
    const PARENT_ID = 'eeeeeeee-1111-4111-8111-eeeeeeeeeeee';
    const SPACE_ID = 'space-1';
    const sharedFields = {
      type: CommunityType.Social,
      tagline: 't',
      purpose: 'purpose',
      whoFor: 'who',
      rosterVisible: true,
      features: [],
      rules: [],
      rulesVersion: 1,
      requiresSecondVouch: false,
      isPubliclyListed: false,
      archivedAt: null as Date | null,
      frozenAt: null as Date | null,
      frozenReason: null as CommunityFrozenReason | null,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    };
    const parentRow = (overrides: Record<string, unknown> = {}) => ({
      ...sharedFields,
      id: PARENT_ID,
      slug: 'parent',
      name: 'Parent',
      ref: 'QP-C-0001',
      parentId: null as string | null,
      ownerId: 'parent-owner' as string | null,
      accessTier: AccessTier.Public,
      ...overrides,
    });
    const spaceRow = (overrides: Record<string, unknown> = {}) => ({
      ...sharedFields,
      id: SPACE_ID,
      slug: 'space',
      name: 'Space',
      ref: 'QP-C-0002',
      parentId: PARENT_ID as string | null,
      ownerId: 'space-owner' as string | null,
      accessTier: AccessTier.Request,
      ...overrides,
    });

    // `findOne` answers by id or slug, so the space and its parent resolve
    // independently whichever order the service asks in.
    const stageCommunities = (...rows: { id: string; slug: string }[]) => {
      communities.findOne.mockImplementation(
        ({ where }: { where: { id?: string; slug?: string } }) =>
          Promise.resolve(
            rows.find(
              (row) =>
                (where.id !== undefined && row.id === where.id) ||
                (where.slug !== undefined && row.slug === where.slug),
            ) ?? null,
          ),
      );
    };
    // Roster rows keyed by community id, then user id.
    const stageRoster = (
      rolesByCommunity: Record<string, Record<string, RosterRole>>,
    ) => {
      members.findOne.mockImplementation(
        ({ where }: { where: { communityId: string; userId: string } }) => {
          const role = rolesByCommunity[where.communityId]?.[where.userId];
          return Promise.resolve(
            role
              ? {
                  id: `row-${where.communityId}-${where.userId}`,
                  communityId: where.communityId,
                  userId: where.userId,
                  role,
                }
              : null,
          );
        },
      );
    };
    const stageMemberSlug = (memberSlug: string, userId: string) => {
      const lookupQuery = qbStub();
      lookupQuery.getMany!.mockResolvedValue([{ slug: memberSlug, userId }]);
      profiles.createQueryBuilder.mockReturnValue(lookupQuery);
    };

    describe('getBySlug', () => {
      it('leaves the key off for a space owner and for parent staff in the space', async () => {
        stageCommunities(spaceRow(), parentRow());
        // A space's owner also sits on the parent's roster: a space grants
        // no standing to anyone off the parent (`resolveEffectiveRole`).
        stageRoster({
          [SPACE_ID]: { 'space-owner': RosterRole.Owner },
          [PARENT_ID]: {
            'parent-owner': RosterRole.Owner,
            'space-owner': RosterRole.Member,
          },
        });

        const ownerDetail = await service.getBySlug('space', 'space-owner');
        const parentStaffDetail = await service.getBySlug(
          'space',
          'parent-owner',
        );

        expect(ownerDetail.myRole).toBe(RosterRole.Owner);
        expect(Object.keys(ownerDetail)).not.toContain('setupChecklist');
        expect(Object.keys(parentStaffDetail)).not.toContain('setupChecklist');
        expect(members.count).not.toHaveBeenCalled();
        expect(posts.count).not.toHaveBeenCalled();
      });

      it('403s a parent member with no row in a request-tier space, with the members-only code', async () => {
        stageCommunities(spaceRow(), parentRow());
        stageRoster({ [PARENT_ID]: { 'member-1': RosterRole.Member } });

        const error: unknown = await service
          .getBySlug('space', 'member-1')
          .catch((thrown: unknown) => thrown);

        expect(error).toBeInstanceOf(ForbiddenException);
        expect((error as ForbiddenException).getResponse()).toEqual(
          expect.objectContaining({ code: COMMUNITY_MEMBERS_ONLY_CODE }),
        );
      });

      it('serves the detail to a parent mod, who inherits mod in the space', async () => {
        stageCommunities(spaceRow(), parentRow());
        stageRoster({ [PARENT_ID]: { 'mod-1': RosterRole.Mod } });

        const detail = await service.getBySlug('space', 'mod-1');

        expect(detail.myRole).toBe(RosterRole.Mod);
      });

      it('404s a private space for a parent member outside it', async () => {
        stageCommunities(
          spaceRow({ accessTier: AccessTier.Private }),
          parentRow(),
        );
        stageRoster({ [PARENT_ID]: { 'member-1': RosterRole.Member } });

        await expect(
          service.getBySlug('space', 'member-1'),
        ).rejects.toBeInstanceOf(NotFoundException);
      });

      it("a space's detail carries the parent summary and inherits its rules, with isMember true off the viewer's own parent roster row", async () => {
        stageCommunities(
          spaceRow({ rules: ['Space-only rule'] }),
          parentRow({
            name: 'Parent Name',
            avatarImageUrl:
              'community-avatars/11111111-2222-4333-8444-555555555555/66666666-7777-4888-8999-aaaaaaaaaaaa.jpg',
            rules: ['Be kind', 'No spam'],
            rulesVersion: 3,
          }),
        );
        stageRoster({
          [PARENT_ID]: { 'member-1': RosterRole.Member },
          [SPACE_ID]: { 'member-1': RosterRole.Member },
        });

        const detail = await service.getBySlug('space', 'member-1');

        expect(detail.parent).toEqual({
          slug: 'parent',
          name: 'Parent Name',
          // SEC-04: the parent's avatar goes by the community's reference, so
          // the uploader id in its key stays on the server.
          avatarImageUrl: `https://api.test/files/communities/${PARENT_ID}/avatar?v=${mediaReferenceVersion('community-avatars/11111111-2222-4333-8444-555555555555/66666666-7777-4888-8999-aaaaaaaaaaaa.jpg', `communities/${PARENT_ID}/avatar`)}`,
          isMember: true,
        });
        expect(detail.inheritedRules).toEqual({
          rules: ['Be kind', 'No spam'],
          rulesVersion: 3,
        });
        // The space's own `rules` are untouched by the parent's.
        expect(detail.rules).toEqual(['Space-only rule']);
        expect(detail.subcommunityCount).toBe(0);
      });

      it('marks parent.isMember false for a viewer with a space roster row but no roster row of their own on the parent', async () => {
        // A public space: a leftover space row grants no effective role
        // without a parent seat, so a gated tier would answer Members only
        // before the detail is built.
        stageCommunities(
          spaceRow({ accessTier: AccessTier.Public }),
          parentRow(),
        );
        // A MOD row on the space itself; nothing on the parent roster.
        stageRoster({ [SPACE_ID]: { 'space-mod-1': RosterRole.Mod } });

        const detail = await service.getBySlug('space', 'space-mod-1');

        expect(detail.myRole).toBeNull();
        expect(detail.parent?.isMember).toBe(false);
      });
    });

    describe('join', () => {
      it('403s with PARENT_MEMBERSHIP_REQUIRED for a caller outside the parent', async () => {
        stageCommunities(spaceRow(), parentRow());
        stageRoster({});

        const error: unknown = await service
          .join('space', 'stranger', {})
          .catch((thrown: unknown) => thrown);

        expect(error).toBeInstanceOf(ForbiddenException);
        expect((error as ForbiddenException).getResponse()).toEqual(
          expect.objectContaining({ code: PARENT_MEMBERSHIP_REQUIRED_CODE }),
        );
        expect(joinRequests.save).not.toHaveBeenCalled();
      });

      it('refuses a caller banned in the parent, checked against the parent id', async () => {
        stageCommunities(spaceRow(), parentRow());
        stageRoster({});
        bans.findOne.mockImplementation(
          ({ where }: { where: { communityId: string } }) =>
            Promise.resolve(
              where.communityId === PARENT_ID
                ? {
                    id: 'ban-1',
                    communityId: PARENT_ID,
                    userId: 'banned-1',
                    reason: 'Harassment',
                    expiresAt: null,
                    ruleText: null,
                  }
                : null,
            ),
        );

        const error: unknown = await service
          .join('space', 'banned-1', {})
          .catch((thrown: unknown) => thrown);

        expect(error).toBeInstanceOf(ForbiddenException);
        expect((error as ForbiddenException).getResponse()).toEqual(
          expect.objectContaining({ code: 'BANNED_FROM_COMMUNITY' }),
        );
        expect(bans.findOne).toHaveBeenCalledWith({
          where: { communityId: PARENT_ID, userId: 'banned-1' },
        });
      });

      it('404s a space under a parent taken down by moderation, like getBySlug', async () => {
        stageCommunities(spaceRow(), parentRow());
        stageRoster({});
        contentModeration.stateFor.mockImplementation(
          (_subjectType: string, subjectSlug: string) =>
            Promise.resolve({
              hidden: subjectSlug === 'parent',
              removed: false,
            }),
        );

        const error: unknown = await service
          .join('space', 'stranger', {})
          .catch((thrown: unknown) => thrown);

        expect(error).toBeInstanceOf(NotFoundException);
        expect(error).not.toBeInstanceOf(ForbiddenException);
      });

      it('404s a space under an archived parent', async () => {
        stageCommunities(
          spaceRow(),
          parentRow({ archivedAt: new Date('2026-01-02T00:00:00.000Z') }),
        );
        stageRoster({});

        await expect(
          service.join('space', 'stranger', {}),
        ).rejects.toBeInstanceOf(NotFoundException);
      });
    });

    describe('removeMember', () => {
      it('clears the member from every space when they leave the parent', async () => {
        stageCommunities(parentRow());
        stageRoster({ [PARENT_ID]: { 'member-1': RosterRole.Member } });
        stageMemberSlug('member-slug', 'member-1');

        await service.removeMember('parent', 'member-1', 'member-slug');

        expect(
          subcommunityCascade.removeParentMemberFromSpaces,
        ).toHaveBeenCalledWith(
          manager,
          expect.objectContaining({ id: PARENT_ID }),
          'member-1',
        );
      });

      it('clears the member from every space when a parent mod bans them', async () => {
        stageCommunities(parentRow());
        stageRoster({
          [PARENT_ID]: {
            'member-1': RosterRole.Member,
            'mod-1': RosterRole.Mod,
          },
        });
        stageMemberSlug('member-slug', 'member-1');
        // The read-back `barReturn` does after the insert.
        bans.findOne.mockResolvedValue({
          userId: 'member-1',
          reason: 'Harassment',
          expiresAt: null,
          ruleIndex: null,
          ruleVersion: null,
          ruleText: null,
        });

        await service.removeMember('parent', 'mod-1', 'member-slug', {
          reason: 'Harassment',
        });

        expect(
          subcommunityCascade.removeParentMemberFromSpaces,
        ).toHaveBeenCalledWith(
          manager,
          expect.objectContaining({ id: PARENT_ID }),
          'member-1',
        );
        expect(governanceLog.log).toHaveBeenCalledWith(
          expect.objectContaining({
            communityId: PARENT_ID,
            action: GovernanceLogAction.MemberBanned,
          }),
        );
      });

      it('leaves other spaces alone when a member leaves a space', async () => {
        stageCommunities(spaceRow(), parentRow());
        stageRoster({
          [SPACE_ID]: { 'member-1': RosterRole.Member },
          [PARENT_ID]: { 'member-1': RosterRole.Member },
        });
        stageMemberSlug('member-slug', 'member-1');

        await service.removeMember('space', 'member-1', 'member-slug');

        expect(members.delete).toHaveBeenCalledWith({
          id: `row-${SPACE_ID}-member-1`,
        });
        expect(
          subcommunityCascade.removeParentMemberFromSpaces,
        ).not.toHaveBeenCalled();
      });

      // The reassignment itself (owner upsert, ownerless parent) is pinned in
      // `subcommunity-cascade.service.spec.ts`; here, what the caller does
      // with the cascade's answer after commit.
      it("logs the hand-over of a space the leaving member owned to the parent's owner", async () => {
        stageCommunities(parentRow());
        stageRoster({ [PARENT_ID]: { 'space-owner': RosterRole.Member } });
        stageMemberSlug('space-owner-slug', 'space-owner');
        subcommunityCascade.removeParentMemberFromSpaces.mockResolvedValue({
          removedSpaceIds: [SPACE_ID],
          reassignedSpaceIds: [SPACE_ID],
        });

        await service.removeMember('parent', 'space-owner', 'space-owner-slug');

        expect(governanceLog.log).toHaveBeenCalledWith(
          expect.objectContaining({
            communityId: SPACE_ID,
            action: GovernanceLogAction.OwnershipTransferred,
            targetUserId: 'parent-owner',
            metadata: {
              reason: 'parent_cascade',
              previousOwnerId: 'space-owner',
            },
          }),
        );
      });

      it('emits a member-left event for the parent and every space the cascade cleared', async () => {
        stageCommunities(parentRow());
        stageRoster({ [PARENT_ID]: { 'member-1': RosterRole.Member } });
        stageMemberSlug('member-slug', 'member-1');
        subcommunityCascade.removeParentMemberFromSpaces.mockResolvedValue({
          removedSpaceIds: [SPACE_ID],
          reassignedSpaceIds: [],
        });

        await service.removeMember('parent', 'member-1', 'member-slug');

        expect(eventEmitter.emit).toHaveBeenCalledWith(COMMUNITY_MEMBER_LEFT, {
          communityId: PARENT_ID,
          userId: 'member-1',
        });
        expect(eventEmitter.emit).toHaveBeenCalledWith(COMMUNITY_MEMBER_LEFT, {
          communityId: SPACE_ID,
          userId: 'member-1',
        });
      });
    });

    describe('update', () => {
      it('400s a space tier more open than the parent, with SUBCOMMUNITY_TIER_TOO_OPEN', async () => {
        stageCommunities(
          spaceRow({ accessTier: AccessTier.Request }),
          parentRow({ accessTier: AccessTier.Request }),
        );
        stageRoster({
          [SPACE_ID]: { 'space-owner': RosterRole.Owner },
          [PARENT_ID]: { 'space-owner': RosterRole.Member },
        });

        const error: unknown = await service
          .update('space', 'space-owner', { accessTier: AccessTier.Public })
          .catch((thrown: unknown) => thrown);

        expect(error).toBeInstanceOf(BadRequestException);
        expect((error as BadRequestException).getResponse()).toEqual(
          expect.objectContaining({ code: SUBCOMMUNITY_TIER_TOO_OPEN_CODE }),
        );
        expect(communities.save).not.toHaveBeenCalled();
      });

      it('400s a request to publicly list a space', async () => {
        stageCommunities(spaceRow(), parentRow());
        stageRoster({
          [SPACE_ID]: { 'space-owner': RosterRole.Owner },
          [PARENT_ID]: { 'space-owner': RosterRole.Member },
        });

        await expect(
          service.update('space', 'space-owner', { isPubliclyListed: true }),
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(communities.save).not.toHaveBeenCalled();
      });

      it('raises spaces left more open than a parent that got stricter, one log entry each', async () => {
        stageCommunities(parentRow({ accessTier: AccessTier.Public }));
        stageRoster({ [PARENT_ID]: { 'parent-owner': RosterRole.Owner } });
        subcommunityCascade.raiseSpaceTiers.mockResolvedValue([
          { id: SPACE_ID, from: AccessTier.Public },
          { id: 'space-2', from: AccessTier.Request },
        ]);

        await service.update('parent', 'parent-owner', {
          accessTier: AccessTier.Invite,
        });

        expect(subcommunityCascade.raiseSpaceTiers).toHaveBeenCalledWith(
          manager,
          PARENT_ID,
          AccessTier.Invite,
        );
        for (const [spaceId, fromTier] of [
          [SPACE_ID, AccessTier.Public],
          ['space-2', AccessTier.Request],
        ]) {
          expect(governanceLog.log).toHaveBeenCalledWith(
            expect.objectContaining({
              communityId: spaceId,
              action: GovernanceLogAction.SubcommunityTierRaised,
              metadata: {
                from: fromTier,
                to: AccessTier.Invite,
                parentId: PARENT_ID,
              },
            }),
          );
        }
      });

      it('raises nothing when a parent gets more open', async () => {
        stageCommunities(parentRow({ accessTier: AccessTier.Invite }));
        stageRoster({ [PARENT_ID]: { 'parent-owner': RosterRole.Owner } });

        await service.update('parent', 'parent-owner', {
          accessTier: AccessTier.Public,
        });

        expect(subcommunityCascade.raiseSpaceTiers).not.toHaveBeenCalled();
      });

      it('refuses a dismissal on a space with the space reason code and writes nothing', async () => {
        stageCommunities(spaceRow(), parentRow());
        stageRoster({
          [SPACE_ID]: { 'space-owner': RosterRole.Owner },
          [PARENT_ID]: { 'space-owner': RosterRole.Member },
        });

        const error: unknown = await service
          .update('space', 'space-owner', {
            tagline: 'new tagline',
            setupChecklistDismissed: true,
          })
          .catch((thrown: unknown) => thrown);

        expect(error).toBeInstanceOf(BadRequestException);
        expect((error as BadRequestException).getResponse()).toEqual(
          expect.objectContaining({
            code: SETUP_CHECKLIST_UNAVAILABLE_FOR_SPACES_CODE,
          }),
        );
        expect(communities.save).not.toHaveBeenCalled();
        expect(manager.query).not.toHaveBeenCalledWith(
          MARK_SETUP_CHECKLIST_DISMISSED_SQL,
          expect.anything(),
        );
      });
    });

    describe('freeze and unfreeze', () => {
      it('freezes every space with the parent and logs each one', async () => {
        stageCommunities(parentRow());
        stageRoster({ [PARENT_ID]: { 'parent-owner': RosterRole.Owner } });
        communities.createQueryBuilder.mockReturnValue(updateQbStub());
        subcommunityCascade.freezeSpaces.mockResolvedValue([SPACE_ID]);

        await service.freeze('parent', 'parent-owner');

        expect(subcommunityCascade.freezeSpaces).toHaveBeenCalledWith(
          manager,
          PARENT_ID,
          'parent-owner',
        );
        expect(governanceLog.log).toHaveBeenCalledWith(
          expect.objectContaining({
            communityId: SPACE_ID,
            action: GovernanceLogAction.Frozen,
            metadata: { reason: 'parent_frozen' },
          }),
        );
      });

      it("409s the space's own staff lifting a freeze inherited from the parent", async () => {
        stageCommunities(
          spaceRow({
            frozenAt: new Date('2026-01-02T00:00:00.000Z'),
            frozenReason: CommunityFrozenReason.ParentFrozen,
          }),
          parentRow(),
        );
        stageRoster({
          [SPACE_ID]: { 'space-owner': RosterRole.Owner },
          [PARENT_ID]: { 'space-owner': RosterRole.Member },
        });

        await expect(
          service.unfreeze('space', 'space-owner'),
        ).rejects.toBeInstanceOf(ConflictException);
        expect(communities.save).not.toHaveBeenCalled();
      });
    });

    describe('ownership offers', () => {
      it("lets the parent's owner offer a space, recording the space's current owner as the owner of record", async () => {
        stageCommunities(spaceRow(), parentRow());
        stageRoster({
          [SPACE_ID]: {
            'space-owner': RosterRole.Owner,
            'member-1': RosterRole.Member,
          },
          [PARENT_ID]: {
            'parent-owner': RosterRole.Owner,
            'space-owner': RosterRole.Member,
            'member-1': RosterRole.Member,
          },
        });
        stageMemberSlug('member-slug', 'member-1');

        await service.offerOwnership('space', 'parent-owner', 'member-slug');

        expect(ownershipOffers.save).toHaveBeenCalledWith(
          expect.objectContaining({
            communityId: SPACE_ID,
            offereeId: 'member-1',
            offeredByUserId: 'parent-owner',
            fromOwnerId: 'space-owner',
          }),
        );
        expect(communities.save).not.toHaveBeenCalled();
      });

      it("on accept, demotes the space's current owner before promoting the member and tells both owners", async () => {
        stageCommunities(spaceRow(), parentRow());
        stageRoster({
          [SPACE_ID]: {
            'space-owner': RosterRole.Owner,
            'member-1': RosterRole.Member,
          },
          [PARENT_ID]: { 'parent-owner': RosterRole.Owner },
        });
        ownershipOffers.findOne.mockResolvedValue({
          id: 'offer-1',
          communityId: SPACE_ID,
          offereeId: 'member-1',
          offeredByUserId: 'parent-owner',
          fromOwnerId: 'space-owner',
          status: CommunityOwnershipOfferStatus.Offered,
          offeredAt: new Date(Date.now() - 60_000),
          expiresAt: new Date(Date.now() + 60_000),
          respondedAt: null,
        });
        const savedRows = captureSavedRosterRows();

        await service.respondToOwnershipOffer('offer-1', 'member-1', true);

        expect(communities.save).toHaveBeenCalledWith(
          expect.objectContaining({ id: SPACE_ID, ownerId: 'member-1' }),
        );
        const demotionIndex = savedRows.findIndex(
          (row) =>
            row.id === `row-${SPACE_ID}-space-owner` &&
            row.role === RosterRole.Mod,
        );
        const promotionIndex = savedRows.findIndex(
          (row) =>
            row.id === `row-${SPACE_ID}-member-1` &&
            row.role === RosterRole.Owner,
        );
        // Demoted before the promotion, so the one-owner index holds.
        expect(demotionIndex).toBeGreaterThanOrEqual(0);
        expect(promotionIndex).toBeGreaterThan(demotionIndex);
        expect(governanceLog.log).toHaveBeenCalledWith(
          expect.objectContaining({
            communityId: SPACE_ID,
            actorUserId: 'parent-owner',
            action: GovernanceLogAction.OwnershipTransferred,
            targetUserId: 'member-1',
            metadata: {
              fromOwnerId: 'space-owner',
              ownershipOfferId: 'offer-1',
            },
          }),
        );
        expect(notifications.create).toHaveBeenCalledTimes(2);
        for (const recipientId of ['space-owner', 'parent-owner']) {
          expect(notifications.create).toHaveBeenCalledWith(
            recipientId,
            NotificationType.CommunityOwnershipTransferred,
            expect.objectContaining({ youAreNowOwner: false }),
            'member-1',
          );
        }
      });

      it("refuses the space's own mod", async () => {
        stageCommunities(spaceRow(), parentRow());
        stageRoster({
          [SPACE_ID]: { 'mod-1': RosterRole.Mod },
          [PARENT_ID]: { 'mod-1': RosterRole.Member },
        });

        await expect(
          service.offerOwnership('space', 'mod-1', 'member-slug'),
        ).rejects.toBeInstanceOf(ForbiddenException);
      });
    });

    describe('archive', () => {
      it('archives every space with the parent', async () => {
        stageCommunities(parentRow());
        stageRoster({ [PARENT_ID]: { 'parent-owner': RosterRole.Owner } });

        await service.archive('parent', 'parent-owner');

        expect(subcommunityCascade.archiveSpaces).toHaveBeenCalledWith(
          manager,
          PARENT_ID,
          expect.any(Date),
        );
      });

      it("lets the parent's owner archive a space", async () => {
        stageCommunities(spaceRow(), parentRow());
        stageRoster({ [PARENT_ID]: { 'parent-owner': RosterRole.Owner } });

        const detail = await service.archive('space', 'parent-owner');

        expect(detail.myRole).toBe(RosterRole.CoOwner);
        expect(communities.save).toHaveBeenCalledWith(
          expect.objectContaining({
            id: SPACE_ID,
            archivedAt: expect.any(Date) as unknown,
          }),
        );
        expect(subcommunityCascade.archiveSpaces).not.toHaveBeenCalled();
      });
    });
  });
});
