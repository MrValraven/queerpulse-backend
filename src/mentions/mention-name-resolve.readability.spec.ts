import { FindOperator, Repository } from 'typeorm';
import {
  AccessTier,
  Community,
} from '../communities/entities/community.entity';
import {
  CommunityMember,
  RosterRole,
} from '../communities/entities/community-member.entity';
import { Event } from '../events/entities/event.entity';
import { EventCohost } from '../events/entities/event-cohost.entity';
import { EventAudienceGateService } from '../events/event-audience-gate.service';
import { ForumThread } from '../forum/entities/forum-thread.entity';
import { Listing } from '../listings/entities/listing.entity';
import { ConversationParticipant } from '../messaging/entities/conversation-participant.entity';
import { Conversation } from '../messaging/entities/conversation.entity';
import { ContentModerationService } from '../content-moderation/content-moderation.service';
import { BlockFilterService } from '../social/block-filter.service';
import { HiddenFromService } from '../social/hidden-from.service';
import { Profile } from '../users/entities/profile.entity';
import { MentionNameResolveService } from './mention-name-resolve.service';

/**
 * U10: a `t/slug` resolves to its title only for a viewer who could open the
 * thread, by the same gates the mention fan-out uses: the forum's publish gate
 * (scheduled, pending and rejected threads name themselves to their author
 * alone) and the thread's community audience (global and cross-posted threads
 * are open to everyone; a gated community or a space names its threads to its
 * effective roster). SEC-169 adds the thread page's community closures: a
 * takedown, an archive, a closed space parent and a missing community row
 * close a thread, a cross-posted one included, and platform staff pass the
 * whole community gate. SEC-172 adds the page's author check: a viewer
 * blocked either way with the thread's named author gets no title, the same
 * answer an unknown slug gets, while an anonymous, non-official thread and an
 * erased author are not block-gated. SEC-174 holds a `c/slug` to the gates
 * of the community's own page: takedown, archive, closed space parent and the
 * private tier, by the effective role, with the platform staff bypass. The
 * fakes honour the `where` filters the service sends.
 */

const PAST = new Date('2020-01-01T00:00:00.000Z');
const FUTURE = new Date('2999-01-01T00:00:00.000Z');
// ENG-765: a community archived at ARCHIVED_AT holds a thread due after it
// that has not announced itself yet.
const BEFORE_ARCHIVE = new Date('2023-01-01T00:00:00.000Z');
const ARCHIVED_AT = new Date('2024-01-01T00:00:00.000Z');
const AFTER_ARCHIVE = new Date('2025-01-01T00:00:00.000Z');

const VIEWER_ID = 'viewer-1';
const AUTHOR_ID = 'author-1';

function community(
  fields: Partial<Community> & Pick<Community, 'id' | 'slug'>,
): Community {
  return {
    name: `Name of ${fields.slug}`,
    accessTier: AccessTier.Public,
    parentId: null,
    archivedAt: null,
    ...fields,
  } as Community;
}

function thread(
  fields: Partial<ForumThread> & Pick<ForumThread, 'slug'>,
): ForumThread {
  return {
    id: `id-${fields.slug}`,
    title: `Title of ${fields.slug}`,
    authorId: AUTHOR_ID,
    communityId: null,
    crossPosted: false,
    publishedAt: PAST,
    fannedOutAt: PAST,
    reviewState: null,
    deletedAt: null,
    isAnonymous: false,
    isOfficial: false,
    ...fields,
  } as ForumThread;
}

const COMMUNITIES: Community[] = [
  community({
    id: 'community-private',
    slug: 'private-circle',
    accessTier: AccessTier.Private,
  }),
  community({ id: 'community-public', slug: 'public-square' }),
  community({
    id: 'community-archived',
    slug: 'archived-square',
    archivedAt: PAST,
  }),
  community({ id: 'community-parent', slug: 'parent-circle' }),
  community({
    id: 'community-hidden-space',
    slug: 'hidden-space',
    accessTier: AccessTier.Private,
    parentId: 'community-parent',
  }),
  community({
    id: 'community-public-space',
    slug: 'public-space',
    parentId: 'community-parent',
  }),
  community({ id: 'community-taken-down', slug: 'taken-down-square' }),
  community({
    id: 'community-space-of-taken-down',
    slug: 'taken-down-space',
    accessTier: AccessTier.Private,
    parentId: 'community-taken-down',
  }),
  community({
    id: 'community-open-space-of-taken-down',
    slug: 'open-taken-down-space',
    parentId: 'community-taken-down',
  }),
  community({
    id: 'community-space-of-archived',
    slug: 'archived-parent-space',
    parentId: 'community-archived',
  }),
  community({
    id: 'community-request',
    slug: 'request-circle',
    accessTier: AccessTier.Request,
  }),
  community({
    id: 'community-archived-later',
    slug: 'archived-later-square',
    archivedAt: ARCHIVED_AT,
  }),
];

