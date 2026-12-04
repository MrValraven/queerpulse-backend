import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Not, Repository } from 'typeorm';
import { actorFromLookup, presentActorIds } from '../common/nullable-actor';
import { CommunityMembershipService } from '../communities/community-membership.service';
import { CommunityMember } from '../communities/entities/community-member.entity';
import { Community } from '../communities/entities/community.entity';
import { resolveEffectiveRole } from '../communities/subcommunity-rules';
import { ConnectionsService } from '../connections/connections.service';
import { EventCohost } from './entities/event-cohost.entity';
import {
  EventCommunity,
  EventCommunityStatus,
} from './entities/event-community.entity';
import {
  ADMITTING_INVITE_STATUSES,
  EventInvite,
} from './entities/event-invite.entity';
import { EventRsvp, RsvpStatus } from './entities/event-rsvp.entity';
import { Event, EventVisibility } from './entities/event.entity';

/**
 * The per-event facts `isViewable` needs to decide one event's tier —
 * pre-computed by the caller (either a single-event targeted lookup in
 * `assertViewable`, or one batched pass over a whole page in
 * `filterViewable`), never queried inside `isViewable` itself. This is what
 * makes the same decision function usable for both a single live check and a
 * zero-N+1 page filter.
 */
interface ViewabilityContext {
  isOrganizer: boolean;
  isInvited: boolean;
  hasLiveRsvp: boolean;
  isConnectedToHost: boolean;
  hasMutualConnectionWithHost: boolean;
  isCommunityMember: boolean;
  /**
   * The event's lead community is a space (a community with a parent) and
   * the viewer holds no effective role in it. Refuses every tier: a space's
   * event reaches only the people who stand in the space (the space rule,
   * the same one browse applies).
   */
  isOutsideHostingSpace: boolean;
}

const NO_SIGNAL: Omit<ViewabilityContext, 'isOrganizer'> = {
  isInvited: false,
  hasLiveRsvp: false,
  isConnectedToHost: false,
  hasMutualConnectionWithHost: false,
  isCommunityMember: false,
  isOutsideHostingSpace: false,
};

/** The event fields `audienceAmong` reads. */
export type EventAudienceSubject = Pick<
  Event,
  'id' | 'hostId' | 'visibility' | 'communityId'
>;

/**
 * Who among a candidate set organizes one event, and who passes its audience
 * tier (organizers included). Returned by `audienceAmong`.
 */
export interface EventAudienceAmong {
  organizerUserIds: Set<string>;
  viewerUserIds: Set<string>;
}

/**
 * The gathering-audience-scope tier check — the single source of truth for
 * "who can see this event's content", shared by `EventsService.assertCanView`
 * (detail reads), `RsvpService`'s RSVP gate (writes), and
 * `EventBookmarksService` (bookmark writes + the "saved" list read, fix
 * round 3). The 2026-08-13 design doc's table is one column,
 * "Who can view / RSVP", not two separate rules — before this service
 * existed, `RsvpService` never ran this check at all, so a member with a
 * guessable slug could POST an RSVP to a `network`/`extended_network`/
 * `community` gathering they could not even view (fixed 2026-08-13, fix
 * round 1).
 *
 * Deliberately narrow: only the four SCOPED tiers (`invite_only`, `network`,
 * `extended_network`, `community`) are checked here. `public`/`members`
 * admit everyone and fall through. Draft-workspace visibility and moderator
 * takedown are NOT this service's concern — those are caller-specific
 * (`assertCanView` applies them itself; the RSVP path already separately
 * rejects non-`published` events before this runs) and don't belong on a
 * write-path gate the same way a read-path existence-hiding rule does.
 *
 * Every rejection throws `NotFoundException` (never `Forbidden`) so a
 * gathering's existence is never leaked to someone outside its audience —
 * matching `assertCanView`'s existing "don't leak existence" posture. This is
 * an intentional behavior change for the RSVP path's prior `invite_only`
 * rejection, which threw `ForbiddenException('This event is invite-only')`;
 * unifying on one shared method means unifying on one exception shape too.
 *
 * Since 2026-10-08 the `community` tier admits the lead's roster and the
 * roster of every ACCEPTED guest community (`event_communities`); the browse
 * space rule (the `discoverable` audience in `event-read-surfaces.ts`) stays
 * on the lead.
 *
 * Since 2026-12-03 every entry point also applies that space rule (user
 * decision, "effective role everywhere"): when the lead is a space, a
 * non-organizer without an effective role in it (`resolveEffectiveRole`: a
 * space roster row under a parent roster row, or parent staff) is refused
 * whatever the tier, with the same 404. Guest rosters do not open a space's
 * event, as in browse. The role is read only for events a space leads.
 */
