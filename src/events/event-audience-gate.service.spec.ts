import { NotFoundException } from '@nestjs/common';
import { FindOperator, In } from 'typeorm';
import { CommunityMembershipService } from '../communities/community-membership.service';
import { RosterRole } from '../communities/entities/community-member.entity';
import { EventAudienceGateService } from './event-audience-gate.service';
import { EventVisibility } from './entities/event.entity';
import { EventCohost } from './entities/event-cohost.entity';
import { EventCommunityStatus } from './entities/event-community.entity';

function build() {
  const invites = {
    exists: jest.fn().mockResolvedValue(false),
    find: jest.fn().mockResolvedValue([]),
  };
  const rsvps = {
    exists: jest.fn().mockResolvedValue(false),
    find: jest.fn().mockResolvedValue([]),
  };
  const cohosts = {
    find: jest
      .fn<Promise<Pick<EventCohost, 'eventId'>[]>, [unknown]>()
      .mockResolvedValue([]),
  };
  const connectionsService = {
    areConnected: jest.fn().mockResolvedValue(false),
    mutualCountsByUserIds: jest.fn().mockResolvedValue(new Map()),
    allAcceptedConnectionUserIds: jest.fn().mockResolvedValue([]),
    acceptedConnectionsAmong: jest.fn().mockResolvedValue(new Set<string>()),
  };
  const membership = {
    isMember: jest.fn().mockResolvedValue(false),
    effectiveCommunityIdsForUser: jest.fn().mockResolvedValue([]),
  };
  // Read by `audienceAmong` alone (the `community` tier for a candidate set).
  const communityMembers = { find: jest.fn().mockResolvedValue([]) };
  // The space rule (F5) reads a lead community's parent link: `findOne` for
  // one event, `find` for a page. No row by default, so no lead is a space.
  const communities = {
    findOne: jest.fn().mockResolvedValue(null),
    find: jest.fn().mockResolvedValue([]),
  };
  // Accepted guest communities widen the `community` tier. None by default.
  const eventCommunities = { find: jest.fn().mockResolvedValue([]) };
  const service = new EventAudienceGateService(
    invites as never,
    rsvps as never,
    cohosts as never,
    connectionsService as never,
    membership as never,
    communityMembers as never,
    communities as never,
    eventCommunities as never,
  );
  return {
    service,
    invites,
    rsvps,
    cohosts,
    connectionsService,
    membership,
    communityMembers,
    communities,
    eventCommunities,
  };
}

const HOST_ID = 'host-1';
const VIEWER_ID = 'viewer-1';
const EVENT_ID = 'event-1';

function baseEvent(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: EVENT_ID,
    hostId: HOST_ID,
    communityId: null,
    visibility: EventVisibility.Public,
    ...overrides,
  } as never;
}

const PARENT_COMMUNITY_ID = 'parent-1';
const SPACE_COMMUNITY_ID = 'space-1';
const SEEDED_COMMUNITIES = [
  { id: PARENT_COMMUNITY_ID, parentId: null },
  { id: SPACE_COMMUNITY_ID, parentId: PARENT_COMMUNITY_ID },
];

type WhereShape = Record<string, unknown> | Record<string, unknown>[];

/**
 * Whether a seeded row passes a TypeORM-style `where`: a plain value compares
 * equal, an `In(...)` operator checks membership, and an array is an OR of
 * its branches.
 */
function matchesWhere(
  where: WhereShape,
  row: Record<string, unknown>,
): boolean {
  const branches = Array.isArray(where) ? where : [where];
  return branches.some((branch) =>
    Object.entries(branch).every(([key, expected]) =>
      expected instanceof FindOperator
        ? (expected.value as unknown[]).includes(row[key])
        : expected === row[key],
    ),
  );
}

/**
 * The gate over a REAL `CommunityMembershipService` reading the viewer's
 * seeded roster in a parent and its space, so `assertViewable` and the batch
 * paths are held to one effective-role rule. The gate's own community and
 * roster reads (the space rule, `audienceAmong`) see the same seeded rows.
 */
