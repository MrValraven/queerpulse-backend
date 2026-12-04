import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository, SelectQueryBuilder } from 'typeorm';
import { CommunityMembershipService } from '../communities/community-membership.service';
import { ConnectionsService } from '../connections/connections.service';
import { ContentModerationService } from '../content-moderation/content-moderation.service';
import { BlockFilterService } from '../social/block-filter.service';
import { EventCohost } from './entities/event-cohost.entity';
import { Event, EventStatus } from './entities/event.entity';
import { EventAudienceGateService } from './event-audience-gate.service';
import {
  EVENT_MODERATION_SUBJECT_TYPE,
  EVENT_READ_SURFACES,
  EventOrganizerPass,
  EventReadFact,
  EventReadSurfaceSpec,
  EventReadViewerSets,
  ScopeSurface,
  ViewerIdFor,
  assertEventReadAlias,
  compileEventReadPredicate,
  eventReadParameterName,
  renderEventReadClauses,
} from './event-read-surfaces';
import { hiddenCommunityIdsFor } from './hidden-event-communities.sql';

/**
 * Whether one judged event stays, and if not, the first fact that hid it in
 * the order status, audience, takedown, blocks. The facts come from the
 * surface's row in `EVENT_READ_SURFACES`; change a rule there.
 */
export interface EventReadVerdict {
  readonly isViewable: boolean;
  readonly withheldBy: EventReadFact | null;
}

/**
 * The rows `EventReadScope.keep` kept, in input order, and a verdict for
 * every row it judged. What it hides is the surface's row-placed facts in
 * `EVENT_READ_SURFACES`; change a rule there.
 */
export interface EventReadKept<E> {
  readonly events: E[];
  verdictFor(eventId: string): EventReadVerdict;
}

/**
 * One request's read of one surface, opened by `EventReadScopeService.open`
 * with the viewer data already loaded. It hides what the surface's row in
 * `EVENT_READ_SURFACES` says; change a rule there.
 */
export interface EventReadScope {
  readonly surface: ScopeSurface;
  /**
   * Sync. Appends the surface's sql-placed facts with `andWhere` (never
   * `where`). Once per query builder and alias: throws a plain Error on a
   * second call (marker parameter `eventRead_<alias>_scoped`) or on an alias
   * outside `^[a-z_][a-z0-9_]*$`. Calls
   * `BlockFilterService.excludeBlocked(qb, viewerId, '"<alias>"."host_id"')`
   * when blocks are sql.
   */
  applyTo<Q extends SelectQueryBuilder<any>>(
    queryBuilder: Q,
    eventAlias: string,
  ): Q;
  /** Judges loaded rows on the row-placed facts, batched, keeps input order. Never throws for a withheld row. */
  keep<E extends Event>(events: readonly E[]): Promise<EventReadKept<E>>;
}

const NO_VIEWER_SETS: EventReadViewerSets = {
  connectionIds: [],
  communityIds: [],
  hiddenCommunityIds: [],
};

/**
 * Surfaces whose takedown read for a single row is `stateFor`, matching the
 * one-event reads they replace. Every other row takedown reads `statesFor`.
 */
const SINGLE_ROW_TAKEDOWN_SURFACES: ReadonlySet<ScopeSurface> =
  new Set<ScopeSurface>(['lineupInvite', 'batchTemplate']);

/**
 * Which events a viewer may read on each `scope` surface, and the detail
 * gate. Every rule comes from `EVENT_READ_SURFACES`; this service only
 * performs the reads a row asks for. Change a surface's rule in that record.
 */
@Injectable()
export class EventReadScopeService {
  constructor(
    @InjectRepository(Event) private readonly events: Repository<Event>,
    @InjectRepository(EventCohost)
    private readonly cohosts: Repository<EventCohost>,
    private readonly connectionsService: ConnectionsService,
    private readonly membership: CommunityMembershipService,
    private readonly blockFilter: BlockFilterService,
    private readonly contentModeration: ContentModerationService,
    private readonly audienceGate: EventAudienceGateService,
  ) {}