@Injectable()
export class EventAudienceGateService {
  constructor(
    @InjectRepository(EventInvite)
    private readonly invites: Repository<EventInvite>,
    @InjectRepository(EventRsvp)
    private readonly rsvps: Repository<EventRsvp>,
    @InjectRepository(EventCohost)
    private readonly cohosts: Repository<EventCohost>,
    private readonly connectionsService: ConnectionsService,
    private readonly membership: CommunityMembershipService,
    // Read by `audienceAmong` alone: one roster read answers the `community`
    // tier for a whole candidate set, by the same effective-role rule
    // `CommunityMembershipService.isMember` applies to one viewer.
    @InjectRepository(CommunityMember)
    private readonly communityMembers: Repository<CommunityMember>,
    @InjectRepository(Community)
    private readonly communities: Repository<Community>,
    // Guest communities (2026-10-08). The `community` tier admits the lead's
    // roster and the roster of every ACCEPTED guest. Pending and declined
    // rows admit nobody. Read only for community-tier gatherings.
    @InjectRepository(EventCommunity)
    private readonly eventCommunities: Repository<EventCommunity>,
  ) {}

  /**
   * Throws `NotFoundException('Event not found')` when `viewerId` fails the
   * event's own audience-scope tier. `isOrganizer` is passed in (not
   * recomputed here) because every caller already needs it for its own
   * purposes (view: to decide whether to run the moderation/draft checks at
   * all; RSVP/bookmark: the host/co-host bypass) — organizers always pass,
   * for every tier, without needing the tier's own predicate evaluated at
   * all.
   *
   * Behavior is UNCHANGED from before fix round 3: this now just builds a
   * `ViewabilityContext` with exactly the same targeted, tier-scoped queries
   * the old inline branches ran (organizer short-circuits before any query;
   * only the event's own tier's fields get queried), then hands off to the
   * shared `isViewable` predicate — same decision, same exception, same
   * short-circuiting, split into "gather the facts" / "decide" instead of
   * one interleaved function.
   */
  async assertViewable(
    event: Event,
    viewerId: string,
    isOrganizer: boolean,
  ): Promise<void> {
    const context = await this.buildContextForOne(event, viewerId, isOrganizer);
    if (!this.isViewable(event, context)) {
      throw new NotFoundException('Event not found');
    }
  }