// Community slugs a moderator hid (`content_moderation` keys a community by
// its slug).
const TAKEN_DOWN_COMMUNITY_SLUGS = new Set(['taken-down-square']);

const THREADS: ForumThread[] = [
  thread({ slug: 'global-thread' }),
  thread({ slug: 'scheduled-thread', publishedAt: FUTURE }),
  thread({ slug: 'pending-thread', reviewState: 'pending' }),
  thread({ slug: 'rejected-thread', reviewState: 'rejected' }),
  thread({ slug: 'approved-thread', reviewState: 'approved' }),
  thread({ slug: 'gated-thread', communityId: 'community-private' }),
  thread({
    slug: 'cross-posted-thread',
    communityId: 'community-private',
    crossPosted: true,
  }),
  thread({ slug: 'public-thread', communityId: 'community-public' }),
  thread({ slug: 'archived-thread', communityId: 'community-archived' }),
  thread({
    slug: 'hidden-space-thread',
    communityId: 'community-hidden-space',
  }),
  thread({
    slug: 'public-space-thread',
    communityId: 'community-public-space',
  }),
  thread({ slug: 'orphan-community-thread', communityId: 'community-gone' }),
  thread({
    slug: 'cross-posted-archived-thread',
    communityId: 'community-archived',
    crossPosted: true,
  }),
  thread({ slug: 'taken-down-thread', communityId: 'community-taken-down' }),
  thread({
    slug: 'cross-posted-taken-down-thread',
    communityId: 'community-taken-down',
    crossPosted: true,
  }),
  thread({
    slug: 'cross-posted-closed-parent-thread',
    communityId: 'community-space-of-taken-down',
    crossPosted: true,
  }),
  thread({
    slug: 'cross-posted-orphan-thread',
    communityId: 'community-gone',
    crossPosted: true,
  }),
  thread({ slug: 'anonymous-thread', isAnonymous: true }),
  thread({ slug: 'official-thread', isOfficial: true }),
  thread({
    slug: 'official-anonymous-thread',
    isAnonymous: true,
    isOfficial: true,
  }),
  thread({ slug: 'erased-author-thread', authorId: null }),
  thread({
    slug: 'held-thread',
    communityId: 'community-archived-later',
    publishedAt: AFTER_ARCHIVE,
    fannedOutAt: null,
  }),
  thread({
    slug: 'due-before-archive-thread',
    communityId: 'community-archived-later',
    publishedAt: BEFORE_ARCHIVE,
    fannedOutAt: null,
  }),
];

interface RosterRow {
  communityId: string;
  userId: string;
  role: RosterRole;
}

function matchesCondition(value: unknown, condition: unknown): boolean {
  if (condition === undefined) return true;
  if (condition instanceof FindOperator) {
    return (condition.value as unknown[]).includes(value);
  }
  return value === condition;
}

// Matches only the columns a fixture row carries, so the service's
// `deletedAt: IsNull()` filter on threads is ignored here (every fixture is a
// live thread).
function matchesWhere(row: object, where: Record<string, unknown>): boolean {
  return Object.entries(where)
    .filter(([key]) => key !== 'deletedAt')
    .every(([key, condition]) =>
      matchesCondition((row as Record<string, unknown>)[key], condition),
    );
}

type WhereArgument = { where: Record<string, unknown> };

/**
 * `blockedWithViewer` are the members blocked either way with the viewer,
 * the set `BlockFilterService.blockedUserIds` answers from.
 */
