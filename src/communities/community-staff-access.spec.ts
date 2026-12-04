import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { IsNull } from 'typeorm';
import {
  CommunityMember,
  CommunityNotificationLevel,
  RosterRole,
} from './entities/community-member.entity';
import {
  AccessTier,
  Community,
  CommunityKind,
  CommunityType,
} from './entities/community.entity';
import {
  resolveMemberCommunity,
  resolveMemberCommunityInterior,
  resolveOwnerLevelCommunity,
  resolveStaffCommunity,
  resolveStaffCommunityForRead,
} from './community-staff-access';

describe('community-staff-access', () => {
  let communities: { findOne: jest.Mock };
  let members: { findOne: jest.Mock };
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
    archivedAt: new Date('2026-02-01T00:00:00.000Z'),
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

  beforeEach(() => {
    communities = { findOne: jest.fn() };
    members = { findOne: jest.fn() };
    contentModeration = {
      stateFor: jest.fn().mockResolvedValue({ hidden: false, removed: false }),
    };
  });

  describe('resolveMemberCommunity', () => {
    it('admits a roster member of an archived community', async () => {
      communities.findOne.mockResolvedValue(ARCHIVED_COMMUNITY);
      members.findOne.mockResolvedValue(MEMBERSHIP);

      const access = await resolveMemberCommunity(
        communities as never,
        members as never,
        'queer-devs',
        'user-1',
      );

      expect(access.community).toBe(ARCHIVED_COMMUNITY);
      expect(access.role).toBe(RosterRole.Member);
      expect(communities.findOne).toHaveBeenCalledWith({
        where: { slug: 'queer-devs' },
      });
    });

    it('refuses a non-member with 403', async () => {
      communities.findOne.mockResolvedValue(LIVE_COMMUNITY);
      members.findOne.mockResolvedValue(null);

      await expect(
        resolveMemberCommunity(
          communities as never,
          members as never,
          'queer-devs',
          'stranger-1',
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('404s an unknown slug', async () => {
      communities.findOne.mockResolvedValue(null);

      await expect(
        resolveMemberCommunity(
          communities as never,
          members as never,
          'unknown-slug',
          'user-1',
        ),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    // SEC-41: a 403 here used to confirm that a guessed private slug exists.
    it('answers a non-member of a private community with the unknown-slug 404', async () => {
      communities.findOne.mockResolvedValue({
        ...LIVE_COMMUNITY,
        accessTier: AccessTier.Private,
      });
      members.findOne.mockResolvedValue(null);

      const refusal = resolveMemberCommunity(
        communities as never,
        members as never,
        'queer-devs',
        'stranger-1',
      );

      await expect(refusal).rejects.toBeInstanceOf(NotFoundException);
      await expect(refusal).rejects.toThrow('Community not found');
    });

    it('still admits a roster member of a private community', async () => {
      communities.findOne.mockResolvedValue({
        ...LIVE_COMMUNITY,
        accessTier: AccessTier.Private,
      });
      members.findOne.mockResolvedValue(MEMBERSHIP);

      const access = await resolveMemberCommunity(
        communities as never,
        members as never,
        'queer-devs',
        'user-1',
      );

      expect(access.role).toBe(RosterRole.Member);
    });
  });

  // ENG-426 follow-up: `CommunityResourcesService.listBySlug` (the Library
  // shelf) used to serve a plain member of a community a moderator had
  // hidden or removed, even though `getBySlug`, posts, replies and the
  // roster already 404 it. This resolver closes that gap.
  describe('resolveMemberCommunityInterior', () => {
    it('throws NotFoundException for a plain member of a taken-down community', async () => {
      communities.findOne.mockResolvedValue(LIVE_COMMUNITY);
      members.findOne.mockResolvedValue(MEMBERSHIP);
      contentModeration.stateFor.mockResolvedValue({
        hidden: true,
        removed: false,
      });

      await expect(
        resolveMemberCommunityInterior(
          communities as never,
          members as never,
          contentModeration,
          'queer-devs',
          'user-1',
        ),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it.each([RosterRole.Owner, RosterRole.CoOwner, RosterRole.Mod])(
      'still admits a taken-down community for its %s',
      async (role) => {
        communities.findOne.mockResolvedValue(LIVE_COMMUNITY);
        members.findOne.mockResolvedValue({ ...MEMBERSHIP, role });
        contentModeration.stateFor.mockResolvedValue({
          hidden: true,
          removed: false,
        });

        const access = await resolveMemberCommunityInterior(
          communities as never,
          members as never,
          contentModeration,
          'queer-devs',
          'user-1',
        );

        expect(access.role).toBe(role);
      },
    );

    it('still admits a roster member of a merely archived community', async () => {
      communities.findOne.mockResolvedValue(ARCHIVED_COMMUNITY);
      members.findOne.mockResolvedValue(MEMBERSHIP);

      const access = await resolveMemberCommunityInterior(
        communities as never,
        members as never,
        contentModeration,
        'queer-devs',
        'user-1',
      );

      expect(access.community).toBe(ARCHIVED_COMMUNITY);
      expect(access.role).toBe(RosterRole.Member);
    });

    it('still refuses a non-member with 403', async () => {
      communities.findOne.mockResolvedValue(LIVE_COMMUNITY);
      members.findOne.mockResolvedValue(null);

      await expect(
        resolveMemberCommunityInterior(
          communities as never,
          members as never,
          contentModeration,
          'queer-devs',
          'stranger-1',
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  describe('resolveStaffCommunity', () => {
    const resolveStaffAs = (userId: string) =>
      resolveStaffCommunity(
        communities as never,
        members as never,
        'queer-devs',
        userId,
        contentModeration,
      );

    it('404s an unknown slug before reading the roster', async () => {
      communities.findOne.mockResolvedValue(null);

      await expect(resolveStaffAs('user-1')).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(communities.findOne).toHaveBeenCalledWith({
        where: { slug: 'queer-devs' },
      });
      expect(members.findOne).not.toHaveBeenCalled();
    });

    // D1: an archived community is read-only, so staff hear 409 with one
    // code and one sentence.
    it.each([RosterRole.Owner, RosterRole.CoOwner, RosterRole.Mod])(
      'answers the %s of an archived community with 409 COMMUNITY_ARCHIVED',
      async (role) => {
        communities.findOne.mockResolvedValue(ARCHIVED_COMMUNITY);
        members.findOne.mockResolvedValue({ ...MEMBERSHIP, role });

        const refusal = resolveStaffAs('user-1');

        await expect(refusal).rejects.toBeInstanceOf(ConflictException);
        await expect(refusal).rejects.toMatchObject({
          response: { code: 'COMMUNITY_ARCHIVED' },
        });
      },
    );

    it('still answers a private outsider of an archived community with the 404', async () => {
      communities.findOne.mockResolvedValue({
        ...ARCHIVED_COMMUNITY,
        accessTier: AccessTier.Private,
      });
      members.findOne.mockResolvedValue(null);

      await expect(resolveStaffAs('stranger-1')).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    // D3: nobody acts in the name of a taken-down community.
    it.each([RosterRole.Owner, RosterRole.CoOwner, RosterRole.Mod])(
      'answers the %s of a taken-down community with 403 COMMUNITY_TAKEN_DOWN',
      async (role) => {
        communities.findOne.mockResolvedValue(LIVE_COMMUNITY);
        members.findOne.mockResolvedValue({ ...MEMBERSHIP, role });
        contentModeration.stateFor.mockResolvedValue({
          hidden: false,
          removed: true,
        });

        const refusal = resolveStaffAs('user-1');

        await expect(refusal).rejects.toBeInstanceOf(ForbiddenException);
        await expect(refusal).rejects.toMatchObject({
          response: { code: 'COMMUNITY_TAKEN_DOWN' },
        });
        expect(contentModeration.stateFor).toHaveBeenCalledWith(
          'community',
          'queer-devs',
        );
      },
    );

    // R3-09: takedown is answered before the role, so a member hears 404.
    it('answers a plain member of a taken-down community with the 404', async () => {
      communities.findOne.mockResolvedValue(LIVE_COMMUNITY);
      members.findOne.mockResolvedValue(MEMBERSHIP);
      contentModeration.stateFor.mockResolvedValue({
        hidden: true,
        removed: false,
      });

      const refusal = resolveStaffAs('user-1');

      await expect(refusal).rejects.toBeInstanceOf(NotFoundException);
      await expect(refusal).rejects.toThrow('Community not found');
    });

    // SEC-41: the same answer an unknown slug gets, so probing a guessed slug
    // learns nothing about a private community.
    it('answers a non-member of a private community with the unknown-slug 404', async () => {
      communities.findOne.mockResolvedValue({
        ...LIVE_COMMUNITY,
        accessTier: AccessTier.Private,
      });
      members.findOne.mockResolvedValue(null);

      const refusal = resolveStaffAs('stranger-1');

      await expect(refusal).rejects.toBeInstanceOf(NotFoundException);
      await expect(refusal).rejects.toThrow('Community not found');
    });

    // D4: a caller off the roster hears the plain member's sentence.
    it('refuses a non-member of a public community with the staff role 403', async () => {
      communities.findOne.mockResolvedValue(LIVE_COMMUNITY);
      members.findOne.mockResolvedValue(null);

      const refusal = resolveStaffAs('stranger-1');

      await expect(refusal).rejects.toBeInstanceOf(ForbiddenException);
      await expect(refusal).rejects.toMatchObject({
        response: { code: 'COMMUNITY_STAFF_ROLE_REQUIRED' },
      });
    });

    // A member already knows the community exists, so they keep the 403.
    it('refuses a plain member of a private community with 403', async () => {
      communities.findOne.mockResolvedValue({
        ...LIVE_COMMUNITY,
        accessTier: AccessTier.Private,
      });
      members.findOne.mockResolvedValue(MEMBERSHIP);

      const refusal = resolveStaffAs('user-1');

      await expect(refusal).rejects.toBeInstanceOf(ForbiddenException);
      await expect(refusal).rejects.toThrow(
        'Only the community owner, a co-owner or a moderator can do that',
      );
    });
  });

  describe('resolveStaffCommunityForRead', () => {
    const resolveForReadAs = (userId: string) =>
      resolveStaffCommunityForRead(
        communities as never,
        members as never,
        'queer-devs',
        userId,
        contentModeration,
      );

    it('keeps the 404 for an archived community', async () => {
      communities.findOne.mockResolvedValue(null);

      await expect(resolveForReadAs('user-1')).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(communities.findOne).toHaveBeenCalledWith({
        where: { slug: 'queer-devs', archivedAt: IsNull() },
      });
      expect(members.findOne).not.toHaveBeenCalled();
    });

    it.each([RosterRole.Owner, RosterRole.CoOwner, RosterRole.Mod])(
      'lets the %s read a taken-down community',
      async (role) => {
        communities.findOne.mockResolvedValue(LIVE_COMMUNITY);
        members.findOne.mockResolvedValue({ ...MEMBERSHIP, role });
        contentModeration.stateFor.mockResolvedValue({
          hidden: true,
          removed: false,
        });

        const access = await resolveForReadAs('user-1');

        expect(access.role).toBe(role);
      },
    );

    it('answers a plain member of a taken-down community with the 404', async () => {
      communities.findOne.mockResolvedValue(LIVE_COMMUNITY);
      members.findOne.mockResolvedValue(MEMBERSHIP);
      contentModeration.stateFor.mockResolvedValue({
        hidden: true,
        removed: false,
      });

      await expect(resolveForReadAs('user-1')).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('refuses a plain member of a live community with the staff role 403', async () => {
      communities.findOne.mockResolvedValue(LIVE_COMMUNITY);
      members.findOne.mockResolvedValue(MEMBERSHIP);

      await expect(resolveForReadAs('user-1')).rejects.toMatchObject({
        response: { code: 'COMMUNITY_STAFF_ROLE_REQUIRED' },
      });
    });
  });

  describe('resolveOwnerLevelCommunity', () => {
    const resolveAs = (userId: string) =>
      resolveOwnerLevelCommunity(
        communities as never,
        members as never,
        'queer-devs',
        userId,
        contentModeration,
      );

    it.each([RosterRole.Owner, RosterRole.CoOwner])(
      'admits the community %s',
      async (role) => {
        communities.findOne.mockResolvedValue(LIVE_COMMUNITY);
        members.findOne.mockResolvedValue({ ...MEMBERSHIP, role });

        const access = await resolveAs('user-1');

        expect(access.role).toBe(role);
        expect(access.community).toBe(LIVE_COMMUNITY);
      },
    );

    it('refuses a moderator', async () => {
      communities.findOne.mockResolvedValue(LIVE_COMMUNITY);
      members.findOne.mockResolvedValue({
        ...MEMBERSHIP,
        role: RosterRole.Mod,
      });

      const refusal = resolveAs('user-1');

      await expect(refusal).rejects.toBeInstanceOf(ForbiddenException);
      await expect(refusal).rejects.toThrow(
        'Only the community owner or a co-owner can do that',
      );
    });

    it('refuses a plain member', async () => {
      communities.findOne.mockResolvedValue(LIVE_COMMUNITY);
      members.findOne.mockResolvedValue(MEMBERSHIP);

      const refusal = resolveAs('user-1');

      await expect(refusal).rejects.toBeInstanceOf(ForbiddenException);
      await expect(refusal).rejects.toThrow(
        'Only the community owner or a co-owner can do that',
      );
    });

    it('refuses a non-member of a public community with 403', async () => {
      communities.findOne.mockResolvedValue(LIVE_COMMUNITY);
      members.findOne.mockResolvedValue(null);

      const refusal = resolveAs('stranger-1');

      await expect(refusal).rejects.toBeInstanceOf(ForbiddenException);
      await expect(refusal).rejects.toThrow('Only roster members can do that');
    });

    it('404s a non-member of a private community', async () => {
      communities.findOne.mockResolvedValue({
        ...LIVE_COMMUNITY,
        accessTier: AccessTier.Private,
      });
      members.findOne.mockResolvedValue(null);

      await expect(resolveAs('stranger-1')).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('404s an unknown slug before reading the roster', async () => {
      communities.findOne.mockResolvedValue(null);

      await expect(resolveAs('user-1')).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(communities.findOne).toHaveBeenCalledWith({
        where: { slug: 'queer-devs' },
      });
      expect(members.findOne).not.toHaveBeenCalled();
    });

    it('answers an owner of an archived community with 409 COMMUNITY_ARCHIVED', async () => {
      communities.findOne.mockResolvedValue(ARCHIVED_COMMUNITY);
      members.findOne.mockResolvedValue({
        ...MEMBERSHIP,
        role: RosterRole.Owner,
      });

      await expect(resolveAs('user-1')).rejects.toMatchObject({
        status: 409,
        response: { code: 'COMMUNITY_ARCHIVED' },
      });
    });

    it('answers a co-owner of a taken-down community with 403 COMMUNITY_TAKEN_DOWN', async () => {
      communities.findOne.mockResolvedValue(LIVE_COMMUNITY);
      members.findOne.mockResolvedValue({
        ...MEMBERSHIP,
        role: RosterRole.CoOwner,
      });
      contentModeration.stateFor.mockResolvedValue({
        hidden: true,
        removed: false,
      });

      await expect(resolveAs('user-1')).rejects.toMatchObject({
        status: 403,
        response: { code: 'COMMUNITY_TAKEN_DOWN' },
      });
    });
  });
});