  /**
   * Filters `events` down to exactly the ones `viewerId` can currently
   * VIEW — the same per-event decision `assertViewable` throws on, applied
   * to a whole page at once. Backs `EventBookmarksService.listSaved` (fix
   * round 3): a saved list must reflect full per-event viewability
   * (organizer bypass, invite_only, extended_network — everything
   * `assertViewable` checks), NOT the cheaper `discoverable` browse
   * predicate (`event-read-surfaces.ts`), which has no invite_only branch, no
   * extended_network branch, and no organizer bypass, and so wrongly hid an
   * invited member's own bookmarked invite_only event, a 2nd-degree
   * viewer's bookmarked extended_network event, and every organizer's OWN
   * bookmarked network/community/invite_only/extended_network event
   * (nobody is "connected to themselves", and an organizer can outlive their
   * own community membership). "What can I discover" and "what have I
   * already saved that I can still see" are different questions with
   * different answers.
   *
   * ZERO per-event queries: every piece of context every tier could need is
   * preloaded ONCE for the whole batch (mirrors how `EventsService
   * .buildDetail` batches its own per-event lookups):
   *  - organizer status: host id compare (free) + one batched co-host
   *    lookup (`eventId IN (...)`),
   *  - invite_only membership: one batched `event_invites` lookup + one
   *    batched live-RSVP lookup, each scoped to just the page's non-organizer
   *    invite_only event ids,
   *  - network/extended_network: the viewer's own UNCAPPED accepted-
   *    connection id-set, fetched once and reused for every event needing it,
   *  - extended_network's mutual-connection fallback: one batched
   *    `mutualCountsByUserIds` call over exactly the host ids that still need
   *    it (i.e. not already directly connected),
   *  - community: the ids of every community the viewer holds an effective
   *    role in, fetched once (`effectiveCommunityIdsForUser`: their own
   *    roster rows, a space row only under a parent row, plus every space
   *    under a parent where they are owner, co-owner or mod), the same set
   *    `isMember` admits one community at a time,
   *  - the space rule: one read naming which lead communities on the page are
   *    spaces, then that same effective-community set, read once and only
   *    when a space leads one of the page's non-organizer events.
   *
   * Any of these preload queries is skipped entirely if nothing in the
   * page needs it (e.g. a saved list with no `community` events and no
   * space's events never calls `effectiveCommunityIdsForUser`).
   *
   * Post-fetch filtering means a page can come back SHORTER than the
   * requested `take` when some bookmarks are no longer viewable — accepted
   * for a user-scoped saved list (see `EventBookmarksService.listSaved`'s own
   * doc for the pagination-shape note); this method doesn't paginate, it
   * only filters what it's given.
   */
  async filterViewable(events: Event[], viewerId: string): Promise<Event[]> {
    if (events.length === 0) return [];

    const eventIds = events.map((event) => event.id);
    const cohostRows = await this.cohosts.find({
      where: { userId: viewerId, eventId: In(eventIds) },
      select: { eventId: true },
    });
    const cohostEventIds = new Set(cohostRows.map((row) => row.eventId));
    const isOrganizerFor = (event: Event): boolean =>
      event.hostId === viewerId || cohostEventIds.has(event.id);

    // Only non-organizer events actually need their tier's facts gathered —
    // an organizer passes unconditionally, same as `assertViewable`.
    const needsTierCheck = (event: Event): boolean => !isOrganizerFor(event);

    const inviteOnlyEventIds = events
      .filter(
        (event) =>
          event.visibility === EventVisibility.InviteOnly &&
          needsTierCheck(event),
      )
      .map((event) => event.id);
    const [invitedRows, rsvpedRows] = await Promise.all([
      inviteOnlyEventIds.length
        ? this.invites.find({
            where: {
              inviteeId: viewerId,
              eventId: In(inviteOnlyEventIds),
              status: In(ADMITTING_INVITE_STATUSES),
            },
            select: { eventId: true },
          })
        : Promise.resolve([]),
      inviteOnlyEventIds.length
        ? this.rsvps.find({
            where: {
              userId: viewerId,
              eventId: In(inviteOnlyEventIds),
              status: Not(RsvpStatus.Cancelled),
            },
            select: { eventId: true },
          })
        : Promise.resolve([]),
    ]);
    const invitedEventIds = new Set(invitedRows.map((row) => row.eventId));
    const rsvpedEventIds = new Set(rsvpedRows.map((row) => row.eventId));

    const needsConnections = events.some(
      (event) =>
        needsTierCheck(event) &&
        (event.visibility === EventVisibility.Network ||
          event.visibility === EventVisibility.ExtendedNetwork),
    );
    const viewerConnectionIds = needsConnections
      ? new Set(
          await this.connectionsService.allAcceptedConnectionUserIds(viewerId),
        )
      : new Set<string>();

    // `hostId` is NULL once the host's account is erased
    // (`SetNullContentAuthorFksOnUserErasure1794610000000`). There is no
    // network relationship to an erased member, so a NULL host is filtered
    // out here and reads as "not connected, no mutuals" below. That keeps a
    // network-only gathering closed rather than letting an erased host
    // quietly widen its audience.
    const extendedNetworkHostIdsNeedingMutualCheck = presentActorIds([
      ...new Set(
        events
          .filter(
            (event) =>
              needsTierCheck(event) &&
              event.visibility === EventVisibility.ExtendedNetwork &&
              event.hostId !== null &&
              !viewerConnectionIds.has(event.hostId),
          )
          .map((event) => event.hostId),
      ),
    ]);
    const mutualCounts = extendedNetworkHostIdsNeedingMutualCheck.length
      ? await this.connectionsService.mutualCountsByUserIds(
          viewerId,
          extendedNetworkHostIdsNeedingMutualCheck,
        )
      : new Map<string, number>();

    const communityTierEventIds = events
      .filter(
        (event) =>
          needsTierCheck(event) &&
          event.visibility === EventVisibility.Community,
      )
      .map((event) => event.id);
    const viewerCommunityIds = communityTierEventIds.length
      ? new Set(await this.membership.effectiveCommunityIdsForUser(viewerId))
      : new Set<string>();
    const eventIdsReachedThroughGuest =
      await this.eventIdsReachedThroughAcceptedGuest(
        communityTierEventIds,
        viewerCommunityIds,
      );

    // The space rule: one read naming which lead communities are spaces,
    // then the viewer's effective communities only when a space leads one of
    // the non-organizer events (reusing the community tier's read above).
    const spaceIds = await this.spaceIdsAmong(
      events
        .filter((event) => needsTierCheck(event))
        .map((event) => event.communityId),
    );
    let viewerSpaceStandingIds = new Set<string>();
    if (spaceIds.size > 0) {
      viewerSpaceStandingIds = communityTierEventIds.length
        ? viewerCommunityIds
        : new Set(await this.membership.effectiveCommunityIdsForUser(viewerId));
    }
    const isOutsideHostingSpace = (event: Event): boolean =>
      event.communityId !== null &&
      spaceIds.has(event.communityId) &&
      !viewerSpaceStandingIds.has(event.communityId);

    return events.filter((event) => {
      const isOrganizer = isOrganizerFor(event);
      const context: ViewabilityContext = isOrganizer
        ? { isOrganizer: true, ...NO_SIGNAL }
        : {
            isOrganizer: false,
            isInvited: invitedEventIds.has(event.id),
            hasLiveRsvp: rsvpedEventIds.has(event.id),
            isConnectedToHost:
              event.hostId !== null && viewerConnectionIds.has(event.hostId),
            hasMutualConnectionWithHost:
              (actorFromLookup(mutualCounts, event.hostId) ?? 0) > 0,
            isCommunityMember:
              (event.communityId !== null &&
                viewerCommunityIds.has(event.communityId)) ||
              eventIdsReachedThroughGuest.has(event.id),
            isOutsideHostingSpace: isOutsideHostingSpace(event),
          };
      return this.isViewable(event, context);
    });
  }

