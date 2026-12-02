import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import {
  EventCommunity,
  EventCommunityStatus,
} from '../events/entities/event-community.entity';
import { Event } from '../events/entities/event.entity';
import { Report } from '../reports/entities/report.entity';
import { DIGEST_EXCERPT_LENGTH } from './community-digest-response';
import { CommunityDigestService } from './community-digest.service';
import {
  CommunityMember,
  CommunityNotificationLevel,
  RosterRole,
} from './entities/community-member.entity';
import { CommunityJoinRequest } from './entities/community-join-request.entity';
import { Community, CommunityKind } from './entities/community.entity';
import { CommunityPost } from './entities/community-post.entity';

const GRINNING_FACE = '\u{1F600}';

// A chainable query-builder stub whose terminal methods resolve to empty
// results by default. Mirrors `landing.service.spec.ts`'s `qbStub`.
function qbStub() {
  const queryBuilder: Record<string, jest.Mock> = {};
  for (const method of [
    'select',
    'addSelect',
    'where',
    'andWhere',
    'groupBy',
    'innerJoin',
  ]) {
    queryBuilder[method] = jest.fn().mockReturnValue(queryBuilder);
  }
  queryBuilder.getRawMany = jest.fn().mockResolvedValue([]);
  return queryBuilder;
}