  /**
   * The one async viewer read for a request: connection ids and effective
   * community ids only for `discoverable`, hidden community ids only when
   * `hiddenCommunities`. No read for other surfaces. The returned scope hides
   * what the surface's row in `EVENT_READ_SURFACES` says.
   */
  async open<S extends ScopeSurface>(
    surface: S,
    viewerId: ViewerIdFor<S>,
  ): Promise<EventReadScope> {
    const spec: EventReadSurfaceSpec = EVENT_READ_SURFACES[surface];
    const viewer: string | null = viewerId;
    if (spec.viewer === 'member' && (viewer === null || viewer === '')) {
      throw new Error(
        `Event read surface "${surface}": reads for a member, pass the viewer id`,
      );
    }
    const memberViewerId = spec.viewer === 'member' ? viewer : null;
    const isDiscoverable = spec.audience.form === 'discoverable';
    const [connectionIds, communityIds, hiddenIds] = await Promise.all([
      isDiscoverable && memberViewerId !== null
        ? this.connectionsService.allAcceptedConnectionUserIds(memberViewerId)
        : Promise.resolve([]),
      isDiscoverable && memberViewerId !== null
        ? this.membership.effectiveCommunityIdsForUser(memberViewerId)
        : Promise.resolve([]),
      spec.hiddenCommunities && memberViewerId !== null
        ? hiddenCommunityIdsFor(this.events.manager, memberViewerId)
        : Promise.resolve([]),
    ]);
    const viewerSets: EventReadViewerSets =
      isDiscoverable || spec.hiddenCommunities
        ? { connectionIds, communityIds, hiddenCommunityIds: hiddenIds }
        : NO_VIEWER_SETS;
    return {
      surface,
      applyTo: <Q extends SelectQueryBuilder<any>>(
        queryBuilder: Q,
        eventAlias: string,
      ): Q =>
        this.applyScope(
          surface,
          spec,
          memberViewerId,
          viewerSets,
          queryBuilder,
          eventAlias,
        ),
      keep: <E extends Event>(
        events: readonly E[],
      ): Promise<EventReadKept<E>> =>
        this.judgeRows(surface, spec, memberViewerId, events),
    };
  }

  /**
   * The detail gate (surface `eventDetail`): today's
   * `EventsService.assertCanView` body, same queries in the same order, 404
   * `'Event not found'`. Hides drafts, takedowns and blocked hosts from
   * everyone but an organizer, then defers to the audience gate, which also
   * holds a space's event to viewers with an effective role in that space
   * (`insideFullGate`). Every refusal is the same 404, so existence never
   * leaks. Returns whether the viewer organizes the event. The rule is the
   * `eventDetail` row in `EVENT_READ_SURFACES`.
   */
  async assertViewable(
    event: Event,
    viewerId: string,
  ): Promise<{ isOrganizer: boolean }> {
    const isOrganizer = await this.isOrganizer(event.id, viewerId);
    if (!isOrganizer) {
      const moderation = await this.contentModeration.stateFor(
        EVENT_MODERATION_SUBJECT_TYPE,
        event.id,
      );
      if (moderation.hidden || moderation.removed) {
        throw new NotFoundException('Event not found');
      }
      // An erased host (null `hostId`) has no block to honour.
      if (
        event.hostId !== null &&
        (await this.blockFilter.isBlockedEitherWay(viewerId, event.hostId))
      ) {
        throw new NotFoundException('Event not found');
      }
    }
    if (event.status === EventStatus.Draft) {
      if (!isOrganizer) {
        throw new NotFoundException('Event not found');
      }
      return { isOrganizer };
    }
    await this.audienceGate.assertViewable(event, viewerId, isOrganizer);
    return { isOrganizer };
  }

  /** `EventsService.isOrganizer`'s reads: the event by id, then a co-host row. */
  private async isOrganizer(eventId: string, userId: string): Promise<boolean> {
    const event = await this.events.findOne({ where: { id: eventId } });
    if (!event) return false;
    if (event.hostId === userId) return true;
    return this.cohosts.exists({ where: { eventId, userId } });
  }