  /**
   * The many-viewers form of `assertViewable`: for ONE event, which of
   * `candidateUserIds` organize it (host or co-host) and which pass its
   * audience tier, organizers included. Backs the mention fan-out of a
   * gathering's description (`MentionNotificationService`), which has to
   * hold every tagged member to the audience the detail page admits.
   *
   * The same `isViewable` decision as the other two entry points, with every
   * fact preloaded once for the whole candidate set, so the cost does not
   * grow with the number of candidates:
   *  - organizers: the host id compare plus one co-host read;
   *  - `invite_only`: one invite read and one live-RSVP read;
   *  - `network`: one read of the host's connections among the candidates;
   *  - `extended_network`: that read, plus one mutual-connection count over
   *    the candidates it left out (a mutual connection is symmetric, so
   *    counting from the host's side answers the viewer's question);
   *  - `community`: one accepted-guest read, then per hosting community (the
   *    lead and each ACCEPTED guest) the community row plus one roster read
   *    covering the parent too when it is a space.
   * Only the event's own tier is read, and only for non-organizers.
   *
   * Draft workspace and moderator takedown stay with the caller, exactly as
   * for `assertViewable`: the caller narrows to `organizerUserIds` when
   * either applies.
   */
  async audienceAmong(
    event: EventAudienceSubject,
    candidateUserIds: string[],
  ): Promise<EventAudienceAmong> {
    const candidates = [...new Set(candidateUserIds)];
    if (!candidates.length) {
      return { organizerUserIds: new Set(), viewerUserIds: new Set() };
    }
    const cohostRows = await this.cohosts.find({
      where: { eventId: event.id, userId: In(candidates) },
      select: { userId: true },
    });
    const organizerUserIds = new Set(cohostRows.map((row) => row.userId));
    if (event.hostId !== null && candidates.includes(event.hostId)) {
      organizerUserIds.add(event.hostId);
    }
    const nonOrganizerCandidates = candidates.filter(
      (userId) => !organizerUserIds.has(userId),
    );
    // The space rule first: when a space leads the event, only candidates
    // holding an effective role in it go on to the tier check.
    const tierCandidates = await this.candidatesInsideHostingSpace(
      event,
      nonOrganizerCandidates,
    );
    const contextByUserId = await this.buildContextsForCandidates(
      event,
      tierCandidates,
    );
    const viewerUserIds = new Set(organizerUserIds);
    for (const userId of tierCandidates) {
      const context = contextByUserId.get(userId) ?? {
        isOrganizer: false,
        ...NO_SIGNAL,
      };
      if (this.isViewable(event, context)) viewerUserIds.add(userId);
    }
    return { organizerUserIds, viewerUserIds };
  }

