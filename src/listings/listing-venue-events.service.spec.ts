import { NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import {
  Event,
  EventStatus,
  EventVenueConfirmation,
  EventVisibility,
} from '../events/entities/event.entity';
import {
  EventReadScope,
  EventReadScopeService,
} from '../events/event-read-scope.service';
import {
  EVENT_READ_SURFACES,
  ScopeSurface,
} from '../events/event-read-surfaces';
import {
  resetImageUrlBaseForTesting,
  setImageUrlBase,
} from '../common/image-url';
import { Profile } from '../users/entities/profile.entity';
import { Listing } from './entities/listing.entity';
import { ListingVenueEventsService } from './listing-venue-events.service';

/**
 * LOC-16, the LISTINGS half: the venue owner's confirm and detach.
 *
 * What this file pins down:
 *  - only the listing's OWNER reaches any of it (everyone else gets the same
 *    404 a non-existent ref gets, never a 403 confirming the listing exists);
 *  - detaching UNLINKS and never deletes: the gathering row survives, keeps
 *    its host, its schedule and a readable free-text venue;
 *  - detaching leaves the marker `EventsService` refuses a re-attach on;
 *  - confirming stamps the decision and is idempotent;
 *  - the list and confirm read through the `venueOwnerInbox` row, opened for
 *    the owner (F1: takedowns and blocks in-query; user decision 2026-12-03:
 *    the space rule too);
 *  - detach reads any gathering naming the venue, whatever its takedown,
 *    block or space state (user decision 2026-12-03).
 */
interface RecordedWhereCall {
  clause: string;
  parameters: Record<string, unknown>;
}

/** One `createQueryBuilder('event')` the service built, with what it asked for. */
interface RecordedEventQuery {
  alias: string;
  whereCalls: RecordedWhereCall[];
  queryBuilder: Record<string, jest.Mock>;
}

/** One `readScope.open(...)`, and the aliases its `applyTo` ran on. */
interface OpenedScope {
  surface: ScopeSurface;
  viewerId: string | null;
  appliedAliases: string[];
}

describe('ListingVenueEventsService (LOC-16)', () => {
  let service: ListingVenueEventsService;
  let listings: { findOne: jest.Mock };
  let events: {
    createQueryBuilder: jest.Mock;
    save: jest.Mock;
    delete: jest.Mock;
    remove: jest.Mock;
  };
  let profiles: { find: jest.Mock; findOne: jest.Mock };
  // What the builders' terminal reads resolve: the attached gathering for
  // confirm and detach (`getOne`), one inbox page per state for the list
  // (`getManyAndCount`).
  let attachedEventLookup: jest.Mock;
  let inboxPage: jest.Mock;
  let recordedQueries: RecordedEventQuery[];
  let openedScopes: OpenedScope[];
  let readScope: { open: jest.Mock };

  const recordingEventQueryBuilder = (alias: string): RecordedEventQuery => {
    const recorded: RecordedEventQuery = {
      alias,
      whereCalls: [],
      queryBuilder: {},
    };
    const { queryBuilder } = recorded;
    for (const method of ['where', 'andWhere']) {
      queryBuilder[method] = jest.fn(
        (clause: unknown, parameters?: Record<string, unknown>) => {
          if (typeof clause === 'string') {
            recorded.whereCalls.push({ clause, parameters: parameters ?? {} });
          }
          return queryBuilder;
        },
      );
    }
    for (const method of ['orderBy', 'take']) {
      queryBuilder[method] = jest.fn().mockReturnValue(queryBuilder);
    }
    queryBuilder.getOne = jest.fn(
      (): Promise<Event | null> =>
        attachedEventLookup() as Promise<Event | null>,
    );
    queryBuilder.getManyAndCount = jest.fn(
      (): Promise<[Event[], number]> =>
        inboxPage() as Promise<[Event[], number]>,
    );
    return recorded;
  };

  const LISTING = {
    id: 'listing-lux',
    ref: 'QPL-2026-0001',
    slug: 'lux-cafe',
    name: 'Lux Cafe',
    ownerId: 'owner-1',
  } as unknown as Listing;

  const attachedEvent = (overrides: Partial<Event> = {}): Event =>
    ({
      id: 'event-1',
      slug: 'open-mic',
      hostId: 'host-1',
      title: 'Open mic',
      startAt: new Date('2026-09-01T18:00:00.000Z'),
      endAt: null,
      venue: null,
      listingId: LISTING.id,
      status: EventStatus.Published,
      visibility: EventVisibility.Public,
      venueConfirmation: EventVenueConfirmation.Pending,
      venueConfirmedAt: null,
      venueOwnerNotifiedAt: new Date('2026-08-20T10:00:00.000Z'),
      venueDetachedListingId: null,
      venueDetachedAt: null,
      createdAt: new Date('2026-08-19T10:00:00.000Z'),
      ...overrides,
    }) as unknown as Event;

  beforeEach(async () => {
    listings = { findOne: jest.fn().mockResolvedValue(LISTING) };
    attachedEventLookup = jest.fn().mockResolvedValue(attachedEvent());
    inboxPage = jest.fn().mockResolvedValue([[], 0]);
    recordedQueries = [];
    events = {
      createQueryBuilder: jest.fn((alias: string) => {
        const recorded = recordingEventQueryBuilder(alias);
        recordedQueries.push(recorded);
        return recorded.queryBuilder;
      }),
      save: jest.fn((event: Event) => Promise.resolve(event)),
      delete: jest.fn(),
      remove: jest.fn(),
    };
    profiles = {
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue(null),
    };
    // The read scope's own rules are pinned in `event-read-scope.service.spec.ts`;
    // here it records which surface opened, for whom, and on which alias.
    openedScopes = [];
    readScope = {
      open: jest.fn(
        (
          surface: ScopeSurface,
          viewerId: string | null,
        ): Promise<EventReadScope> => {
          const opened: OpenedScope = { surface, viewerId, appliedAliases: [] };
          openedScopes.push(opened);
          const scope: EventReadScope = {
            surface,
            applyTo: <Q>(queryBuilder: Q, eventAlias: string): Q => {
              opened.appliedAliases.push(eventAlias);
              return queryBuilder;
            },
            keep: <E extends Event>(rows: readonly E[]) =>
              Promise.resolve({
                events: [...rows],
                verdictFor: () => ({ isViewable: true, withheldBy: null }),
              }),
          };
          return Promise.resolve(scope);
        },
      ),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ListingVenueEventsService,
        { provide: getRepositoryToken(Listing), useValue: listings },
        { provide: getRepositoryToken(Event), useValue: events },
        { provide: getRepositoryToken(Profile), useValue: profiles },
        {
          provide: EventReadScopeService,
          useValue: readScope as Partial<EventReadScopeService>,
        },
      ],
    }).compile();
    service = module.get(ListingVenueEventsService);
    setImageUrlBase('https://api.test');
  });

  afterEach(() => {
    resetImageUrlBaseForTesting();
    jest.clearAllMocks();
  });

  describe('only the listing owner gets in', () => {
    // The gate is `findOne({ where: { ref, ownerId: userId } })`, so a
    // non-owner simply matches no row. Proving it at the query level as well
    // as at the throw level means a later refactor cannot "fix" the 404 by
    // loosening the predicate.
    it('scopes the listing lookup by owner on every route', async () => {
      await service.listForOwner('QPL-2026-0001', 'owner-1');

      expect(listings.findOne).toHaveBeenCalledWith({
        where: { ref: 'QPL-2026-0001', ownerId: 'owner-1' },
      });
    });

    it('404s a non-owner asking to see the attachments', async () => {
      listings.findOne.mockResolvedValue(null);

      await expect(
        service.listForOwner('QPL-2026-0001', 'someone-else'),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('404s a non-owner trying to confirm', async () => {
      listings.findOne.mockResolvedValue(null);

      await expect(
        service.confirm('QPL-2026-0001', 'event-1', 'someone-else'),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(events.save).not.toHaveBeenCalled();
    });

    it('404s a non-owner trying to detach', async () => {
      listings.findOne.mockResolvedValue(null);

      await expect(
        service.detach('QPL-2026-0001', 'event-1', 'someone-else'),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(events.save).not.toHaveBeenCalled();
    });

    it('404s a gathering that is not attached to this listing', async () => {
      attachedEventLookup.mockResolvedValue(null);

      await expect(
        service.confirm('QPL-2026-0001', 'event-9', 'owner-1'),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('confirm', () => {
    it('moves the attachment to confirmed and stamps when', async () => {
      const result = await service.confirm(
        'QPL-2026-0001',
        'event-1',
        'owner-1',
      );

      const [saved] = events.save.mock.calls[0] as [Event];
      expect(saved.venueConfirmation).toBe(EventVenueConfirmation.Confirmed);
      expect(saved.venueConfirmedAt).toBeInstanceOf(Date);
      expect(result.state).toBe('confirmed');
      expect(result.eventId).toBe('event-1');
    });

    it('is idempotent and does not rewrite an existing decision', async () => {
      const alreadyConfirmed = attachedEvent({
        venueConfirmation: EventVenueConfirmation.Confirmed,
        venueConfirmedAt: new Date('2026-08-21T09:00:00.000Z'),
      });
      attachedEventLookup.mockResolvedValue(alreadyConfirmed);

      const result = await service.confirm(
        'QPL-2026-0001',
        'event-1',
        'owner-1',
      );

      expect(events.save).not.toHaveBeenCalled();
      expect(result.confirmedAt).toBe('2026-08-21T09:00:00.000Z');
    });

    it('stamps a grandfathered attachment the first time an owner confirms it', async () => {
      // `confirmed` with a null stamp is the pre-LOC-16 backfill: carried, but
      // never actually agreed to. An owner pressing confirm is making the
      // decision for real, so it gets recorded.
      attachedEventLookup.mockResolvedValue(
        attachedEvent({
          venueConfirmation: EventVenueConfirmation.Confirmed,
          venueConfirmedAt: null,
        }),
      );

      await service.confirm('QPL-2026-0001', 'event-1', 'owner-1');

      const [saved] = events.save.mock.calls[0] as [Event];
      expect(saved.venueConfirmedAt).toBeInstanceOf(Date);
    });
  });

  describe('detach unlinks without deleting the gathering', () => {
    it('never deletes or removes the event row', async () => {
      await service.detach('QPL-2026-0001', 'event-1', 'owner-1');

      expect(events.delete).not.toHaveBeenCalled();
      expect(events.remove).not.toHaveBeenCalled();
      expect(events.save).toHaveBeenCalledTimes(1);
    });

    it('nulls the listing link and leaves the gathering otherwise intact', async () => {
      await service.detach('QPL-2026-0001', 'event-1', 'owner-1');

      const [saved] = events.save.mock.calls[0] as [Event];
      expect(saved.listingId).toBeNull();
      expect(saved.id).toBe('event-1');
      expect(saved.hostId).toBe('host-1');
      expect(saved.status).toBe(EventStatus.Published);
      expect(saved.startAt).toEqual(new Date('2026-09-01T18:00:00.000Z'));
    });

    it('gives the gathering a free-text venue instead of blanking where it is', async () => {
      // The host picked the venue from the directory and never typed one, so
      // nulling the link would have left the gathering with no location at all.
      await service.detach('QPL-2026-0001', 'event-1', 'owner-1');

      const [saved] = events.save.mock.calls[0] as [Event];
      expect(saved.venue).toBe('Lux Cafe');
    });

    it('keeps a free-text venue the host had already written', async () => {
      attachedEventLookup.mockResolvedValue(
        attachedEvent({ venue: 'The back room, Lux Cafe' }),
      );

      const result = await service.detach(
        'QPL-2026-0001',
        'event-1',
        'owner-1',
      );

      expect(result.venue).toBe('The back room, Lux Cafe');
    });

    it('records the detachment so the host cannot re-attach the same venue', async () => {
      await service.detach('QPL-2026-0001', 'event-1', 'owner-1');

      const [saved] = events.save.mock.calls[0] as [Event];
      expect(saved.venueDetachedListingId).toBe(LISTING.id);
      expect(saved.venueDetachedAt).toBeInstanceOf(Date);
      // Cleared, so a LATER, different venue raises its own ask rather than
      // inheriting this one's "already asked" marker.
      expect(saved.venueOwnerNotifiedAt).toBeNull();
      expect(saved.venueConfirmation).toBe(EventVenueConfirmation.Pending);
    });
  });

  describe('listForOwner', () => {
    it('asks only for upcoming, published, page-visible gatherings', async () => {
      await service.listForOwner('QPL-2026-0001', 'owner-1');

      // One query per confirmation state, each through the inbox row.
      expect(recordedQueries).toHaveLength(2);
      const [pendingQuery] = recordedQueries;
      const pendingClauses = pendingQuery?.whereCalls ?? [];
      expect(pendingQuery?.alias).toBe('event');
      expect(pendingClauses).toContainEqual({
        clause: '"event"."listing_id" = :listingId',
        parameters: { listingId: LISTING.id },
      });
      expect(pendingClauses).toContainEqual({
        clause: '"event"."venue_confirmation" = :venueConfirmation',
        parameters: { venueConfirmation: EventVenueConfirmation.Pending },
      });
      // One parenthesised disjunct, so a gathering that is underway still
      // counts as upcoming: one arm tests the start, the other the end.
      const scheduleCall = pendingClauses.find((call) =>
        call.clause.includes(':now'),
      );
      expect(scheduleCall?.clause).toBe(
        '("event"."start_at" >= :now OR ("event"."end_at" IS NOT NULL AND "event"."end_at" >= :now))',
      );
      expect(scheduleCall?.parameters['now']).toBeInstanceOf(Date);
      expect(pendingQuery?.queryBuilder.take).toHaveBeenCalledWith(50);

      // Status and tiers come from the `venueOwnerInbox` row, opened for the
      // owner and applied to both queries.
      expect(openedScopes).toEqual([
        {
          surface: 'venueOwnerInbox',
          viewerId: 'owner-1',
          appliedAliases: ['event', 'event'],
        },
      ]);
      const inboxRow = EVENT_READ_SURFACES.venueOwnerInbox;
      expect(inboxRow.status).toEqual({ rule: 'published', at: 'sql' });
      expect(inboxRow.audience).toEqual({
        form: 'tiers',
        tiers: [EventVisibility.Public, EventVisibility.Members],
      });
      // A gathering nobody outside its audience may know about is never
      // listed here: it can never reach the venue's page, so there is
      // nothing to ask.
      expect(inboxRow.audience.tiers).not.toContain(EventVisibility.InviteOnly);
      expect(inboxRow.audience.tiers).not.toContain(EventVisibility.Network);
    });

    // F1: a gathering a moderator took down, and one whose host and the owner
    // blocked each other either way, never reach the owner's inbox, and both
    // stay out of confirm (the same 404 as an unattached one). Detach reads
    // wider (user decision 2026-12-03).
    it('reads the inbox row with takedowns and blocks in-query', () => {
      const inboxRow = EVENT_READ_SURFACES.venueOwnerInbox;
      expect(inboxRow.engine).toBe('scope');
      expect(inboxRow.viewer).toBe('member');
      expect(inboxRow.takedown).toEqual({ at: 'sql' });
      expect(inboxRow.blocks).toEqual({ at: 'sql' });
    });

    it('opens the inbox row for the owner on confirm, and none on detach', async () => {
      await service.confirm('QPL-2026-0001', 'event-1', 'owner-1');
      await service.detach('QPL-2026-0001', 'event-1', 'owner-1');

      expect(openedScopes).toEqual([
        {
          surface: 'venueOwnerInbox',
          viewerId: 'owner-1',
          appliedAliases: ['event'],
        },
      ]);
      const attachedByIdAndListing = [
        {
          clause: '"event"."id" = :eventId',
          parameters: { eventId: 'event-1' },
        },
        {
          clause: '"event"."listing_id" = :listingId',
          parameters: { listingId: LISTING.id },
        },
      ];
      expect(recordedQueries[0]?.whereCalls).toEqual(attachedByIdAndListing);
      // Detach reads the event by id and listing alone.
      expect(recordedQueries[1]?.whereCalls).toEqual(attachedByIdAndListing);
    });

    // User decision 2026-12-03: an owner can take their business name off any
    // gathering that names it, taken down, a host blocked either way, or a
    // space's gathering they hold no role in.
    it('detaches a gathering the inbox row leaves out', async () => {
      attachedEventLookup.mockResolvedValue(
        attachedEvent({ id: 'event-taken-down', communityId: 'space-1' }),
      );

      const result = await service.detach(
        'QPL-2026-0001',
        'event-taken-down',
        'owner-1',
      );

      expect(readScope.open).not.toHaveBeenCalled();
      const [saved] = events.save.mock.calls[0] as [Event];
      expect(saved.listingId).toBeNull();
      expect(result.state).toBe('detached');
    });

    it('404s detach on a gathering that names another venue', async () => {
      attachedEventLookup.mockResolvedValue(null);

      await expect(
        service.detach('QPL-2026-0001', 'event-elsewhere', 'owner-1'),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(events.save).not.toHaveBeenCalled();
    });

    it('reads the inbox row with the space rule, organizers passing', () => {
      expect(EVENT_READ_SURFACES.venueOwnerInbox.spaces).toEqual({
        rule: 'effectiveRole',
        at: 'sql',
        organizerPasses: 'hostOrCohost',
      });
    });

    it('404s confirm on a gathering the inbox row leaves out', async () => {
      // The row's SQL drops a taken-down gathering or a blocked host, so the
      // scoped read finds nothing.
      attachedEventLookup.mockResolvedValue(null);

      await expect(
        service.confirm('QPL-2026-0001', 'event-taken-down', 'owner-1'),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(events.save).not.toHaveBeenCalled();
    });

    it('reports true totals alongside the capped arrays', async () => {
      inboxPage
        .mockResolvedValueOnce([[attachedEvent()], 7])
        .mockResolvedValueOnce([[], 2]);

      const result = await service.listForOwner('QPL-2026-0001', 'owner-1');

      expect(result.counts).toEqual({ pending: 7, confirmed: 2, total: 9 });
      expect(result.pending).toHaveLength(1);
      expect(result.pending.map((row) => row.state)).toEqual(['pending']);
      expect(result.pending.map((row) => row.eventSlug)).toEqual(['open-mic']);
    });
  });
});