  private applyScope<Q extends SelectQueryBuilder<any>>(
    surface: ScopeSurface,
    spec: EventReadSurfaceSpec,
    viewerId: string | null,
    viewerSets: EventReadViewerSets,
    queryBuilder: Q,
    eventAlias: string,
  ): Q {
    assertEventReadAlias(surface, eventAlias);
    const markerName = eventReadParameterName(eventAlias, 'scoped');
    if (
      Object.prototype.hasOwnProperty.call(
        queryBuilder.getParameters(),
        markerName,
      )
    ) {
      throw new Error(
        `Event read surface "${surface}": applyTo already ran on this query builder for alias "${eventAlias}"`,
      );
    }
    const predicate = compileEventReadPredicate(
      surface,
      eventAlias,
      viewerSets,
      viewerId,
    );
    queryBuilder.setParameter(markerName, true);
    if (predicate.clauses.length > 0) {
      queryBuilder.andWhere(
        renderEventReadClauses(predicate.clauses),
        predicate.parameters,
      );
    }
    if (spec.blocks !== false && spec.blocks.at === 'sql') {
      this.blockFilter.excludeBlocked(
        queryBuilder,
        this.requireViewer(surface, viewerId),
        `"${eventAlias}"."host_id"`,
      );
    }
    return queryBuilder;
  }

  /**
   * Judges rows fact by fact in the order status, audience, takedown, blocks;
   * each fact reads only for the rows still standing. A surface with no
   * row-placed fact reads nothing and keeps every row.
   */
  private async judgeRows<E extends Event>(
    surface: ScopeSurface,
    spec: EventReadSurfaceSpec,
    viewerId: string | null,
    events: readonly E[],
  ): Promise<EventReadKept<E>> {
    const judgedEventIds = new Set(events.map((event) => event.id));
    const withheldByEventId = new Map<string, EventReadFact>();
    let candidates: E[] = [...events];
    const narrow = (
      fact: EventReadFact,
      isKept: (event: E) => boolean,
    ): void => {
      const remaining: E[] = [];
      for (const event of candidates) {
        if (isKept(event)) remaining.push(event);
        else withheldByEventId.set(event.id, fact);
      }
      candidates = remaining;
    };

    const organizerEventIds = await this.hostOrCohostEventIds(
      spec,
      viewerId,
      candidates,
    );
    const passesAsOrganizer = (
      organizerPass: EventOrganizerPass,
      event: E,
    ): boolean => {
      if (organizerPass === 'host') {
        return viewerId !== null && event.hostId === viewerId;
      }
      if (organizerPass === 'hostOrCohost') {
        return organizerEventIds.has(event.id);
      }
      return false;
    };

    const status = spec.status;
    if (status.rule === 'notDraft') {
      narrow(
        'status',
        (event) =>
          event.status !== EventStatus.Draft ||
          passesAsOrganizer(status.organizerPasses, event),
      );
    } else if (status.rule === 'published' && status.at === 'row') {
      narrow('status', (event) => event.status === EventStatus.Published);
    }

    if (spec.audience.form === 'fullGate') {
      const viewable = await this.audienceGate.filterViewable(
        [...candidates],
        this.requireViewer(surface, viewerId),
      );
      const viewableEventIds = new Set(viewable.map((event) => event.id));
      narrow('audience', (event) => viewableEventIds.has(event.id));
    }

    const takedown = spec.takedown;
    if (takedown !== false && takedown.at === 'row' && candidates.length > 0) {
      const takenDownEventIds = await this.takenDownEventIds(
        surface,
        candidates,
      );
      narrow(
        'takedown',
        (event) =>
          !takenDownEventIds.has(event.id) ||
          passesAsOrganizer(takedown.organizerPasses, event),
      );
    }

    const blocks = spec.blocks;
    if (blocks !== false && blocks.at === 'row' && candidates.length > 0) {
      const memberViewerId = this.requireViewer(surface, viewerId);
      const hostIdsToCheck = candidates
        .filter(
          (event) =>
            event.hostId !== null &&
            !passesAsOrganizer(blocks.organizerPasses, event),
        )
        .map((event) => event.hostId as string);
      const blockedHostIds =
        hostIdsToCheck.length > 0
          ? await this.blockFilter.blockedUserIds(
              memberViewerId,
              hostIdsToCheck,
            )
          : new Set<string>();
      narrow(
        'blocks',
        (event) =>
          event.hostId === null ||
          passesAsOrganizer(blocks.organizerPasses, event) ||
          !blockedHostIds.has(event.hostId),
      );
    }

    const keptEventIds = new Set(candidates.map((event) => event.id));
    return {
      events: events.filter((event) => keptEventIds.has(event.id)),
      verdictFor: (eventId: string): EventReadVerdict => {
        if (!judgedEventIds.has(eventId)) {
          throw new Error(
            `Event read surface "${surface}": event "${eventId}" was not among the rows kept or withheld`,
          );
        }
        const withheldBy = withheldByEventId.get(eventId) ?? null;
        return { isViewable: withheldBy === null, withheldBy };
      },
    };
  }