  /**
   * The space rule for many events at once, each with its own candidates
   * (F46, the reminder fan-out): per event id, the candidates who still stand
   * on the right side of it. An event no space leads keeps every candidate.
   * For an event a space leads, its host and co-hosts pass, and anyone else
   * needs an effective role in the space (`resolveEffectiveRole`: a space
   * roster row under a parent roster row, or parent staff). Tiers are left to
   * the caller. At most three reads for the whole batch, none when no event
   * names a lead community: the lead communities, then one roster read and
   * one co-host read covering every space event and its candidates.
   */
  async candidatesInsideHostingSpaces(
    events: readonly Pick<Event, 'id' | 'hostId' | 'communityId'>[],
    candidateUserIdsByEventId: ReadonlyMap<string, readonly string[]>,
  ): Promise<Map<string, Set<string>>> {
    const admittedByEventId = new Map<string, Set<string>>();
    for (const event of events) {
      admittedByEventId.set(
        event.id,
        new Set(candidateUserIdsByEventId.get(event.id) ?? []),
      );
    }
    const communityLedEvents = events.filter(
      (event) =>
        event.communityId !== null &&
        event.communityId !== undefined &&
        (admittedByEventId.get(event.id)?.size ?? 0) > 0,
    );
    if (!communityLedEvents.length) return admittedByEventId;
    const leadCommunities = await this.communities.find({
      where: {
        id: In([
          ...new Set(
            communityLedEvents.map((event) => event.communityId as string),
          ),
        ]),
      },
      select: { id: true, parentId: true },
    });
    const parentIdBySpaceId = new Map<string, string>();
    for (const community of leadCommunities) {
      if (community.parentId) {
        parentIdBySpaceId.set(community.id, community.parentId);
      }
    }
    const spaceEvents = communityLedEvents.filter((event) =>
      parentIdBySpaceId.has(event.communityId as string),
    );
    if (!spaceEvents.length) return admittedByEventId;
    const spaceCandidateIds = [
      ...new Set(
        spaceEvents.flatMap((event) => [
          ...(admittedByEventId.get(event.id) ?? []),
        ]),
      ),
    ];
    const rosterCommunityIds = [
      ...new Set(
        spaceEvents.flatMap((event) => {
          const spaceId = event.communityId as string;
          return [spaceId, parentIdBySpaceId.get(spaceId) as string];
        }),
      ),
    ];
    const [rosterRows, cohostRows] = await Promise.all([
      this.communityMembers.find({
        where: {
          communityId: In(rosterCommunityIds),
          userId: In(spaceCandidateIds),
        },
        select: { userId: true, communityId: true, role: true },
      }),
      this.cohosts.find({
        where: {
          eventId: In(spaceEvents.map((event) => event.id)),
          userId: In(spaceCandidateIds),
        },
        select: { eventId: true, userId: true },
      }),
    ]);
    const roleByRosterKey = new Map(
      rosterRows.map((row) => [`${row.communityId}:${row.userId}`, row.role]),
    );
    const cohostKeys = new Set(
      cohostRows.map((row) => `${row.eventId}:${row.userId}`),
    );
    for (const event of spaceEvents) {
      const spaceId = event.communityId as string;
      const parentId = parentIdBySpaceId.get(spaceId) as string;
      const keptUserIds = new Set<string>();
      for (const userId of admittedByEventId.get(event.id) ?? []) {
        const isOrganizer =
          event.hostId === userId || cohostKeys.has(`${event.id}:${userId}`);
        const hasEffectiveRole =
          resolveEffectiveRole({
            isSpace: true,
            ownRole: roleByRosterKey.get(`${spaceId}:${userId}`) ?? null,
            parentRole: roleByRosterKey.get(`${parentId}:${userId}`) ?? null,
          }) !== null;
        if (isOrganizer || hasEffectiveRole) keptUserIds.add(userId);
      }
      admittedByEventId.set(event.id, keptUserIds);
    }
    return admittedByEventId;
  }

  // --- internals ---