function buildService(
  roster: RosterRow[] = [],
  blockedWithViewer: string[] = [],
) {
  const communities = {
    find: jest.fn(({ where }: WhereArgument) =>
      Promise.resolve(COMMUNITIES.filter((row) => matchesWhere(row, where))),
    ),
  };
  const communityMembers = {
    find: jest.fn(({ where }: WhereArgument) =>
      Promise.resolve(roster.filter((row) => matchesWhere(row, where))),
    ),
  };
  const threads = {
    find: jest.fn(({ where }: WhereArgument) =>
      Promise.resolve(THREADS.filter((row) => matchesWhere(row, where))),
    ),
  };
  const empty = { find: jest.fn().mockResolvedValue([]) };
  const contentModeration = {
    statesForAnyType: jest.fn((_types: string[], subjectIds: string[]) =>
      Promise.resolve(
        new Map(
          subjectIds
            .filter((subjectId) => TAKEN_DOWN_COMMUNITY_SLUGS.has(subjectId))
            .map((subjectId) => [subjectId, { hidden: true, removed: false }]),
        ),
      ),
    ),
  };
  const blockFilter = {
    blockedUserIds: jest.fn((_viewerId: string, candidateIds: string[]) =>
      Promise.resolve(
        new Set(candidateIds.filter((id) => blockedWithViewer.includes(id))),
      ),
    ),
  };
  const service = new MentionNameResolveService(
    {} as unknown as Repository<Profile>,
    communities as unknown as Repository<Community>,
    communityMembers as unknown as Repository<CommunityMember>,
    empty as unknown as Repository<Listing>,
    empty as unknown as Repository<Event>,
    threads as unknown as Repository<ForumThread>,
    { findOne: jest.fn() } as unknown as Repository<Conversation>,
    empty as unknown as Repository<ConversationParticipant>,
    blockFilter as unknown as BlockFilterService,
    {} as unknown as HiddenFromService,
    contentModeration as unknown as ContentModerationService,
    empty as unknown as Repository<EventCohost>,
    {} as unknown as EventAudienceGateService,
  );
  return {
    service,
    communities,
    communityMembers,
    contentModeration,
    blockFilter,
  };
}

async function resolvedThreadSlugs(
  service: MentionNameResolveService,
  viewerId: string,
  threadSlugs: string[],
  viewerIsPlatformStaff = false,
): Promise<string[]> {
  const resolved = await service.resolve(
    viewerId,
    threadSlugs.map((slug) => `thread:${slug}`),
    undefined,
    viewerIsPlatformStaff,
  );
  return resolved
    .filter((entry) => entry.kind === 'thread')
    .map((entry) => entry.slug)
    .sort();
}