  /**
   * The events among `events` the viewer hosts or co-hosts, read only when a
   * row-placed fact lets `hostOrCohost` pass (the audience gate checks its
   * own organizers). One co-host read for the rows the viewer does not host.
   */
  private async hostOrCohostEventIds(
    spec: EventReadSurfaceSpec,
    viewerId: string | null,
    events: readonly Event[],
  ): Promise<Set<string>> {
    const organizerPasses: EventOrganizerPass[] = [];
    if (spec.status.rule === 'notDraft') {
      organizerPasses.push(spec.status.organizerPasses);
    }
    if (spec.takedown !== false && spec.takedown.at === 'row') {
      organizerPasses.push(spec.takedown.organizerPasses);
    }
    if (spec.blocks !== false && spec.blocks.at === 'row') {
      organizerPasses.push(spec.blocks.organizerPasses);
    }
    const organizerEventIds = new Set<string>();
    if (
      viewerId === null ||
      events.length === 0 ||
      !organizerPasses.includes('hostOrCohost')
    ) {
      return organizerEventIds;
    }
    const notHostedEventIds: string[] = [];
    for (const event of events) {
      if (event.hostId === viewerId) organizerEventIds.add(event.id);
      else notHostedEventIds.push(event.id);
    }
    if (notHostedEventIds.length > 0) {
      const cohostRows = await this.cohosts.find({
        where: { userId: viewerId, eventId: In(notHostedEventIds) },
        select: { eventId: true },
      });
      for (const row of cohostRows) organizerEventIds.add(row.eventId);
    }
    return organizerEventIds;
  }

  /** The ids among `events` a moderator hid or removed. */
  private async takenDownEventIds(
    surface: ScopeSurface,
    events: readonly Event[],
  ): Promise<Set<string>> {
    const [onlyEvent] = events;
    if (
      events.length === 1 &&
      onlyEvent !== undefined &&
      SINGLE_ROW_TAKEDOWN_SURFACES.has(surface)
    ) {
      const eventId = onlyEvent.id;
      const moderation = await this.contentModeration.stateFor(
        EVENT_MODERATION_SUBJECT_TYPE,
        eventId,
      );
      return moderation.hidden || moderation.removed
        ? new Set([eventId])
        : new Set<string>();
    }
    const moderationStates = await this.contentModeration.statesFor(
      EVENT_MODERATION_SUBJECT_TYPE,
      events.map((event) => event.id),
    );
    const takenDownEventIds = new Set<string>();
    for (const [eventId, moderation] of moderationStates) {
      if (moderation.hidden || moderation.removed) {
        takenDownEventIds.add(eventId);
      }
    }
    return takenDownEventIds;
  }

  private requireViewer(
    surface: ScopeSurface,
    viewerId: string | null,
  ): string {
    if (viewerId === null) {
      throw new Error(
        `Event read surface "${surface}": reads for a member, pass the viewer id`,
      );
    }
    return viewerId;
  }
}