  /**
   * The `ViewabilityContext` of each non-organizer in `candidateUserIds` for
   * one event, reading only the facts the event's own tier needs (see
   * `audienceAmong`). A candidate with no signal is absent from the map.
   */
  private async buildContextsForCandidates(
    event: EventAudienceSubject,
    candidateUserIds: string[],
  ): Promise<Map<string, ViewabilityContext>> {
    const contextByUserId = new Map<string, ViewabilityContext>();
    if (!candidateUserIds.length) return contextByUserId;
    const withSignal = (
      userIds: Iterable<string>,
      signal: Partial<Omit<ViewabilityContext, 'isOrganizer'>>,
    ): void => {
      for (const userId of userIds) {
        contextByUserId.set(userId, {
          isOrganizer: false,
          ...NO_SIGNAL,
          ...contextByUserId.get(userId),
          ...signal,
        });
      }
    };

    switch (event.visibility) {
      case EventVisibility.InviteOnly: {
        const [invitedRows, rsvpedRows] = await Promise.all([
          this.invites.find({
            where: {
              eventId: event.id,
              inviteeId: In(candidateUserIds),
              status: In(ADMITTING_INVITE_STATUSES),
            },
            select: { inviteeId: true },
          }),
          this.rsvps.find({
            where: {
              eventId: event.id,
              userId: In(candidateUserIds),
              status: Not(RsvpStatus.Cancelled),
            },
            select: { userId: true },
          }),
        ]);
        withSignal(
          invitedRows.map((row) => row.inviteeId),
          { isInvited: true },
        );
        withSignal(
          rsvpedRows.map((row) => row.userId),
          { hasLiveRsvp: true },
        );
        return contextByUserId;
      }
      case EventVisibility.Network:
      case EventVisibility.ExtendedNetwork: {
        // An erased host (NULL `hostId`) has no connections, so both network
        // tiers stay closed, as in `buildContextForOne`.
        const hostId = event.hostId;
        if (hostId === null) return contextByUserId;
        const connectedUserIds =
          await this.connectionsService.acceptedConnectionsAmong(
            hostId,
            candidateUserIds,
          );
        withSignal(connectedUserIds, { isConnectedToHost: true });
        if (event.visibility === EventVisibility.Network) {
          return contextByUserId;
        }
        const unconnectedUserIds = candidateUserIds.filter(
          (userId) => !connectedUserIds.has(userId),
        );
        const mutualCounts = unconnectedUserIds.length
          ? await this.connectionsService.mutualCountsByUserIds(
              hostId,
              unconnectedUserIds,
            )
          : new Map<string, number>();
        withSignal(
          unconnectedUserIds.filter(
            (userId) => (mutualCounts.get(userId) ?? 0) > 0,
          ),
          { hasMutualConnectionWithHost: true },
        );
        return contextByUserId;
      }
      case EventVisibility.Community: {
        // The lead's roster and each accepted guest's roster, one roster
        // read per hosting community (at most six).
        for (const communityId of await this.hostingCommunityIdsOf(event)) {
          withSignal(
            await this.communityMembersAmong(communityId, candidateUserIds),
            { isCommunityMember: true },
          );
        }
        return contextByUserId;
      }
      default:
        // `public` / `members` admit everyone; nothing to read.
        return contextByUserId;
    }
  }

  /**
   * The subset of `candidateUserIds` holding an effective role in
   * `communityId`: `CommunityMembershipService.isMember` for a whole set, by
   * the same `resolveEffectiveRole` rule (a top-level roster row; inside a
   * space, a space row under a parent row, or parent staff standing). An
   * unknown community admits nobody, as `isMember` answers false for it.
   */
  private async communityMembersAmong(
    communityId: string,
    candidateUserIds: string[],
  ): Promise<string[]> {
    const community = await this.communities.findOne({
      where: { id: communityId },
      select: { id: true, parentId: true },
    });
    if (!community) return [];
    return this.roleHoldersAmong(community, candidateUserIds);
  }

  /**
   * The space rule for many candidates and one event: every candidate when
   * the lead is not a space (or there is no lead), else the ones holding an
   * effective role in that space. One community read, plus one roster read
   * only for a space.
   */
  private async candidatesInsideHostingSpace(
    event: EventAudienceSubject,
    candidateUserIds: string[],
  ): Promise<string[]> {
    if (event.communityId === null || !candidateUserIds.length) {
      return candidateUserIds;
    }
    const community = await this.communities.findOne({
      where: { id: event.communityId },
      select: { id: true, parentId: true },
    });
    if (!community || (community.parentId ?? null) === null) {
      return candidateUserIds;
    }
    return this.roleHoldersAmong(community, candidateUserIds);
  }

  /**
   * The space rule for one viewer and one event: true when the lead is a
   * space the viewer holds no effective role in. Reads the lead's parent
   * link, then the viewer's roster rows only for a space.
   */
  private async isOutsideHostingSpace(
    communityId: string | null,
    viewerId: string,
  ): Promise<boolean> {
    if (communityId === null) return false;
    const community = await this.communities.findOne({
      where: { id: communityId },
      select: { id: true, parentId: true },
    });
    if (!community || (community.parentId ?? null) === null) return false;
    const roleHolders = await this.roleHoldersAmong(community, [viewerId]);
    return roleHolders.length === 0;
  }