function buildWithRoster(
  rosterRows: Array<{ communityId: string; role: RosterRole }>,
) {
  const built = build();
  const seededRoster = rosterRows.map((row) => ({
    ...row,
    userId: VIEWER_ID,
  }));
  const communityRepository = {
    find: jest.fn(({ where }: { where: WhereShape }) =>
      Promise.resolve(
        SEEDED_COMMUNITIES.filter((row) => matchesWhere(where, row)),
      ),
    ),
    findOne: jest.fn(({ where }: { where: WhereShape }) =>
      Promise.resolve(
        SEEDED_COMMUNITIES.find((row) => matchesWhere(where, row)) ?? null,
      ),
    ),
  };
  const memberRepository = {
    find: jest.fn(({ where }: { where: WhereShape }) =>
      Promise.resolve(seededRoster.filter((row) => matchesWhere(where, row))),
    ),
  };
  const membership = new CommunityMembershipService(
    communityRepository as never,
    memberRepository as never,
    {} as never,
    {} as never,
    {} as never,
  );
  const service = new EventAudienceGateService(
    built.invites as never,
    built.rsvps as never,
    built.cohosts as never,
    built.connectionsService as never,
    membership,
    memberRepository as never,
    communityRepository as never,
    built.eventCommunities as never,
  );
  return { service, memberRepository, cohosts: built.cohosts };
}