describe('MentionNameResolveService, thread readability (U10)', () => {
  it('names a published global thread and an approved one, reading no community', async () => {
    const { service, communities } = buildService();

    const slugs = await resolvedThreadSlugs(service, VIEWER_ID, [
      'global-thread',
      'approved-thread',
    ]);

    expect(slugs).toEqual(['approved-thread', 'global-thread']);
    expect(communities.find).not.toHaveBeenCalled();
  });

  it('leaves scheduled, pending and rejected threads unnamed for a reader', async () => {
    const { service } = buildService();

    const slugs = await resolvedThreadSlugs(service, VIEWER_ID, [
      'scheduled-thread',
      'pending-thread',
      'rejected-thread',
    ]);

    expect(slugs).toEqual([]);
  });

  it('names scheduled, pending and rejected threads for their own author', async () => {
    const { service } = buildService();

    const slugs = await resolvedThreadSlugs(service, AUTHOR_ID, [
      'scheduled-thread',
      'pending-thread',
      'rejected-thread',
    ]);

    expect(slugs).toEqual([
      'pending-thread',
      'rejected-thread',
      'scheduled-thread',
    ]);
  });

  it('names a cross-posted thread from a private community for a non-member', async () => {
    const { service } = buildService();

    const slugs = await resolvedThreadSlugs(service, VIEWER_ID, [
      'cross-posted-thread',
    ]);

    expect(slugs).toEqual(['cross-posted-thread']);
  });

  it('names a gated community thread for its member and leaves it unnamed for anyone else', async () => {
    const memberRoster: RosterRow[] = [
      {
        communityId: 'community-private',
        userId: VIEWER_ID,
        role: RosterRole.Member,
      },
    ];

    const forOutsider = await resolvedThreadSlugs(
      buildService().service,
      VIEWER_ID,
      ['gated-thread'],
    );
    const forMember = await resolvedThreadSlugs(
      buildService(memberRoster).service,
      VIEWER_ID,
      ['gated-thread'],
    );

    expect(forOutsider).toEqual([]);
    expect(forMember).toEqual(['gated-thread']);
  });

  it('names a top-level public community thread for anyone', async () => {
    const { service } = buildService();

    const slugs = await resolvedThreadSlugs(service, VIEWER_ID, [
      'public-thread',
    ]);

    expect(slugs).toEqual(['public-thread']);
  });

  it('holds an archived community thread and a public space thread to their rosters', async () => {
    const { service } = buildService();

    const slugs = await resolvedThreadSlugs(service, VIEWER_ID, [
      'archived-thread',
      'public-space-thread',
    ]);

    expect(slugs).toEqual([]);
  });

  it('names a gated space thread for parent staff with no space seat', async () => {
    const { service, communityMembers } = buildService([
      {
        communityId: 'community-parent',
        userId: VIEWER_ID,
        role: RosterRole.Mod,
      },
    ]);

    const slugs = await resolvedThreadSlugs(service, VIEWER_ID, [
      'hidden-space-thread',
    ]);

    expect(slugs).toEqual(['hidden-space-thread']);
    // One roster read, the parent included alongside the space.
    expect(communityMembers.find).toHaveBeenCalledTimes(1);
    const [argument] = communityMembers.find.mock.calls[0]!;
    const communityCondition = argument.where.communityId as FindOperator<
      string[]
    >;
    expect(communityCondition.value).toEqual(
      expect.arrayContaining(['community-hidden-space', 'community-parent']),
    );
  });

  it('leaves a gated space thread unnamed for an orphaned space seat and for a plain parent member', async () => {
    const forOrphan = await resolvedThreadSlugs(
      buildService([
        {
          communityId: 'community-hidden-space',
          userId: VIEWER_ID,
          role: RosterRole.Member,
        },
      ]).service,
      VIEWER_ID,
      ['hidden-space-thread'],
    );
    const forParentMember = await resolvedThreadSlugs(
      buildService([
        {
          communityId: 'community-parent',
          userId: VIEWER_ID,
          role: RosterRole.Member,
        },
      ]).service,
      VIEWER_ID,
      ['hidden-space-thread'],
    );

    expect(forOrphan).toEqual([]);
    expect(forParentMember).toEqual([]);
  });

  it('leaves a thread unnamed when its community cannot be loaded', async () => {
    const { service } = buildService();

    const slugs = await resolvedThreadSlugs(service, VIEWER_ID, [
      'orphan-community-thread',
    ]);

    expect(slugs).toEqual([]);
  });

  describe('community closures of the thread page (SEC-169)', () => {
    it('leaves a cross-posted thread of an archived community unnamed off its roster and names it for a member', async () => {
      const forOutsider = await resolvedThreadSlugs(
        buildService().service,
        VIEWER_ID,
        ['cross-posted-archived-thread'],
      );
      const forMember = await resolvedThreadSlugs(
        buildService([
          {
            communityId: 'community-archived',
            userId: VIEWER_ID,
            role: RosterRole.Member,
          },
        ]).service,
        VIEWER_ID,
        ['cross-posted-archived-thread'],
      );

      expect(forOutsider).toEqual([]);
      expect(forMember).toEqual(['cross-posted-archived-thread']);
    });

    it('leaves threads of a taken-down top-level public community unnamed for an outsider and a plain member', async () => {
      const takenDownSlugs = [
        'taken-down-thread',
        'cross-posted-taken-down-thread',
      ];
      const forOutsider = await resolvedThreadSlugs(
        buildService().service,
        VIEWER_ID,
        takenDownSlugs,
      );
      const forMember = await resolvedThreadSlugs(
        buildService([
          {
            communityId: 'community-taken-down',
            userId: VIEWER_ID,
            role: RosterRole.Member,
          },
        ]).service,
        VIEWER_ID,
        takenDownSlugs,
      );

      expect(forOutsider).toEqual([]);
      expect(forMember).toEqual([]);
    });

    it('names threads of a taken-down community for its own staff', async () => {
      const slugs = await resolvedThreadSlugs(
        buildService([
          {
            communityId: 'community-taken-down',
            userId: VIEWER_ID,
            role: RosterRole.Mod,
          },
        ]).service,
        VIEWER_ID,
        ['taken-down-thread', 'cross-posted-taken-down-thread'],
      );

      expect(slugs).toEqual([
        'cross-posted-taken-down-thread',
        'taken-down-thread',
      ]);
    });

    it('leaves a cross-posted space thread unnamed when its parent was taken down', async () => {
      const { service, communities } = buildService();

      const slugs = await resolvedThreadSlugs(service, VIEWER_ID, [
        'cross-posted-closed-parent-thread',
      ]);

      expect(slugs).toEqual([]);
      // The space first, then its parent, which no thread pointed at.
      expect(communities.find).toHaveBeenCalledTimes(2);
    });

    it('leaves a cross-posted thread unnamed when its community row is gone', async () => {
      const { service } = buildService();

      const slugs = await resolvedThreadSlugs(service, VIEWER_ID, [
        'cross-posted-orphan-thread',
      ]);

      expect(slugs).toEqual([]);
    });

    it('names every community thread for platform staff and reads no community', async () => {
      const { service, communities, contentModeration } = buildService();
      const staffSlugs = [
        'gated-thread',
        'hidden-space-thread',
        'taken-down-thread',
        'cross-posted-archived-thread',
        'orphan-community-thread',
      ];

      const slugs = await resolvedThreadSlugs(
        service,
        VIEWER_ID,
        staffSlugs,
        true,
      );

      expect(slugs).toEqual([...staffSlugs].sort());
      expect(communities.find).not.toHaveBeenCalled();
      expect(contentModeration.statesForAnyType).not.toHaveBeenCalled();
    });

    it('still names an open cross-posted thread and a public community thread after one takedown read', async () => {
      const { service, contentModeration } = buildService();

      const slugs = await resolvedThreadSlugs(service, VIEWER_ID, [
        'cross-posted-thread',
        'public-thread',
      ]);

      expect(slugs).toEqual(['cross-posted-thread', 'public-thread']);
      expect(contentModeration.statesForAnyType).toHaveBeenCalledTimes(1);
      expect(contentModeration.statesForAnyType).toHaveBeenCalledWith(
        ['community'],
        expect.arrayContaining(['private-circle', 'public-square']),
      );
    });
  });

  describe("the thread page's author check (SEC-172)", () => {
    it('leaves a thread unnamed for a viewer blocked either way with its author, exactly as an unknown slug', async () => {
      const { service, blockFilter } = buildService([], [AUTHOR_ID]);

      const forBlockedPair = await service.resolve(VIEWER_ID, [
        'thread:global-thread',
        'thread:official-thread',
        'thread:official-anonymous-thread',
      ]);
      const forUnknownSlug = await service.resolve(VIEWER_ID, [
        'thread:no-such-thread',
      ]);

      expect(forBlockedPair).toEqual([]);
      expect(forBlockedPair).toEqual(forUnknownSlug);
      // One batched block read for the whole page.
      expect(blockFilter.blockedUserIds).toHaveBeenCalledTimes(1);
      expect(blockFilter.blockedUserIds).toHaveBeenCalledWith(VIEWER_ID, [
        AUTHOR_ID,
      ]);
    });

    it('holds the block for platform staff too, since the page checks it for everyone', async () => {
      const { service } = buildService([], [AUTHOR_ID]);

      const slugs = await resolvedThreadSlugs(
        service,
        VIEWER_ID,
        ['global-thread', 'gated-thread'],
        true,
      );

      expect(slugs).toEqual([]);
    });

    it('names an anonymous, non-official thread and an erased author thread to a blocked viewer, checking no block for them', async () => {
      const { service, blockFilter } = buildService([], [AUTHOR_ID]);

      const slugs = await resolvedThreadSlugs(service, VIEWER_ID, [
        'anonymous-thread',
        'erased-author-thread',
      ]);

      expect(slugs).toEqual(['anonymous-thread', 'erased-author-thread']);
      expect(blockFilter.blockedUserIds).not.toHaveBeenCalled();
    });

    it('names every open thread when no block stands, and its own thread to the author', async () => {
      const forViewer = buildService();
      const forAuthor = buildService();

      const viewerSlugs = await resolvedThreadSlugs(
        forViewer.service,
        VIEWER_ID,
        ['global-thread', 'official-thread', 'official-anonymous-thread'],
      );
      const authorSlugs = await resolvedThreadSlugs(
        forAuthor.service,
        AUTHOR_ID,
        ['global-thread'],
      );

      expect(viewerSlugs).toEqual([
        'global-thread',
        'official-anonymous-thread',
        'official-thread',
      ]);
      expect(authorSlugs).toEqual(['global-thread']);
      // The author is never checked against themselves.
      expect(forAuthor.blockFilter.blockedUserIds).not.toHaveBeenCalled();
    });
  });

  describe("a thread its community's archive holds (ENG-765)", () => {
    const archivedLaterSeat: RosterRow = {
      communityId: 'community-archived-later',
      userId: VIEWER_ID,
      role: RosterRole.Member,
    };

    it('leaves a held thread unnamed for a roster member and names the thread due before the archive', async () => {
      const slugs = await resolvedThreadSlugs(
        buildService([archivedLaterSeat]).service,
        VIEWER_ID,
        ['held-thread', 'due-before-archive-thread'],
      );

      expect(slugs).toEqual(['due-before-archive-thread']);
    });

    it('names a held thread for its own author with a seat, as a scheduled one', async () => {
      // The archive itself still holds the thread to the roster, so the
      // author holds a seat here; the hold adds no bar for them.
      const slugs = await resolvedThreadSlugs(
        buildService([{ ...archivedLaterSeat, userId: AUTHOR_ID }]).service,
        AUTHOR_ID,
        ['held-thread'],
      );

      expect(slugs).toEqual(['held-thread']);
    });

    it('leaves a held thread unnamed for platform staff, reading its community in one batch and no roster or takedown', async () => {
      const { service, communities, communityMembers, contentModeration } =
        buildService();

      const slugs = await resolvedThreadSlugs(
        service,
        VIEWER_ID,
        ['held-thread', 'due-before-archive-thread', 'gated-thread'],
        true,
      );

      expect(slugs).toEqual(['due-before-archive-thread', 'gated-thread']);
      // One read for the two unannounced rows' community; the announced
      // gated thread needs none.
      expect(communities.find).toHaveBeenCalledTimes(1);
      const [readArgument] = communities.find.mock.calls[0] as [
        { where: { id: FindOperator<string[]> } },
      ];
      expect(readArgument.where.id.value).toEqual(['community-archived-later']);
      expect(communityMembers.find).not.toHaveBeenCalled();
      expect(contentModeration.statesForAnyType).not.toHaveBeenCalled();
    });
  });

  it('keeps the community name gate: a private community names itself to its roster alone', async () => {
    const refs = ['community:private-circle', 'community:public-square'];
    const forOutsider = await buildService().service.resolve(VIEWER_ID, refs);
    const forMember = await buildService([
      {
        communityId: 'community-private',
        userId: VIEWER_ID,
        role: RosterRole.Member,
      },
    ]).service.resolve(VIEWER_ID, refs);

    expect(forOutsider.map((entry) => entry.slug)).toEqual(['public-square']);
    expect(forMember.map((entry) => entry.slug).sort()).toEqual([
      'private-circle',
      'public-square',
    ]);
  });

  describe("the community page's own gates on a community name (SEC-174)", () => {
    function seat(communityId: string, role: RosterRole): RosterRow {
      return { communityId, userId: VIEWER_ID, role };
    }

    async function resolvedCommunitySlugs(
      roster: RosterRow[],
      communitySlugs: string[],
      viewerIsPlatformStaff = false,
    ): Promise<string[]> {
      const resolved = await buildService(roster).service.resolve(
        VIEWER_ID,
        communitySlugs.map((slug) => `community:${slug}`),
        undefined,
        viewerIsPlatformStaff,
      );
      return resolved
        .filter((entry) => entry.kind === 'community')
        .map((entry) => entry.slug)
        .sort();
    }

    it('leaves a taken-down community unnamed for an outsider and a plain member, exactly as an unknown slug', async () => {
      const { service } = buildService();

      const forTakenDown = await service.resolve(VIEWER_ID, [
        'community:taken-down-square',
      ]);
      const forUnknownSlug = await service.resolve(VIEWER_ID, [
        'community:no-such-community',
      ]);
      const forPlainMember = await resolvedCommunitySlugs(
        [seat('community-taken-down', RosterRole.Member)],
        ['taken-down-square'],
      );

      expect(forTakenDown).toEqual([]);
      expect(forTakenDown).toEqual(forUnknownSlug);
      expect(forPlainMember).toEqual([]);
    });

    it('names a taken-down community for its own staff', async () => {
      const slugs = await resolvedCommunitySlugs(
        [seat('community-taken-down', RosterRole.Mod)],
        ['taken-down-square'],
      );

      expect(slugs).toEqual(['taken-down-square']);
    });

    it('leaves an archived community unnamed off its roster and names it for a member', async () => {
      const forOutsider = await resolvedCommunitySlugs([], ['archived-square']);
      const forMember = await resolvedCommunitySlugs(
        [seat('community-archived', RosterRole.Member)],
        ['archived-square'],
      );

      expect(forOutsider).toEqual([]);
      expect(forMember).toEqual(['archived-square']);
    });

    it('leaves a public space unnamed off its roster when its parent was taken down or archived', async () => {
      const forOutsider = await resolvedCommunitySlugs(
        [],
        ['open-taken-down-space', 'archived-parent-space'],
      );
      const forSpaceMember = await resolvedCommunitySlugs(
        [
          seat('community-archived', RosterRole.Member),
          seat('community-space-of-archived', RosterRole.Member),
        ],
        ['archived-parent-space'],
      );

      expect(forOutsider).toEqual([]);
      expect(forSpaceMember).toEqual(['archived-parent-space']);
    });

    it('holds a private space to its effective role: parent staff named, an orphaned space seat left raw', async () => {
      const forParentMod = await resolvedCommunitySlugs(
        [seat('community-parent', RosterRole.Mod)],
        ['hidden-space'],
      );
      const forOrphanedSeat = await resolvedCommunitySlugs(
        [seat('community-hidden-space', RosterRole.Member)],
        ['hidden-space'],
      );
      const forSpaceMember = await resolvedCommunitySlugs(
        [
          seat('community-parent', RosterRole.Member),
          seat('community-hidden-space', RosterRole.Member),
        ],
        ['hidden-space'],
      );

      expect(forParentMod).toEqual(['hidden-space']);
      expect(forOrphanedSeat).toEqual([]);
      expect(forSpaceMember).toEqual(['hidden-space']);
    });

    it('leaves a private community unnamed with no effective role and names it with one', async () => {
      const forOutsider = await resolvedCommunitySlugs([], ['private-circle']);
      const forMember = await resolvedCommunitySlugs(
        [seat('community-private', RosterRole.Member)],
        ['private-circle'],
      );

      expect(forOutsider).toEqual([]);
      expect(forMember).toEqual(['private-circle']);
    });

    it('names every community for platform staff, reading no roster and no takedown', async () => {
      const { service, communities, communityMembers, contentModeration } =
        buildService();
      const staffSlugs = [
        'private-circle',
        'taken-down-square',
        'archived-square',
        'open-taken-down-space',
        'taken-down-space',
      ];

      const resolved = await service.resolve(
        VIEWER_ID,
        staffSlugs.map((slug) => `community:${slug}`),
        undefined,
        true,
      );

      expect(resolved.map((entry) => entry.slug).sort()).toEqual(
        [...staffSlugs].sort(),
      );
      // The slug read alone: no parent, roster or takedown read.
      expect(communities.find).toHaveBeenCalledTimes(1);
      expect(communityMembers.find).not.toHaveBeenCalled();
      expect(contentModeration.statesForAnyType).not.toHaveBeenCalled();
    });

    it('still names open communities to an outsider, sharing one roster and one takedown read with the thread gate', async () => {
      const { service, communities, communityMembers, contentModeration } =
        buildService();

      const resolved = await service.resolve(VIEWER_ID, [
        'community:public-square',
        'community:request-circle',
        'community:public-space',
        'thread:public-thread',
      ]);

      expect(
        resolved
          .filter((entry) => entry.kind === 'community')
          .map((entry) => entry.slug)
          .sort(),
      ).toEqual(['public-space', 'public-square', 'request-circle']);
      expect(
        resolved
          .filter((entry) => entry.kind === 'thread')
          .map((entry) => entry.slug),
      ).toEqual(['public-thread']);
      // The slug read, then one parent read; the thread's community was
      // loaded by the slug read already.
      expect(communities.find).toHaveBeenCalledTimes(2);
      expect(communityMembers.find).toHaveBeenCalledTimes(1);
      expect(contentModeration.statesForAnyType).toHaveBeenCalledTimes(1);
      expect(contentModeration.statesForAnyType).toHaveBeenCalledWith(
        ['community'],
        expect.arrayContaining([
          'public-square',
          'request-circle',
          'public-space',
          'parent-circle',
        ]),
      );
    });
  });
});