  /**
   * Of `communityIds` (lead communities, nulls allowed), the ones that are
   * spaces. One read, none when no id is given.
   */
  private async spaceIdsAmong(
    communityIds: readonly (string | null)[],
  ): Promise<Set<string>> {
    const presentIds = [
      ...new Set(
        communityIds.filter(
          (communityId): communityId is string => communityId !== null,
        ),
      ),
    ];
    if (!presentIds.length) return new Set();
    const leadCommunities = await this.communities.find({
      where: { id: In(presentIds) },
      select: { id: true, parentId: true },
    });
    return new Set(
      leadCommunities
        .filter((community) => (community.parentId ?? null) !== null)
        .map((community) => community.id),
    );
  }

  /**
   * The subset of `candidateUserIds` holding an effective role in the loaded
   * `community` (`resolveEffectiveRole`), one roster read covering the parent
   * too when it is a space.
   */
  private async roleHoldersAmong(
    community: Pick<Community, 'id' | 'parentId'>,
    candidateUserIds: string[],
  ): Promise<string[]> {
    const parentId = community.parentId ?? null;
    const rosterRows = await this.communityMembers.find({
      where: {
        communityId: parentId ? In([community.id, parentId]) : community.id,
        userId: In(candidateUserIds),
      },
      select: { userId: true, communityId: true, role: true },
    });
    return candidateUserIds.filter((userId) => {
      const ownRow = rosterRows.find(
        (row) => row.userId === userId && row.communityId === community.id,
      );
      const parentRow = parentId
        ? rosterRows.find(
            (row) => row.userId === userId && row.communityId === parentId,
          )
        : undefined;
      return (
        resolveEffectiveRole({
          isSpace: parentId !== null,
          ownRole: ownRow?.role ?? null,
          parentRole: parentRow?.role ?? null,
        }) !== null
      );
    });
  }

  /**
   * Of `eventIds` (community-tier gatherings on one page), the ones the
   * viewer reaches through an ACCEPTED guest community they hold an
   * effective role in. One read for the whole page, none when there is
   * nothing to ask.
   */
  private async eventIdsReachedThroughAcceptedGuest(
    eventIds: string[],
    viewerCommunityIds: ReadonlySet<string>,
  ): Promise<Set<string>> {
    if (!eventIds.length || !viewerCommunityIds.size) return new Set();
    const guestRows = await this.eventCommunities.find({
      where: {
        eventId: In(eventIds),
        communityId: In([...viewerCommunityIds]),
        status: EventCommunityStatus.Accepted,
      },
      select: { eventId: true },
    });
    return new Set(guestRows.map((row) => row.eventId));
  }

  /** The lead (when set) plus every ACCEPTED guest of one gathering. */
  private async hostingCommunityIdsOf(
    event: Pick<Event, 'id' | 'communityId'>,
  ): Promise<string[]> {
    const guestRows = await this.eventCommunities.find({
      where: { eventId: event.id, status: EventCommunityStatus.Accepted },
      select: { communityId: true },
    });
    return [
      ...new Set([
        ...(event.communityId ? [event.communityId] : []),
        ...guestRows.map((row) => row.communityId),
      ]),
    ];
  }

  /**
   * Whether the viewer holds an effective role in any ACCEPTED guest of one
   * gathering. Reached only after the lead check failed, so a lead member
   * costs nothing extra.
   */
  private async isOnAnyAcceptedGuestRoster(
    eventId: string,
    viewerId: string,
  ): Promise<boolean> {
    const guestRows = await this.eventCommunities.find({
      where: { eventId, status: EventCommunityStatus.Accepted },
      select: { communityId: true },
    });
    if (!guestRows.length) return false;
    const viewerCommunityIds = new Set(
      await this.membership.effectiveCommunityIdsForUser(viewerId),
    );
    return guestRows.some((row) => viewerCommunityIds.has(row.communityId));
  }