describe('EventAudienceGateService', () => {
  describe('assertViewable', () => {
    it('admits an organizer unconditionally, for every tier, without querying anything', async () => {
      const { service, invites, rsvps, connectionsService, membership } =
        build();
      const event = baseEvent({ visibility: EventVisibility.InviteOnly });

      await expect(
        service.assertViewable(event, VIEWER_ID, true),
      ).resolves.toBeUndefined();

      expect(invites.exists).not.toHaveBeenCalled();
      expect(rsvps.exists).not.toHaveBeenCalled();
      expect(connectionsService.areConnected).not.toHaveBeenCalled();
      expect(membership.isMember).not.toHaveBeenCalled();
    });

    it('public/members admit a non-organizer without querying anything', async () => {
      const { service, invites, connectionsService, membership } = build();
      const event = baseEvent({ visibility: EventVisibility.Members });

      await expect(
        service.assertViewable(event, VIEWER_ID, false),
      ).resolves.toBeUndefined();
      expect(invites.exists).not.toHaveBeenCalled();
      expect(connectionsService.areConnected).not.toHaveBeenCalled();
      expect(membership.isMember).not.toHaveBeenCalled();
    });

    describe('invite_only', () => {
      const event = baseEvent({ visibility: EventVisibility.InviteOnly });

      it('admits an invited non-organizer', async () => {
        const { service, invites } = build();
        invites.exists.mockResolvedValue(true);
        await expect(
          service.assertViewable(event, VIEWER_ID, false),
        ).resolves.toBeUndefined();
      });

      it('admits a non-organizer with a live (non-cancelled) RSVP even without a formal invite', async () => {
        const { service, rsvps } = build();
        rsvps.exists.mockResolvedValue(true);
        await expect(
          service.assertViewable(event, VIEWER_ID, false),
        ).resolves.toBeUndefined();
      });

      it("rejects (404) a non-organizer who is neither invited nor RSVP'd", async () => {
        const { service } = build();
        await expect(
          service.assertViewable(event, VIEWER_ID, false),
        ).rejects.toBeInstanceOf(NotFoundException);
      });

      it('invite_only admits only pending or accepted invites', async () => {
        const { service, invites } = build();
        invites.exists.mockResolvedValue(true);

        await service.assertViewable(event, VIEWER_ID, false);

        expect(invites.exists).toHaveBeenCalledWith({
          where: {
            eventId: EVENT_ID,
            inviteeId: VIEWER_ID,
            status: In(['pending', 'accepted']),
          },
        });
      });
    });

    describe('network', () => {
      const event = baseEvent({ visibility: EventVisibility.Network });

      it('admits a non-organizer directly connected to the host', async () => {
        const { service, connectionsService } = build();
        connectionsService.areConnected.mockResolvedValue(true);
        await expect(
          service.assertViewable(event, VIEWER_ID, false),
        ).resolves.toBeUndefined();
      });

      it('rejects (404) a non-organizer not connected to the host', async () => {
        const { service } = build();
        await expect(
          service.assertViewable(event, VIEWER_ID, false),
        ).rejects.toBeInstanceOf(NotFoundException);
      });
    });

    describe('extended_network', () => {
      const event = baseEvent({ visibility: EventVisibility.ExtendedNetwork });

      it('admits a directly-connected non-organizer without needing the mutual-count query', async () => {
        const { service, connectionsService } = build();
        connectionsService.areConnected.mockResolvedValue(true);
        await expect(
          service.assertViewable(event, VIEWER_ID, false),
        ).resolves.toBeUndefined();
        expect(connectionsService.mutualCountsByUserIds).not.toHaveBeenCalled();
      });

      it('admits a 2nd-degree (mutual-only) non-organizer', async () => {
        const { service, connectionsService } = build();
        connectionsService.areConnected.mockResolvedValue(false);
        connectionsService.mutualCountsByUserIds.mockResolvedValue(
          new Map([[HOST_ID, 2]]),
        );
        await expect(
          service.assertViewable(event, VIEWER_ID, false),
        ).resolves.toBeUndefined();
      });

      it('rejects (404) a non-organizer with no direct or mutual connection', async () => {
        const { service } = build();
        await expect(
          service.assertViewable(event, VIEWER_ID, false),
        ).rejects.toBeInstanceOf(NotFoundException);
      });
    });

    describe('community', () => {
      const event = baseEvent({
        visibility: EventVisibility.Community,
        communityId: 'community-1',
      });

      it('admits a non-organizer roster member', async () => {
        const { service, membership } = build();
        membership.isMember.mockResolvedValue(true);
        await expect(
          service.assertViewable(event, VIEWER_ID, false),
        ).resolves.toBeUndefined();
      });

      it('rejects (404) a non-organizer non-member', async () => {
        const { service } = build();
        await expect(
          service.assertViewable(event, VIEWER_ID, false),
        ).rejects.toBeInstanceOf(NotFoundException);
      });
    });
  });

  describe('filterViewable', () => {
    it('returns [] immediately for an empty page, without querying anything', async () => {
      const { service, cohosts, invites, connectionsService, membership } =
        build();
      await expect(service.filterViewable([], VIEWER_ID)).resolves.toEqual([]);
      expect(cohosts.find).not.toHaveBeenCalled();
      expect(invites.find).not.toHaveBeenCalled();
      expect(
        connectionsService.allAcceptedConnectionUserIds,
      ).not.toHaveBeenCalled();
      expect(membership.effectiveCommunityIdsForUser).not.toHaveBeenCalled();
    });

    // The five cases fix round 2's browse-predicate-based filter
    // wrongly dropped from a viewer's saved list — each must now appear.
    it("case 1: an invited (non-organizer) member's bookmarked invite_only event appears", async () => {
      const { service, invites } = build();
      const event = baseEvent({
        id: 'invite-only-event',
        visibility: EventVisibility.InviteOnly,
      });
      invites.find.mockResolvedValue([{ eventId: 'invite-only-event' }]);

      const result = await service.filterViewable([event], VIEWER_ID);
      expect(result).toEqual([event]);
    });

    it('invite_only admits only pending or accepted invites', async () => {
      const { service, invites } = build();
      const event = baseEvent({
        id: 'invite-only-event',
        visibility: EventVisibility.InviteOnly,
      });

      await service.filterViewable([event], VIEWER_ID);

      expect(invites.find).toHaveBeenCalledWith({
        where: {
          inviteeId: VIEWER_ID,
          eventId: In(['invite-only-event']),
          status: In(['pending', 'accepted']),
        },
        select: { eventId: true },
      });
    });

    it("case 2: a 2nd-degree (mutual-only) member's bookmarked extended_network event appears", async () => {
      const { service, connectionsService } = build();
      const event = baseEvent({
        id: 'extended-network-event',
        visibility: EventVisibility.ExtendedNetwork,
      });
      connectionsService.allAcceptedConnectionUserIds.mockResolvedValue([]); // not directly connected
      connectionsService.mutualCountsByUserIds.mockResolvedValue(
        new Map([[HOST_ID, 1]]),
      );

      const result = await service.filterViewable([event], VIEWER_ID);
      expect(result).toEqual([event]);
    });

    it("case 3: an organizer's own bookmarked network event appears (nobody is connected to themselves)", async () => {
      const { service, connectionsService } = build();
      const event = baseEvent({
        id: 'my-network-event',
        hostId: VIEWER_ID, // viewer IS the host
        visibility: EventVisibility.Network,
      });

      const result = await service.filterViewable([event], VIEWER_ID);
      expect(result).toEqual([event]);
      // Organizer bypass short-circuits before any connection lookup is
      // even needed for THIS event.
      expect(
        connectionsService.allAcceptedConnectionUserIds,
      ).not.toHaveBeenCalled();
    });

    it("case 4: an organizer's own community event appears even after leaving that community", async () => {
      const { service, membership } = build();
      const event = baseEvent({
        id: 'my-old-community-event',
        hostId: VIEWER_ID,
        visibility: EventVisibility.Community,
        communityId: 'community-1',
      });
      membership.effectiveCommunityIdsForUser.mockResolvedValue([]); // no longer a member of anything

      const result = await service.filterViewable([event], VIEWER_ID);
      expect(result).toEqual([event]);
    });

    it("case 5: an organizer's own invite_only/extended_network event appears", async () => {
      const { service } = build();
      const inviteOnly = baseEvent({
        id: 'my-invite-only-event',
        hostId: VIEWER_ID,
        visibility: EventVisibility.InviteOnly,
      });
      const extendedNetwork = baseEvent({
        id: 'my-extended-network-event',
        hostId: VIEWER_ID,
        visibility: EventVisibility.ExtendedNetwork,
      });

      const result = await service.filterViewable(
        [inviteOnly, extendedNetwork],
        VIEWER_ID,
      );
      expect(result).toEqual([inviteOnly, extendedNetwork]);
    });

    it('still excludes a stranger with no connection/membership/invite from any scoped tier (no over-correction)', async () => {
      const { service } = build();
      const events = [
        baseEvent({ id: 'e-invite', visibility: EventVisibility.InviteOnly }),
        baseEvent({ id: 'e-network', visibility: EventVisibility.Network }),
        baseEvent({
          id: 'e-extended',
          visibility: EventVisibility.ExtendedNetwork,
        }),
        baseEvent({
          id: 'e-community',
          visibility: EventVisibility.Community,
          communityId: 'community-1',
        }),
      ];

      const result = await service.filterViewable(events, VIEWER_ID);
      expect(result).toEqual([]);
    });

    it('keeps public/members events for everyone without any per-tier query', async () => {
      const { service, invites, connectionsService, membership } = build();
      const events = [
        baseEvent({ id: 'e-public', visibility: EventVisibility.Public }),
        baseEvent({ id: 'e-members', visibility: EventVisibility.Members }),
      ];

      const result = await service.filterViewable(events, VIEWER_ID);
      expect(result).toEqual(events);
      expect(invites.find).not.toHaveBeenCalled();
      expect(
        connectionsService.allAcceptedConnectionUserIds,
      ).not.toHaveBeenCalled();
      expect(membership.effectiveCommunityIdsForUser).not.toHaveBeenCalled();
    });

    it('batches the co-host lookup ONCE for the whole page (no N+1)', async () => {
      const { service, cohosts } = build();
      const events = [
        baseEvent({ id: 'e1', visibility: EventVisibility.Public }),
        baseEvent({ id: 'e2', visibility: EventVisibility.Members }),
        baseEvent({ id: 'e3', visibility: EventVisibility.Public }),
      ];

      await service.filterViewable(events, VIEWER_ID);

      expect(cohosts.find).toHaveBeenCalledTimes(1);
      expect(cohosts.find).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            userId: VIEWER_ID,
          }) as Partial<EventCohost>,
        }),
      );
    });

    it('batches the mutual-count lookup to only the extended_network host ids still needing it', async () => {
      const { service, connectionsService } = build();
      connectionsService.allAcceptedConnectionUserIds.mockResolvedValue([
        'already-connected-host',
      ]);
      const events = [
        baseEvent({
          id: 'e1',
          hostId: 'already-connected-host',
          visibility: EventVisibility.ExtendedNetwork,
        }),
        baseEvent({
          id: 'e2',
          hostId: 'needs-mutual-check-host',
          visibility: EventVisibility.ExtendedNetwork,
        }),
      ];

      await service.filterViewable(events, VIEWER_ID);

      expect(connectionsService.mutualCountsByUserIds).toHaveBeenCalledWith(
        VIEWER_ID,
        ['needs-mutual-check-host'],
      );
    });
  });

  describe('audienceAmong', () => {
    const CANDIDATES = [HOST_ID, 'cohost-1', 'member-a', 'member-b'];

    it('admits every candidate of a public gathering and names its organizers', async () => {
      const { service, cohosts, invites, connectionsService } = build();
      cohosts.find.mockResolvedValueOnce([{ userId: 'cohost-1' }] as never);

      const audience = await service.audienceAmong(baseEvent(), CANDIDATES);

      expect([...audience.organizerUserIds].sort()).toEqual(
        ['cohost-1', HOST_ID].sort(),
      );
      expect([...audience.viewerUserIds].sort()).toEqual(
        [...CANDIDATES].sort(),
      );
      expect(invites.find).not.toHaveBeenCalled();
      expect(
        connectionsService.acceptedConnectionsAmong,
      ).not.toHaveBeenCalled();
    });

    it('admits invited members and live RSVPs of an invite-only gathering, in one read each', async () => {
      const { service, invites, rsvps } = build();
      invites.find.mockResolvedValueOnce([{ inviteeId: 'member-a' }]);
      rsvps.find.mockResolvedValueOnce([]);

      const audience = await service.audienceAmong(
        baseEvent({ visibility: EventVisibility.InviteOnly }),
        CANDIDATES,
      );

      expect([...audience.viewerUserIds].sort()).toEqual(
        [HOST_ID, 'member-a'].sort(),
      );
      expect(invites.find).toHaveBeenCalledTimes(1);
      expect(rsvps.find).toHaveBeenCalledTimes(1);
    });

    it('invite_only admits only pending or accepted invites', async () => {
      const { service, invites } = build();

      await service.audienceAmong(
        baseEvent({ visibility: EventVisibility.InviteOnly }),
        CANDIDATES,
      );

      expect(invites.find).toHaveBeenCalledWith({
        where: {
          eventId: EVENT_ID,
          inviteeId: In(['cohost-1', 'member-a', 'member-b']),
          status: In(['pending', 'accepted']),
        },
        select: { inviteeId: true },
      });
    });

    it('admits the host connections and mutuals of an extended-network gathering', async () => {
      const { service, connectionsService } = build();
      connectionsService.acceptedConnectionsAmong.mockResolvedValueOnce(
        new Set(['member-a']),
      );
      connectionsService.mutualCountsByUserIds.mockResolvedValueOnce(
        new Map([['member-b', 2]]),
      );

      const audience = await service.audienceAmong(
        baseEvent({ visibility: EventVisibility.ExtendedNetwork }),
        ['member-a', 'member-b', 'stranger'],
      );

      expect([...audience.viewerUserIds].sort()).toEqual(
        ['member-a', 'member-b'].sort(),
      );
      expect(connectionsService.mutualCountsByUserIds).toHaveBeenCalledWith(
        HOST_ID,
        ['member-b', 'stranger'],
      );
    });

    it('admits the effective roster of a community gathering from one roster read', async () => {
      const { service, communities, communityMembers } = build();
      // Read twice now: once by the space rule (F5), which reads no roster
      // for a top-level lead, and once by the community tier.
      communities.findOne.mockResolvedValue({
        id: 'community-1',
        parentId: null,
      });
      communityMembers.find.mockResolvedValueOnce([
        { userId: 'member-a', communityId: 'community-1', role: 'member' },
      ]);

      const audience = await service.audienceAmong(
        baseEvent({
          visibility: EventVisibility.Community,
          communityId: 'community-1',
        }),
        ['member-a', 'member-b'],
      );

      expect([...audience.viewerUserIds]).toEqual(['member-a']);
      expect(communityMembers.find).toHaveBeenCalledTimes(1);
    });
  });

  describe('community tier in a space, over the real membership rule', () => {
    const spaceEvent = baseEvent({
      id: 'space-event',
      visibility: EventVisibility.Community,
      communityId: SPACE_COMMUNITY_ID,
    });

    it.each([RosterRole.Owner, RosterRole.CoOwner, RosterRole.Mod])(
      'admits a parent %s with no space row on the detail page and filterViewable',
      async (parentRole) => {
        const { service } = buildWithRoster([
          { communityId: PARENT_COMMUNITY_ID, role: parentRole },
        ]);

        await expect(
          service.assertViewable(spaceEvent, VIEWER_ID, false),
        ).resolves.toBeUndefined();
        await expect(
          service.filterViewable([spaceEvent], VIEWER_ID),
        ).resolves.toEqual([spaceEvent]);
      },
    );

    it('keeps a plain parent member out of a space they have not joined, on every path', async () => {
      const { service } = buildWithRoster([
        { communityId: PARENT_COMMUNITY_ID, role: RosterRole.Member },
      ]);

      await expect(
        service.assertViewable(spaceEvent, VIEWER_ID, false),
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(
        service.filterViewable([spaceEvent], VIEWER_ID),
      ).resolves.toEqual([]);
    });

    it('refuses a space row whose parent row is gone, on every path', async () => {
      const { service } = buildWithRoster([
        { communityId: SPACE_COMMUNITY_ID, role: RosterRole.Mod },
      ]);

      await expect(
        service.assertViewable(spaceEvent, VIEWER_ID, false),
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(
        service.filterViewable([spaceEvent], VIEWER_ID),
      ).resolves.toEqual([]);
    });

    it('still rejects a stranger on every path', async () => {
      const { service } = buildWithRoster([]);

      await expect(
        service.assertViewable(spaceEvent, VIEWER_ID, false),
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(
        service.filterViewable([spaceEvent], VIEWER_ID),
      ).resolves.toEqual([]);
    });
  });

  // F5 (user decision 2026-12-03, "effective role everywhere"): a gathering a
  // space leads reaches only viewers holding an effective role in that space,
  // whatever its tier, on the detail page, a filtered page and the mention
  // candidates alike. Organizers pass. Browse already worked this way.
  describe('space rule on every tier (F5)', () => {
    const publicSpaceEvent = baseEvent({
      id: 'public-space-event',
      visibility: EventVisibility.Public,
      communityId: SPACE_COMMUNITY_ID,
    });

    it('refuses a public space gathering to a stranger with the same 404, on every path', async () => {
      const { service } = buildWithRoster([]);

      await expect(
        service.assertViewable(publicSpaceEvent, VIEWER_ID, false),
      ).rejects.toThrow(new NotFoundException('Event not found'));
      await expect(
        service.filterViewable([publicSpaceEvent], VIEWER_ID),
      ).resolves.toEqual([]);
      const audience = await service.audienceAmong(publicSpaceEvent, [
        VIEWER_ID,
      ]);
      expect([...audience.viewerUserIds]).toEqual([]);
    });

    it('refuses a public space gathering to a plain parent member who has not joined the space', async () => {
      const { service } = buildWithRoster([
        { communityId: PARENT_COMMUNITY_ID, role: RosterRole.Member },
      ]);

      await expect(
        service.assertViewable(publicSpaceEvent, VIEWER_ID, false),
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(
        service.filterViewable([publicSpaceEvent], VIEWER_ID),
      ).resolves.toEqual([]);
    });

    it.each([RosterRole.Owner, RosterRole.CoOwner, RosterRole.Mod])(
      'admits a public space gathering to a parent %s with no space row, on every path',
      async (parentRole) => {
        const { service } = buildWithRoster([
          { communityId: PARENT_COMMUNITY_ID, role: parentRole },
        ]);

        await expect(
          service.assertViewable(publicSpaceEvent, VIEWER_ID, false),
        ).resolves.toBeUndefined();
        await expect(
          service.filterViewable([publicSpaceEvent], VIEWER_ID),
        ).resolves.toEqual([publicSpaceEvent]);
        const audience = await service.audienceAmong(publicSpaceEvent, [
          VIEWER_ID,
        ]);
        expect([...audience.viewerUserIds]).toEqual([VIEWER_ID]);
      },
    );

    it('admits a public space gathering to a space member who holds the parent row', async () => {
      const { service } = buildWithRoster([
        { communityId: PARENT_COMMUNITY_ID, role: RosterRole.Member },
        { communityId: SPACE_COMMUNITY_ID, role: RosterRole.Member },
      ]);

      await expect(
        service.assertViewable(publicSpaceEvent, VIEWER_ID, false),
      ).resolves.toBeUndefined();
      await expect(
        service.filterViewable([publicSpaceEvent], VIEWER_ID),
      ).resolves.toEqual([publicSpaceEvent]);
    });

    it('lets the organizer of a space gathering through without the space test', async () => {
      const { service, memberRepository } = buildWithRoster([]);
      const ownSpaceEvent = baseEvent({
        id: 'own-space-event',
        hostId: VIEWER_ID,
        visibility: EventVisibility.Public,
        communityId: SPACE_COMMUNITY_ID,
      });

      await expect(
        service.assertViewable(ownSpaceEvent, VIEWER_ID, true),
      ).resolves.toBeUndefined();
      await expect(
        service.filterViewable([ownSpaceEvent], VIEWER_ID),
      ).resolves.toEqual([ownSpaceEvent]);
      expect(memberRepository.find).not.toHaveBeenCalled();
    });

    it('reads no roster for a gathering a top-level community leads', async () => {
      const { service, memberRepository } = buildWithRoster([]);
      const parentEvent = baseEvent({
        id: 'parent-event',
        visibility: EventVisibility.Public,
        communityId: PARENT_COMMUNITY_ID,
      });

      await expect(
        service.assertViewable(parentEvent, VIEWER_ID, false),
      ).resolves.toBeUndefined();
      await expect(
        service.filterViewable([parentEvent], VIEWER_ID),
      ).resolves.toEqual([parentEvent]);
      expect(memberRepository.find).not.toHaveBeenCalled();
    });

    it('reads no community at all for a page with no community-led gathering', async () => {
      const { service, communities, membership } = build();

      await service.filterViewable([baseEvent()], VIEWER_ID);
      await service.assertViewable(baseEvent(), VIEWER_ID, false);

      expect(communities.find).not.toHaveBeenCalled();
      expect(communities.findOne).not.toHaveBeenCalled();
      expect(membership.effectiveCommunityIdsForUser).not.toHaveBeenCalled();
    });

    it('keeps a space gathering from members of its accepted guest outside the space', async () => {
      const { service, communities, eventCommunities, membership } = build();
      communities.find.mockResolvedValue([
        { id: SPACE_COMMUNITY_ID, parentId: PARENT_COMMUNITY_ID },
      ]);
      eventCommunities.find.mockResolvedValue([{ eventId: 'space-guest' }]);
      membership.effectiveCommunityIdsForUser.mockResolvedValue(['guest-1']);
      const guestedSpaceEvent = baseEvent({
        id: 'space-guest',
        visibility: EventVisibility.Community,
        communityId: SPACE_COMMUNITY_ID,
      });

      await expect(
        service.filterViewable([guestedSpaceEvent], VIEWER_ID),
      ).resolves.toEqual([]);
    });
  });

  describe('accepted guest communities (2026-10-08)', () => {
    const LEAD_ID = 'lead-1';
    const GUEST_ID = 'guest-1';
    const PENDING_GUEST_ID = 'guest-pending';
    const DECLINED_GUEST_ID = 'guest-declined';

    type GuestRow = {
      eventId: string;
      communityId: string;
      status: EventCommunityStatus;
    };

    // A fake honouring the `where` it is handed, so a pending or declined
    // row only stays out if the gate actually asked for accepted rows.
    const seedGuestRows = (
      eventCommunities: { find: jest.Mock },
      rows: GuestRow[],
    ): void => {
      eventCommunities.find.mockImplementation(
        ({ where }: { where: WhereShape }) =>
          Promise.resolve(rows.filter((row) => matchesWhere(where, row))),
      );
    };

    const communityEvent = (id = EVENT_ID) =>
      baseEvent({
        id,
        visibility: EventVisibility.Community,
        communityId: LEAD_ID,
      });

    it('admits a member of an accepted guest on the detail page', async () => {
      const { service, eventCommunities, membership } = build();
      seedGuestRows(eventCommunities, [
        {
          eventId: EVENT_ID,
          communityId: GUEST_ID,
          status: EventCommunityStatus.Accepted,
        },
      ]);
      membership.effectiveCommunityIdsForUser.mockResolvedValue([GUEST_ID]);

      await expect(
        service.assertViewable(communityEvent(), VIEWER_ID, false),
      ).resolves.toBeUndefined();
    });

    it('keeps members of a pending or a declined guest out of the detail page', async () => {
      const { service, eventCommunities, membership } = build();
      seedGuestRows(eventCommunities, [
        {
          eventId: EVENT_ID,
          communityId: PENDING_GUEST_ID,
          status: EventCommunityStatus.Pending,
        },
        {
          eventId: EVENT_ID,
          communityId: DECLINED_GUEST_ID,
          status: EventCommunityStatus.Declined,
        },
      ]);
      membership.effectiveCommunityIdsForUser.mockResolvedValue([
        PENDING_GUEST_ID,
        DECLINED_GUEST_ID,
      ]);

      await expect(
        service.assertViewable(communityEvent(), VIEWER_ID, false),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('reads no guest rows for a viewer already on the lead roster', async () => {
      const { service, eventCommunities, membership } = build();
      membership.isMember.mockResolvedValue(true);

      await service.assertViewable(communityEvent(), VIEWER_ID, false);

      expect(eventCommunities.find).not.toHaveBeenCalled();
    });

    it('keeps an accepted guest gathering on a filtered page and drops a pending one, in one read', async () => {
      const { service, eventCommunities, membership } = build();
      seedGuestRows(eventCommunities, [
        {
          eventId: 'event-accepted',
          communityId: GUEST_ID,
          status: EventCommunityStatus.Accepted,
        },
        {
          eventId: 'event-pending',
          communityId: GUEST_ID,
          status: EventCommunityStatus.Pending,
        },
      ]);
      membership.effectiveCommunityIdsForUser.mockResolvedValue([GUEST_ID]);
      const acceptedEvent = communityEvent('event-accepted');
      const pendingEvent = communityEvent('event-pending');

      const visible = await service.filterViewable(
        [acceptedEvent, pendingEvent],
        VIEWER_ID,
      );

      expect(visible).toEqual([acceptedEvent]);
      expect(eventCommunities.find).toHaveBeenCalledTimes(1);
    });

    it('reads no guest rows for a page with no community-tier gathering', async () => {
      const { service, eventCommunities } = build();

      await service.filterViewable([baseEvent()], VIEWER_ID);

      expect(eventCommunities.find).not.toHaveBeenCalled();
    });

    it('admits the roster of an accepted guest among mention candidates, and only that guest', async () => {
      const { service, eventCommunities, communities, communityMembers } =
        build();
      seedGuestRows(eventCommunities, [
        {
          eventId: EVENT_ID,
          communityId: GUEST_ID,
          status: EventCommunityStatus.Accepted,
        },
        {
          eventId: EVENT_ID,
          communityId: PENDING_GUEST_ID,
          status: EventCommunityStatus.Pending,
        },
      ]);
      communities.findOne.mockImplementation(
        ({ where }: { where: { id: string } }) =>
          Promise.resolve({ id: where.id, parentId: null }),
      );
      const roster = [
        { userId: 'lead-member', communityId: LEAD_ID, role: 'member' },
        { userId: 'guest-member', communityId: GUEST_ID, role: 'member' },
        {
          userId: 'pending-member',
          communityId: PENDING_GUEST_ID,
          role: 'member',
        },
      ];
      communityMembers.find.mockImplementation(
        ({ where }: { where: WhereShape }) =>
          Promise.resolve(roster.filter((row) => matchesWhere(where, row))),
      );

      const audience = await service.audienceAmong(communityEvent(), [
        'lead-member',
        'guest-member',
        'pending-member',
        'stranger',
      ]);

      expect([...audience.viewerUserIds].sort()).toEqual(
        ['guest-member', 'lead-member'].sort(),
      );
    });
  });
});

// F46: the reminder fan-out applies the space rule per recipient, batched.
describe('EventAudienceGateService.candidatesInsideHostingSpaces', () => {
  const spaceEvent = {
    id: 'space-event',
    hostId: HOST_ID,
    communityId: SPACE_COMMUNITY_ID,
  };
  const topLevelEvent = {
    id: 'top-level-event',
    hostId: HOST_ID,
    communityId: PARENT_COMMUNITY_ID,
  };
  const noCommunityEvent = {
    id: 'no-community-event',
    hostId: HOST_ID,
    communityId: null,
  };

  it('reads nothing when no event names a lead community', async () => {
    const { service, communities, communityMembers, cohosts } = build();

    const admitted = await service.candidatesInsideHostingSpaces(
      [noCommunityEvent],
      new Map([['no-community-event', ['member-a', 'member-b']]]),
    );

    expect([...(admitted.get('no-community-event') ?? [])]).toEqual([
      'member-a',
      'member-b',
    ]);
    expect(communities.find).not.toHaveBeenCalled();
    expect(communityMembers.find).not.toHaveBeenCalled();
    expect(cohosts.find).not.toHaveBeenCalled();
  });

  it('keeps every candidate of an event a top-level community leads, with one community read', async () => {
    const { service, communities, communityMembers } = build();
    communities.find.mockResolvedValueOnce([
      { id: PARENT_COMMUNITY_ID, parentId: null },
    ]);

    const admitted = await service.candidatesInsideHostingSpaces(
      [topLevelEvent],
      new Map([['top-level-event', ['member-a']]]),
    );

    expect([...(admitted.get('top-level-event') ?? [])]).toEqual(['member-a']);
    expect(communities.find).toHaveBeenCalledTimes(1);
    expect(communityMembers.find).not.toHaveBeenCalled();
  });

  it('keeps space members, parent staff, the host and co-hosts, and drops a member who left, in three reads', async () => {
    const { service, communities, communityMembers, cohosts } = build();
    communities.find.mockResolvedValueOnce([
      { id: SPACE_COMMUNITY_ID, parentId: PARENT_COMMUNITY_ID },
    ]);
    communityMembers.find.mockResolvedValueOnce([
      // Still in the space and its parent.
      {
        userId: 'space-member',
        communityId: SPACE_COMMUNITY_ID,
        role: RosterRole.Member,
      },
      {
        userId: 'space-member',
        communityId: PARENT_COMMUNITY_ID,
        role: RosterRole.Member,
      },
      // Parent staff reach every space.
      {
        userId: 'parent-mod',
        communityId: PARENT_COMMUNITY_ID,
        role: RosterRole.Mod,
      },
      // Left the parent: a leftover space row grants nothing.
      {
        userId: 'left-parent',
        communityId: SPACE_COMMUNITY_ID,
        role: RosterRole.Member,
      },
    ]);
    cohosts.find.mockResolvedValueOnce([
      { eventId: 'space-event', userId: 'the-cohost' },
    ] as never);

    const admitted = await service.candidatesInsideHostingSpaces(
      [spaceEvent, noCommunityEvent],
      new Map([
        [
          'space-event',
          [
            'space-member',
            'parent-mod',
            'left-parent',
            'left-space',
            HOST_ID,
            'the-cohost',
          ],
        ],
        ['no-community-event', ['left-space']],
      ]),
    );

    expect([...(admitted.get('space-event') ?? [])].sort()).toEqual(
      ['space-member', 'parent-mod', HOST_ID, 'the-cohost'].sort(),
    );
    expect([...(admitted.get('no-community-event') ?? [])]).toEqual([
      'left-space',
    ]);
    expect(communities.find).toHaveBeenCalledTimes(1);
    expect(communityMembers.find).toHaveBeenCalledTimes(1);
    expect(cohosts.find).toHaveBeenCalledTimes(1);
  });
});
