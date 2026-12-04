import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { CommunityOwnerReviewService } from './community-owner-review.service';
import {
  CommunityMember,
  CommunityNotificationLevel,
  RosterRole,
} from './entities/community-member.entity';
import {
  CommunityOwnerReviewRequest,
  CommunityOwnerReviewRequestStatus,
} from './entities/community-owner-review-request.entity';
import {
  AccessTier,
  Community,
  CommunityKind,
  CommunityType,
} from './entities/community.entity';
import { ContentModerationService } from '../content-moderation/content-moderation.service';
import { NotificationsService } from '../notifications/notifications.service';
import { Profile } from '../users/entities/profile.entity';
import { User } from '../users/entities/user.entity';

describe('CommunityOwnerReviewService', () => {
  let service: CommunityOwnerReviewService;
  let communities: { findOne: jest.Mock };
  let members: { findOne: jest.Mock; find: jest.Mock };
  let reviewRequests: { findOne: jest.Mock };
  let profiles: { find: jest.Mock };
  let contentModeration: { stateFor: jest.Mock };

  const LIVE_COMMUNITY: Community = {
    id: 'community-1',
    slug: 'queer-devs',
    name: 'Queer Devs',
    purpose: 'purpose',
    type: CommunityType.Professional,
    whoFor: 'who-for',
    tagline: 'tagline',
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

  const ARCHIVED_COMMUNITY: Community = {
    ...LIVE_COMMUNITY,
    archivedAt: new Date('2026-03-01T00:00:00.000Z'),
  };

  const MEMBERSHIP: CommunityMember = {
    id: 'membership-1',
    communityId: 'community-1',
    userId: 'user-1',
    role: RosterRole.Member,
    joinedAt: new Date('2026-01-02T00:00:00.000Z'),
    notificationLevel: CommunityNotificationLevel.Announcements,
    rulesAcceptedAt: null,
    rulesVersionAccepted: null,
    welcomeSeenAt: null,
    wornBadgeId: null,
    eventsAttendedCount: 0,
  };

  // The row `MemberLookup.byUserIds` reads to render the requester's
  // `MemberRef` on `CommunityOwnerReviewStateDTO.request.requestedBy`.
  const REQUESTER_PROFILE_ROW = {
    userId: 'user-1',
    slug: 'reyes-r',
    firstName: 'Reyes',
    lastName: 'Rivera',
    pronouns: null,
    avatarUrl: null,
    photoVisible: false,
  };

  beforeEach(async () => {
    communities = { findOne: jest.fn() };
    members = { findOne: jest.fn(), find: jest.fn() };
    reviewRequests = { findOne: jest.fn() };
    profiles = { find: jest.fn().mockResolvedValue([]) };
    contentModeration = {
      stateFor: jest.fn().mockResolvedValue({ hidden: false, removed: false }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CommunityOwnerReviewService,
        { provide: getRepositoryToken(Community), useValue: communities },
        { provide: getRepositoryToken(CommunityMember), useValue: members },
        {
          provide: getRepositoryToken(CommunityOwnerReviewRequest),
          useValue: reviewRequests,
        },
        { provide: getRepositoryToken(Profile), useValue: profiles },
        { provide: getRepositoryToken(User), useValue: {} },
        {
          provide: NotificationsService,
          useValue: { createForRecipients: jest.fn() },
        },
        { provide: ContentModerationService, useValue: contentModeration },
      ],
    }).compile();

    service = module.get(CommunityOwnerReviewService);
  });

  describe('getState', () => {
    it('reports canOpen and canWithdraw both false for a member of an archived community', async () => {
      communities.findOne.mockResolvedValue(ARCHIVED_COMMUNITY);
      members.findOne.mockResolvedValue(MEMBERSHIP);
      reviewRequests.findOne.mockResolvedValue(null);

      const state = await service.getState('queer-devs', 'user-1');

      expect(state.canOpen).toBe(false);
      expect(state.canWithdraw).toBe(false);
    });

    it('still reports canOpen true for a plain member of a live community with no open request', async () => {
      communities.findOne.mockResolvedValue(LIVE_COMMUNITY);
      members.findOne.mockResolvedValue(MEMBERSHIP);
      reviewRequests.findOne.mockResolvedValue(null);

      const state = await service.getState('queer-devs', 'user-1');

      expect(state.canOpen).toBe(true);
      expect(state.canWithdraw).toBe(false);
    });

    it('reports canWithdraw false for the requester of an archived community even with an open request', async () => {
      communities.findOne.mockResolvedValue(ARCHIVED_COMMUNITY);
      members.findOne.mockResolvedValue(MEMBERSHIP);
      const openRequest: CommunityOwnerReviewRequest = {
        id: 'request-1',
        communityId: 'community-1',
        requestedByUserId: 'user-1',
        reason: null,
        status: CommunityOwnerReviewRequestStatus.Open,
        createdAt: new Date('2026-02-15T00:00:00.000Z'),
        resolvedAt: null,
      };
      reviewRequests.findOne.mockResolvedValue(openRequest);
      profiles.find.mockResolvedValue([REQUESTER_PROFILE_ROW]);

      const state = await service.getState('queer-devs', 'user-1');

      expect(state.canOpen).toBe(false);
      expect(state.canWithdraw).toBe(false);
      // Proves the `MemberLookup(this.profiles).byUserIds` path this test
      // exercises (a request with a `requestedByUserId`) actually resolved:
      // the archived gate alone should not be doing all the work of making
      // `canWithdraw` false here.
      expect(state.request?.requestedBy?.slug).toBe('reyes-r');
    });

    // ENG-426 follow-up: `getState` used to serve a plain member of a
    // community a moderator had hidden or removed, even though `getBySlug`,
    // posts, replies and the roster already 404 it. This pins the same
    // closure here.
    it('throws NotFoundException for a plain member of a taken-down community', async () => {
      communities.findOne.mockResolvedValue(LIVE_COMMUNITY);
      members.findOne.mockResolvedValue(MEMBERSHIP);
      contentModeration.stateFor.mockResolvedValue({
        hidden: true,
        removed: false,
      });

      await expect(
        service.getState('queer-devs', 'user-1'),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it.each([RosterRole.Owner, RosterRole.CoOwner, RosterRole.Mod])(
      'still reads a taken-down community for its %s',
      async (role) => {
        communities.findOne.mockResolvedValue(LIVE_COMMUNITY);
        members.findOne.mockResolvedValue({ ...MEMBERSHIP, role });
        reviewRequests.findOne.mockResolvedValue(null);
        contentModeration.stateFor.mockResolvedValue({
          hidden: true,
          removed: false,
        });

        const state = await service.getState('queer-devs', 'user-1');

        expect(state).toBeDefined();
      },
    );
  });

  // SEC-41: a 403 for a real private slug against a 404 for an unknown one
  // used to confirm that a guessed private community exists.
  describe.each([
    [
      'open',
      () =>
        service.open('queer-devs', 'stranger-1', {
          reason: 'The owner has not been seen here for months.',
        }),
    ],
    ['withdraw', () => service.withdraw('queer-devs', 'stranger-1')],
  ])('%s for a caller off the roster', (_method, call) => {
    it('answers a private community with the unknown-slug 404', async () => {
      communities.findOne.mockResolvedValue({
        ...LIVE_COMMUNITY,
        accessTier: AccessTier.Private,
      });
      members.findOne.mockResolvedValue(null);

      const refusal = call();

      await expect(refusal).rejects.toBeInstanceOf(NotFoundException);
      await expect(refusal).rejects.toThrow('Community not found');
    });

    // D1 keeps the private outsider's 404 on an archived community too: the
    // roster check answers before the archive does.
    it('answers an archived private community with the unknown-slug 404', async () => {
      communities.findOne.mockResolvedValue({
        ...ARCHIVED_COMMUNITY,
        accessTier: AccessTier.Private,
      });
      members.findOne.mockResolvedValue(null);

      await expect(call()).rejects.toMatchObject({
        status: 404,
        response: { code: 'COMMUNITY_NOT_FOUND' },
      });
    });

    it('answers a public community with 403', async () => {
      communities.findOne.mockResolvedValue(LIVE_COMMUNITY);
      members.findOne.mockResolvedValue(null);

      const refusal = call();

      await expect(refusal).rejects.toBeInstanceOf(ForbiddenException);
      await expect(refusal).rejects.toThrow('Only roster members can do that');
    });

    it('answers parent staff of a private space with 403', async () => {
      communities.findOne.mockResolvedValue({
        ...LIVE_COMMUNITY,
        accessTier: AccessTier.Private,
        parentId: 'parent-1',
      });
      members.findOne.mockResolvedValue(null);
      members.find.mockResolvedValue([
        { ...MEMBERSHIP, communityId: 'parent-1', role: RosterRole.Mod },
      ]);

      await expect(call()).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  // D1: an archived community is read-only. Its roster hears 409
  // `COMMUNITY_ARCHIVED` after the roster check, and nothing is read or
  // written past it.
  describe.each([
    [
      'open',
      () =>
        service.open('queer-devs', 'user-1', {
          reason: 'The owner has not been seen here for months.',
        }),
    ],
    ['withdraw', () => service.withdraw('queer-devs', 'user-1')],
  ])('%s on an archived community', (_method, call) => {
    it('answers a roster member with 409 COMMUNITY_ARCHIVED', async () => {
      communities.findOne.mockResolvedValue(ARCHIVED_COMMUNITY);
      members.findOne.mockResolvedValue(MEMBERSHIP);

      await expect(call()).rejects.toMatchObject({
        status: 409,
        response: { code: 'COMMUNITY_ARCHIVED' },
      });
      expect(reviewRequests.findOne).not.toHaveBeenCalled();
    });
  });

  // R3-11: the owner-only tier reads the owner of record
  // (`Community.ownerId`) through `isCommunityOwnerOfRecord`.
  describe('the owner of record', () => {
    const OWNER_MEMBERSHIP: CommunityMember = {
      ...MEMBERSHIP,
      id: 'membership-owner',
      userId: 'owner-1',
      role: RosterRole.Owner,
    };

    it('is refused when filing about their own community', async () => {
      communities.findOne.mockResolvedValue(LIVE_COMMUNITY);
      members.findOne.mockResolvedValue(OWNER_MEMBERSHIP);

      await expect(
        service.open('queer-devs', 'owner-1', {
          reason: 'The owner has not been seen here for months.',
        }),
      ).rejects.toMatchObject({
        response: { code: 'COMMUNITY_OWNER_REVIEW_OWN_COMMUNITY' },
      });
    });

    it('reads canOpen false and canWithdraw true while a request is open', async () => {
      communities.findOne.mockResolvedValue(LIVE_COMMUNITY);
      members.findOne.mockResolvedValue(OWNER_MEMBERSHIP);
      reviewRequests.findOne.mockResolvedValue({
        id: 'request-1',
        communityId: 'community-1',
        requestedByUserId: 'user-1',
        reason: null,
        status: CommunityOwnerReviewRequestStatus.Open,
        createdAt: new Date('2026-02-15T00:00:00.000Z'),
        resolvedAt: null,
      });
      profiles.find.mockResolvedValue([REQUESTER_PROFILE_ROW]);

      const state = await service.getState('queer-devs', 'owner-1');

      expect(state.canOpen).toBe(false);
      expect(state.canWithdraw).toBe(true);
    });

    it('treats a co-owner as a member who may file', async () => {
      communities.findOne.mockResolvedValue(LIVE_COMMUNITY);
      members.findOne.mockResolvedValue({
        ...MEMBERSHIP,
        role: RosterRole.CoOwner,
      });
      reviewRequests.findOne.mockResolvedValue(null);

      const state = await service.getState('queer-devs', 'user-1');

      expect(state.canOpen).toBe(true);
    });
  });
});