  /**
   * The shared per-tier decision, pure and synchronous — no queries, just
   * `event.visibility` + the pre-loaded `context`. This is the single source
   * of truth both `assertViewable` (throw-on-false) and `filterViewable`
   * (keep-on-true) evaluate against, so the tier logic itself can never
   * drift between a "check one" and "filter many" caller.
   */
  private isViewable(
    event: Pick<Event, 'visibility'>,
    context: ViewabilityContext,
  ): boolean {
    if (context.isOrganizer) return true;
    // The space rule refuses before any tier admits.
    if (context.isOutsideHostingSpace) return false;

    switch (event.visibility) {
      case EventVisibility.InviteOnly:
        // Visible to organizers (handled above), invited members, and anyone
        // who already has a live (non-cancelled) RSVP — e.g. an invite later
        // revoked after the member already joined.
        return context.isInvited || context.hasLiveRsvp;
      case EventVisibility.Network:
        // Strict 1st degree: the host's own accepted connections.
        return context.isConnectedToHost;
      case EventVisibility.ExtendedNetwork:
        // 2nd degree: the `Network` condition above, OR a shared (mutual)
        // accepted connection between viewer and host. This generalizes
        // `resolveRequestGate`'s profile-`network` graph test (which checks
        // one NAMED introducer against both parties) to "does ANY mutual
        // connection exist" — same underlying accepted-connections graph and
        // the same `ConnectionsService` helpers, not a re-derivation of the
        // math, but not literally the same test either.
        return context.isConnectedToHost || context.hasMutualConnectionWithHost;
      case EventVisibility.Community:
        // `event.communityId` is guaranteed non-null here whenever this tier
        // is reachable — `create`/`update` reject `Community` visibility
        // with no community attached (400). `context.isCommunityMember`
        // already folds in the null-check where it's computed.
        // Since 2026-10-08 the `community` tier admits the lead's roster and
        // the roster of every ACCEPTED guest community (`event_communities`);
        // the browse space rule (the `discoverable` audience in
        // `event-read-surfaces.ts`) stays on the lead.
        return context.isCommunityMember;
      default:
        // `public` / `members` — no tier predicate, everyone admitted.
        return true;
    }
  }

  /**
   * Builds the `ViewabilityContext` for exactly ONE event, via the same
   * targeted, tier-scoped queries `assertViewable`'s old inline branches ran
   * — an organizer short-circuits before any query; every other case only
   * queries the fields its OWN tier needs (an invite_only event never
   * touches `ConnectionsService`, a `network` event never touches
   * `event_invites`, etc.). This preserves `assertViewable`'s exact prior
   * query shape/cost; `filterViewable` above takes the batched path instead
   * of calling this per event.
   */
  private async buildContextForOne(
    event: Event,
    viewerId: string,
    isOrganizer: boolean,
  ): Promise<ViewabilityContext> {
    if (isOrganizer) {
      return { isOrganizer: true, ...NO_SIGNAL };
    }
    // The space rule first, so a viewer outside the space costs no tier read.
    if (await this.isOutsideHostingSpace(event.communityId, viewerId)) {
      return { isOrganizer: false, ...NO_SIGNAL, isOutsideHostingSpace: true };
    }

    switch (event.visibility) {
      case EventVisibility.InviteOnly: {
        const [invited, rsvped] = await Promise.all([
          this.invites.exists({
            where: {
              eventId: event.id,
              inviteeId: viewerId,
              status: In(ADMITTING_INVITE_STATUSES),
            },
          }),
          this.rsvps.exists({
            where: {
              eventId: event.id,
              userId: viewerId,
              status: Not(RsvpStatus.Cancelled),
            },
          }),
        ]);
        return {
          isOrganizer: false,
          ...NO_SIGNAL,
          isInvited: invited,
          hasLiveRsvp: rsvped,
        };
      }
      case EventVisibility.Network: {
        // An erased host (NULL `hostId`) has no connections, so the tier
        // stays closed rather than opening up.
        const connected =
          event.hostId !== null &&
          (await this.connectionsService.areConnected(viewerId, event.hostId));
        return {
          isOrganizer: false,
          ...NO_SIGNAL,
          isConnectedToHost: connected,
        };
      }
      case EventVisibility.ExtendedNetwork: {
        const hostId = event.hostId;
        const connected =
          hostId !== null &&
          (await this.connectionsService.areConnected(viewerId, hostId));
        let hasMutual = false;
        if (hostId !== null && !connected) {
          const mutualCounts =
            await this.connectionsService.mutualCountsByUserIds(viewerId, [
              hostId,
            ]);
          hasMutual = (mutualCounts.get(hostId) ?? 0) > 0;
        }
        return {
          isOrganizer: false,
          ...NO_SIGNAL,
          isConnectedToHost: connected,
          hasMutualConnectionWithHost: hasMutual,
        };
      }
      case EventVisibility.Community: {
        const isLeadMember =
          event.communityId !== null &&
          (await this.membership.isMember(event.communityId, viewerId));
        const isCommunityMember =
          isLeadMember ||
          (await this.isOnAnyAcceptedGuestRoster(event.id, viewerId));
        return {
          isOrganizer: false,
          ...NO_SIGNAL,
          isCommunityMember,
        };
      }
      default:
        // `public` / `members` — `isViewable` returns true regardless of
        // context, so nothing needs to be queried.
        return { isOrganizer: false, ...NO_SIGNAL };
    }
  }
}