describe('CommunityDigestService', () => {
  let service: CommunityDigestService;
  let communities: { find: jest.Mock };
  let members: { find: jest.Mock; createQueryBuilder: jest.Mock };
  let posts: {
    createQueryBuilder: jest.Mock;
    query: jest.Mock;
  };
  let events: { createQueryBuilder: jest.Mock };
  let joinRequests: { createQueryBuilder: jest.Mock };
  let reports: { query: jest.Mock };

  beforeEach(async () => {
    communities = { find: jest.fn().mockResolvedValue([]) };
    members = {
      find: jest.fn().mockResolvedValue([]),
      createQueryBuilder: jest.fn(() => qbStub()),
    };
    posts = {
      createQueryBuilder: jest.fn(() => qbStub()),
      query: jest.fn().mockResolvedValue([]),
    };
    events = { createQueryBuilder: jest.fn(() => qbStub()) };
    joinRequests = { createQueryBuilder: jest.fn(() => qbStub()) };
    reports = { query: jest.fn().mockResolvedValue([]) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CommunityDigestService,
        { provide: getRepositoryToken(Community), useValue: communities },
        { provide: getRepositoryToken(CommunityMember), useValue: members },
        { provide: getRepositoryToken(CommunityPost), useValue: posts },
        { provide: getRepositoryToken(Event), useValue: events },
        {
          provide: getRepositoryToken(CommunityJoinRequest),
          useValue: joinRequests,
        },
        { provide: getRepositoryToken(Report), useValue: reports },
      ],
    }).compile();
    service = module.get(CommunityDigestService);
  });

  describe('getDigest', () => {
    it('includes a space the caller belongs to, distinct from its parent, and labels it with the parent name', async () => {
      members.find.mockResolvedValue([
        {
          communityId: 'space-1',
          role: RosterRole.Member,
          notificationLevel: CommunityNotificationLevel.All,
        },
      ]);
      // The batched parent-name lookup: a second `communities.find` call for
      // the distinct parent ids collected off the first result.
      communities.find.mockResolvedValueOnce([
        {
          id: 'space-1',
          slug: 'photography',
          name: 'Photography',
          parentId: 'parent-1',
          avatarImageUrl: null,
        },
      ]);
      communities.find.mockResolvedValueOnce([
        { id: 'parent-1', name: 'Bristol Queer Collective' },
      ]);

      const result = await service.getDigest('user-1');

      expect(result.communities).toEqual([
        expect.objectContaining({
          slug: 'photography',
          name: 'Photography',
          parentName: 'Bristol Queer Collective',
        }),
      ]);
    });

    it('reports parentName null for a top-level community the caller belongs to', async () => {
      members.find.mockResolvedValue([
        {
          communityId: 'community-1',
          role: RosterRole.Member,
          notificationLevel: CommunityNotificationLevel.All,
        },
      ]);
      communities.find.mockResolvedValueOnce([
        {
          id: 'community-1',
          slug: 'trans-nb-network',
          name: 'Trans & Non-Binary Network',
          parentId: null,
          avatarImageUrl: null,
        },
      ]);

      const result = await service.getDigest('user-1');

      expect(result.communities).toEqual([
        expect.objectContaining({
          slug: 'trans-nb-network',
          parentName: null,
        }),
      ]);
      // No space in the caller's roster means no parent ids to resolve, so
      // the batched parent-name lookup never runs a second query.
      expect(communities.find).toHaveBeenCalledTimes(1);
    });

    it('carries each digest entry kind so the client can split book clubs out', async () => {
      members.find.mockResolvedValue([
        {
          communityId: 'community-1',
          role: RosterRole.Member,
          notificationLevel: CommunityNotificationLevel.All,
        },
        {
          communityId: 'book-club-1',
          role: RosterRole.Member,
          notificationLevel: CommunityNotificationLevel.All,
        },
      ]);
      communities.find.mockResolvedValueOnce([
        {
          id: 'community-1',
          slug: 'drag-club',
          name: 'Drag Club',
          kind: CommunityKind.Community,
          parentId: null,
          avatarImageUrl: null,
        },
        {
          id: 'book-club-1',
          slug: 'page-turners',
          name: 'Page Turners',
          kind: CommunityKind.BookClub,
          parentId: null,
          avatarImageUrl: null,
        },
      ]);

      const result = await service.getDigest('user-1');

      const selectWithKind: unknown = expect.objectContaining({ kind: true });
      expect(communities.find).toHaveBeenCalledWith(
        expect.objectContaining({ select: selectWithKind }),
      );
      const kindBySlug = new Map(
        result.communities.map((entry) => [entry.slug, entry.kind]),
      );
      expect(kindBySlug.get('page-turners')).toBe('book_club');
      expect(kindBySlug.get('drag-club')).toBe('community');
    });

    it('keeps an emoji at the excerpt boundary whole', async () => {
      members.find.mockResolvedValue([
        {
          communityId: 'community-1',
          role: RosterRole.Member,
          notificationLevel: CommunityNotificationLevel.All,
        },
      ]);
      communities.find.mockResolvedValueOnce([
        {
          id: 'community-1',
          slug: 'trans-nb-network',
          name: 'Trans & Non-Binary Network',
          parentId: null,
          avatarImageUrl: null,
        },
      ]);
      const body = 'a'.repeat(DIGEST_EXCERPT_LENGTH - 1) + GRINNING_FACE;
      posts.query.mockResolvedValueOnce([
        {
          id: 'post-1',
          community_id: 'community-1',
          body,
          kind: 'post',
          created_at: new Date('2026-01-01T00:00:00Z'),
        },
      ]);

      const result = await service.getDigest('user-1');

      expect(result.communities[0]?.excerpts).toEqual([
        expect.objectContaining({ postId: 'post-1', excerpt: body }),
      ]);
    });

    it('reads a Studio share post as its note, with the Studio link taken out', async () => {
      members.find.mockResolvedValue([
        {
          communityId: 'community-1',
          role: RosterRole.Member,
          notificationLevel: CommunityNotificationLevel.All,
        },
      ]);
      communities.find.mockResolvedValueOnce([
        {
          id: 'community-1',
          slug: 'trans-nb-network',
          name: 'Trans & Non-Binary Network',
          parentId: null,
          avatarImageUrl: null,
        },
      ]);
      const releaseId = '0f8a3c2e-5b1d-4e6f-9a7b-1c2d3e4f5a6b';
      posts.query.mockResolvedValueOnce([
        {
          id: 'post-1',
          community_id: 'community-1',
          body: `note\n\nhttps://queerpulse.com/studio/album?id=${releaseId}`,
          kind: 'post',
          created_at: new Date('2026-01-01T00:00:00Z'),
        },
      ]);

      const result = await service.getDigest('user-1');

      expect(result.communities[0]?.excerpts).toEqual([
        expect.objectContaining({ postId: 'post-1', excerpt: 'note' }),
      ]);
    });

    it('takes a readable Studio album link out of the excerpt', async () => {
      members.find.mockResolvedValue([
        {
          communityId: 'community-1',
          role: RosterRole.Member,
          notificationLevel: CommunityNotificationLevel.All,
        },
      ]);
      communities.find.mockResolvedValueOnce([
        {
          id: 'community-1',
          slug: 'trans-nb-network',
          name: 'Trans & Non-Binary Network',
          parentId: null,
          avatarImageUrl: null,
        },
      ]);
      posts.query.mockResolvedValueOnce([
        {
          id: 'post-1',
          community_id: 'community-1',
          body: 'note\n\nhttps://queerpulse.com/studio/album/dyke-bar-standards-1f9e04ab',
          kind: 'post',
          created_at: new Date('2026-01-01T00:00:00Z'),
        },
      ]);

      const result = await service.getDigest('user-1');

      expect(result.communities[0]?.excerpts).toEqual([
        expect.objectContaining({ postId: 'post-1', excerpt: 'note' }),
      ]);
    });

    it('takes a film link out of the excerpt', async () => {
      members.find.mockResolvedValue([
        {
          communityId: 'community-1',
          role: RosterRole.Member,
          notificationLevel: CommunityNotificationLevel.All,
        },
      ]);
      communities.find.mockResolvedValueOnce([
        {
          id: 'community-1',
          slug: 'trans-nb-network',
          name: 'Trans & Non-Binary Network',
          parentId: null,
          avatarImageUrl: null,
        },
      ]);
      posts.query.mockResolvedValueOnce([
        {
          id: 'post-1',
          community_id: 'community-1',
          body: 'note\n\nhttps://queerpulse.com/cinema/films/night-swim',
          kind: 'post',
          created_at: new Date('2026-01-01T00:00:00Z'),
        },
      ]);

      const result = await service.getDigest('user-1');

      expect(result.communities[0]?.excerpts).toEqual([
        expect.objectContaining({ postId: 'post-1', excerpt: 'note' }),
      ]);
    });

    it('reads a markdown-wrapped Studio link as its label in the excerpt', async () => {
      members.find.mockResolvedValue([
        {
          communityId: 'community-1',
          role: RosterRole.Member,
          notificationLevel: CommunityNotificationLevel.All,
        },
      ]);
      communities.find.mockResolvedValueOnce([
        {
          id: 'community-1',
          slug: 'trans-nb-network',
          name: 'Trans & Non-Binary Network',
          parentId: null,
          avatarImageUrl: null,
        },
      ]);
      const releaseId = '0f8a3c2e-5b1d-4e6f-9a7b-1c2d3e4f5a6b';
      posts.query.mockResolvedValueOnce([
        {
          id: 'post-1',
          community_id: 'community-1',
          body: `listen to [the EP](https://queerpulse.com/studio/album?id=${releaseId}) tonight`,
          kind: 'post',
          created_at: new Date('2026-01-01T00:00:00Z'),
        },
      ]);

      const result = await service.getDigest('user-1');

      expect(result.communities[0]?.excerpts).toEqual([
        expect.objectContaining({
          postId: 'post-1',
          excerpt: 'listen to the EP tonight',
        }),
      ]);
    });

    it('counts gatherings a community joined as an accepted guest beside the ones it leads', async () => {
      members.find.mockResolvedValue([
        {
          communityId: 'community-1',
          role: RosterRole.Member,
          notificationLevel: CommunityNotificationLevel.All,
        },
      ]);
      communities.find.mockResolvedValueOnce([
        {
          id: 'community-1',
          slug: 'drag-club',
          name: 'Drag Club',
          parentId: null,
          avatarImageUrl: null,
        },
      ]);
      const leadQueryBuilder = qbStub();
      leadQueryBuilder.getRawMany!.mockResolvedValue([
        { communityId: 'community-1', count: '2' },
      ]);
      const guestQueryBuilder = qbStub();
      guestQueryBuilder.getRawMany!.mockResolvedValue([
        { communityId: 'community-1', count: '1' },
      ]);
      events.createQueryBuilder
        .mockReturnValueOnce(leadQueryBuilder)
        .mockReturnValueOnce(guestQueryBuilder);

      const result = await service.getDigest('user-1');

      expect(result.communities[0]).toEqual(
        expect.objectContaining({ upcomingGatheringCount: 3 }),
      );
      expect(guestQueryBuilder.innerJoin).toHaveBeenCalledWith(
        EventCommunity,
        'guest',
        '"guest"."event_id" = "e"."id" AND "guest"."status" = :acceptedGuestStatus',
        { acceptedGuestStatus: EventCommunityStatus.Accepted },
      );
      expect(guestQueryBuilder.where).toHaveBeenCalledWith(
        '"guest"."community_id" IN (:...communityIds)',
        { communityIds: ['community-1'] },
      );
    });
  });
});
