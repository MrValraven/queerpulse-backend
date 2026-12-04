import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { EntityManager, In, LessThanOrEqual, Repository } from 'typeorm';
import { CommunityMembershipService } from '../communities/community-membership.service';
import { RosterRole } from '../communities/entities/community-member.entity';
import { AccessTier } from '../communities/entities/community.entity';
import { ConnectionsService } from '../connections/connections.service';
import { ContentModerationService } from '../content-moderation/content-moderation.service';
import {
  resetImageUrlBaseForTesting,
  setImageUrlBase,
} from '../common/image-url';
import {
  AttachableListingRef,
  ListingLookupService,
} from '../listings/listing-lookup.service';
import { ListingRunByService } from '../listings/listing-run-by.service';
import { MentionNotificationService } from '../mentions/mention-notification.service';
import { NotificationType } from '../notifications/entities/notification.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { MediaCropService } from '../media-crops/media-crops.service';
import { BlockFilterService } from '../social/block-filter.service';
import { Profile } from '../users/entities/profile.entity';
import { UsersService } from '../users/users.service';
import { EventAudienceGateService } from './event-audience-gate.service';
import { EventBookmarksService } from './event-bookmarks.service';
import { EventReadScopeService } from './event-read-scope.service';
import {
  compileEventReadPredicate,
  effectiveRoleSpaceSql,
  renderEventReadClauses,
} from './event-read-surfaces';
import { EventCohost } from './entities/event-cohost.entity';
import {
  EventCommunity,
  EventCommunityStatus,
} from './entities/event-community.entity';
import { EventInvite } from './entities/event-invite.entity';
import { EventRsvp, RsvpStatus } from './entities/event-rsvp.entity';
import { EventAnnouncement } from './entities/event-announcement.entity';
import { EventSeries } from './entities/event-series.entity';
import { EventSlugHistory } from './entities/event-slug-history.entity';
import { EVENT_CANCELLED, EVENT_DELETING } from './event.events';
import { PREVIEW_STAND_IN_VIEWER_ID } from './event-preview';
import {
  Event,
  EventStatus,
  EventVenueConfirmation,
  EventVisibility,
  GatheringFamily,
} from './entities/event.entity';
import type { EventSummary } from './event-response';
import { EventsService } from './events.service';
import { ENDED_SQL, UPCOMING_OR_UNDERWAY_SQL } from './event-schedule-sql';
import {
  MEMBER_PROFILE_PAST_LIMIT,
  MEMBER_PROFILE_UPCOMING_LIMIT,
  SERIES_FOLD_KEY_SQL,
} from './member-profile-events';
import { RsvpService } from './rsvp.service';

describe('EventsService', () => {
  let service: EventsService;
  let events: {
    findOne: jest.Mock;
    // `create()` builds its row here before saving it, so the column values a
    // create writes are readable off this mock's calls.
    create: jest.Mock<Event, [Partial<Event>]>;
    save: jest.Mock<Event, [Event]>;
    exists: jest.Mock;
    find: jest.Mock;
    update: jest.Mock;
    delete: jest.Mock;
    createQueryBuilder: jest.Mock;
    manager: {
      transaction: jest.Mock;
      getRepository: jest.Mock;
      query: jest.Mock;
    };
  };
  // The `Mention` rows this gathering's description already produced, as
  // `withoutAlreadyNotifiedMentions` reads them back (entityKind/entityRef).
  let alreadyNotifiedMentionRows: Array<{
    entityKind: string;
    entityRef: string;
    userId?: string;
  }>;
  // The conditions each Notification lookup added, to pin the series match.
  let notificationLookupConditions: string[];
  let cohosts: { exists: jest.Mock; find: jest.Mock };
  let rsvps: {
    count: jest.Mock;
    findOne: jest.Mock;
    exists: jest.Mock;
    find: jest.Mock;
    createQueryBuilder: jest.Mock;
    // `create` seats the host with a 'going' row on every occurrence, through
    // `seatHostAsGoing`'s raw upsert on the repository's manager.
    manager: { query: jest.Mock };
  };
  // `find` is the invite half of `notifyEventUpdated`'s recipient list.
  let invites: { exists: jest.Mock; find: jest.Mock };
  // Recurrence: `create` writes one `EventSeries` row and hangs the generated
  // occurrences off it. No test here creates a series, so the default is a
  // repository nothing has written to.
  let eventSeries: {
    create: jest.Mock;
    save: jest.Mock;
    find: jest.Mock;
    findOne: jest.Mock;
  };
  let rsvpService: { reconcileWaitlist: jest.Mock };
  // `findById` answers undefined by default, which keeps every event on the
  // member-hosted path. The house-hosted tests answer a system account.
  let usersService: { findById: jest.Mock };
  // `create` is the venue owner's bell (`notifyVenueOwnerBestEffort`).
  let notifications: { createForRecipients: jest.Mock; create: jest.Mock };
  let blockFilter: { excludeBlocked: jest.Mock; isBlockedEitherWay: jest.Mock };
  let profiles: { find: jest.Mock };
  let contentModeration: { stateFor: jest.Mock };
  let membership: {
    assertOwnerOrModBySlug: jest.Mock;
    isMember: jest.Mock;
    effectiveCommunityIdsForUser: jest.Mock;
    slugById: jest.Mock;
    hostingRefById: jest.Mock;
    tierRefsByIds: jest.Mock;
    effectiveRolesFor: jest.Mock;
  };
  let announcements: { find: jest.Mock };
  // Accepted guest communities (2026-10-08). None by default.
  let eventCommunities: { find: jest.Mock };
  // `applyUpdate` deletes a guest row through the update transaction's
  // manager when the lead moves onto that community.
  let transactionDelete: jest.Mock;
  // A rename's slug bookkeeping (history row, bookmarks, flash days) runs as
  // raw SQL on the update transaction's manager.
  let transactionQuery: jest.Mock;
  // Old links of renamed events. Empty by default: no slug is an old link.
  let slugHistory: { findOne: jest.Mock; exists: jest.Mock };
  let bookmarks: {
    isBookmarked: jest.Mock;
    bookmarkedEventIds: jest.Mock;
    listSaved: jest.Mock;
  };
  // `EventsService` no longer injects `ConnectionsService` directly (fix
  // round 2): the per-viewer tier decision (`assertViewable`) lives on this
  // one shared, separately-injected gate service. `assertViewable` defaults
  // to "always admit" (the invite_only tests below override it to exercise
  // `EventsService`'s OWN responsibility — propagating whatever the gate
  // decides — not re-derive the gate's own tier logic).
  let audienceGate: {
    assertViewable: jest.Mock;
    filterViewable: jest.Mock;
    candidatesInsideHostingSpaces: jest.Mock;
  };
  // The service reads every list and the detail gate through a REAL
  // `EventReadScopeService` built over the mocks in this file, so the cases
  // below still read the block filter, moderation state and audience gate it
  // drives. Its browse audience (`discoverable`) reads the viewer's
  // connections here; nobody is connected by default.
  let connections: { allAcceptedConnectionUserIds: jest.Mock };
  // `remove()` announces a hard delete through `emitAsync` and waits for it.
  let eventEmitter: { emitAsync: jest.Mock; emit: jest.Mock };
  let mentions: {
    notify: jest.Mock<
      Promise<Set<string>>,
      Parameters<MentionNotificationService['notify']>
    >;
  };
  let listingLookup: {
    findLive: jest.Mock;
    findLinkable: jest.Mock;
    findAttachable: jest.Mock;
  };
  // "Run by": the permission check and the batched display line.
  let runByListings: {
    assertCanRunGatherings: jest.Mock;
    resolveForDisplay: jest.Mock;
  };

  // A chainable query-builder stub for the RSVP queries: `attendees`'
  // paginated page (`.skip().take().getManyAndCount()`, matching
  // `common/pagination.ts`'s `paginate()`), the detail's
  // `goingAttendeesPreview`, which counts first and then takes a capped slice
  // (`.getCount()` then `.take().getMany()`), and `rosterCounts`, which folds
  // going/seats/waitlist/checked-in into ONE aggregate
  // (`.select().addSelect()….setParameters().getRawOne()`).
  const attendeesQbStub = () => {
    const qb: Record<string, jest.Mock> = {};
    for (const method of [
      'select',
      'addSelect',
      'where',
      'andWhere',
      'innerJoin',
      'setParameters',
      'orderBy',
      'addOrderBy',
      'skip',
      'take',
      'offset',
      'limit',
    ]) {
      qb[method] = jest.fn().mockReturnValue(qb);
    }
    qb.getManyAndCount = jest.fn().mockResolvedValue([[], 0]);
    qb.getCount = jest.fn().mockResolvedValue(0);
    qb.getMany = jest.fn().mockResolvedValue([]);
    // `rosterCounts`' single aggregate row: an empty roster by default.
    qb.getRawOne = jest.fn().mockResolvedValue({
      goingCount: '0',
      seatsTaken: '0',
      waitlistCount: '0',
      checkedInCount: '0',
    });
    return qb;
  };

  // The `andWhere` calls carrying the attendees' "Who can see you're going?"
  // predicate (`restrictToAttendeesVisibleTo`), as `[clause, parameters]`.
  const rosterVisibilityCalls = (
    qb: Record<string, jest.Mock>,
  ): Array<[string, Record<string, unknown>]> =>
    (qb.andWhere!.mock.calls as Array<[unknown, Record<string, unknown>]>)
      .filter(
        (call): call is [string, Record<string, unknown>] =>
          typeof call[0] === 'string' && call[0].includes('"r"."visibility"'),
      )
      .map(([clause, parameters]) => [clause, parameters]);

  // One recorded `where` / `andWhere` call: the SQL string AND the parameters
  // bound to it. Both halves matter. A clause naming `:discoveryFrom` proves
  // only what the SQL SAYS; the bound value proves what it will actually
  // compare against, so a predicate handed the wrong Date still fails.
  interface RecordedWhereCall {
    clause: string;
    parameters: Record<string, unknown>;
  }

  // A chainable stub for `list`'s browse query builders. It records every
  // `where` / `andWhere` call it is handed, so a test can read back the exact
  // schedule predicate a branch asked Postgres for and the values it bound.
  // `getMany` resolves empty, which short-circuits `summarize` before any of
  // its per-page lookups.
  const recordingListQueryBuilder = () => {
    const recordedWhereCalls: RecordedWhereCall[] = [];
    const queryBuilder: Record<string, jest.Mock> = {};
    for (const method of ['where', 'andWhere']) {
      queryBuilder[method] = jest.fn((clause: unknown, parameters: unknown) => {
        if (typeof clause === 'string') {
          recordedWhereCalls.push({
            clause,
            parameters:
              parameters && typeof parameters === 'object'
                ? (parameters as Record<string, unknown>)
                : {},
          });
        }
        return queryBuilder;
      });
    }
    for (const method of [
      'innerJoin',
      'orderBy',
      'skip',
      'take',
      'setParameter',
    ]) {
      queryBuilder[method] = jest.fn().mockReturnValue(queryBuilder);
    }
    // The read scope's once-per-builder marker reads the bound parameters.
    queryBuilder.getParameters = jest.fn().mockReturnValue({});
    queryBuilder.getMany = jest.fn().mockResolvedValue([]);
    return { queryBuilder, recordedWhereCalls };
  };

  // ONE editable published gathering, hosted by `u1`, starting an hour from
  // now. Every `update` test shares this single factory so the fixtures cannot
  // drift apart; a test needing a different field spreads over it.
  const editableEvent = () => ({
    id: 'e1',
    slug: 'x',
    title: 'X',
    // The column is NOT NULL, so a stored row always carries a description.
    description: '',
    hostId: 'u1',
    status: EventStatus.Published,
    cost: null,
    visibility: EventVisibility.Public,
    startAt: new Date(Date.now() + 3_600_000),
    endAt: null,
    capacity: null,
    communityId: null,
    // A real row always carries `address` (the column is nullable). The
    // detail builder compares it against the public business addresses, so
    // the fixture holds the stored null an address-less gathering has.
    address: null,
  });

  beforeEach(async () => {
    transactionDelete = jest.fn().mockResolvedValue({ affected: 0 });
    transactionQuery = jest.fn().mockResolvedValue([]);
    slugHistory = {
      findOne: jest.fn().mockResolvedValue(null),
      exists: jest.fn().mockResolvedValue(false),
    };
    eventCommunities = { find: jest.fn().mockResolvedValue([]) };
    events = {
      findOne: jest.fn(),
      // The real repository hands back an entity instance built from the
      // literal; handing the literal straight back keeps the saved row and the
      // recorded call the same object, which is what the create tests read.
      create: jest.fn((entityLike: Partial<Event>) => entityLike as Event),
      save: jest.fn((event: Event) => event),
      exists: jest.fn().mockResolvedValue(false),
      // Series scope (`update`/`cancel` with `scope: 'future'`) resolves the
      // later occurrences with `find`; no test here exercises a series, so the
      // default is "this event has no siblings".
      find: jest.fn().mockResolvedValue([]),
      // `cancel` flips every occurrence in ONE statement rather than saving
      // them one at a time.
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      // `remove` hard-deletes the row and lets Postgres cascade the children,
      // so there is nothing here for a child-table mock to observe.
      delete: jest.fn().mockResolvedValue({ affected: 1 }),
      // `list`'s browse branches build their query here. The schedule-predicate
      // tests install their own recording stub; the default hands back a
      // builder that returns an empty page.
      createQueryBuilder: jest.fn(
        () => recordingListQueryBuilder().queryBuilder,
      ),
      // `update` runs its patch inside a transaction so a series edit is
      // all-or-nothing. The stub just runs the callback with a manager whose
      // `save` delegates to the same repository mock the non-transactional
      // path uses, so assertions on `events.save` still hold.
      manager: {
        transaction: jest.fn(
          async (runInTransaction: (manager: unknown) => Promise<unknown>) => {
            const transactionManager: Record<string, unknown> = {
              save: (_entity: unknown, entityLike: Event) =>
                events.save(entityLike),
              getRepository: () => events,
              delete: transactionDelete,
              query: transactionQuery,
            };
            // A rename saves under a savepoint: a nested `transaction` on the
            // same manager.
            transactionManager.transaction = (
              runInSavepoint: (manager: unknown) => Promise<unknown>,
            ) => runInSavepoint(transactionManager);
            return runInTransaction(transactionManager);
          },
        ),
        // The Notification repository `withoutAlreadyNotifiedMentions` reads.
        getRepository: jest.fn(() => {
          const notificationQueryBuilder: Record<string, unknown> = {
            select: jest.fn().mockReturnThis(),
            addSelect: jest.fn().mockReturnThis(),
            distinct: jest.fn().mockReturnThis(),
            where: jest.fn().mockReturnThis(),
            andWhere: jest.fn((condition: string) => {
              notificationLookupConditions.push(condition);
              return notificationQueryBuilder;
            }),
            getRawMany: jest.fn(async () => alreadyNotifiedMentionRows),
          };
          return { createQueryBuilder: () => notificationQueryBuilder };
        }),
        // `buildDetail` reads the event's Pulse Live summary, and while
        // quizshow is in early access `canViewerUseFeature` asks this manager
        // for the viewer's grant. An empty result means no grant, so the
        // summary is null. The Pulse Live rules block installs its own.
        query: jest.fn().mockResolvedValue([]),
      },
    };
    alreadyNotifiedMentionRows = [];
    notificationLookupConditions = [];
    cohosts = {
      exists: jest.fn().mockResolvedValue(false),
      find: jest.fn().mockResolvedValue([]),
    };
    rsvps = {
      count: jest.fn().mockResolvedValue(0),
      findOne: jest.fn().mockResolvedValue(null),
      exists: jest.fn().mockResolvedValue(false),
      find: jest.fn().mockResolvedValue([]),
      createQueryBuilder: jest.fn(() => attendeesQbStub()),
      manager: { query: jest.fn().mockResolvedValue([]) },
    };
    invites = {
      exists: jest.fn().mockResolvedValue(false),
      find: jest.fn().mockResolvedValue([]),
    };
    eventSeries = {
      create: jest.fn((entity: unknown) => entity),
      save: jest.fn((entity: object) =>
        Promise.resolve({ id: 'series-1', ...entity }),
      ),
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue(null),
    };
    rsvpService = { reconcileWaitlist: jest.fn().mockResolvedValue(undefined) };
    usersService = { findById: jest.fn() };
    // Resolves to the ids that ended up holding a row, as the real service
    // does. Nobody, by default.
    notifications = {
      createForRecipients: jest.fn().mockResolvedValue([]),
      create: jest.fn().mockResolvedValue(undefined),
    };
    blockFilter = {
      excludeBlocked: jest.fn((qb: unknown) => qb),
      // SEC-111: no block by default; the host block tests set it per case.
      isBlockedEitherWay: jest.fn().mockResolvedValue(false),
    };
    profiles = { find: jest.fn().mockResolvedValue([]) };
    // No moderation takedown by default — every event under test is visible.
    contentModeration = {
      stateFor: jest.fn().mockResolvedValue({ hidden: false, removed: false }),
    };
    membership = {
      assertOwnerOrModBySlug: jest.fn().mockResolvedValue('community-1'),
      isMember: jest.fn().mockResolvedValue(false),
      effectiveCommunityIdsForUser: jest.fn().mockResolvedValue([]),
      slugById: jest.fn().mockResolvedValue(null),
      hostingRefById: jest.fn().mockResolvedValue(null),
      tierRefsByIds: jest.fn().mockResolvedValue(new Map()),
      effectiveRolesFor: jest.fn().mockResolvedValue(new Map()),
    };
    announcements = { find: jest.fn().mockResolvedValue([]) };
    bookmarks = {
      isBookmarked: jest.fn().mockResolvedValue(false),
      bookmarkedEventIds: jest.fn().mockResolvedValue(new Set<string>()),
      listSaved: jest.fn().mockResolvedValue([]),
    };
    audienceGate = {
      assertViewable: jest.fn().mockResolvedValue(undefined),
      filterViewable: jest.fn((rows: Event[]) => Promise.resolve(rows)),
      // The space rule per recipient (F46n): admits every candidate unless a
      // case below narrows it.
      candidatesInsideHostingSpaces: jest.fn(
        (
          gateEvents: Pick<Event, 'id'>[],
          candidateUserIdsByEventId: ReadonlyMap<string, readonly string[]>,
        ) =>
          Promise.resolve(
            new Map(
              gateEvents.map((gateEvent) => [
                gateEvent.id,
                new Set(candidateUserIdsByEventId.get(gateEvent.id) ?? []),
              ]),
            ),
          ),
      ),
    };
    connections = {
      allAcceptedConnectionUserIds: jest.fn().mockResolvedValue([]),
    };
    eventEmitter = {
      emitAsync: jest.fn().mockResolvedValue([]),
      emit: jest.fn(),
    };
    mentions = {
      notify: jest
        .fn<
          Promise<Set<string>>,
          Parameters<MentionNotificationService['notify']>
        >()
        .mockResolvedValue(new Set<string>()),
    };
    listingLookup = {
      findLive: jest.fn().mockResolvedValue(null),
      findLinkable: jest.fn().mockResolvedValue(null),
      findAttachable: jest.fn().mockResolvedValue(null),
    };
    runByListings = {
      assertCanRunGatherings: jest.fn(),
      resolveForDisplay: jest.fn().mockResolvedValue(new Map()),
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        EventsService,
        // `rosterCounts` reads `retention.eventAttendanceDays` to decide
        // whether a check-in count still exists to report. Nothing here
        // overrides it, so the service's own default stands.
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn(
              (_key: string, defaultValue?: unknown) => defaultValue,
            ),
          },
        },
        { provide: getRepositoryToken(Event), useValue: events },
        { provide: getRepositoryToken(EventCohost), useValue: cohosts },
        { provide: getRepositoryToken(EventRsvp), useValue: rsvps },
        { provide: getRepositoryToken(EventInvite), useValue: invites },
        { provide: getRepositoryToken(EventSeries), useValue: eventSeries },
        // Host announcements (LOC-06) ride along on an event's detail. No
        // fixture here posts one, so the detail carries an empty list.
        {
          provide: getRepositoryToken(EventAnnouncement),
          useValue: announcements,
        },
        {
          provide: getRepositoryToken(EventCommunity),
          useValue: eventCommunities,
        },
        { provide: getRepositoryToken(Profile), useValue: profiles },
        {
          provide: getRepositoryToken(EventSlugHistory),
          useValue: slugHistory,
        },
        { provide: UsersService, useValue: usersService },
        { provide: RsvpService, useValue: rsvpService },
        { provide: NotificationsService, useValue: notifications },
        { provide: BlockFilterService, useValue: blockFilter },
        { provide: ContentModerationService, useValue: contentModeration },
        { provide: CommunityMembershipService, useValue: membership },
        { provide: EventBookmarksService, useValue: bookmarks },
        { provide: EventAudienceGateService, useValue: audienceGate },
        EventReadScopeService,
        { provide: ConnectionsService, useValue: connections },
        {
          provide: MediaCropService,
          useValue: { getMany: jest.fn().mockResolvedValue(new Map()) },
        },
        // An event can point at a venue listing. By default the lookup
        // resolves to "no such live listing"; the venue tests below override it.
        { provide: ListingLookupService, useValue: listingLookup },
        { provide: EventEmitter2, useValue: eventEmitter },
        { provide: ListingRunByService, useValue: runByListings },
        { provide: MentionNotificationService, useValue: mentions },
      ],
    }).compile();
    service = module.get(EventsService);
    // The detail mapper resolves `coverImageUrl` through `toImageUrl`, which
    // throws `Service temporarily unavailable` when the base was never wired.
    // Only fixtures carrying a storage-key cover reach it (the M1
    // foreign-cover cases), which is why it bites those and not the rest.
    setImageUrlBase('https://api.test');
  });

  afterEach(() => {
    resetImageUrlBaseForTesting();
  });

  // Attendee lists filter BLOCKS ONLY, never mutes: a mute silences content,
  // it is not an "erase them from the guest list" tool, and misstating who is
  // actually attending could matter for a viewer's own safety planning.
  // Filtering is IN-QUERY (`excludeBlocked`), not post-query, so a page of
  // `PAGE_SIZE` attendees comes back full instead of silently short — and
  // `status` scopes the query to one RSVP status per call (`going`
  // /`waitlisted`), paginated, rather than the whole unbounded guest list.
  describe('attendees', () => {
    const publishedEvent = {
      id: 'e1',
      slug: 'party',
      hostId: 'host-1',
      status: EventStatus.Published,
      cost: null,
      visibility: EventVisibility.Public,
      capacity: 20,
      // `rosterCounts` decides whether a check-in count is still knowable from
      // the gathering's own end (`endAt ?? startAt`) against the attendance
      // retention window, so every fixture that reaches it needs a real date.
      startAt: new Date(Date.now() + 3_600_000),
      endAt: null,
      // The host left "Show attendee count" on, so a member who is not an
      // organiser reaches the roster query at all.
      showAttendeeCount: true,
    };

    it('filters going attendees by status, in-query and block-excluded', async () => {
      events.findOne.mockResolvedValue(publishedEvent);
      const qb = attendeesQbStub();
      rsvps.createQueryBuilder.mockReturnValue(qb);

      await service.attendees('party', 'viewer-1', 'going');

      expect(qb.andWhere).toHaveBeenCalledWith('r.status = :status', {
        status: 'going',
      });
      expect(blockFilter.excludeBlocked).toHaveBeenCalledWith(
        qb,
        'viewer-1',
        '"r"."user_id"',
      );
    });

    it('filters waitlisted attendees separately from going', async () => {
      events.findOne.mockResolvedValue(publishedEvent);
      const qb = attendeesQbStub();
      rsvps.createQueryBuilder.mockReturnValue(qb);

      await service.attendees('party', 'viewer-1', 'waitlisted');

      expect(qb.andWhere).toHaveBeenCalledWith('r.status = :status', {
        status: 'waitlisted',
      });
    });

    it('resolves profiles only for the rows the (block-filtered) query returns, and carries capacity', async () => {
      events.findOne.mockResolvedValue(publishedEvent);
      const qb = attendeesQbStub();
      qb.getManyAndCount!.mockResolvedValue([
        [
          {
            eventId: 'e1',
            userId: 'ok-1',
            status: 'going',
            waitlistPosition: null,
          },
        ],
        1,
      ]);
      rsvps.createQueryBuilder.mockReturnValue(qb);

      const page = await service.attendees('party', 'viewer-1', 'going');

      expect(profiles.find).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { userId: expect.anything() as unknown },
        }),
      );
      const [{ where }] = profiles.find.mock.calls[0] as [
        { where: { userId: { _value: string[] } } },
      ];
      expect(where.userId._value).toEqual(['ok-1']);
      expect(page.total).toBe(1);
      expect(page.capacity).toBe(20);
    });

    it('attaches invitedBy for organisers only', async () => {
      const attendeeRow = {
        eventId: 'e1',
        userId: 'guest-1',
        status: 'going',
        waitlistPosition: null,
      };
      const profileRows = [
        {
          userId: 'guest-1',
          slug: 'guest-slug',
          firstName: 'Ana',
          lastName: 'Costa',
          photoVisible: true,
          avatarUrl: null,
        },
        {
          userId: 'inviter-1',
          slug: 'inviter-slug',
          firstName: 'Bea',
          lastName: 'Lopes',
          photoVisible: true,
          avatarUrl: null,
        },
      ];
      profiles.find.mockImplementation(
        ({ where }: { where: { userId: { _value: string[] } } }) =>
          Promise.resolve(
            profileRows.filter((row) =>
              where.userId._value.includes(row.userId),
            ),
          ),
      );
      invites.find.mockResolvedValue([
        {
          eventId: 'e1',
          inviterId: 'inviter-1',
          inviteeId: 'guest-1',
          status: 'accepted',
          source: 'member',
        },
      ]);
      events.findOne.mockResolvedValue(publishedEvent);

      const organiserQb = attendeesQbStub();
      organiserQb.getManyAndCount!.mockResolvedValue([[attendeeRow], 1]);
      rsvps.createQueryBuilder.mockReturnValue(organiserQb);
      const organiserPage = await service.attendees('party', 'host-1', 'going');

      expect(invites.find).toHaveBeenCalledWith({
        where: {
          eventId: 'e1',
          inviteeId: In(['guest-1']),
          source: 'member',
          status: 'accepted',
        },
      });
      expect(organiserPage.items[0]!.invitedBy?.slug).toBe('inviter-slug');

      invites.find.mockClear();
      const memberQb = attendeesQbStub();
      memberQb.getManyAndCount!.mockResolvedValue([[attendeeRow], 1]);
      rsvps.createQueryBuilder.mockReturnValue(memberQb);
      const memberPage = await service.attendees(
        'party',
        'stranger-1',
        'going',
      );

      expect(memberPage.items).toHaveLength(1);
      expect('invitedBy' in memberPage.items[0]!).toBe(false);
      expect(invites.find).not.toHaveBeenCalled();
    });

    // PRD-414: each attendee's "Who can see you're going?" answer, applied
    // in-query for every viewer who is not an organiser.
    describe('who can see an attendee is going', () => {
      const justMeRow = {
        eventId: 'e1',
        userId: 'quiet-1',
        status: 'going',
        waitlistPosition: null,
        guestCount: 1,
        checkedInAt: null,
        visibility: 'justMe',
        accessNeeds: 'step-free entry',
        dietaryNeeds: 'vegan',
        pronouns: 'they/them',
        customAnswer: 'bringing bread',
      };
      const quietProfile = {
        userId: 'quiet-1',
        slug: 'rui',
        firstName: 'Rui',
        lastName: 'Silva',
        pronouns: null,
        photoVisible: false,
        avatarUrl: null,
      };

      it('restricts a non-organiser to rows whose visibility admits them, including connections', async () => {
        events.findOne.mockResolvedValue(publishedEvent);
        const qb = attendeesQbStub();
        rsvps.createQueryBuilder.mockReturnValue(qb);

        await service.attendees('party', 'stranger-1', 'going');

        const visibilityCalls = rosterVisibilityCalls(qb);
        expect(visibilityCalls).toHaveLength(1);
        const [clause, parameters] = visibilityCalls[0]!;
        // Own row, unset, `everyone`, and `connections` only through an
        // accepted connection in either request direction. `justMe` matches
        // none of these, so it never reaches a stranger or a connection.
        expect(clause).toContain('"r"."user_id" = :attendeeVisibilityViewerId');
        expect(clause).toContain('"r"."visibility" IS NULL');
        expect(clause).toContain(
          '"r"."visibility" = :attendeeVisibilityEveryone',
        );
        expect(clause).toContain(
          '"r"."visibility" = :attendeeVisibilityConnections',
        );
        expect(clause).toContain('FROM "connections"');
        expect(clause).toContain(
          '"__attendee_connection"."requester_id" = :attendeeVisibilityViewerId AND "__attendee_connection"."addressee_id" = "r"."user_id"',
        );
        expect(clause).toContain(
          '"__attendee_connection"."addressee_id" = :attendeeVisibilityViewerId AND "__attendee_connection"."requester_id" = "r"."user_id"',
        );
        expect(clause).not.toContain('justMe');
        expect(parameters).toEqual({
          attendeeVisibilityViewerId: 'stranger-1',
          attendeeVisibilityEveryone: 'everyone',
          attendeeVisibilityConnections: 'connections',
          attendeeVisibilityAccepted: 'accepted',
        });
      });

      // PRD-508: the "Hide me for 24 hours" clause rides on the same
      // non-organiser branch as the visibility clause.
      const selfHideCalls = (
        qb: Record<string, jest.Mock>,
      ): Array<[string, Record<string, unknown>]> =>
        (qb.andWhere!.mock.calls as Array<[unknown, Record<string, unknown>]>)
          .filter(
            (call): call is [string, Record<string, unknown>] =>
              typeof call[0] === 'string' &&
              call[0].includes('"__attendee_self_hide"'),
          )
          .map(([clause, parameters]) => [clause, parameters]);

      it('drops self-hidden attendees for a non-organiser but keeps the viewer own row', async () => {
        events.findOne.mockResolvedValue(publishedEvent);
        const qb = attendeesQbStub();
        rsvps.createQueryBuilder.mockReturnValue(qb);

        await service.attendees('party', 'stranger-1', 'going');

        const calls = selfHideCalls(qb);
        expect(calls).toHaveLength(1);
        const [clause, parameters] = calls[0]!;
        expect(clause).toContain('"r"."user_id" = :attendeeSelfHideViewerId');
        expect(clause).toContain('"hidden_until" > now()');
        expect(parameters).toEqual({
          attendeeSelfHideViewerId: 'stranger-1',
        });
      });

      it('leaves the organiser roster without the self-hide clause', async () => {
        events.findOne.mockResolvedValue(publishedEvent);
        const qb = attendeesQbStub();
        rsvps.createQueryBuilder.mockReturnValue(qb);

        await service.attendees('party', 'host-1', 'going');

        expect(selfHideCalls(qb)).toHaveLength(0);
      });

      it('shows a justMe attendee to the organiser with every note filled', async () => {
        events.findOne.mockResolvedValue(publishedEvent);
        const qb = attendeesQbStub();
        qb.getManyAndCount!.mockResolvedValue([[justMeRow], 1]);
        rsvps.createQueryBuilder.mockReturnValue(qb);
        profiles.find.mockResolvedValue([quietProfile]);

        const page = await service.attendees('party', 'host-1', 'going');

        expect(rosterVisibilityCalls(qb)).toHaveLength(0);
        expect(page.items).toHaveLength(1);
        expect(page.items[0]).toEqual(
          expect.objectContaining({
            slug: 'rui',
            guestCount: 1,
            accessNeeds: 'step-free entry',
            dietaryNeeds: 'vegan',
            pronouns: 'they/them',
            customAnswer: 'bringing bread',
            detailsVisibility: 'justMe',
          }),
        );
      });

      it('keeps the going count and seats counting every attendee for a non-organiser', async () => {
        events.findOne.mockResolvedValue(publishedEvent);
        const qb = attendeesQbStub();
        // One row visible to this viewer; the roster holds four members.
        qb.getManyAndCount!.mockResolvedValue([
          [{ ...justMeRow, userId: 'open-1', visibility: 'everyone' }],
          1,
        ]);
        qb.getRawOne!.mockResolvedValue({
          goingCount: '4',
          seatsTaken: '5',
          waitlistCount: '0',
          checkedInCount: '0',
        });
        rsvps.createQueryBuilder.mockReturnValue(qb);
        profiles.find.mockResolvedValue([
          { ...quietProfile, userId: 'open-1' },
        ]);

        const page = await service.attendees('party', 'stranger-1', 'going');

        expect(page.items).toHaveLength(1);
        expect(page.goingCount).toBe(4);
        expect(page.seatsTaken).toBe(5);
        // A non-organiser never receives the notes, whatever the setting.
        expect(page.items[0]!.accessNeeds).toBeUndefined();
      });
    });

    describe('door filters', () => {
      const organiserId = 'host-1';

      it('narrows going to guests still expected, ordered by name', async () => {
        events.findOne.mockResolvedValue(publishedEvent);
        const qb = attendeesQbStub();
        rsvps.createQueryBuilder.mockReturnValue(qb);

        await service.attendees('party', organiserId, 'going', 1, {
          arrival: 'expected',
        });

        expect(qb.innerJoin).toHaveBeenCalledWith(
          expect.anything(),
          'p',
          '"p"."user_id" = "r"."user_id"',
        );
        expect(qb.andWhere).toHaveBeenCalledWith('"r"."checked_in_at" IS NULL');
        expect(qb.orderBy).toHaveBeenLastCalledWith('"p"."first_name"', 'ASC');
        expect(qb.addOrderBy).toHaveBeenCalledWith('"p"."last_name"', 'ASC');
        expect(qb.addOrderBy).toHaveBeenLastCalledWith('"r"."id"', 'ASC');
      });

      it('narrows going to arrived guests, newest arrival first', async () => {
        events.findOne.mockResolvedValue(publishedEvent);
        const qb = attendeesQbStub();
        rsvps.createQueryBuilder.mockReturnValue(qb);

        await service.attendees('party', organiserId, 'going', 1, {
          arrival: 'arrived',
        });

        expect(qb.andWhere).toHaveBeenCalledWith(
          '"r"."checked_in_at" IS NOT NULL',
        );
        expect(qb.orderBy).toHaveBeenLastCalledWith(
          '"r"."checked_in_at"',
          'DESC',
        );
        expect(qb.addOrderBy).toHaveBeenLastCalledWith('"r"."id"', 'ASC');
      });

      describe('past the attendance retention window', () => {
        const clearedEvent = {
          ...publishedEvent,
          startAt: new Date(Date.now() - 60 * 24 * 3_600_000),
        };
        const stampedRow = {
          id: 'rsvp-1',
          eventId: 'e1',
          userId: 'guest-1',
          status: 'going',
          visibility: 'everyone',
          guestCount: 1,
          checkedInAt: new Date(),
          createdAt: new Date(),
        };

        it('returns the whole list for expected, with no stamp filter and no stamp on the views', async () => {
          events.findOne.mockResolvedValue(clearedEvent);
          const qb = attendeesQbStub();
          // Expected stays name-ordered past the window, so the service joins
          // the profile and pages with offset and limit, which reads getMany.
          qb.getMany!.mockResolvedValue([stampedRow]);
          qb.getCount!.mockResolvedValue(1);
          rsvps.createQueryBuilder.mockReturnValue(qb);
          profiles.find.mockResolvedValue([
            { userId: 'guest-1', firstName: 'Rui', slug: 'rui' },
          ]);

          const page = await service.attendees(
            'party',
            organiserId,
            'going',
            1,
            { arrival: 'expected' },
          );

          expect(qb.andWhere).not.toHaveBeenCalledWith(
            '"r"."checked_in_at" IS NULL',
          );
          expect(qb.andWhere).not.toHaveBeenCalledWith(
            '"r"."checked_in_at" IS NOT NULL',
          );
          expect(page.items).toHaveLength(1);
          expect(page.items[0]!.checkedInAt).toBeNull();
          expect(page.checkedInCount).toBeNull();
        });

        it('orders expected by name and pages it with offset and limit', async () => {
          events.findOne.mockResolvedValue(clearedEvent);
          const qb = attendeesQbStub();
          rsvps.createQueryBuilder.mockReturnValue(qb);

          await service.attendees('party', organiserId, 'going', 2, {
            arrival: 'expected',
          });

          expect(qb.innerJoin).toHaveBeenCalledWith(
            expect.anything(),
            'p',
            '"p"."user_id" = "r"."user_id"',
          );
          expect(qb.orderBy).toHaveBeenLastCalledWith(
            '"p"."first_name"',
            'ASC',
          );
          expect(qb.addOrderBy).toHaveBeenCalledWith('"p"."last_name"', 'ASC');
          expect(qb.addOrderBy).toHaveBeenLastCalledWith('"r"."id"', 'ASC');
          expect(qb.offset).toHaveBeenCalledWith(20);
          expect(qb.limit).toHaveBeenCalledWith(20);
          expect(qb.getManyAndCount).not.toHaveBeenCalled();
        });

        it('keeps the RSVP order for a viewer who is not an organiser', async () => {
          events.findOne.mockResolvedValue(clearedEvent);
          const qb = attendeesQbStub();
          rsvps.createQueryBuilder.mockReturnValue(qb);

          await service.attendees('party', 'viewer-1', 'going', 1, {
            arrival: 'expected',
          });

          expect(qb.innerJoin).not.toHaveBeenCalled();
          expect(qb.orderBy).not.toHaveBeenCalledWith(
            '"p"."first_name"',
            'ASC',
          );
          expect(qb.getManyAndCount).toHaveBeenCalled();
        });

        it('returns an empty page for arrived without querying rows', async () => {
          events.findOne.mockResolvedValue(clearedEvent);
          const qb = attendeesQbStub();
          rsvps.createQueryBuilder.mockReturnValue(qb);

          const page = await service.attendees(
            'party',
            organiserId,
            'going',
            1,
            { arrival: 'arrived' },
          );

          expect(page.items).toEqual([]);
          expect(page.total).toBe(0);
          expect(qb.getMany).not.toHaveBeenCalled();
          expect(qb.getManyAndCount).not.toHaveBeenCalled();
          expect(page.checkedInCount).toBeNull();
        });
      });

      it('pages a filtered request with offset and limit', async () => {
        events.findOne.mockResolvedValue(publishedEvent);
        const qb = attendeesQbStub();
        rsvps.createQueryBuilder.mockReturnValue(qb);

        await service.attendees('party', organiserId, 'going', 2, {
          arrival: 'arrived',
        });

        expect(qb.offset).toHaveBeenCalledWith(20);
        expect(qb.limit).toHaveBeenCalledWith(20);
        expect(qb.getMany).toHaveBeenCalled();
        expect(qb.getCount).toHaveBeenCalled();
        expect(qb.getManyAndCount).not.toHaveBeenCalled();
      });

      it('keeps getManyAndCount for an unfiltered request', async () => {
        events.findOne.mockResolvedValue(publishedEvent);
        const qb = attendeesQbStub();
        rsvps.createQueryBuilder.mockReturnValue(qb);

        await service.attendees('party', organiserId, 'going', 1);

        expect(qb.getManyAndCount).toHaveBeenCalled();
        expect(qb.offset).not.toHaveBeenCalled();
      });

      it('matches a name accent-folded and escapes LIKE wildcards', async () => {
        events.findOne.mockResolvedValue(publishedEvent);
        const qb = attendeesQbStub();
        rsvps.createQueryBuilder.mockReturnValue(qb);

        await service.attendees('party', organiserId, 'going', 1, {
          q: '  50%_off  ',
        });

        const searchCall = (
          qb.andWhere!.mock.calls as Array<[unknown, unknown]>
        ).find(([sql]) => typeof sql === 'string' && sql.includes('LIKE'));
        expect(searchCall?.[0]).toContain('translate(lower(');
        expect(searchCall?.[0]).toContain(`ESCAPE '\\'`);
        expect(searchCall?.[1]).toEqual({ attendeeSearch: '%50\\%\\_off%' });
      });

      it('ignores arrival for a viewer who is not an organiser', async () => {
        events.findOne.mockResolvedValue(publishedEvent);
        const qb = attendeesQbStub();
        rsvps.createQueryBuilder.mockReturnValue(qb);

        await service.attendees('party', 'viewer-1', 'going', 1, {
          arrival: 'arrived',
        });

        expect(qb.andWhere).not.toHaveBeenCalledWith(
          '"r"."checked_in_at" IS NOT NULL',
        );
      });

      it('ignores arrival on the waitlist', async () => {
        events.findOne.mockResolvedValue(publishedEvent);
        const qb = attendeesQbStub();
        rsvps.createQueryBuilder.mockReturnValue(qb);

        await service.attendees('party', organiserId, 'waitlisted', 1, {
          arrival: 'expected',
        });

        expect(qb.andWhere).not.toHaveBeenCalledWith(
          '"r"."checked_in_at" IS NULL',
        );
      });
    });
  });

  // `EventDetail.goingAttendeesPreview`: faces follow each attendee's
  // "Who can see you're going?" answer, and the total counts everyone.
  describe('going attendees preview', () => {
    const previewEvent = {
      id: 'e1',
      slug: 'party',
      hostId: 'host-1',
      status: EventStatus.Published,
      cost: null,
      visibility: EventVisibility.Public,
      capacity: null,
      startAt: new Date(Date.now() + 3_600_000),
      endAt: null,
      showAttendeeCount: true,
      address: null,
    };
    const openRow = {
      eventId: 'e1',
      userId: 'open-1',
      status: 'going',
      visibility: 'everyone',
    };

    it('counts hidden attendees in the total and filters faces for a non-organiser', async () => {
      events.findOne.mockResolvedValue(previewEvent);
      const qb = attendeesQbStub();
      // Three going, one of whom this viewer may see.
      qb.getCount!.mockResolvedValue(3);
      qb.getMany!.mockResolvedValue([openRow]);
      rsvps.createQueryBuilder.mockReturnValue(qb);
      profiles.find.mockResolvedValue([
        {
          userId: 'open-1',
          slug: 'ana',
          firstName: 'Ana',
          lastName: 'Silva',
          photoVisible: false,
          avatarUrl: null,
        },
      ]);

      const detail = await service.getBySlug('party', 'stranger-1');

      expect(detail.goingAttendeesPreviewTotal).toBe(3);
      expect(detail.goingAttendeesPreview).toHaveLength(1);
      const visibilityCalls = rosterVisibilityCalls(qb);
      expect(visibilityCalls).toHaveLength(1);
      expect(visibilityCalls[0]![1]).toEqual(
        expect.objectContaining({ attendeeVisibilityViewerId: 'stranger-1' }),
      );
      // The total is read before the visibility filter joins the query.
      const visibilityCallOrder =
        qb.andWhere!.mock.invocationCallOrder[
          qb.andWhere!.mock.calls.findIndex(
            ([clause]) =>
              typeof clause === 'string' && clause.includes('"r"."visibility"'),
          )
        ]!;
      expect(qb.getCount!.mock.invocationCallOrder[0]).toBeLessThan(
        visibilityCallOrder,
      );
    });

    it('shows the organiser every going attendee', async () => {
      events.findOne.mockResolvedValue(previewEvent);
      const qb = attendeesQbStub();
      qb.getCount!.mockResolvedValue(1);
      qb.getMany!.mockResolvedValue([{ ...openRow, visibility: 'justMe' }]);
      rsvps.createQueryBuilder.mockReturnValue(qb);

      await service.getBySlug('party', 'host-1');

      expect(rosterVisibilityCalls(qb)).toHaveLength(0);
    });
  });

  // `Event.showAttendeeCount` on the DETAIL (`buildDetail`), under the same
  // rule as the list rows: a viewer who is not an organiser reads null
  // tallies on the wire, and so does every other figure that would hand the
  // headcount back. `isFull` stays real. The host and co-hosts keep every
  // number.
  describe('detail honours a hidden going count', () => {
    const hiddenCountEvent = {
      id: 'e1',
      slug: 'party',
      hostId: 'host-1',
      status: EventStatus.Published,
      cost: null,
      visibility: EventVisibility.Public,
      capacity: 4,
      startAt: new Date(Date.now() + 3_600_000),
      endAt: null,
      showAttendeeCount: false,
      address: null,
    };

    // Three members going, one with a plus-one (four seats against a
    // capacity of four), and two on the waitlist.
    beforeEach(() => {
      events.findOne.mockResolvedValue(hiddenCountEvent);
      rsvps.count.mockImplementation(
        ({ where }: { where: { status: RsvpStatus } }) =>
          Promise.resolve(where.status === RsvpStatus.Waitlisted ? 2 : 3),
      );
      rsvps.createQueryBuilder.mockImplementation(() => {
        const qb = attendeesQbStub();
        qb.getRawOne!.mockResolvedValue({
          goingCount: '3',
          seatsTaken: '4',
          waitlistCount: '2',
          checkedInCount: '0',
        });
        return qb;
      });
    });

    it('withholds the tallies from a viewer who is not an organiser', async () => {
      const detail = await service.getBySlug('party', 'stranger-1');

      expect(detail.isOrganizer).toBe(false);
      expect(detail.goingCount).toBeNull();
      expect(detail.seatsTaken).toBeNull();
      expect(detail.waitlistCount).toBeNull();
      expect(detail.isFull).toBe(true);
    });

    it('gives a co-host the real tallies', async () => {
      cohosts.exists.mockResolvedValue(true);
      cohosts.find.mockResolvedValue([{ eventId: 'e1', userId: 'cohost-1' }]);

      const detail = await service.getBySlug('party', 'cohost-1');

      expect(detail.isOrganizer).toBe(true);
      expect(detail.goingCount).toBe(3);
      expect(detail.seatsTaken).toBe(4);
      expect(detail.waitlistCount).toBe(2);
      expect(detail.isFull).toBe(true);
    });

    it('gives every viewer the real tallies when the count is shown', async () => {
      events.findOne.mockResolvedValue({
        ...hiddenCountEvent,
        showAttendeeCount: true,
      });

      const detail = await service.getBySlug('party', 'stranger-1');

      expect(detail.goingCount).toBe(3);
      expect(detail.seatsTaken).toBe(4);
      expect(detail.waitlistCount).toBe(2);
    });
  });

  // Host "Preview as guest" (`viewAs`): the detail is rebuilt for a
  // stand-in viewer with a pretend RSVP, so every guest gate runs as is.
  describe('guest preview (viewAs)', () => {
    const previewedEvent = {
      id: 'e1',
      slug: 'party',
      hostId: 'host-1',
      status: EventStatus.Published,
      cost: null,
      visibility: EventVisibility.Public,
      capacity: null,
      startAt: new Date(Date.now() + 3_600_000),
      endAt: null,
      showAttendeeCount: true,
      address: 'Rua das Flores 12',
      arrivalNotes: 'Ring twice',
      onlineUrl: null,
    };
    const announcementRow = {
      id: 'a1',
      eventId: 'e1',
      authorId: 'host-1',
      body: 'We moved to the back room',
      createdAt: new Date(),
      recipientCount: 3,
    };

    beforeEach(() => {
      events.findOne.mockResolvedValue(previewedEvent);
      announcements.find.mockResolvedValue([announcementRow]);
      rsvps.count.mockImplementation(
        ({ where }: { where: { status: RsvpStatus } }) =>
          Promise.resolve(where.status === RsvpStatus.Waitlisted ? 2 : 3),
      );
    });

    it('refuses somebody who does not organise the gathering', async () => {
      await expect(
        service.getBySlug('party', 'stranger-1', 'going'),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('shows a member who has not RSVPd the venue only', async () => {
      const detail = await service.getBySlug('party', 'host-1', 'member');

      expect(detail.isOrganizer).toBe(false);
      expect(detail.address).toBeNull();
      expect(detail.arrivalNotes).toBeNull();
      expect(detail.locationPrecision).toBe('venue');
      expect(detail.announcements).toEqual([]);
      expect(detail.myRsvpStatus).toBeNull();
      expect(detail.myRsvpDetails).toBeNull();
      expect(detail.venueAttachment).toBeUndefined();
      expect(rsvps.findOne).not.toHaveBeenCalled();
      expect(bookmarks.isBookmarked).not.toHaveBeenCalled();
    });

    it('shows a going guest the address and the announcements', async () => {
      const detail = await service.getBySlug('party', 'host-1', 'going');

      expect(detail.myRsvpStatus).toBe(RsvpStatus.Going);
      expect(detail.address).toBe('Rua das Flores 12');
      expect(detail.arrivalNotes).toBe('Ring twice');
      expect(detail.locationPrecision).toBe('exact');
      expect(detail.announcements).toHaveLength(1);
      expect(detail.myRsvpDetails).toBeNull();
    });

    it('shows a waitlisted guest the announcements and the next place in line', async () => {
      const detail = await service.getBySlug('party', 'host-1', 'waitlisted');

      expect(detail.myRsvpStatus).toBe(RsvpStatus.Waitlisted);
      expect(detail.address).toBeNull();
      expect(detail.announcements).toHaveLength(1);
      expect(detail.myWaitlistPosition).toBe(3);
    });

    it('withholds tallies and faces when the host hides the count', async () => {
      events.findOne.mockResolvedValue({
        ...previewedEvent,
        showAttendeeCount: false,
      });
      // Faces exist, so an empty preview proves the count gate held.
      const qb = attendeesQbStub();
      qb.getCount!.mockResolvedValue(2);
      rsvps.createQueryBuilder.mockReturnValue(qb);

      const detail = await service.getBySlug('party', 'host-1', 'going');

      expect(detail.goingCount).toBeNull();
      expect(detail.waitlistCount).toBeNull();
      expect(detail.goingAttendeesPreview).toEqual([]);
    });

    it('filters the faces for the stand-in viewer', async () => {
      const qb = attendeesQbStub();
      qb.getCount!.mockResolvedValue(2);
      rsvps.createQueryBuilder.mockReturnValue(qb);

      await service.getBySlug('party', 'host-1', 'going');

      const visibilityCalls = rosterVisibilityCalls(qb);
      expect(visibilityCalls).toHaveLength(1);
      expect(visibilityCalls[0]![1]).toEqual(
        expect.objectContaining({
          attendeeVisibilityViewerId: PREVIEW_STAND_IN_VIEWER_ID,
        }),
      );
    });

    it('names a private hosting community on a community-only gathering', async () => {
      events.findOne.mockResolvedValue({
        ...previewedEvent,
        visibility: EventVisibility.Community,
        communityId: 'community-9',
      });
      const privateRef = {
        slug: 'queer-devs',
        name: 'Queer Devs',
        accessTier: AccessTier.Private,
      };
      membership.hostingRefById.mockResolvedValue(privateRef);
      membership.isMember.mockResolvedValue(false);

      const detail = await service.getBySlug('party', 'host-1', 'going');

      expect(detail.community).toEqual(privateRef);
      expect(detail.communitySlug).toBe('queer-devs');
      expect(detail.communityId).toBe('community-9');
      expect(membership.isMember).not.toHaveBeenCalledWith(
        'community-9',
        PREVIEW_STAND_IN_VIEWER_ID,
      );
    });

    it('leaves the host view unchanged without viewAs', async () => {
      const detail = await service.getBySlug('party', 'host-1');

      expect(detail.isOrganizer).toBe(true);
      expect(detail.address).toBe('Rua das Flores 12');
    });
  });

  // The door list CSV carries what attendees typed into their RSVP details.
  // It follows the organiser's dashboard view, so every answer is filled
  // whatever the attendee picked for "Who can see you're going?".
  describe('attendeesCsv', () => {
    const hostedEvent = {
      id: 'e1',
      slug: 'party',
      hostId: 'host-1',
      status: EventStatus.Published,
    };
    const rsvpRow = (userId: string, visibility: 'justMe' | null) => ({
      eventId: 'e1',
      userId,
      status: 'going',
      waitlistPosition: null,
      guestCount: 0,
      createdAt: new Date('2026-09-01T10:00:00.000Z'),
      checkedInAt: null,
      visibility,
      accessNeeds: `${userId} step-free entry`,
      dietaryNeeds: `${userId} vegan`,
      pronouns: `${userId} they/them`,
      customAnswer: `${userId} bringing bread`,
    });
    const profileFor = (userId: string, firstName: string) => ({
      userId,
      firstName,
      lastName: 'Silva',
      pronouns: null,
      photoVisible: false,
      avatarUrl: null,
    });

    it('fills every free-text answer, for a justMe attendee too', async () => {
      events.findOne.mockResolvedValue(hostedEvent);
      rsvps.find.mockResolvedValue([
        rsvpRow('shared-1', null),
        rsvpRow('private-1', 'justMe'),
      ]);
      profiles.find.mockResolvedValue([
        profileFor('shared-1', 'Ana'),
        profileFor('private-1', 'Rui'),
      ]);

      const csv = await service.attendeesCsv('party', 'host-1');
      const [header, sharedLine, privateLine] = csv.split('\n');

      expect(header).toContain('"rsvp pronouns","custom answer"');
      expect(sharedLine).toContain('"shared-1 step-free entry"');
      expect(sharedLine).toContain('"shared-1 vegan"');
      expect(sharedLine).toContain('"shared-1 they/them"');
      expect(sharedLine).toContain('"shared-1 bringing bread"');
      expect(privateLine).toContain('"Rui Silva"');
      expect(privateLine).toContain('"private-1 step-free entry"');
      expect(privateLine).toContain('"private-1 vegan"');
      expect(privateLine).toContain('"private-1 they/them"');
      expect(privateLine).toContain('"private-1 bringing bread"');
    });
  });

  // Section 7, M1: the named attendee lists leave out members whose account
  // is suspended, deactivated or pending deletion, for every viewer,
  // organisers included, because by-name check-in answers "Member not found"
  // for them. Counts and totals keep counting everybody.
  describe('named attendee lists hold active accounts only', () => {
    const rosterEvent = {
      id: 'e1',
      slug: 'party',
      hostId: 'host-1',
      status: EventStatus.Published,
      cost: null,
      visibility: EventVisibility.Public,
      capacity: 20,
      startAt: new Date(Date.now() + 3_600_000),
      endAt: null,
      showAttendeeCount: true,
      address: null,
    };

    // The `andWhere` calls carrying the active-account predicate, as
    // `[clause, parameters]`.
    const activeAccountCalls = (
      qb: Record<string, jest.Mock>,
    ): Array<[string, Record<string, unknown>]> =>
      (qb.andWhere!.mock.calls as Array<[unknown, Record<string, unknown>]>)
        .filter(
          (call): call is [string, Record<string, unknown>] =>
            typeof call[0] === 'string' &&
            call[0].includes('"__attendee_account"'),
        )
        .map(([clause, parameters]) => [clause, parameters]);

    const expectActiveAccountClause = (
      clause: string,
      userIdColumn: string,
    ) => {
      expect(clause).toContain('FROM "users" "__attendee_account"');
      expect(clause).toContain(
        `"__attendee_account"."id" = ${userIdColumn} AND "__attendee_account"."status" = :attendeeAccountActive`,
      );
    };

    it.each([
      ['an organiser', 'host-1'],
      ['a member', 'stranger-1'],
    ])(
      'joins the active-account predicate into the paged roster for %s',
      async (_viewerLabel, viewerId) => {
        events.findOne.mockResolvedValue(rosterEvent);
        const qb = attendeesQbStub();
        rsvps.createQueryBuilder.mockReturnValue(qb);

        await service.attendees('party', viewerId, 'going');

        const calls = activeAccountCalls(qb);
        expect(calls).toHaveLength(1);
        const [clause, parameters] = calls[0]!;
        expectActiveAccountClause(clause, '"r"."user_id"');
        expect(parameters).toEqual({ attendeeAccountActive: 'active' });
        // In-query, ahead of the page read, so a page comes back full.
        const clauseOrder =
          qb.andWhere!.mock.invocationCallOrder[
            qb.andWhere!.mock.calls.findIndex(
              ([candidate]) =>
                typeof candidate === 'string' &&
                candidate.includes('"__attendee_account"'),
            )
          ]!;
        expect(clauseOrder).toBeLessThan(
          qb.getManyAndCount!.mock.invocationCallOrder[0]!,
        );
      },
    );

    it('keeps the organiser roster counts counting every attendee', async () => {
      events.findOne.mockResolvedValue(rosterEvent);
      const qb = attendeesQbStub();
      qb.getRawOne!.mockResolvedValue({
        goingCount: '3',
        seatsTaken: '3',
        waitlistCount: '0',
        checkedInCount: '1',
      });
      rsvps.createQueryBuilder.mockReturnValue(qb);

      const page = await service.attendees('party', 'host-1', 'going');

      expect(page.goingCount).toBe(3);
      expect(page.seatsTaken).toBe(3);
      expect(page.checkedInCount).toBe(1);
    });

    it.each([
      ['an organiser', 'host-1'],
      ['a member', 'stranger-1'],
    ])(
      'filters preview faces after the total is counted for %s',
      async (_viewerLabel, viewerId) => {
        events.findOne.mockResolvedValue(rosterEvent);
        const qb = attendeesQbStub();
        qb.getCount!.mockResolvedValue(3);
        qb.getMany!.mockResolvedValue([
          {
            eventId: 'e1',
            userId: 'open-1',
            status: 'going',
            visibility: 'everyone',
          },
        ]);
        rsvps.createQueryBuilder.mockReturnValue(qb);
        profiles.find.mockResolvedValue([
          {
            userId: 'open-1',
            slug: 'ana',
            firstName: 'Ana',
            lastName: 'Silva',
            photoVisible: false,
            avatarUrl: null,
          },
        ]);

        const detail = await service.getBySlug('party', viewerId);

        expect(detail.goingAttendeesPreviewTotal).toBe(3);
        expect(detail.goingAttendeesPreview).toHaveLength(1);
        const calls = activeAccountCalls(qb);
        expect(calls).toHaveLength(1);
        expectActiveAccountClause(calls[0]![0], '"r"."user_id"');
        const clauseOrder =
          qb.andWhere!.mock.invocationCallOrder[
            qb.andWhere!.mock.calls.findIndex(
              ([candidate]) =>
                typeof candidate === 'string' &&
                candidate.includes('"__attendee_account"'),
            )
          ]!;
        expect(qb.getCount!.mock.invocationCallOrder[0]).toBeLessThan(
          clauseOrder,
        );
        expect(clauseOrder).toBeLessThan(
          qb.getMany!.mock.invocationCallOrder[0]!,
        );
      },
    );

    it('reads the CSV door list through the active-account predicate', async () => {
      events.findOne.mockResolvedValue(rosterEvent);

      await service.attendeesCsv('party', 'host-1');

      const [{ where }] = rsvps.find.mock.calls[0] as [
        {
          where: {
            userId: {
              type: string;
              getSql?: (column: string) => string;
              objectLiteralParameters?: Record<string, unknown>;
            };
          };
        },
      ];
      expect(where.userId.type).toBe('raw');
      expectActiveAccountClause(
        where.userId.getSql!('EventRsvp.userId'),
        'EventRsvp.userId',
      );
      expect(where.userId.objectLiteralParameters).toEqual({
        attendeeAccountActive: 'active',
      });
    });
  });

  it('isOrganizer is true for the host', async () => {
    events.findOne.mockResolvedValue({ id: 'e1', hostId: 'u1' });
    await expect(service.isOrganizer('e1', 'u1')).resolves.toBe(true);
  });

  it('isOrganizer falls back to the co-host check', async () => {
    events.findOne.mockResolvedValue({ id: 'e1', hostId: 'host' });
    cohosts.exists.mockResolvedValue(true);
    await expect(service.isOrganizer('e1', 'u2')).resolves.toBe(true);
  });

  it('update rejects a non-organizer', async () => {
    events.findOne.mockResolvedValue({ id: 'e1', slug: 'x', hostId: 'host' });
    cohosts.exists.mockResolvedValue(false);
    await expect(
      service.update('x', 'intruder', { title: 'new' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('getBySlug 404s an unknown slug', async () => {
    events.findOne.mockResolvedValue(null);
    await expect(service.getBySlug('nope', 'u1')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('getBySlug hides a draft from non-organizers (404)', async () => {
    events.findOne.mockResolvedValue({
      id: 'e1',
      slug: 'd',
      hostId: 'host',
      status: EventStatus.Draft,
      cost: null,
      visibility: EventVisibility.Public,
      startAt: new Date(Date.now() + 3_600_000),
      endAt: null,
    });
    cohosts.exists.mockResolvedValue(false);
    await expect(service.getBySlug('d', 'viewer')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('getBySlug shows a draft to its organizer', async () => {
    events.findOne.mockResolvedValue({
      id: 'e1',
      slug: 'd',
      hostId: 'host',
      status: EventStatus.Draft,
      cost: null,
      visibility: EventVisibility.Public,
      startAt: new Date(Date.now() + 3_600_000),
      endAt: null,
      address: null,
    });
    const detail = await service.getBySlug('d', 'host');
    expect(detail.isOrganizer).toBe(true);
  });

  // The invite_only ALLOW/DENY decision itself now lives in
  // `EventAudienceGateService` (fix round 1's shared gate — also used by
  // `RsvpService`'s RSVP path). `EventsService`'s own responsibility is
  // narrower: run the moderation/draft checks, then propagate whatever the
  // gate decides — which is what these two tests exercise, driving the
  // mocked gate directly instead of the (no-longer-consulted-here)
  // `invites`/`rsvps` repos.
  it('getBySlug hides an invite_only event from a stranger (404)', async () => {
    events.findOne.mockResolvedValue({
      id: 'e1',
      slug: 'io',
      hostId: 'host',
      status: EventStatus.Published,
      cost: null,
      visibility: EventVisibility.InviteOnly,
      startAt: new Date(Date.now() + 3_600_000),
      endAt: null,
    });
    cohosts.exists.mockResolvedValue(false);
    audienceGate.assertViewable.mockRejectedValue(
      new NotFoundException('Event not found'),
    );
    await expect(service.getBySlug('io', 'stranger')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(audienceGate.assertViewable).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'e1' }),
      'stranger',
      false,
    );
  });

  it('getBySlug shows an invite_only event to an invitee', async () => {
    events.findOne.mockResolvedValue({
      id: 'e1',
      slug: 'io',
      hostId: 'host',
      status: EventStatus.Published,
      cost: null,
      visibility: EventVisibility.InviteOnly,
      startAt: new Date(Date.now() + 3_600_000),
      endAt: null,
      address: null,
    });
    cohosts.exists.mockResolvedValue(false);
    audienceGate.assertViewable.mockResolvedValue(undefined);
    const detail = await service.getBySlug('io', 'invited-user');
    expect(detail.slug).toBe('io');
    expect(audienceGate.assertViewable).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'e1' }),
      'invited-user',
      false,
    );
  });

  // SEC-111: a block either way between the viewer and the host answers
  // exactly like a slug with no event behind it.
  describe('getBySlug host block', () => {
    const publishedEvent = () => ({
      id: 'e1',
      slug: 'blocked-party',
      hostId: 'host',
      status: EventStatus.Published,
      cost: null,
      visibility: EventVisibility.Public,
      startAt: new Date(Date.now() + 3_600_000),
      endAt: null,
      address: null,
    });

    async function captureRejection(
      attempt: Promise<unknown>,
    ): Promise<NotFoundException> {
      try {
        await attempt;
      } catch (error) {
        return error as NotFoundException;
      }
      throw new Error('expected a rejection');
    }

    it('answers a blocked viewer exactly like an unknown slug', async () => {
      events.findOne.mockResolvedValue(null);
      const unknownSlugError = await captureRejection(
        service.getBySlug('nope', 'viewer'),
      );

      events.findOne.mockResolvedValue(publishedEvent());
      cohosts.exists.mockResolvedValue(false);
      blockFilter.isBlockedEitherWay.mockResolvedValue(true);
      const blockedError = await captureRejection(
        service.getBySlug('blocked-party', 'viewer'),
      );

      expect(blockedError).toBeInstanceOf(NotFoundException);
      expect(blockedError.constructor).toBe(unknownSlugError.constructor);
      expect(blockedError.getStatus()).toBe(unknownSlugError.getStatus());
      expect(blockedError.getResponse()).toEqual(
        unknownSlugError.getResponse(),
      );
      expect(blockFilter.isBlockedEitherWay).toHaveBeenCalledWith(
        'viewer',
        'host',
      );
    });

    it('still shows the event to its host', async () => {
      events.findOne.mockResolvedValue(publishedEvent());
      blockFilter.isBlockedEitherWay.mockResolvedValue(true);
      const detail = await service.getBySlug('blocked-party', 'host');
      expect(detail.slug).toBe('blocked-party');
    });

    it('still shows the event to a co-host', async () => {
      events.findOne.mockResolvedValue(publishedEvent());
      cohosts.exists.mockResolvedValue(true);
      blockFilter.isBlockedEitherWay.mockResolvedValue(true);
      const detail = await service.getBySlug('blocked-party', 'cohost-1');
      expect(detail.slug).toBe('blocked-party');
    });

    it('skips the block lookup for an erased host', async () => {
      events.findOne.mockResolvedValue({ ...publishedEvent(), hostId: null });
      cohosts.exists.mockResolvedValue(false);
      // Only the gate is under test here; the detail an erased host's event
      // builds is covered elsewhere.
      await service.getBySlug('blocked-party', 'viewer').catch(() => undefined);
      expect(blockFilter.isBlockedEitherWay).not.toHaveBeenCalled();
    });
  });

  it('update rejects reopening a cancelled event (409)', async () => {
    events.findOne.mockResolvedValue({
      id: 'e1',
      slug: 'x',
      hostId: 'u1',
      status: EventStatus.Cancelled,
      cost: null,
      startAt: new Date(Date.now() + 3_600_000),
      endAt: null,
      capacity: null,
    });
    await expect(
      service.update('x', 'u1', { status: EventStatus.Published }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('update reconciles the waitlist when capacity grows', async () => {
    events.findOne.mockResolvedValue({
      id: 'e1',
      slug: 'x',
      hostId: 'u1',
      status: EventStatus.Published,
      cost: null,
      visibility: EventVisibility.Public,
      startAt: new Date(Date.now() + 3_600_000),
      endAt: null,
      capacity: 2,
      address: null,
    });
    await service.update('x', 'u1', { capacity: 5 });
    expect(rsvpService.reconcileWaitlist).toHaveBeenCalledWith('x');
  });

  it('update does not reconcile when capacity shrinks', async () => {
    events.findOne.mockResolvedValue({
      id: 'e1',
      slug: 'x',
      hostId: 'u1',
      status: EventStatus.Published,
      cost: null,
      visibility: EventVisibility.Public,
      startAt: new Date(Date.now() + 3_600_000),
      endAt: null,
      capacity: 5,
      address: null,
    });
    await service.update('x', 'u1', { capacity: 2 });
    expect(rsvpService.reconcileWaitlist).not.toHaveBeenCalled();
  });

  // An event with an outside RSVP link has no seats here, so the link and the
  // capacity are stored together: a link forces `capacity` to null.
  describe('external RSVP link', () => {
    const outsideLink = 'https://shotgun.live/e/abc';
    const baseCreate = {
      title: 'Thursday supper',
      description: 'A long table and one pot.',
      startAt: '2099-01-01T18:00:00.000Z',
      timezone: 'Europe/Lisbon',
    };
    const storedEvent = (overrides: Record<string, unknown>) => ({
      id: 'e1',
      slug: 'x',
      hostId: 'u1',
      status: EventStatus.Published,
      cost: null,
      visibility: EventVisibility.Public,
      startAt: new Date(Date.now() + 3_600_000),
      endAt: null,
      address: null,
      capacity: null,
      externalRsvpUrl: null,
      ...overrides,
    });

    it('create stores externalRsvpUrl and drops capacity', async () => {
      await service.create('host-1', {
        ...baseCreate,
        capacity: 40,
        externalRsvpUrl: outsideLink,
      });
      const created = events.create.mock.calls[0]![0];
      expect(created.capacity).toBeNull();
      expect(created.externalRsvpUrl).toBe(outsideLink);
    });

    it('create stores a blank externalRsvpUrl as null', async () => {
      await service.create('host-1', {
        ...baseCreate,
        capacity: 40,
        externalRsvpUrl: '',
      });
      const created = events.create.mock.calls[0]![0];
      expect(created.externalRsvpUrl).toBeNull();
      expect(created.capacity).toBe(40);
    });

    it('update adding externalRsvpUrl clears capacity and promotes the waitlist', async () => {
      events.findOne.mockResolvedValue(storedEvent({ capacity: 40 }));
      await service.update('x', 'u1', { externalRsvpUrl: outsideLink });
      const saved = events.save.mock.calls.at(-1)![0];
      expect(saved.capacity).toBeNull();
      expect(saved.externalRsvpUrl).toBe(outsideLink);
      expect(rsvpService.reconcileWaitlist).toHaveBeenCalledWith('x');
    });

    it('update with externalRsvpUrl null keeps capacity null', async () => {
      events.findOne.mockResolvedValue(
        storedEvent({ externalRsvpUrl: outsideLink, capacity: null }),
      );
      await service.update('x', 'u1', { externalRsvpUrl: null });
      const saved = events.save.mock.calls.at(-1)![0];
      expect(saved.externalRsvpUrl).toBeNull();
      expect(saved.capacity).toBeNull();
    });

    it('detail carries externalRsvpUrl for every reader', async () => {
      events.findOne.mockResolvedValue(
        storedEvent({ externalRsvpUrl: outsideLink }),
      );
      cohosts.exists.mockResolvedValue(false);
      const detail = await service.getBySlug('x', 'stranger-1');
      expect(detail.isOrganizer).toBe(false);
      expect(detail.externalRsvpUrl).toBe(outsideLink);
    });
  });

  // The host's success panel reads "N notified" off `notifiedCount`, so the
  // number has to be the people this edit actually reached: distinct across
  // every occurrence it touched, and only those `createForRecipients` reports
  // as holding a row.
  describe('update notifiedCount', () => {
    // Live RSVPs keyed by occurrence id, as `notifyEventUpdated` asks for them.
    const answerRsvpsByEventId = (
      rsvpUserIdsByEventId: Record<string, string[]>,
    ) => {
      rsvps.find.mockImplementation(
        (findOptions: { where: { eventId: string } }) =>
          Promise.resolve(
            (rsvpUserIdsByEventId[findOptions.where.eventId] ?? []).map(
              (userId) => ({ eventId: findOptions.where.eventId, userId }),
            ),
          ),
      );
    };

    beforeEach(() => {
      // Echo the requested recipients back: everyone gains a row.
      notifications.createForRecipients.mockImplementation(
        (recipientIds: string[]) => Promise.resolve(recipientIds),
      );
    });

    it('counts a member who is both RSVPd and invited once on a location change', async () => {
      events.findOne.mockResolvedValue(editableEvent());
      answerRsvpsByEventId({ e1: ['member-a', 'member-b'] });
      invites.find.mockResolvedValue([
        { eventId: 'e1', inviteeId: 'member-a' },
      ]);

      const detail = await service.update('x', 'u1', {
        venue: 'The back room',
      });

      expect(notifications.createForRecipients).toHaveBeenCalledWith(
        ['member-a', 'member-b'],
        NotificationType.EventUpdated,
        expect.objectContaining({ eventId: 'e1', changes: ['location'] }),
      );
      expect(detail.notifiedCount).toBe(2);
    });

    it('is 0 for a title-only edit', async () => {
      events.findOne.mockResolvedValue(editableEvent());
      answerRsvpsByEventId({ e1: ['member-a', 'member-b'] });

      const detail = await service.update('x', 'u1', { title: 'New title' });

      expect(notifications.createForRecipients).not.toHaveBeenCalled();
      expect(detail.notifiedCount).toBe(0);
    });

    it('counts a member RSVPd to two occurrences of a future series edit once', async () => {
      events.findOne.mockResolvedValue({
        ...editableEvent(),
        seriesId: 'series-1',
        seriesIndex: 0,
      });
      events.find.mockResolvedValue([
        {
          ...editableEvent(),
          id: 'e2',
          slug: 'x-2',
          seriesId: 'series-1',
          seriesIndex: 1,
        },
        {
          ...editableEvent(),
          id: 'e3',
          slug: 'x-3',
          seriesId: 'series-1',
          seriesIndex: 2,
        },
      ]);
      answerRsvpsByEventId({
        e1: ['member-a'],
        e2: ['member-a', 'member-b'],
      });

      const detail = await service.update(
        'x',
        'u1',
        { venue: 'The back room' },
        'future',
      );

      // e1 and e2 each fan out; e3 has nobody to tell.
      expect(notifications.createForRecipients).toHaveBeenCalledTimes(2);
      expect(detail.notifiedCount).toBe(2);
    });

    it('counts only the recipients createForRecipients reports as notified', async () => {
      events.findOne.mockResolvedValue(editableEvent());
      answerRsvpsByEventId({ e1: ['member-a', 'member-b'] });
      // `member-b` switched gathering updates off.
      notifications.createForRecipients.mockResolvedValue(['member-a']);

      const detail = await service.update('x', 'u1', {
        venue: 'The back room',
      });

      expect(detail.notifiedCount).toBe(1);
    });

    // F46n: the update bell follows the space rule the reminders apply.
    it('leaves out an RSVP holder who left the space that leads the event', async () => {
      events.findOne.mockResolvedValue({
        ...editableEvent(),
        communityId: 'space-1',
      });
      answerRsvpsByEventId({ e1: ['member-a', 'member-left'] });
      invites.find.mockResolvedValue([
        { eventId: 'e1', inviteeId: 'invitee-left' },
      ]);
      audienceGate.candidatesInsideHostingSpaces.mockResolvedValue(
        new Map([['e1', new Set(['member-a'])]]),
      );

      const detail = await service.update('x', 'u1', {
        venue: 'The back room',
      });

      expect(audienceGate.candidatesInsideHostingSpaces).toHaveBeenCalledWith(
        [expect.objectContaining({ id: 'e1', communityId: 'space-1' })],
        new Map([['e1', ['member-a', 'member-left', 'invitee-left']]]),
      );
      expect(notifications.createForRecipients).toHaveBeenCalledWith(
        ['member-a'],
        NotificationType.EventUpdated,
        expect.objectContaining({ eventId: 'e1' }),
      );
      expect(detail.notifiedCount).toBe(1);
    });

    it('reads no space rule for an event no community leads', async () => {
      events.findOne.mockResolvedValue(editableEvent());
      answerRsvpsByEventId({ e1: ['member-a'] });

      await service.update('x', 'u1', { venue: 'The back room' });

      expect(audienceGate.candidatesInsideHostingSpaces).not.toHaveBeenCalled();
    });
  });

  // M1 (storage-key impersonation): the event cover is a shared-upload surface
  // (cohosts edit the same event), so the interceptor exempts it and the service
  // draws the line — a foreign cover key is allowed only when it is already the
  // stored value (a cohost's no-op re-save); pointing the field at a NEW foreign
  // upload is refused.
  describe('foreign cover ownership (M1)', () => {
    const OTHER_ID = '22222222-2222-2222-2222-222222222222';
    const FILE_SEGMENT = '33333333-3333-3333-3333-333333333333';
    const FOREIGN_COVER = `story-covers/${OTHER_ID}/${FILE_SEGMENT}.jpg`;
    const baseEvent = (coverImageUrl: string | null) => ({
      id: 'e1',
      slug: 'x',
      hostId: 'host',
      status: EventStatus.Published,
      cost: null,
      visibility: EventVisibility.Public,
      startAt: new Date(Date.now() + 3_600_000),
      endAt: null,
      capacity: null,
      communityId: null,
      coverImageUrl,
      address: null,
    });

    it('lets a cohost re-save the unchanged foreign cover already stored', async () => {
      events.findOne.mockResolvedValue(baseEvent(FOREIGN_COVER));
      cohosts.exists.mockResolvedValue(true);
      await expect(
        service.update('x', 'cohost-1', { coverImageUrl: FOREIGN_COVER }),
      ).resolves.toBeDefined();
    });

    it('rejects a cohost introducing a new foreign cover key', async () => {
      events.findOne.mockResolvedValue(baseEvent(null));
      cohosts.exists.mockResolvedValue(true);
      await expect(
        service.update('x', 'cohost-1', { coverImageUrl: FOREIGN_COVER }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  // Fix round 2 (Task C): `update()` can now resolve/detach a community via
  // `communitySlug`, mirroring `create()`'s handling exactly — same
  // authorization check (`assertOwnerOrModBySlug`), applied to the acting
  // organizer (`userId`) rather than always `hostId`.
  describe('update communitySlug handling', () => {
    it('resolves a non-empty communitySlug via the SAME authorization create() uses', async () => {
      events.findOne.mockResolvedValue(editableEvent());
      membership.assertOwnerOrModBySlug.mockResolvedValue('community-9');
      const detail = await service.update('x', 'u1', {
        communitySlug: 'queer-devs',
      });
      expect(membership.assertOwnerOrModBySlug).toHaveBeenCalledWith(
        'queer-devs',
        'u1',
      );
      expect(detail.communityId).toBe('community-9');
    });

    it('detaches the community when communitySlug is explicitly null', async () => {
      events.findOne.mockResolvedValue({
        ...editableEvent(),
        communityId: 'community-9',
      });
      const detail = await service.update('x', 'u1', { communitySlug: null });
      expect(membership.assertOwnerOrModBySlug).not.toHaveBeenCalled();
      expect(detail.communityId).toBeNull();
    });

    it('detaches the community when communitySlug is an empty string', async () => {
      events.findOne.mockResolvedValue({
        ...editableEvent(),
        communityId: 'community-9',
      });
      const detail = await service.update('x', 'u1', { communitySlug: '' });
      expect(detail.communityId).toBeNull();
    });

    it('leaves communityId unchanged when communitySlug is absent from the patch', async () => {
      events.findOne.mockResolvedValue({
        ...editableEvent(),
        communityId: 'community-9',
      });
      const detail = await service.update('x', 'u1', { capacity: 3 });
      expect(membership.assertOwnerOrModBySlug).not.toHaveBeenCalled();
      expect(detail.communityId).toBe('community-9');
    });

    it('400s when detaching the community while visibility stays community', async () => {
      events.findOne.mockResolvedValue({
        ...editableEvent(),
        visibility: EventVisibility.Community,
        communityId: 'community-9',
      });
      await expect(
        service.update('x', 'u1', { communitySlug: null }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('400s when switching visibility to community with no resolved community', async () => {
      events.findOne.mockResolvedValue(editableEvent()); // communityId: null
      await expect(
        service.update('x', 'u1', { visibility: EventVisibility.Community }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('keeps the community it is already hosted with without re-checking standing', async () => {
      events.findOne.mockResolvedValue({
        ...editableEvent(),
        communityId: 'community-9',
      });
      membership.slugById.mockResolvedValue('queer-devs');
      const detail = await service.update('x', 'u1', {
        communitySlug: 'queer-devs',
      });
      expect(membership.assertOwnerOrModBySlug).not.toHaveBeenCalled();
      expect(detail.communityId).toBe('community-9');
    });

    it('refuses a move to another community the organizer cannot speak for', async () => {
      events.findOne.mockResolvedValue({
        ...editableEvent(),
        communityId: 'community-9',
      });
      membership.slugById.mockResolvedValue('queer-devs');
      membership.assertOwnerOrModBySlug.mockRejectedValue(
        new ForbiddenException(),
      );
      await expect(
        service.update('x', 'u1', { communitySlug: 'lisbon-hikers' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(membership.assertOwnerOrModBySlug).toHaveBeenCalledWith(
        'lisbon-hikers',
        'u1',
      );
    });
  });

  describe('description mentions', () => {
    const notifiedText = () => mentions.notify.mock.calls[0]?.[0];

    it('notifies every mention when a draft is published', async () => {
      events.findOne.mockResolvedValue({
        ...editableEvent(),
        status: EventStatus.Draft,
        description: 'Bring snacks @ana and say hi to b/corner-cafe',
      });
      await service.update('x', 'u1', { status: EventStatus.Published });

      expect(mentions.notify).toHaveBeenCalledTimes(1);
      expect(notifiedText()).toBe('@ana b/corner-cafe');
      expect(mentions.notify.mock.calls[0]?.[1]).toBe('u1');
      expect(mentions.notify.mock.calls[0]?.[2]).toEqual({
        actorId: 'u1',
        source: 'event',
        eventSlug: 'x',
        eventId: 'e1',
        excerpt: 'Bring snacks @ana and say hi to b/corner-cafe',
      });
    });

    it('notifies only the newly added mentions when a published description is edited', async () => {
      events.findOne.mockResolvedValue({
        ...editableEvent(),
        description: 'Hosted with @ana',
      });
      await service.update('x', 'u1', {
        description: 'Hosted with @ana and @bea, food by b/corner-cafe',
      });

      expect(mentions.notify).toHaveBeenCalledTimes(1);
      expect(notifiedText()).toBe('@bea b/corner-cafe');
    });

    it('notifies nobody when a published description keeps the same mentions', async () => {
      events.findOne.mockResolvedValue({
        ...editableEvent(),
        description: 'Hosted with @ana',
      });
      await service.update('x', 'u1', {
        description: 'Hosted with @ana, doors at eight',
      });

      expect(mentions.notify).not.toHaveBeenCalled();
    });

    it('notifies nobody when a draft is saved', async () => {
      events.findOne.mockResolvedValue({
        ...editableEvent(),
        status: EventStatus.Draft,
        description: 'Hosted with @ana',
      });
      await service.update('x', 'u1', {
        description: 'Hosted with @ana and @bea',
      });

      expect(mentions.notify).not.toHaveBeenCalled();
    });

    it('notifies nobody on a republish when every mention was already notified', async () => {
      alreadyNotifiedMentionRows = [
        { entityKind: 'member', entityRef: 'ana' },
        { entityKind: 'business', entityRef: 'corner-cafe' },
      ];
      events.findOne.mockResolvedValue({
        ...editableEvent(),
        status: EventStatus.Draft,
        description: 'Bring snacks @ana and say hi to b/corner-cafe',
      });
      await service.update('x', 'u1', { status: EventStatus.Published });

      expect(mentions.notify).not.toHaveBeenCalled();
    });

    it('notifies only the new mention on a republish after one was added', async () => {
      alreadyNotifiedMentionRows = [{ entityKind: 'member', entityRef: 'ana' }];
      events.findOne.mockResolvedValue({
        ...editableEvent(),
        status: EventStatus.Draft,
        description: 'Hosted with @ana and @bea',
      });
      await service.update('x', 'u1', { status: EventStatus.Published });

      expect(mentions.notify).toHaveBeenCalledTimes(1);
      expect(notifiedText()).toBe('@bea');
    });

    it('excludes members already notified through another tag', async () => {
      alreadyNotifiedMentionRows = [
        { entityKind: 'member', entityRef: 'ana', userId: 'ana-id' },
      ];
      events.findOne.mockResolvedValue({
        ...editableEvent(),
        status: EventStatus.Draft,
        description: '@ana c/pride',
      });
      await service.update('x', 'u1', { status: EventStatus.Published });

      expect(notifiedText()).toBe('c/pride');
      expect(mentions.notify.mock.calls[0]?.[3]).toEqual(['ana-id']);
    });

    it('counts every occurrence of a series as one gathering', async () => {
      alreadyNotifiedMentionRows = [
        { entityKind: 'member', entityRef: 'ana', userId: 'ana-id' },
      ];
      events.findOne.mockResolvedValue({
        ...editableEvent(),
        id: 'occurrence-3',
        seriesId: 'series-1',
        status: EventStatus.Draft,
        description: 'Hosted with @ana',
      });
      await service.update('x', 'u1', { status: EventStatus.Published });

      expect(
        notificationLookupConditions.some((condition) =>
          condition.includes('"sibling"."series_id" = :seriesId'),
        ),
      ).toBe(true);
      expect(mentions.notify).not.toHaveBeenCalled();
    });

    it('does not notify a mention that was removed and added back', async () => {
      alreadyNotifiedMentionRows = [{ entityKind: 'member', entityRef: 'ana' }];
      events.findOne.mockResolvedValue({
        ...editableEvent(),
        description: 'Doors at eight',
      });
      await service.update('x', 'u1', { description: 'Hosted with @ana' });

      expect(mentions.notify).not.toHaveBeenCalled();
    });

    it('still saves the gathering when the mention fan-out fails', async () => {
      events.findOne.mockResolvedValue({
        ...editableEvent(),
        status: EventStatus.Draft,
        description: 'Hosted with @ana',
      });
      mentions.notify.mockRejectedValueOnce(new Error('notify down'));

      const detail = await service.update('x', 'u1', {
        status: EventStatus.Published,
      });

      expect(detail.status).toBe(EventStatus.Published);
    });
  });

  // "Run by": the business a gathering's host runs, named on the gathering.
  describe('run-by listing', () => {
    const RUN_BY_REF = {
      ref: 'QPL-2026-0042',
      slug: 'lisboa-a-pe',
      name: 'Lisboa a Pé',
    };
    const walkCreate = {
      title: 'Queer history walk',
      description: 'Two hours through Alfama and Mouraria.',
      startAt: '2099-01-01T10:00:00.000Z',
      timezone: 'Europe/Lisbon',
    };

    beforeEach(() => {
      runByListings.assertCanRunGatherings.mockResolvedValue({
        id: 'listing-walk',
        ...RUN_BY_REF,
      });
    });

    it('checks the host on create and stores the listing on the gathering', async () => {
      await service.create('host-1', {
        ...walkCreate,
        runByListingId: 'listing-walk',
      });

      expect(runByListings.assertCanRunGatherings).toHaveBeenCalledWith(
        'listing-walk',
        ['host-1'],
      );
      expect(events.create.mock.calls[0]![0].runByListingId).toBe(
        'listing-walk',
      );
    });

    it('copies the listing onto every occurrence of a series, checked once', async () => {
      await service.create('host-1', {
        ...walkCreate,
        runByListingId: 'listing-walk',
        recurrence: { cadence: 'weekly', endType: 'count', endCount: 3 },
      });

      expect(runByListings.assertCanRunGatherings).toHaveBeenCalledTimes(1);
      expect(
        events.create.mock.calls.map(
          ([occurrence]) => occurrence.runByListingId,
        ),
      ).toEqual(['listing-walk', 'listing-walk', 'listing-walk']);
    });

    it('saves nothing when the host does not run the business', async () => {
      runByListings.assertCanRunGatherings.mockRejectedValue(
        new ForbiddenException({ code: 'RUN_BY_NOT_MANAGER' }),
      );

      await expect(
        service.create('host-1', {
          ...walkCreate,
          runByListingId: 'listing-walk',
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(events.save).not.toHaveBeenCalled();
      expect(eventSeries.save).not.toHaveBeenCalled();
    });

    it('stores no listing and asks nothing when the create names none', async () => {
      await service.create('host-1', walkCreate);

      expect(runByListings.assertCanRunGatherings).not.toHaveBeenCalled();
      expect(events.create.mock.calls[0]![0].runByListingId).toBeNull();
    });

    it('carries the resolved line on the created gathering', async () => {
      runByListings.resolveForDisplay.mockResolvedValue(
        new Map([['listing-walk', RUN_BY_REF]]),
      );

      const detail = await service.create('host-1', {
        ...walkCreate,
        runByListingId: 'listing-walk',
      });

      expect(detail.runByListing).toEqual(RUN_BY_REF);
    });

    it('checks both the host and the co-host making the edit', async () => {
      events.findOne.mockResolvedValue(editableEvent());
      cohosts.exists.mockResolvedValue(true);

      await service.update('x', 'cohost-1', { runByListingId: 'listing-walk' });

      expect(runByListings.assertCanRunGatherings).toHaveBeenCalledWith(
        'listing-walk',
        ['u1', 'cohost-1'],
      );
      expect(events.save.mock.calls.at(-1)![0].runByListingId).toBe(
        'listing-walk',
      );
    });

    it('saves nothing when the edit names a business the host does not run', async () => {
      events.findOne.mockResolvedValue(editableEvent());
      runByListings.assertCanRunGatherings.mockRejectedValue(
        new ForbiddenException({ code: 'RUN_BY_NOT_MANAGER' }),
      );

      await expect(
        service.update('x', 'u1', { runByListingId: 'listing-walk' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(events.save).not.toHaveBeenCalled();
    });

    it('keeps the stored listing without a check when the same id is re-sent', async () => {
      events.findOne.mockResolvedValue({
        ...editableEvent(),
        runByListingId: 'listing-walk',
      });

      await service.update('x', 'u1', {
        runByListingId: 'listing-walk',
        capacity: 12,
      });

      expect(runByListings.assertCanRunGatherings).not.toHaveBeenCalled();
      expect(events.save.mock.calls.at(-1)![0].runByListingId).toBe(
        'listing-walk',
      );
    });

    it('clears the listing on null without a check', async () => {
      events.findOne.mockResolvedValue({
        ...editableEvent(),
        runByListingId: 'listing-walk',
      });

      await service.update('x', 'u1', { runByListingId: null });

      expect(runByListings.assertCanRunGatherings).not.toHaveBeenCalled();
      expect(events.save.mock.calls.at(-1)![0].runByListingId).toBeNull();
    });

    it('leaves the listing alone when the edit says nothing about it', async () => {
      events.findOne.mockResolvedValue({
        ...editableEvent(),
        runByListingId: 'listing-walk',
      });

      await service.update('x', 'u1', { capacity: 12 });

      expect(events.save.mock.calls.at(-1)![0].runByListingId).toBe(
        'listing-walk',
      );
    });

    it('carries the line on the detail, and null once the listing stops resolving', async () => {
      events.findOne.mockResolvedValue({
        ...editableEvent(),
        runByListingId: 'listing-walk',
      });
      runByListings.resolveForDisplay.mockResolvedValue(
        new Map([['listing-walk', RUN_BY_REF]]),
      );

      expect((await service.getBySlug('x', 'u1')).runByListing).toEqual(
        RUN_BY_REF,
      );
      expect(runByListings.resolveForDisplay).toHaveBeenCalledWith(
        ['listing-walk'],
        { shouldIncludePublicAddress: true },
      );

      runByListings.resolveForDisplay.mockResolvedValue(new Map());
      expect((await service.getBySlug('x', 'u1')).runByListing).toBeNull();
    });

    it('shows the line on the guest preview', async () => {
      events.findOne.mockResolvedValue({
        ...editableEvent(),
        runByListingId: 'listing-walk',
      });
      runByListings.resolveForDisplay.mockResolvedValue(
        new Map([['listing-walk', RUN_BY_REF]]),
      );

      const preview = await service.getBySlug('x', 'u1', 'going');

      expect(preview.runByListing).toEqual(RUN_BY_REF);
    });

    it('maps the line on every list row from one batched lookup', async () => {
      const listedRow = (id: string, runByListingId: string | null): Event =>
        ({
          id,
          slug: id,
          title: 'Queer history walk',
          hostId: 'host-1',
          startAt: new Date(Date.now() + 3_600_000),
          endAt: null,
          timezone: 'Europe/Lisbon',
          venue: null,
          isOnline: false,
          coverImageUrl: null,
          visibility: EventVisibility.Public,
          status: EventStatus.Published,
          capacity: null,
          communityId: null,
          listingId: null,
          runByListingId,
          neighbourhood: null,
          eventType: null,
          gatheringFamily: null,
          formatDetails: null,
          cost: null,
          themes: [],
          costKind: null,
          seriesId: null,
          seriesIndex: null,
          showAttendeeCount: true,
        }) as unknown as Event;
      events.find.mockResolvedValue([
        listedRow('walk-1', 'listing-walk'),
        listedRow('walk-2', 'listing-walk'),
        listedRow('supper-1', null),
      ]);
      rsvps.createQueryBuilder.mockImplementation(() => {
        const goingTally: Record<string, jest.Mock> = {};
        for (const method of [
          'select',
          'addSelect',
          'where',
          'andWhere',
          'groupBy',
        ]) {
          goingTally[method] = jest.fn().mockReturnValue(goingTally);
        }
        goingTally.getRawMany = jest.fn().mockResolvedValue([]);
        return goingTally;
      });
      runByListings.resolveForDisplay.mockResolvedValue(
        new Map([['listing-walk', RUN_BY_REF]]),
      );

      const rows = await service.list('host-1', 'hosting', 1);

      expect(runByListings.resolveForDisplay).toHaveBeenCalledTimes(1);
      expect(runByListings.resolveForDisplay).toHaveBeenCalledWith([
        'listing-walk',
        'listing-walk',
      ]);
      expect(rows.map((row) => row.runByListing)).toEqual([
        RUN_BY_REF,
        RUN_BY_REF,
        null,
      ]);
    });
  });

  // A gathering's venue must be a place people visit. The lookup owns the
  // predicate (`findAttachable` drops online-only, out-and-about and 18+ listings in-query,
  // so each arrives here as null); this block pins what the service does
  // with that answer, and that re-sending the CURRENT venue never re-asks.
  describe('update venue listing handling', () => {
    // A place that also sells online: `online = false`, `hasOnlineShop = true`.
    const placeWithOnlineShop = {
      id: 'listing-shop',
      slug: 'corner-books',
      name: 'Corner Books',
      ownerId: null,
    };

    it('400s when the new venue is an 18+ listing the lookup refuses', async () => {
      events.findOne.mockResolvedValue(editableEvent());
      listingLookup.findAttachable.mockResolvedValue(null);
      await expect(
        service.update('x', 'u1', { listingId: 'listing-adult' }),
      ).rejects.toThrow(new BadRequestException('Venue listing not found'));
      expect(listingLookup.findAttachable).toHaveBeenCalledWith(
        'listing-adult',
      );
      expect(events.save).not.toHaveBeenCalled();
    });

    it('400s when the new venue is an online-only listing the lookup refuses', async () => {
      events.findOne.mockResolvedValue(editableEvent());
      listingLookup.findAttachable.mockResolvedValue(null);
      await expect(
        service.update('x', 'u1', { listingId: 'listing-online' }),
      ).rejects.toThrow(new BadRequestException('Venue listing not found'));
      expect(listingLookup.findAttachable).toHaveBeenCalledWith(
        'listing-online',
      );
    });

    it('400s when the new venue is an out-and-about listing the lookup refuses', async () => {
      events.findOne.mockResolvedValue(editableEvent());
      listingLookup.findAttachable.mockResolvedValue(null);
      await expect(
        service.update('x', 'u1', { listingId: 'listing-mobile' }),
      ).rejects.toThrow(new BadRequestException('Venue listing not found'));
      expect(listingLookup.findAttachable).toHaveBeenCalledWith(
        'listing-mobile',
      );
      expect(events.save).not.toHaveBeenCalled();
    });

    it('keeps an out-and-about venue the gathering already holds when it is re-sent', async () => {
      events.findOne.mockResolvedValue({
        ...editableEvent(),
        listingId: 'listing-mobile',
      });
      listingLookup.findAttachable.mockResolvedValue(null);
      await service.update('x', 'u1', {
        listingId: 'listing-mobile',
        capacity: 14,
      });
      expect(listingLookup.findAttachable).not.toHaveBeenCalled();
      const savedEvent = events.save.mock.calls.at(-1)![0];
      expect(savedEvent.listingId).toBe('listing-mobile');
      expect(savedEvent.capacity).toBe(14);
    });

    it('attaches a place that also sells online', async () => {
      events.findOne.mockResolvedValue(editableEvent());
      listingLookup.findAttachable.mockResolvedValue(placeWithOnlineShop);
      await service.update('x', 'u1', { listingId: placeWithOnlineShop.id });
      const savedEvent = events.save.mock.calls.at(-1)![0];
      expect(savedEvent.listingId).toBe(placeWithOnlineShop.id);
    });

    it('keeps the current venue without re-validating it when the same listingId is re-sent', async () => {
      // The listing went online-only or 18+ after it was attached, so the
      // lookup would now refuse it. Any other edit must still save.
      events.findOne.mockResolvedValue({
        ...editableEvent(),
        listingId: 'listing-now-online',
      });
      listingLookup.findAttachable.mockResolvedValue(null);
      await service.update('x', 'u1', {
        listingId: 'listing-now-online',
        capacity: 12,
      });
      expect(listingLookup.findAttachable).not.toHaveBeenCalled();
      const savedEvent = events.save.mock.calls.at(-1)![0];
      expect(savedEvent.listingId).toBe('listing-now-online');
      expect(savedEvent.capacity).toBe(12);
    });
  });

  // F60: the venue owner's bell opens their venue inbox, so it follows the
  // inbox's status, tier, takedown and space rules through the
  // `venueOwnerBell` row, and keeps the warning across a block (user
  // decision 2026-12-04). The row's SQL decides; the stub answers the exists
  // query the way Postgres would for each fixture.
  describe('venue owner bell follows the venue owner inbox', () => {
    const venueOwnerId = 'owner-1';
    const venueListing: AttachableListingRef = {
      id: 'listing-venue',
      slug: 'casa-t',
      name: 'Casa T',
      ownerId: venueOwnerId,
    };
    const venueEvent = (overrides: Partial<Event> = {}): Event => {
      const fields: Partial<Event> = {
        id: 'e1',
        slug: 'friday-dance',
        title: 'Friday dance',
        hostId: 'u1',
        status: EventStatus.Published,
        visibility: EventVisibility.Public,
        communityId: null,
        listingId: venueListing.id,
        venueConfirmation: EventVenueConfirmation.Pending,
        venueOwnerNotifiedAt: null,
        ...overrides,
      };
      return fields as Event;
    };
    const bellSql = renderEventReadClauses(
      compileEventReadPredicate('venueOwnerBell', 'event', null, venueOwnerId)
        .clauses,
    );
    // The exists query the bell runs, answering `isKeptByBell`.
    const installBellRead = (isKeptByBell: boolean) => {
      const { queryBuilder, recordedWhereCalls } = recordingListQueryBuilder();
      queryBuilder.getExists = jest.fn().mockResolvedValue(isKeptByBell);
      events.createQueryBuilder.mockReturnValue(queryBuilder);
      return { queryBuilder, recordedWhereCalls };
    };

    it("reads the inbox's status, tier, takedown and space clauses", () => {
      expect(bellSql).toBe(
        renderEventReadClauses(
          compileEventReadPredicate(
            'venueOwnerInbox',
            'event',
            null,
            venueOwnerId,
          ).clauses,
        ),
      );
    });

    it("skips the bell for a space's event the owner holds no role in", async () => {
      const { recordedWhereCalls } = installBellRead(false);
      // Created published: the create path stamped the row ahead of the ask.
      const preStampedAt = new Date('2026-12-04T10:00:00Z');
      const spaceEvent = venueEvent({
        communityId: 'space-1',
        venueOwnerNotifiedAt: preStampedAt,
      });

      await service.notifyVenueOwnerBestEffort(spaceEvent, venueListing);

      expect(recordedWhereCalls).toContainEqual({
        clause: '"event"."id" = :eventId',
        parameters: { eventId: 'e1' },
      });
      const bellCall = recordedWhereCalls.find(
        (call) => call.clause === bellSql,
      );
      expect(bellCall?.parameters).toEqual({
        eventRead_event_viewerId: venueOwnerId,
      });
      expect(bellSql).toContain(
        effectiveRoleSpaceSql(
          'event',
          'eventRead_event_viewerId',
          'hostOrCohost',
        ),
      );
      expect(notifications.create).not.toHaveBeenCalled();
      // Nobody was asked, so the stamp comes off and a later edit asks.
      expect(events.update).toHaveBeenCalledTimes(1);
      expect(events.update).toHaveBeenCalledWith(
        { id: 'e1' },
        { venueOwnerNotifiedAt: null },
      );
      expect(spaceEvent.venueOwnerNotifiedAt).toBeNull();
    });

    it('skips the bell for a taken-down event', async () => {
      const { recordedWhereCalls } = installBellRead(false);
      // An edit raising the ask: the row was never stamped.
      const takenDownEvent = venueEvent();

      await service.notifyVenueOwnerBestEffort(takenDownEvent, venueListing);

      const bellCall = recordedWhereCalls.find(
        (call) => call.clause === bellSql,
      );
      expect(bellCall).toBeDefined();
      expect(bellSql).toContain(
        'NOT EXISTS (SELECT 1 FROM "content_moderation" "event_moderation"',
      );
      expect(notifications.create).not.toHaveBeenCalled();
      expect(events.update).not.toHaveBeenCalled();
      expect(takenDownEvent.venueOwnerNotifiedAt).toBeNull();
    });

    it('still rings the owner for an ordinary event their inbox shows', async () => {
      installBellRead(true);
      const ordinaryEvent = venueEvent();

      await service.notifyVenueOwnerBestEffort(ordinaryEvent, venueListing);

      expect(notifications.create).toHaveBeenCalledWith(
        venueOwnerId,
        NotificationType.VenueEventAttachment,
        {
          source: 'listing',
          listingSlug: 'casa-t',
          listingName: 'Casa T',
          eventSlug: 'friday-dance',
          eventTitle: 'Friday dance',
        },
      );
      expect(events.update).toHaveBeenCalledWith(
        { id: 'e1' },
        { venueOwnerNotifiedAt: expect.any(Date) as Date },
      );
      expect(ordinaryEvent.venueOwnerNotifiedAt).toBeInstanceOf(Date);
    });

    it('still rings the owner about a host the owner blocked', async () => {
      // The inbox hides this host; the bell keeps the warning (user
      // decision 2026-12-04), so no block filter joins its read.
      blockFilter.isBlockedEitherWay.mockResolvedValue(true);
      installBellRead(true);

      await service.notifyVenueOwnerBestEffort(venueEvent(), venueListing);

      expect(blockFilter.excludeBlocked).not.toHaveBeenCalled();
      expect(blockFilter.isBlockedEitherWay).not.toHaveBeenCalled();
      expect(notifications.create).toHaveBeenCalledTimes(1);
      expect(notifications.create).toHaveBeenCalledWith(
        venueOwnerId,
        NotificationType.VenueEventAttachment,
        expect.objectContaining({ eventSlug: 'friday-dance' }),
      );
    });

    it('sends nothing and throws nothing when the bell read fails', async () => {
      const { queryBuilder } = installBellRead(true);
      queryBuilder.getExists = jest
        .fn()
        .mockRejectedValue(new Error('connection reset'));

      await expect(
        service.notifyVenueOwnerBestEffort(venueEvent(), venueListing),
      ).resolves.toBeUndefined();
      expect(notifications.create).not.toHaveBeenCalled();
    });
  });

  // `EventDetail.community`: the community a gathering is hosted with, shown
  // on its page whatever its visibility, except a `private` community to a
  // viewer outside it.
  describe('getBySlug hosting community', () => {
    const hostedEvent = () => ({
      ...editableEvent(),
      hostId: 'host',
      communityId: 'community-9',
    });
    const ref = (accessTier: AccessTier) => ({
      slug: 'queer-devs',
      name: 'Queer Devs',
      accessTier,
    });

    it('names a listed community to anyone who can see the gathering', async () => {
      events.findOne.mockResolvedValue(hostedEvent());
      membership.hostingRefById.mockResolvedValue(ref(AccessTier.Request));
      const detail = await service.getBySlug('x', 'stranger');
      expect(detail.community).toEqual(ref(AccessTier.Request));
      expect(detail.communitySlug).toBe('queer-devs');
      expect(detail.communityId).toBe('community-9');
      expect(membership.isMember).not.toHaveBeenCalled();
    });

    it('withholds a private community, slug and id included, from an outsider', async () => {
      events.findOne.mockResolvedValue(hostedEvent());
      membership.hostingRefById.mockResolvedValue(ref(AccessTier.Private));
      membership.isMember.mockResolvedValue(false);
      const detail = await service.getBySlug('x', 'stranger');
      expect(detail.community).toBeNull();
      expect(detail.communitySlug).toBeNull();
      expect(detail.communityId).toBeNull();
    });

    it('names a private community to its own members', async () => {
      events.findOne.mockResolvedValue(hostedEvent());
      membership.hostingRefById.mockResolvedValue(ref(AccessTier.Private));
      membership.isMember.mockResolvedValue(true);
      const detail = await service.getBySlug('x', 'member');
      expect(detail.community).toEqual(ref(AccessTier.Private));
      expect(membership.isMember).toHaveBeenCalledWith('community-9', 'member');
    });

    it('names a private community to the organizers, member or not', async () => {
      events.findOne.mockResolvedValue(hostedEvent());
      membership.hostingRefById.mockResolvedValue(ref(AccessTier.Private));
      const detail = await service.getBySlug('x', 'host');
      expect(detail.community).toEqual(ref(AccessTier.Private));
      expect(detail.communityId).toBe('community-9');
    });

    it('carries no community for a gathering without one', async () => {
      events.findOne.mockResolvedValue(editableEvent());
      const detail = await service.getBySlug('x', 'u1');
      expect(detail.community).toBeNull();
      expect(detail.hostingCommunity).toBeNull();
      expect(membership.hostingRefById).not.toHaveBeenCalled();
    });

    it('names the hosting community on the detail summary by id, slug and name', async () => {
      events.findOne.mockResolvedValue(hostedEvent());
      membership.hostingRefById.mockResolvedValue(ref(AccessTier.Public));
      const detail = await service.getBySlug('x', 'stranger');
      expect(detail.hostingCommunity).toEqual({
        id: 'community-9',
        slug: 'queer-devs',
        name: 'Queer Devs',
      });
    });

    it('withholds the hosting community summary with the rest of a private lead', async () => {
      events.findOne.mockResolvedValue(hostedEvent());
      membership.hostingRefById.mockResolvedValue(ref(AccessTier.Private));
      membership.isMember.mockResolvedValue(false);
      const detail = await service.getBySlug('x', 'stranger');
      expect(detail.hostingCommunity).toBeNull();
      expect(detail.communityId).toBeNull();
    });
  });

  // Multi-day and overnight gatherings. A gathering that is UNDERWAY belongs in
  // 'upcoming', and the two browse branches have to partition time between them
  // so nothing lands in both lists or in neither.
  //
  // These tests have no database, so they work in two steps. `scheduleClauseFor`
  // reads back the exact SQL string the service handed the query builder, and
  // `matchesScheduleClause` pins what that string MEANS by stating the same
  // logic in JavaScript. A predicate the service changes without changing these
  // constants fails the first test; a predicate whose meaning drifts fails the
  // ones after it.
  describe('list schedule predicates', () => {
    const UPCOMING_SCHEDULE_CLAUSE =
      '(e.start_at >= :now OR (e.end_at IS NOT NULL AND e.end_at >= :now))';
    const PAST_SCHEDULE_CLAUSE =
      '(e.start_at < :now AND (e.end_at IS NULL OR e.end_at < :now))';

    const matchesScheduleClause = (
      clause: string,
      gathering: { startAt: Date; endAt: Date | null },
      now: Date,
    ): boolean => {
      const startsAt = gathering.startAt.getTime();
      const endsAt = gathering.endAt ? gathering.endAt.getTime() : null;
      const nowInMilliseconds = now.getTime();
      if (clause === UPCOMING_SCHEDULE_CLAUSE) {
        return (
          startsAt >= nowInMilliseconds ||
          (endsAt !== null && endsAt >= nowInMilliseconds)
        );
      }
      if (clause === PAST_SCHEDULE_CLAUSE) {
        return (
          startsAt < nowInMilliseconds &&
          (endsAt === null || endsAt < nowInMilliseconds)
        );
      }
      throw new Error(`No JavaScript reading for the clause: ${clause}`);
    };

    // Runs the branch and returns the one call it built around `:now`, having
    // first checked that the `now` it bound is a real Date.
    const scheduleCallFor = async (
      filter: 'upcoming' | 'past',
    ): Promise<RecordedWhereCall> => {
      const { queryBuilder, recordedWhereCalls } = recordingListQueryBuilder();
      events.createQueryBuilder.mockReturnValue(queryBuilder);
      await service.list('viewer-1', filter, 1);
      const scheduleCalls = recordedWhereCalls.filter((call) =>
        call.clause.includes(':now'),
      );
      expect(scheduleCalls).toHaveLength(1);
      expect(scheduleCalls[0]!.parameters.now).toBeInstanceOf(Date);
      return scheduleCalls[0]!;
    };

    const scheduleClauseFor = async (
      filter: 'upcoming' | 'past',
    ): Promise<string> => (await scheduleCallFor(filter)).clause;

    const now = new Date('2026-10-17T23:30:00.000Z');
    const HOUR_IN_MILLISECONDS = 3_600_000;
    const running = {
      startAt: new Date(now.getTime() - HOUR_IN_MILLISECONDS),
      endAt: new Date(now.getTime() + 3 * HOUR_IN_MILLISECONDS),
    };
    const finished = {
      startAt: new Date(now.getTime() - 4 * HOUR_IN_MILLISECONDS),
      endAt: new Date(now.getTime() - HOUR_IN_MILLISECONDS),
    };
    const startedWithNoStatedEnd = {
      startAt: new Date(now.getTime() - HOUR_IN_MILLISECONDS),
      endAt: null,
    };

    it('builds the underway-aware predicate for upcoming and its inverse for past', async () => {
      await expect(scheduleClauseFor('upcoming')).resolves.toBe(
        UPCOMING_SCHEDULE_CLAUSE,
      );
      await expect(scheduleClauseFor('past')).resolves.toBe(
        PAST_SCHEDULE_CLAUSE,
      );
    });

    it('keeps a gathering that started an hour ago and ends in three in upcoming, and out of past', async () => {
      const upcomingClause = await scheduleClauseFor('upcoming');
      const pastClause = await scheduleClauseFor('past');
      expect(matchesScheduleClause(upcomingClause, running, now)).toBe(true);
      expect(matchesScheduleClause(pastClause, running, now)).toBe(false);
    });

    it('moves a gathering that ended an hour ago into past, and out of upcoming', async () => {
      const upcomingClause = await scheduleClauseFor('upcoming');
      const pastClause = await scheduleClauseFor('past');
      expect(matchesScheduleClause(pastClause, finished, now)).toBe(true);
      expect(matchesScheduleClause(upcomingClause, finished, now)).toBe(false);
    });

    // `hasEnded` in `event-timing.ts` reads a null `endAt` strictly: a
    // gathering that states no end is over once it has started. Browse agrees
    // on exactly that case, which is what this test proves. Where an end IS
    // stated the two differ for one instant: at `end_at == now` browse still
    // says upcoming while `hasEnded`'s `<=` already says ended. Both operators
    // were specified deliberately, so that instant is left alone here.
    it('counts a started gathering with no stated end as past', async () => {
      const upcomingClause = await scheduleClauseFor('upcoming');
      const pastClause = await scheduleClauseFor('past');
      expect(
        matchesScheduleClause(pastClause, startedWithNoStatedEnd, now),
      ).toBe(true);
      expect(
        matchesScheduleClause(upcomingClause, startedWithNoStatedEnd, now),
      ).toBe(false);
    });
  });

  // The "Today" / "This weekend" / "This week" chips, which reach the server as
  // an optional `from` and an optional `to` (`whenPresetRange` in the
  // frontend's `hub/browseFilters.ts`). A window is an INTERVAL, so the
  // question is intersection: the gathering has to start at or before the
  // window's end AND end at or after the window's start, reading a null end as
  // ending at its own start. Asked point-in-time against `start_at` alone,
  // "Today" dropped a festival that was running right then.
  //
  // Same two-step as the schedule predicates above: read back the SQL the
  // service built, then pin what it MEANS in JavaScript.
  describe('discovery window bounds', () => {
    const FROM_CLAUSE =
      '(e.start_at >= :discoveryFrom OR (e.end_at IS NOT NULL AND e.end_at >= :discoveryFrom))';
    const TO_CLAUSE = 'e.start_at <= :discoveryTo';

    // Every window call the branch built, in the order it built them, SQL and
    // bound parameters together.
    const windowCallsFor = async (options: {
      from?: string;
      to?: string;
    }): Promise<RecordedWhereCall[]> => {
      const { queryBuilder, recordedWhereCalls } = recordingListQueryBuilder();
      events.createQueryBuilder.mockReturnValue(queryBuilder);
      await service.list('viewer-1', 'upcoming', 1, options);
      return recordedWhereCalls.filter(
        (call) =>
          call.clause.includes(':discoveryFrom') ||
          call.clause.includes(':discoveryTo'),
      );
    };

    const windowClausesFor = async (options: {
      from?: string;
      to?: string;
    }): Promise<string[]> =>
      (await windowCallsFor(options)).map((call) => call.clause);

    // Reads each recorded call against a gathering using the value the service
    // ACTUALLY bound, so a clause handed the wrong Date fails here rather than
    // passing on the strength of its SQL text.
    const matchesWindowCalls = (
      calls: RecordedWhereCall[],
      gathering: { startAt: Date; endAt: Date | null },
    ): boolean =>
      calls.every((call) => {
        const startsAt = gathering.startAt.getTime();
        const endsAt = gathering.endAt ? gathering.endAt.getTime() : null;
        if (call.clause === FROM_CLAUSE) {
          const boundFrom = call.parameters.discoveryFrom;
          expect(boundFrom).toBeInstanceOf(Date);
          const fromMilliseconds = (boundFrom as Date).getTime();
          return (
            startsAt >= fromMilliseconds ||
            (endsAt !== null && endsAt >= fromMilliseconds)
          );
        }
        if (call.clause === TO_CLAUSE) {
          const boundTo = call.parameters.discoveryTo;
          expect(boundTo).toBeInstanceOf(Date);
          return startsAt <= (boundTo as Date).getTime();
        }
        throw new Error(`No JavaScript reading for the clause: ${call.clause}`);
      });

    // "Today" as the frontend builds it: now through the end of the day.
    const from = new Date('2026-10-18T09:00:00.000Z');
    const to = new Date('2026-10-18T23:59:59.999Z');
    const todayWindow = { from: from.toISOString(), to: to.toISOString() };

    const DAY_IN_MILLISECONDS = 86_400_000;
    // Day two of a three-day festival: it began yesterday and runs to tomorrow.
    const runningFestival = {
      startAt: new Date(from.getTime() - DAY_IN_MILLISECONDS),
      endAt: new Date(to.getTime() + DAY_IN_MILLISECONDS),
    };
    // An overnight party that ended at 04:00 this morning, before the window.
    const endedBeforeTheWindow = {
      startAt: new Date(from.getTime() - 12 * DAY_IN_MILLISECONDS),
      endAt: new Date(from.getTime() - 3_600_000),
    };
    // Inside the window, stating no end at all.
    const insideWithNoStatedEnd = {
      startAt: new Date(from.getTime() + 3_600_000),
      endAt: null,
    };
    // Starts the day after the window closes, stating no end.
    const afterWithNoStatedEnd = {
      startAt: new Date(to.getTime() + DAY_IN_MILLISECONDS),
      endAt: null,
    };

    it('bounds the window by intersection rather than by the start alone', async () => {
      await expect(windowClausesFor(todayWindow)).resolves.toEqual([
        FROM_CLAUSE,
        TO_CLAUSE,
      ]);
    });

    // The chips send ISO strings. What the builder must receive is the parsed
    // instant for each, bound to its own parameter and neither swapped for the
    // other.
    it('binds the parsed window instants, each to its own parameter', async () => {
      const calls = await windowCallsFor(todayWindow);
      const [fromCall, toCall] = calls;
      expect(fromCall!.parameters).toEqual({ discoveryFrom: from });
      expect(toCall!.parameters).toEqual({ discoveryTo: to });
    });

    it('keeps a festival that started before today and is still running', async () => {
      const calls = await windowCallsFor(todayWindow);
      expect(matchesWindowCalls(calls, runningFestival)).toBe(true);
    });

    it('drops a gathering that ended before the window opened', async () => {
      const calls = await windowCallsFor(todayWindow);
      expect(matchesWindowCalls(calls, endedBeforeTheWindow)).toBe(false);
    });

    it('treats a gathering with no stated end as a point in time', async () => {
      const calls = await windowCallsFor(todayWindow);
      expect(matchesWindowCalls(calls, insideWithNoStatedEnd)).toBe(true);
      expect(matchesWindowCalls(calls, afterWithNoStatedEnd)).toBe(false);
    });

    // The two bounds are supplied independently, so each combination has to
    // mean something on its own: `to` alone is an upper bound on the start,
    // `from` alone is a lower bound on the end, and neither leaves the range
    // open.
    it('applies each bound independently', async () => {
      await expect(
        windowClausesFor({ from: todayWindow.from }),
      ).resolves.toEqual([FROM_CLAUSE]);
      await expect(windowClausesFor({ to: todayWindow.to })).resolves.toEqual([
        TO_CLAUSE,
      ]);
      await expect(windowClausesFor({})).resolves.toEqual([]);
    });

    it('still finds a running festival with only the window start given', async () => {
      const calls = await windowCallsFor({ from: todayWindow.from });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.parameters).toEqual({ discoveryFrom: from });
      expect(matchesWindowCalls(calls, runningFestival)).toBe(true);
      expect(matchesWindowCalls(calls, endedBeforeTheWindow)).toBe(false);
    });

    it('ignores an unparseable bound instead of filtering on NaN', async () => {
      await expect(
        windowClausesFor({ from: 'not a date', to: 'nor this' }),
      ).resolves.toEqual([]);
    });
  });

  // The 14-day ceiling on a single gathering's span, mirrored client-side by
  // `MAX_GATHERING_SPAN_DAYS` in the wizard. `update` and `create` share one
  // `assertScheduleValid`, so exercising the edit path covers both.
  describe('maximum gathering span', () => {
    const DAY_IN_MILLISECONDS = 86_400_000;
    const startAt = '2026-10-17T21:00:00.000Z';
    const endAfterDays = (days: number) =>
      new Date(Date.parse(startAt) + days * DAY_IN_MILLISECONDS).toISOString();
    // The shared fixture, pinned to a fixed start so the span arithmetic
    // below reads off one known instant.
    const storedEvent = () => ({
      ...editableEvent(),
      startAt: new Date(startAt),
    });

    it('accepts a fourteen-day span', async () => {
      events.findOne.mockResolvedValue(storedEvent());
      await expect(
        service.update('x', 'u1', { startAt, endAt: endAfterDays(14) }),
      ).resolves.toBeDefined();
    });

    it('rejects a fifteen-day span and names the limit', async () => {
      events.findOne.mockResolvedValue(storedEvent());
      await expect(
        service.update('x', 'u1', { startAt, endAt: endAfterDays(15) }),
      ).rejects.toThrow(/14 days/);
      events.findOne.mockResolvedValue(storedEvent());
      await expect(
        service.update('x', 'u1', { startAt, endAt: endAfterDays(15) }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('still rejects an end that is not after the start', async () => {
      events.findOne.mockResolvedValue(storedEvent());
      await expect(
        service.update('x', 'u1', { startAt, endAt: startAt }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  it('cancel notifies going/maybe/waitlisted RSVPs, excluding the organizer', async () => {
    events.findOne.mockResolvedValue({
      id: 'e1',
      slug: 'party',
      hostId: 'host',
      status: EventStatus.Published,
      cost: null,
      startAt: new Date('2030-01-01T00:00:00.000Z'),
      title: 'Party',
      address: null,
    });
    rsvps.find.mockResolvedValue([
      { userId: 'a' },
      { userId: 'b' },
      { userId: 'host' }, // organizer's own RSVP — must be excluded
    ]);
    await service.cancel('party', 'host');
    expect(notifications.createForRecipients).toHaveBeenCalledWith(
      ['a', 'b'],
      NotificationType.EventCancelled,
      expect.objectContaining({ eventId: 'e1' }),
    );
  });

  // F46n: the cancel bell follows the space rule the reminders apply.
  it('cancel leaves out RSVP holders and invitees who left the space that leads the event', async () => {
    events.findOne.mockResolvedValue({
      id: 'e1',
      slug: 'party',
      hostId: 'host',
      status: EventStatus.Published,
      cost: null,
      communityId: 'space-1',
      startAt: new Date('2030-01-01T00:00:00.000Z'),
      title: 'Party',
      address: null,
    });
    rsvps.find.mockResolvedValue([
      { eventId: 'e1', userId: 'a' },
      { eventId: 'e1', userId: 'left' },
      { eventId: 'e1', userId: 'host' }, // the organizer, excluded first
    ]);
    invites.find.mockResolvedValue([
      { eventId: 'e1', inviteeId: 'invitee-left' },
    ]);
    audienceGate.candidatesInsideHostingSpaces.mockResolvedValue(
      new Map([['e1', new Set(['a'])]]),
    );

    await service.cancel('party', 'host');

    expect(audienceGate.candidatesInsideHostingSpaces).toHaveBeenCalledWith(
      [expect.objectContaining({ id: 'e1', communityId: 'space-1' })],
      new Map([['e1', ['a', 'left', 'invitee-left']]]),
    );
    expect(notifications.createForRecipients).toHaveBeenCalledWith(
      ['a'],
      NotificationType.EventCancelled,
      expect.objectContaining({ eventId: 'e1' }),
    );
  });

  // Hard delete is the narrow door beside `cancel`. It is the HOST's alone
  // (a co-host may call a gathering off, and only its owner may destroy the
  // record), and it stays shut while anyone still has a stake, because a
  // delete notifies nobody and leaves nothing to link to.
  describe('remove', () => {
    const cancelledEvent = {
      id: 'e1',
      slug: 'party',
      hostId: 'host',
      status: EventStatus.Cancelled,
    };
    const publishedEvent = {
      id: 'e1',
      slug: 'party',
      hostId: 'host',
      status: EventStatus.Published,
    };

    it('lets the host delete an already-cancelled event even with attendees', async () => {
      events.findOne.mockResolvedValue(cancelledEvent);
      // Attendees are irrelevant here: they were told when it was cancelled,
      // so the stake check is never reached.
      rsvps.count.mockResolvedValue(4);
      await expect(service.remove('party', 'host')).resolves.toEqual({
        ok: true,
      });
      expect(events.delete).toHaveBeenCalledWith({ id: 'e1' });
      expect(rsvps.count).not.toHaveBeenCalled();
    });

    it('lets the host delete a published event nobody has signed up to', async () => {
      events.findOne.mockResolvedValue(publishedEvent);
      rsvps.count.mockResolvedValue(0);
      invites.exists.mockResolvedValue(false);
      await expect(service.remove('party', 'host')).resolves.toEqual({
        ok: true,
      });
      expect(events.delete).toHaveBeenCalledWith({ id: 'e1' });
    });

    it('409s a published event that still has a going RSVP', async () => {
      events.findOne.mockResolvedValue(publishedEvent);
      rsvps.count.mockResolvedValue(1);
      await expect(service.remove('party', 'host')).rejects.toBeInstanceOf(
        ConflictException,
      );
      expect(events.delete).not.toHaveBeenCalled();
    });

    it('409s a published event that still has a pending invite', async () => {
      events.findOne.mockResolvedValue(publishedEvent);
      rsvps.count.mockResolvedValue(0);
      invites.exists.mockResolvedValue(true);
      await expect(service.remove('party', 'host')).rejects.toBeInstanceOf(
        ConflictException,
      );
      expect(events.delete).not.toHaveBeenCalled();
    });

    it('rejects a co-host, who may cancel but may never delete', async () => {
      events.findOne.mockResolvedValue(publishedEvent);
      cohosts.exists.mockResolvedValue(true);
      await expect(service.remove('party', 'cohost')).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(events.delete).not.toHaveBeenCalled();
    });

    it('rejects a stranger', async () => {
      events.findOne.mockResolvedValue(publishedEvent);
      await expect(service.remove('party', 'intruder')).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(events.delete).not.toHaveBeenCalled();
    });

    it('404s an unknown slug', async () => {
      events.findOne.mockResolvedValue(null);
      await expect(service.remove('nope', 'host')).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(events.delete).not.toHaveBeenCalled();
    });

    // ENG-433: the cascade removes the Go together groups, so their matched
    // chats are dissolved (by the listener on `EVENT_DELETING`) before the row
    // goes, and a failure there keeps the gathering.
    it('winds down matched chats before the row is deleted', async () => {
      events.findOne.mockResolvedValue(cancelledEvent);
      await service.remove('party', 'host');
      expect(eventEmitter.emitAsync).toHaveBeenCalledWith(EVENT_DELETING, {
        eventId: 'e1',
      });
      expect(eventEmitter.emitAsync.mock.invocationCallOrder[0]).toBeLessThan(
        events.delete.mock.invocationCallOrder[0]!,
      );
    });

    it('waits for the wind-down to finish before deleting', async () => {
      events.findOne.mockResolvedValue(cancelledEvent);
      let hasWoundDown = false;
      eventEmitter.emitAsync.mockImplementation(async () => {
        await Promise.resolve();
        hasWoundDown = true;
        return [];
      });
      events.delete.mockImplementation(async () => {
        expect(hasWoundDown).toBe(true);
        return { affected: 1 };
      });
      await expect(service.remove('party', 'host')).resolves.toEqual({
        ok: true,
      });
      expect(events.delete).toHaveBeenCalledTimes(1);
    });

    it('keeps the gathering with a 503 when a matched chat could not be dissolved', async () => {
      events.findOne.mockResolvedValue(cancelledEvent);
      eventEmitter.emitAsync.mockRejectedValue(
        new Error('chat service is down'),
      );
      await expect(service.remove('party', 'host')).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      expect(events.delete).not.toHaveBeenCalled();
    });

    it('announces nothing when the stake check refuses the delete', async () => {
      events.findOne.mockResolvedValue(publishedEvent);
      rsvps.count.mockResolvedValue(1);
      await expect(service.remove('party', 'host')).rejects.toBeInstanceOf(
        ConflictException,
      );
      expect(eventEmitter.emitAsync).not.toHaveBeenCalled();
    });
  });

  // A family decides WHICH of the six detail keys a gathering may carry, and
  // the service is the only place that enforces it: the DTO validates the bag
  // for shape alone, so a host who switches family mid-edit gets the stale
  // answer dropped rather than a 400 naming a field the wizard stopped showing.
  describe('gathering family and format details', () => {
    it('strips detail keys the created family does not allow', async () => {
      const detail = await service.create('host-1', {
        title: 'Sunday screening',
        description: 'One film, a wall, a projector.',
        startAt: '2099-01-01T18:00:00.000Z',
        timezone: 'Europe/Lisbon',
        gatheringFamily: GatheringFamily.Watch,
        eventType: 'screening',
        formatDetails: { runtimeMinutes: 96, bring: 'a blanket' },
      });
      const created = events.create.mock.calls[0]![0];
      expect(created.gatheringFamily).toBe(GatheringFamily.Watch);
      expect(created.formatDetails).toEqual({ runtimeMinutes: 96 });
      // And both reach the reader, so the detail page can gate its modules.
      expect(detail.gatheringFamily).toBe(GatheringFamily.Watch);
      expect(detail.formatDetails).toEqual({ runtimeMinutes: 96 });
    });

    it('stores null when nothing in the bag survives the strip', async () => {
      await service.create('host-1', {
        title: 'Monday meeting',
        description: 'An agenda and decisions.',
        startAt: '2099-01-01T18:00:00.000Z',
        timezone: 'Europe/Lisbon',
        gatheringFamily: GatheringFamily.Organise,
        eventType: 'meeting',
        formatDetails: { bring: 'a pen' },
      });
      const created = events.create.mock.calls[0]![0];
      expect(created.formatDetails).toBeNull();
    });

    it('re-strips the stored bag against a newly patched family', async () => {
      events.findOne.mockResolvedValue({
        ...editableEvent(),
        gatheringFamily: GatheringFamily.Eat,
        formatDetails: { bring: 'a dish' },
      });

      const detail = await service.update('x', 'u1', {
        gatheringFamily: GatheringFamily.Watch,
      });

      expect(detail.gatheringFamily).toBe(GatheringFamily.Watch);
      expect(detail.formatDetails).toBeNull();
    });

    it('leaves the stored bag alone when the patch touches neither half', async () => {
      events.findOne.mockResolvedValue({
        ...editableEvent(),
        gatheringFamily: GatheringFamily.Eat,
        formatDetails: { bring: 'a dish' },
      });

      const detail = await service.update('x', 'u1', { title: 'New title' });

      expect(detail.formatDetails).toEqual({ bring: 'a dish' });
    });

    it('narrows the browse query by family', async () => {
      const { queryBuilder, recordedWhereCalls } = recordingListQueryBuilder();
      events.createQueryBuilder.mockReturnValue(queryBuilder);

      await service.list('viewer-1', 'upcoming', 1, {
        family: GatheringFamily.Party,
      });

      expect(recordedWhereCalls).toContainEqual({
        clause: 'e.gathering_family = :discoveryFamily',
        parameters: { discoveryFamily: GatheringFamily.Party },
      });
    });

    // SEC-111: a blocked host's events leave the browse in the query itself.
    it('drops events whose host and the viewer blocked each other from the browse', async () => {
      const { queryBuilder } = recordingListQueryBuilder();
      events.createQueryBuilder.mockReturnValue(queryBuilder);

      await service.list('viewer-1', 'upcoming', 1, {});

      expect(blockFilter.excludeBlocked).toHaveBeenCalledWith(
        queryBuilder,
        'viewer-1',
        '"e"."host_id"',
      );
    });

    it('drops events whose host and the viewer blocked each other from the going list', async () => {
      const { queryBuilder } = recordingListQueryBuilder();
      events.createQueryBuilder.mockReturnValue(queryBuilder);

      await service.list('viewer-1', 'going', 1, {});

      expect(blockFilter.excludeBlocked).toHaveBeenCalledWith(
        queryBuilder,
        'viewer-1',
        '"e"."host_id"',
      );
    });

    it('leaves the browse query unnarrowed when no family is asked for', async () => {
      const { queryBuilder, recordedWhereCalls } = recordingListQueryBuilder();
      events.createQueryBuilder.mockReturnValue(queryBuilder);

      await service.list('viewer-1', 'upcoming', 1, {});

      expect(
        recordedWhereCalls.some((call) =>
          call.clause.includes(':discoveryFamily'),
        ),
      ).toBe(false);
    });
  });

  // Events the house account hosts (Music manager & producer). Each branch
  // runs only for a house-hosted event. The family tests above leave
  // `findById` answering undefined, which pins the member path.
  describe('house-hosted events', () => {
    const HOUSE_ID = 'house-1';
    const STAFF_ID = '44444444-4444-4444-4444-444444444444';
    const OTHER_STAFF_ID = '66666666-6666-6666-6666-666666666666';
    const STAFF_COVER = `story-covers/${STAFF_ID}/55555555-5555-5555-5555-555555555555.jpg`;
    // `PAGE_SIZE` in events.service.ts.
    const HOSTED_PAGE_SIZE = 20;

    interface SummarizeSpyTarget {
      summarize(rows: Event[], userId: string): Promise<EventSummary[]>;
    }

    const houseEvent = () => ({
      ...editableEvent(),
      hostId: HOUSE_ID,
      gatheringFamily: GatheringFamily.Music,
      coverImageUrl: null,
    });

    // The `isHouseAccountId` reads among every `manager.query` call.
    const houseQueryCalls = () =>
      (events.manager.query.mock.calls as Array<[unknown, unknown?]>).filter(
        ([sql]) => typeof sql === 'string' && sql.includes('"is_house"'),
      );

    const answerHouseQuery = (isHouse: boolean) => {
      events.manager.query.mockImplementation((sql: unknown) =>
        Promise.resolve(
          typeof sql === 'string' && sql.includes('"is_house"')
            ? [{ is_house: isHouse }]
            : [],
        ),
      );
    };

    const caughtFrom = async (pending: Promise<unknown>) => {
      const caught: unknown = await pending.catch((error: unknown) => error);
      expect(caught).toBeInstanceOf(HttpException);
      return caught as HttpException;
    };

    const recordingHostedQueryBuilder = (rows: Array<Partial<Event>>) => {
      const queryBuilder: Record<string, jest.Mock> = {};
      for (const method of [
        'where',
        'andWhere',
        'orderBy',
        'addOrderBy',
        'skip',
        'take',
      ]) {
        queryBuilder[method] = jest.fn().mockReturnValue(queryBuilder);
      }
      queryBuilder.getMany = jest.fn().mockResolvedValue(rows);
      return queryBuilder;
    };

    it('refuses a family change on a house-hosted event with house_event_family_locked', async () => {
      events.findOne.mockImplementation(() => Promise.resolve(houseEvent()));
      usersService.findById.mockResolvedValue({ isSystem: true });
      answerHouseQuery(true);

      const refusal = await caughtFrom(
        service.update('x', HOUSE_ID, {
          gatheringFamily: GatheringFamily.Party,
        }),
      );

      expect(refusal.getStatus()).toBe(403);
      expect(refusal.getResponse()).toMatchObject({
        code: 'house_event_family_locked',
      });
      expect(usersService.findById).toHaveBeenCalledWith(HOUSE_ID);
      expect(houseQueryCalls()).toHaveLength(1);
      expect(events.save).not.toHaveBeenCalled();
    });

    it('lets a member-hosted event change family without reading the house account', async () => {
      events.findOne.mockResolvedValue({
        ...editableEvent(),
        gatheringFamily: GatheringFamily.Eat,
      });
      usersService.findById.mockResolvedValue({ isSystem: false });

      const detail = await service.update('x', 'u1', {
        gatheringFamily: GatheringFamily.Watch,
      });

      expect(detail.gatheringFamily).toBe(GatheringFamily.Watch);
      expect(usersService.findById).toHaveBeenCalledWith('u1');
      expect(houseQueryCalls()).toEqual([]);
    });

    it('refuses attaching a community to a house-hosted Music event with music_event_community_unavailable', async () => {
      events.findOne.mockImplementation(() => Promise.resolve(houseEvent()));
      usersService.findById.mockResolvedValue({ isSystem: true });
      answerHouseQuery(true);

      const refusal = await caughtFrom(
        service.update('x', HOUSE_ID, { communitySlug: 'queer-devs' }),
      );

      expect(refusal.getStatus()).toBe(400);
      expect(refusal.getResponse()).toMatchObject({
        code: 'music_event_community_unavailable',
      });
      expect(membership.assertOwnerOrModBySlug).not.toHaveBeenCalled();
      expect(events.save).not.toHaveBeenCalled();
    });

    it('refuses moving a house-hosted Music event to another community with music_event_community_unavailable', async () => {
      events.findOne.mockImplementation(() =>
        Promise.resolve({ ...houseEvent(), communityId: 'community-1' }),
      );
      usersService.findById.mockResolvedValue({ isSystem: true });
      answerHouseQuery(true);
      membership.slugById.mockResolvedValue('queer-devs');

      const refusal = await caughtFrom(
        service.update('x', HOUSE_ID, { communitySlug: 'drag-club' }),
      );

      expect(refusal.getStatus()).toBe(400);
      expect(refusal.getResponse()).toMatchObject({
        code: 'music_event_community_unavailable',
      });
      expect(membership.assertOwnerOrModBySlug).not.toHaveBeenCalled();
      expect(events.save).not.toHaveBeenCalled();
    });

    it('lets a member-hosted Music event attach a community as before', async () => {
      events.findOne.mockResolvedValue({
        ...editableEvent(),
        gatheringFamily: GatheringFamily.Music,
      });
      usersService.findById.mockResolvedValue({ isSystem: false });
      membership.assertOwnerOrModBySlug.mockResolvedValue('community-9');

      const detail = await service.update('x', 'u1', {
        communitySlug: 'queer-devs',
      });

      expect(membership.assertOwnerOrModBySlug).toHaveBeenCalledWith(
        'queer-devs',
        'u1',
      );
      expect(houseQueryCalls()).toEqual([]);
      expect(detail.communityId).toBe('community-9');
    });

    it('lets a house-hosted event save with its own family resent', async () => {
      events.findOne.mockImplementation(() => Promise.resolve(houseEvent()));
      usersService.findById.mockResolvedValue({ isSystem: true });
      answerHouseQuery(true);

      const detail = await service.update('x', HOUSE_ID, {
        gatheringFamily: GatheringFamily.Music,
        title: 'Friday listening',
      });

      expect(detail.gatheringFamily).toBe(GatheringFamily.Music);
      // The family did not move, so the house is never asked about.
      expect(usersService.findById).not.toHaveBeenCalled();
      expect(houseQueryCalls()).toEqual([]);
    });

    it('checks a new cover against uploaderUserId when one is given', async () => {
      events.findOne.mockImplementation(() => Promise.resolve(houseEvent()));

      await expect(
        service.update('x', HOUSE_ID, { coverImageUrl: STAFF_COVER }, 'this', {
          uploaderUserId: STAFF_ID,
        }),
      ).resolves.toBeDefined();
      await expect(
        service.update('x', HOUSE_ID, { coverImageUrl: STAFF_COVER }, 'this', {
          uploaderUserId: OTHER_STAFF_ID,
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('checks a new cover against the acting user when no uploader is given', async () => {
      events.findOne.mockImplementation(() =>
        Promise.resolve({ ...houseEvent(), hostId: STAFF_ID }),
      );

      await expect(
        service.update('x', STAFF_ID, { coverImageUrl: STAFF_COVER }),
      ).resolves.toBeDefined();

      cohosts.exists.mockResolvedValue(true);
      await expect(
        service.update('x', OTHER_STAFF_ID, { coverImageUrl: STAFF_COVER }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('lists hosted events of one family upcoming by start and reports hasMore from one extra row', async () => {
      const rows: Array<Partial<Event>> = Array.from(
        { length: HOSTED_PAGE_SIZE + 1 },
        (_unused, rowIndex) => ({ id: `event-${rowIndex}` }),
      );
      const queryBuilder = recordingHostedQueryBuilder(rows);
      events.createQueryBuilder.mockReturnValue(queryBuilder);
      const summaries: EventSummary[] = [];
      const summarizeSpy = jest
        .spyOn(service as unknown as SummarizeSpyTarget, 'summarize')
        .mockResolvedValue(summaries);

      const result = await service.listHostedInFamily(
        HOUSE_ID,
        GatheringFamily.Music,
        'upcoming',
        2,
      );

      expect(events.createQueryBuilder).toHaveBeenCalledWith('e');
      expect(queryBuilder.where).toHaveBeenCalledWith('e.host_id = :hostId', {
        hostId: HOUSE_ID,
      });
      expect(queryBuilder.andWhere).toHaveBeenCalledWith(
        'e.gathering_family::text = :family',
        { family: GatheringFamily.Music },
      );
      expect(queryBuilder.andWhere).toHaveBeenCalledWith(
        "e.status <> 'cancelled'",
      );
      expect(queryBuilder.andWhere).toHaveBeenCalledWith(
        UPCOMING_OR_UNDERWAY_SQL,
        { now: expect.any(Date) },
      );
      expect(queryBuilder.orderBy).toHaveBeenCalledWith('e.startAt', 'ASC');
      expect(queryBuilder.addOrderBy).toHaveBeenCalledWith('e.id', 'ASC');
      expect(queryBuilder.skip).toHaveBeenCalledWith(HOSTED_PAGE_SIZE);
      expect(queryBuilder.take).toHaveBeenCalledWith(HOSTED_PAGE_SIZE + 1);
      expect(summarizeSpy).toHaveBeenCalledWith(
        rows.slice(0, HOSTED_PAGE_SIZE),
        HOUSE_ID,
      );
      expect(result).toEqual({ items: summaries, hasMore: true });
    });

    it('lists cancelled hosted events newest first', async () => {
      const rows: Array<Partial<Event>> = [
        { id: 'event-late' },
        { id: 'event-early' },
      ];
      const queryBuilder = recordingHostedQueryBuilder(rows);
      events.createQueryBuilder.mockReturnValue(queryBuilder);
      const summaries: EventSummary[] = [];
      const summarizeSpy = jest
        .spyOn(service as unknown as SummarizeSpyTarget, 'summarize')
        .mockResolvedValue(summaries);

      const result = await service.listHostedInFamily(
        HOUSE_ID,
        GatheringFamily.Music,
        'cancelled',
        1,
      );

      expect(queryBuilder.andWhere).toHaveBeenCalledWith(
        "e.status = 'cancelled'",
      );
      const scheduleClauses = (
        queryBuilder.andWhere!.mock.calls as Array<[unknown]>
      ).filter(
        ([clause]) =>
          clause === UPCOMING_OR_UNDERWAY_SQL || clause === ENDED_SQL,
      );
      expect(scheduleClauses).toEqual([]);
      expect(queryBuilder.orderBy).toHaveBeenCalledWith('e.startAt', 'DESC');
      expect(queryBuilder.addOrderBy).toHaveBeenCalledWith('e.id', 'ASC');
      expect(queryBuilder.skip).toHaveBeenCalledWith(0);
      expect(queryBuilder.take).toHaveBeenCalledWith(HOSTED_PAGE_SIZE + 1);
      expect(summarizeSpy).toHaveBeenCalledWith(rows, HOUSE_ID);
      expect(result).toEqual({ items: summaries, hasMore: false });
    });
  });

  // The care layer the v2 wizard adds (themes, content notes, house rules,
  // cost kind, RSVP cutoff and questions). Written onto every occurrence of a
  // series; on update the arrays replace wholesale and the questions merge
  // per key; a free gathering stores no price.
  describe('gathering care fields', () => {
    const baseCreate = {
      title: 'Thursday supper',
      description: 'A long table and one pot.',
      startAt: '2099-01-01T18:00:00.000Z',
      timezone: 'Europe/Lisbon',
    };

    it('writes every care field on create and carries them on the detail', async () => {
      const detail = await service.create('host-1', {
        ...baseCreate,
        themes: ['trans-led', 'sober'],
        contentNotes: ['loud-sound'],
        houseRules: '  Ask before photos.  ',
        costKind: 'pay-what-you-can',
        cost: '5 to 15 EUR',
        rsvpCutoff: 'day-before',
        rsvpQuestions: { pronouns: true },
        customRsvpQuestion: '  What should we cook?  ',
      });

      const created = events.create.mock.calls[0]![0];
      expect(created.themes).toEqual(['trans-led', 'sober']);
      expect(created.contentNotes).toEqual(['loud-sound']);
      expect(created.houseRules).toBe('Ask before photos.');
      expect(created.costKind).toBe('pay-what-you-can');
      expect(created.cost).toBe('5 to 15 EUR');
      expect(created.rsvpCutoff).toBe('day-before');
      expect(created.rsvpQuestions).toEqual({
        dietary: false,
        pronouns: true,
        access: false,
      });
      expect(created.customRsvpQuestion).toBe('What should we cook?');

      expect(detail.themes).toEqual(['trans-led', 'sober']);
      expect(detail.costKind).toBe('pay-what-you-can');
      expect(detail.contentNotes).toEqual(['loud-sound']);
      expect(detail.houseRules).toBe('Ask before photos.');
      expect(detail.rsvpCutoff).toBe('day-before');
      // 24 hours before the start, as an ISO instant.
      expect(detail.rsvpClosesAt).toBe('2098-12-31T18:00:00.000Z');
      expect(detail.rsvpQuestions).toEqual({
        dietary: false,
        pronouns: true,
        access: false,
      });
      expect(detail.customRsvpQuestion).toBe('What should we cook?');
    });

    it('hosts a public gathering with a community only through the owner-or-mod check', async () => {
      membership.assertOwnerOrModBySlug.mockResolvedValue('community-9');
      await service.create('host-1', {
        ...baseCreate,
        communitySlug: 'queer-devs',
      });
      expect(membership.assertOwnerOrModBySlug).toHaveBeenCalledWith(
        'queer-devs',
        'host-1',
      );
      const created = events.create.mock.calls[0]![0];
      expect(created.communityId).toBe('community-9');
      expect(created.visibility).toBe(EventVisibility.Public);
    });

    it('refuses a host who cannot speak for the community', async () => {
      membership.assertOwnerOrModBySlug.mockRejectedValue(
        new ForbiddenException(),
      );
      await expect(
        service.create('host-1', {
          ...baseCreate,
          communitySlug: 'queer-devs',
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(events.create).not.toHaveBeenCalled();
    });

    it('stores empty care fields when the wizard sends none', async () => {
      const detail = await service.create('host-1', baseCreate);

      const created = events.create.mock.calls[0]![0];
      expect(created.themes).toEqual([]);
      expect(created.contentNotes).toEqual([]);
      expect(created.houseRules).toBeNull();
      expect(created.costKind).toBeNull();
      expect(created.rsvpCutoff).toBeNull();
      expect(created.rsvpQuestions).toEqual({
        dietary: false,
        pronouns: false,
        access: false,
      });
      expect(created.customRsvpQuestion).toBeNull();
      expect(detail.rsvpClosesAt).toBeNull();
    });

    it('drops the price of a free gathering on create', async () => {
      await service.create('host-1', {
        ...baseCreate,
        costKind: 'free',
        cost: '10 EUR',
      });
      const created = events.create.mock.calls[0]![0];
      expect(created.costKind).toBe('free');
      expect(created.cost).toBeNull();
    });

    it('stores blank house rules and a blank custom question as null', async () => {
      await service.create('host-1', {
        ...baseCreate,
        houseRules: '   ',
        customRsvpQuestion: '',
      });
      const created = events.create.mock.calls[0]![0];
      expect(created.houseRules).toBeNull();
      expect(created.customRsvpQuestion).toBeNull();
    });

    it('writes the care fields onto every occurrence of a series', async () => {
      await service.create('host-1', {
        ...baseCreate,
        themes: ['newcomers-to-lisbon'],
        contentNotes: ['alcohol-present'],
        houseRules: 'Leave the table as you found it.',
        costKind: 'fixed',
        cost: '8 EUR',
        rsvpCutoff: 'three-days-before',
        rsvpQuestions: { dietary: true },
        customRsvpQuestion: 'Any allergies we missed?',
        recurrence: { cadence: 'weekly', endType: 'count', endCount: 3 },
      });

      expect(events.create).toHaveBeenCalledTimes(3);
      for (const [createdOccurrence] of events.create.mock.calls) {
        expect(createdOccurrence).toEqual(
          expect.objectContaining({
            themes: ['newcomers-to-lisbon'],
            contentNotes: ['alcohol-present'],
            houseRules: 'Leave the table as you found it.',
            costKind: 'fixed',
            cost: '8 EUR',
            rsvpCutoff: 'three-days-before',
            rsvpQuestions: { dietary: true, pronouns: false, access: false },
            customRsvpQuestion: 'Any allergies we missed?',
          }),
        );
      }
      // Each occurrence holds its own arrays, so editing one row in memory
      // stays on that row alone.
      const [firstOccurrence, secondOccurrence] = events.create.mock.calls;
      expect(firstOccurrence![0].themes).not.toBe(secondOccurrence![0].themes);
    });

    it('replaces the arrays wholesale and merges the questions per key on update', async () => {
      events.findOne.mockResolvedValue({
        ...editableEvent(),
        themes: ['sober', 'sapphic'],
        contentNotes: ['loud-sound'],
        rsvpQuestions: { dietary: true, pronouns: false, access: true },
      });

      const detail = await service.update('x', 'u1', {
        themes: ['trans-led'],
        rsvpQuestions: { pronouns: true, access: false },
      });

      expect(detail.themes).toEqual(['trans-led']);
      // Untouched by the patch, so left as stored.
      expect(detail.contentNotes).toEqual(['loud-sound']);
      expect(detail.rsvpQuestions).toEqual({
        dietary: true,
        pronouns: true,
        access: false,
      });
    });

    it('clears the arrays and nullable strings when the patch sends null', async () => {
      events.findOne.mockResolvedValue({
        ...editableEvent(),
        themes: ['sober'],
        contentNotes: ['violence'],
        houseRules: 'No phones.',
        rsvpCutoff: 'day-before',
        customRsvpQuestion: 'Coming by bike?',
      });

      const detail = await service.update('x', 'u1', {
        themes: null,
        contentNotes: null,
        houseRules: null,
        rsvpCutoff: null,
        customRsvpQuestion: '',
      });

      expect(detail.themes).toEqual([]);
      expect(detail.contentNotes).toEqual([]);
      expect(detail.houseRules).toBeNull();
      expect(detail.rsvpCutoff).toBeNull();
      expect(detail.rsvpClosesAt).toBeNull();
      expect(detail.customRsvpQuestion).toBeNull();
    });

    it('nulls the stored price when a patch marks the gathering free', async () => {
      events.findOne.mockResolvedValue({
        ...editableEvent(),
        cost: '10 EUR',
        costKind: 'fixed',
      });

      const detail = await service.update('x', 'u1', { costKind: 'free' });

      expect(detail.costKind).toBe('free');
      expect(detail.cost).toBeNull();
    });

    it('refuses to store a price on a gathering already marked free', async () => {
      events.findOne.mockResolvedValue({
        ...editableEvent(),
        costKind: 'free',
      });

      const detail = await service.update('x', 'u1', { cost: '10 EUR' });

      expect(detail.cost).toBeNull();
    });

    it('sheds an old price from a free gathering on a patch about something else', async () => {
      events.findOne.mockResolvedValue({
        ...editableEvent(),
        costKind: 'free',
        cost: '10 EUR',
      });

      const detail = await service.update('x', 'u1', {
        title: 'Thursday supper, one street over',
      });

      expect(detail.cost).toBeNull();
      expect(events.save).toHaveBeenCalledWith(
        expect.objectContaining({ costKind: 'free', cost: null }),
      );
    });
  });

  // A series steps on the gathering's own wall clock and hands back every
  // slug it saved. Dated 2099 so the fixture stays in the future for
  // `rejectPast`; Lisbon's October change falls on Sunday 25 October that
  // year too, exactly as in 2026.
  describe('series occurrences', () => {
    const baseSeries = {
      title: 'Thursday supper',
      description: 'A long table and one pot.',
      timezone: 'Europe/Lisbon',
      startAt: '2099-10-18T18:00:00.000Z',
      endAt: '2099-10-18T20:00:00.000Z',
    };

    it('keeps 19:00 Lisbon time across the October change and the elapsed duration', async () => {
      await service.create('host-1', {
        ...baseSeries,
        recurrence: { cadence: 'weekly', endType: 'count', endCount: 3 },
      });

      const schedules = events.create.mock.calls.map(([occurrence]) => [
        occurrence.startAt?.toISOString(),
        occurrence.endAt?.toISOString(),
      ]);
      expect(schedules).toEqual([
        ['2099-10-18T18:00:00.000Z', '2099-10-18T20:00:00.000Z'],
        ['2099-10-25T19:00:00.000Z', '2099-10-25T21:00:00.000Z'],
        ['2099-11-01T19:00:00.000Z', '2099-11-01T21:00:00.000Z'],
      ]);
    });

    // Stepping the instant by elapsed days would put the third date at 18:00
    // UTC, inside this bound. On the local clock it starts at 19:00 UTC, after
    // the instant the host picked, so the series stops at two.
    it('compares endUntil as an instant against the stepped starts', async () => {
      await service.create('host-1', {
        ...baseSeries,
        recurrence: {
          cadence: 'weekly',
          endType: 'date',
          endUntil: '2099-11-01T18:30:00.000Z',
        },
      });

      expect(events.create).toHaveBeenCalledTimes(2);
    });

    it('returns every saved occurrence slug in series order', async () => {
      // Each save claims its slug, so the 2nd and 3rd occurrence of the same
      // title get the random suffix a real database would force on them.
      const takenSlugs = new Set<string>();
      events.exists.mockImplementation(
        (findOptions?: { where?: { slug?: string } }) =>
          Promise.resolve(takenSlugs.has(findOptions?.where?.slug ?? '')),
      );
      events.save.mockImplementation((event: Event) => {
        takenSlugs.add(event.slug);
        return event;
      });

      const detail = await service.create('host-1', {
        ...baseSeries,
        recurrence: { cadence: 'weekly', endType: 'count', endCount: 3 },
      });

      const createdSlugs = events.create.mock.calls.map(
        ([occurrence]) => occurrence.slug,
      );
      expect(detail.occurrenceSlugs).toEqual(createdSlugs);
      expect(detail.occurrenceSlugs).toHaveLength(3);
      expect(new Set(detail.occurrenceSlugs).size).toBe(3);
      expect(detail.occurrenceSlugs[0]).toBe('thursday-supper');
      expect(detail.slug).toBe('thursday-supper');
    });

    it('returns the one slug of a single gathering', async () => {
      const detail = await service.create('host-1', baseSeries);

      expect(detail.occurrenceSlugs).toEqual([detail.slug]);
    });
  });

  // `filter=hosting` honours `to` alone, as an upper bound on the start: the
  // wizard's "same as last time" asks for `to=now`. Both arms of the OR carry
  // the bound, or every future co-hosted date would come back onto the page.
  describe('hosting list upper bound', () => {
    const to = '2026-09-11T12:00:00.000Z';

    const hostingWhereFor = async (options: {
      from?: string;
      to?: string;
    }): Promise<unknown> => {
      await service.list('host-1', 'hosting', 1, options);
      const [findOptions] = events.find.mock.calls[0] as [{ where: unknown }];
      return findOptions.where;
    };

    beforeEach(() => {
      cohosts.find.mockResolvedValue([{ eventId: 'cohosted-1' }]);
    });

    it('bounds the start on both the hosted and the co-hosted arm', async () => {
      await expect(hostingWhereFor({ to })).resolves.toEqual([
        { hostId: 'host-1', startAt: LessThanOrEqual(new Date(to)) },
        { id: In(['cohosted-1']), startAt: LessThanOrEqual(new Date(to)) },
      ]);
    });

    it('leaves the list unbounded without `to`, whatever `from` says', async () => {
      await expect(hostingWhereFor({ from: to })).resolves.toEqual([
        { hostId: 'host-1' },
        { id: In(['cohosted-1']) },
      ]);
    });

    it('ignores an unparseable `to`', async () => {
      await expect(hostingWhereFor({ to: 'not a date' })).resolves.toEqual([
        { hostId: 'host-1' },
        { id: In(['cohosted-1']) },
      ]);
    });
  });

  // `Event.showAttendeeCount` on the LIST path (`summarize`). A host who turned
  // the count off (the `care` family's default) hid "3 going" from every
  // card, so a browse row must carry neither the headcount nor the seat tally
  // for anyone who is not an organiser. The host and co-hosts keep the real
  // numbers, the co-hosts through one batched co-host lookup per page.
  // `isFull` is a boolean and still states whether the gathering is full. The
  // `hosting` branch is the fixture's main way in because it reads its rows
  // from `events.find`; every list branch funnels through the same
  // `summarize`. `hosting` already holds the viewer's co-host roster and
  // hands it to `summarize`, so the batched lookup is exercised through
  // `saved` (rows from `bookmarks.listSaved`).
  describe('list rows honour a hidden going count', () => {
    const HOST_ID = 'host-1';
    const COHOST_ID = 'cohost-1';
    const VIEWER_ID = 'viewer-1';

    const listedGathering = (overrides: Partial<Event>): Event =>
      ({
        id: 'listed-1',
        slug: 'listed-gathering',
        title: 'Listed gathering',
        hostId: HOST_ID,
        startAt: new Date(Date.now() + 3_600_000),
        endAt: null,
        timezone: 'Europe/Lisbon',
        venue: null,
        isOnline: false,
        coverImageUrl: null,
        visibility: EventVisibility.Public,
        status: EventStatus.Published,
        capacity: 4,
        communityId: null,
        listingId: null,
        neighbourhood: null,
        eventType: null,
        gatheringFamily: GatheringFamily.Care,
        formatDetails: {},
        cost: null,
        themes: [],
        costKind: null,
        seriesId: null,
        seriesIndex: null,
        showAttendeeCount: true,
        ...overrides,
      }) as unknown as Event;

    // `summarize`'s one grouped tally: three members going, one of them with
    // a plus-one, so four seats taken against a capacity of four.
    const goingTallyQueryBuilder = () => {
      const queryBuilder: Record<string, jest.Mock> = {};
      for (const method of [
        'select',
        'addSelect',
        'where',
        'andWhere',
        'groupBy',
      ]) {
        queryBuilder[method] = jest.fn().mockReturnValue(queryBuilder);
      }
      queryBuilder.getRawMany = jest
        .fn()
        .mockResolvedValue([{ eventId: 'listed-1', count: '3', seats: '4' }]);
      return queryBuilder;
    };

    const listedRowFor = async (
      viewerId: string,
      overrides: Partial<Event>,
      filter: 'hosting' | 'saved' = 'hosting',
    ) => {
      events.find.mockResolvedValue([listedGathering(overrides)]);
      bookmarks.listSaved.mockResolvedValue([listedGathering(overrides)]);
      rsvps.createQueryBuilder.mockImplementation(goingTallyQueryBuilder);
      const rows = await service.list(viewerId, filter, 1);
      expect(rows).toHaveLength(1);
      return rows[0]!;
    };

    it('withholds both tallies from a viewer who is not the host when the count is hidden', async () => {
      const row = await listedRowFor(VIEWER_ID, { showAttendeeCount: false });
      expect(row.goingCount).toBeNull();
      expect(row.seatsTaken).toBeNull();
      expect(row.isFull).toBe(true);
    });

    it('gives the host the real tallies on a gathering whose count is hidden', async () => {
      const row = await listedRowFor(HOST_ID, { showAttendeeCount: false });
      expect(row.goingCount).toBe(3);
      expect(row.seatsTaken).toBe(4);
      expect(row.isFull).toBe(true);
    });

    it('gives a co-host the real tallies on a gathering whose count is hidden', async () => {
      cohosts.find.mockResolvedValue([
        { eventId: 'listed-1', userId: COHOST_ID },
      ]);
      const row = await listedRowFor(
        COHOST_ID,
        { showAttendeeCount: false },
        'saved',
      );
      expect(row.goingCount).toBe(3);
      expect(row.seatsTaken).toBe(4);
      expect(row.isFull).toBe(true);
      // ONE batched lookup for the whole page, scoped to the hidden rows.
      expect(cohosts.find).toHaveBeenCalledTimes(1);
      expect(cohosts.find).toHaveBeenCalledWith({
        where: { eventId: In(['listed-1']), userId: COHOST_ID },
      });
    });

    it('reuses the hosting roster for a co-host and asks once', async () => {
      cohosts.find.mockResolvedValue([
        { eventId: 'listed-1', userId: COHOST_ID },
      ]);
      const row = await listedRowFor(COHOST_ID, { showAttendeeCount: false });
      expect(row.goingCount).toBe(3);
      expect(row.seatsTaken).toBe(4);
      // The only read is the `hosting` branch's own roster.
      expect(cohosts.find).toHaveBeenCalledTimes(1);
      expect(cohosts.find).toHaveBeenCalledWith({
        where: { userId: COHOST_ID },
      });
    });

    it('withholds the tallies on the hosting list from a viewer outside the roster', async () => {
      cohosts.find.mockResolvedValue([
        { eventId: 'another-event', userId: VIEWER_ID },
      ]);
      const row = await listedRowFor(VIEWER_ID, { showAttendeeCount: false });
      expect(row.goingCount).toBeNull();
      expect(row.seatsTaken).toBeNull();
      expect(cohosts.find).toHaveBeenCalledTimes(1);
    });

    it('asks nothing about co-hosts when no row on the page hides its count', async () => {
      await listedRowFor(VIEWER_ID, { showAttendeeCount: true }, 'saved');
      expect(cohosts.find).not.toHaveBeenCalled();
    });

    it('gives every viewer the real tallies when the count is shown', async () => {
      const row = await listedRowFor(VIEWER_ID, { showAttendeeCount: true });
      expect(row.goingCount).toBe(3);
      expect(row.seatsTaken).toBe(4);
      expect(row.isFull).toBe(true);
    });

    it('withholds the tallies when the host erased their account', async () => {
      const row = await listedRowFor(VIEWER_ID, {
        hostId: null,
        showAttendeeCount: false,
      });
      expect(row.goingCount).toBeNull();
      expect(row.seatsTaken).toBeNull();
    });
  });

  describe('guest communities (2026-10-08)', () => {
    describe('lead moves', () => {
      it('drops the guest row of the community that becomes the lead, inside the update transaction', async () => {
        events.findOne.mockResolvedValue(editableEvent());
        membership.assertOwnerOrModBySlug.mockResolvedValue('community-9');

        await service.update('x', 'u1', { communitySlug: 'queer-devs' });

        expect(transactionDelete).toHaveBeenCalledWith(EventCommunity, {
          eventId: 'e1',
          communityId: 'community-9',
        });
        // The delete follows the event save, whose write holds the event row
        // lock a racing guest invite also waits on.
        expect(events.save.mock.invocationCallOrder[0]).toBeLessThan(
          transactionDelete.mock.invocationCallOrder[0]!,
        );
      });

      it('leaves every guest in place when the lead is cleared', async () => {
        events.findOne.mockResolvedValue({
          ...editableEvent(),
          communityId: 'community-9',
        });

        await service.update('x', 'u1', { communitySlug: null });

        expect(transactionDelete).not.toHaveBeenCalled();
      });

      it('deletes nothing when the same lead is sent again', async () => {
        events.findOne.mockResolvedValue({
          ...editableEvent(),
          communityId: 'community-9',
        });
        membership.slugById.mockResolvedValue('queer-devs');

        await service.update('x', 'u1', { communitySlug: 'queer-devs' });

        expect(transactionDelete).not.toHaveBeenCalled();
      });
    });

    describe('detail guestCommunities', () => {
      const hostedEvent = () => ({
        ...editableEvent(),
        hostId: 'host',
        communityId: 'community-9',
      });
      const tierRef = (id: string, accessTier: AccessTier) => ({
        id,
        parentId: null,
        slug: `${id}-slug`,
        name: `${id} name`,
        accessTier,
        avatarImageUrl: `https://images.example/${id}.jpg`,
      });

      beforeEach(() => {
        events.findOne.mockResolvedValue(hostedEvent());
        membership.hostingRefById.mockResolvedValue({
          slug: 'queer-devs',
          name: 'Queer Devs',
          accessTier: AccessTier.Public,
          avatarImageUrl: null,
        });
      });

      it('lists accepted guests in invite order, reading accepted rows only', async () => {
        eventCommunities.find.mockResolvedValue([
          { id: 'row-1', communityId: 'guest-a' },
          { id: 'row-2', communityId: 'guest-b' },
        ]);
        membership.tierRefsByIds.mockResolvedValue(
          new Map([
            ['guest-a', tierRef('guest-a', AccessTier.Public)],
            ['guest-b', tierRef('guest-b', AccessTier.Request)],
          ]),
        );
        membership.effectiveRolesFor.mockResolvedValue(
          new Map([['guest-b', RosterRole.Mod]]),
        );

        const detail = await service.getBySlug('x', 'stranger');

        expect(eventCommunities.find).toHaveBeenCalledWith({
          where: { eventId: 'e1', status: EventCommunityStatus.Accepted },
          order: { createdAt: 'ASC' },
          select: { id: true, communityId: true },
        });
        expect(detail.guestCommunities).toEqual([
          {
            id: 'row-1',
            slug: 'guest-a-slug',
            name: 'guest-a name',
            accessTier: AccessTier.Public,
            avatarImageUrl: 'https://images.example/guest-a.jpg',
            viewerManages: false,
          },
          {
            id: 'row-2',
            slug: 'guest-b-slug',
            name: 'guest-b name',
            accessTier: AccessTier.Request,
            avatarImageUrl: 'https://images.example/guest-b.jpg',
            viewerManages: true,
          },
        ]);
      });

      it('drops a private guest for a viewer off its roster who does not organise', async () => {
        eventCommunities.find.mockResolvedValue([
          { id: 'row-1', communityId: 'guest-private' },
        ]);
        membership.tierRefsByIds.mockResolvedValue(
          new Map([
            ['guest-private', tierRef('guest-private', AccessTier.Private)],
          ]),
        );

        const detail = await service.getBySlug('x', 'stranger');

        expect(detail.guestCommunities).toEqual([]);
        // Co-hosted still reads true: a boolean that names no guest.
        expect(detail.isCoHosted).toBe(true);
      });

      it('marks the detail co-hosted when an accepted guest is shown', async () => {
        eventCommunities.find.mockResolvedValue([
          { id: 'row-1', communityId: 'guest-a' },
        ]);
        membership.tierRefsByIds.mockResolvedValue(
          new Map([['guest-a', tierRef('guest-a', AccessTier.Public)]]),
        );

        const detail = await service.getBySlug('x', 'stranger');

        expect(detail.isCoHosted).toBe(true);
      });

      it('names a private guest to a plain member of it', async () => {
        eventCommunities.find.mockResolvedValue([
          { id: 'row-1', communityId: 'guest-private' },
        ]);
        membership.tierRefsByIds.mockResolvedValue(
          new Map([
            ['guest-private', tierRef('guest-private', AccessTier.Private)],
          ]),
        );
        membership.effectiveRolesFor.mockResolvedValue(
          new Map([['guest-private', RosterRole.Member]]),
        );

        const detail = await service.getBySlug('x', 'member');

        expect(detail.guestCommunities).toEqual([
          expect.objectContaining({
            slug: 'guest-private-slug',
            viewerManages: false,
          }),
        ]);
      });

      it('names a private guest to the organisers', async () => {
        eventCommunities.find.mockResolvedValue([
          { id: 'row-1', communityId: 'guest-private' },
        ]);
        membership.tierRefsByIds.mockResolvedValue(
          new Map([
            ['guest-private', tierRef('guest-private', AccessTier.Private)],
          ]),
        );

        const detail = await service.getBySlug('x', 'host');

        expect(detail.guestCommunities).toHaveLength(1);
      });

      it('carries an empty list and reads nothing more when there are no accepted guests', async () => {
        const detail = await service.getBySlug('x', 'stranger');

        expect(detail.guestCommunities).toEqual([]);
        expect(detail.isCoHosted).toBe(false);
        expect(membership.tierRefsByIds).not.toHaveBeenCalled();
      });
    });

    describe('listUpcomingByCommunity', () => {
      const LISTED_COMMUNITY_ID = 'listed-community';

      const upcomingRow = (overrides: Partial<Event>): Event =>
        ({
          id: 'upcoming-1',
          slug: 'upcoming-gathering',
          title: 'Upcoming gathering',
          hostId: 'host-1',
          startAt: new Date(Date.now() + 3_600_000),
          endAt: null,
          timezone: 'Europe/Lisbon',
          venue: null,
          isOnline: false,
          coverImageUrl: null,
          visibility: EventVisibility.Public,
          status: EventStatus.Published,
          capacity: null,
          communityId: LISTED_COMMUNITY_ID,
          listingId: null,
          runByListingId: null,
          neighbourhood: null,
          eventType: null,
          gatheringFamily: GatheringFamily.Care,
          formatDetails: {},
          cost: null,
          themes: [],
          costKind: null,
          seriesId: null,
          seriesIndex: null,
          showAttendeeCount: true,
          ...overrides,
        }) as unknown as Event;

      // `summarize`'s grouped tally: nobody going yet.
      const emptyTallyQueryBuilder = () => {
        const queryBuilder: Record<string, jest.Mock> = {};
        for (const method of [
          'select',
          'addSelect',
          'where',
          'andWhere',
          'groupBy',
        ]) {
          queryBuilder[method] = jest.fn().mockReturnValue(queryBuilder);
        }
        queryBuilder.getRawMany = jest.fn().mockResolvedValue([]);
        return queryBuilder;
      };

      const runLane = async (rows: Event[], viewerId = 'viewer-1') => {
        const { queryBuilder, recordedWhereCalls } =
          recordingListQueryBuilder();
        queryBuilder.getMany = jest.fn().mockResolvedValue(rows);
        events.createQueryBuilder.mockReturnValue(queryBuilder);
        rsvps.createQueryBuilder.mockImplementation(emptyTallyQueryBuilder);
        const lane = await service.listUpcomingByCommunity(
          LISTED_COMMUNITY_ID,
          viewerId,
          5,
        );
        return { lane, recordedWhereCalls };
      };

      const leadRef = (accessTier: AccessTier) => ({
        id: 'lead-community',
        parentId: null,
        slug: 'queerpulse-social',
        name: 'QueerPulse Social',
        accessTier,
        avatarImageUrl: null,
      });

      it('reads the gatherings the community leads or joined as an accepted guest', async () => {
        const { recordedWhereCalls } = await runLane([]);

        const hostingCall = recordedWhereCalls.find((call) =>
          call.clause.includes(':communityId'),
        );
        expect(hostingCall?.clause).toContain('e.community_id = :communityId');
        expect(hostingCall?.clause).toContain(
          `"upcoming_guest"."status" = 'accepted'`,
        );
        expect(hostingCall?.clause).toContain(
          '"upcoming_guest"."event_id" = "e"."id"',
        );
        expect(hostingCall?.clause).toContain(
          '"upcoming_guest"."community_id" = :communityId',
        );
        expect(hostingCall?.clause).not.toMatch(/\.communityId|"communityId"/);
        expect(hostingCall?.parameters).toEqual({
          communityId: LISTED_COMMUNITY_ID,
        });
      });

      it('marks a led gathering as lead with no lead community', async () => {
        const { lane } = await runLane([upcomingRow({})]);

        expect(lane[0]).toEqual(
          expect.objectContaining({
            slug: 'upcoming-gathering',
            hostedAs: 'lead',
            leadCommunity: null,
            communityId: LISTED_COMMUNITY_ID,
          }),
        );
      });

      it('names a listed lead on a guest gathering', async () => {
        membership.tierRefsByIds.mockResolvedValue(
          new Map([['lead-community', leadRef(AccessTier.Public)]]),
        );

        const { lane } = await runLane([
          upcomingRow({ communityId: 'lead-community' }),
        ]);

        expect(lane[0]).toEqual(
          expect.objectContaining({
            hostedAs: 'guest',
            leadCommunity: {
              slug: 'queerpulse-social',
              name: 'QueerPulse Social',
            },
            communityId: 'lead-community',
          }),
        );
      });

      it('withholds a private lead, its id included, from a viewer off its roster', async () => {
        membership.tierRefsByIds.mockResolvedValue(
          new Map([['lead-community', leadRef(AccessTier.Private)]]),
        );

        const { lane } = await runLane([
          upcomingRow({ communityId: 'lead-community' }),
        ]);

        expect(lane[0]).toEqual(
          expect.objectContaining({
            hostedAs: 'guest',
            leadCommunity: null,
            communityId: null,
          }),
        );
        expect(membership.effectiveRolesFor).toHaveBeenCalledWith(
          [leadRef(AccessTier.Private)],
          'viewer-1',
        );
      });

      it('names a private lead to the gathering host', async () => {
        membership.tierRefsByIds.mockResolvedValue(
          new Map([['lead-community', leadRef(AccessTier.Private)]]),
        );

        const { lane } = await runLane(
          [upcomingRow({ communityId: 'lead-community' })],
          'host-1',
        );

        expect(lane[0]?.leadCommunity).toEqual({
          slug: 'queerpulse-social',
          name: 'QueerPulse Social',
        });
      });

      it('names a private lead to a member of it', async () => {
        membership.tierRefsByIds.mockResolvedValue(
          new Map([['lead-community', leadRef(AccessTier.Private)]]),
        );
        membership.effectiveRolesFor.mockResolvedValue(
          new Map([['lead-community', RosterRole.Member]]),
        );

        const { lane } = await runLane([
          upcomingRow({ communityId: 'lead-community' }),
        ]);

        expect(lane[0]?.leadCommunity).toEqual({
          slug: 'queerpulse-social',
          name: 'QueerPulse Social',
        });
      });

      it('names a private lead, its id kept, to a co-host off its roster', async () => {
        membership.tierRefsByIds.mockResolvedValue(
          new Map([['lead-community', leadRef(AccessTier.Private)]]),
        );
        cohosts.find.mockResolvedValue([{ eventId: 'upcoming-1' }]);

        const { lane } = await runLane([
          upcomingRow({ communityId: 'lead-community' }),
        ]);

        expect(lane[0]).toEqual(
          expect.objectContaining({
            hostedAs: 'guest',
            leadCommunity: {
              slug: 'queerpulse-social',
              name: 'QueerPulse Social',
            },
            communityId: 'lead-community',
          }),
        );
        expect(cohosts.find).toHaveBeenCalledWith({
          where: { userId: 'viewer-1', eventId: In(['upcoming-1']) },
          select: { eventId: true },
        });
      });
    });
  });

  // Hidden event communities: the upcoming browse leaves out an event whose
  // every hosting community the viewer hid, read through one raw query on the
  // events repository's manager. No other branch reads the hidden list.
  describe('hidden event communities filter', () => {
    const HIDDEN_IDS_SQL =
      'SELECT "community_id" FROM "hidden_event_communities" WHERE "user_id" = $1';

    const hiddenPredicateCalls = (recordedWhereCalls: RecordedWhereCall[]) =>
      recordedWhereCalls.filter((call) =>
        call.clause.includes(':...eventRead_e_hiddenCommunityIds'),
      );

    const runUpcoming = async (options?: { includeHidden?: boolean }) => {
      const { queryBuilder, recordedWhereCalls } = recordingListQueryBuilder();
      events.createQueryBuilder.mockReturnValue(queryBuilder);
      await service.list('viewer-1', 'upcoming', 1, options);
      return recordedWhereCalls;
    };

    it('drops events whose every hosting community the viewer hid', async () => {
      events.manager.query.mockResolvedValue([{ community_id: 'c-1' }]);

      const recordedWhereCalls = await runUpcoming();

      expect(events.manager.query).toHaveBeenCalledTimes(1);
      expect(events.manager.query).toHaveBeenCalledWith(HIDDEN_IDS_SQL, [
        'viewer-1',
      ]);
      const hiddenCalls = hiddenPredicateCalls(recordedWhereCalls);
      expect(hiddenCalls).toHaveLength(1);
      expect(hiddenCalls[0]!.clause).toContain('"hidden_guest"');
      expect(hiddenCalls[0]!.clause).toContain('"hidden_any_guest"');
      expect(hiddenCalls[0]!.parameters).toEqual({
        eventRead_e_hiddenCommunityIds: ['c-1'],
      });
    });

    it('adds no predicate when the viewer hides nothing', async () => {
      events.manager.query.mockResolvedValue([]);

      const recordedWhereCalls = await runUpcoming();

      expect(events.manager.query).toHaveBeenCalledTimes(1);
      expect(hiddenPredicateCalls(recordedWhereCalls)).toHaveLength(0);
    });

    it('reads nothing and adds no predicate when includeHidden is set', async () => {
      events.manager.query.mockResolvedValue([{ community_id: 'c-1' }]);

      const recordedWhereCalls = await runUpcoming({ includeHidden: true });

      expect(events.manager.query).not.toHaveBeenCalled();
      expect(hiddenPredicateCalls(recordedWhereCalls)).toHaveLength(0);
    });

    it.each(['going', 'waitlisted', 'past', 'saved', 'hosting'] as const)(
      'never reads the hidden list on the %s branch',
      async (filter) => {
        events.manager.query.mockResolvedValue([{ community_id: 'c-1' }]);
        const { queryBuilder, recordedWhereCalls } =
          recordingListQueryBuilder();
        events.createQueryBuilder.mockReturnValue(queryBuilder);

        await service.list('viewer-1', filter, 1);

        expect(events.manager.query).not.toHaveBeenCalled();
        expect(hiddenPredicateCalls(recordedWhereCalls)).toHaveLength(0);
      },
    );
  });

  // Every list card names its lead community (`hostingCommunity`) from one
  // batched read per page, under the detail's private-naming rule: a private
  // lead is withheld, its id included, from a viewer who is neither an
  // organiser nor on its roster.
  describe('list cards name the hosting community', () => {
    const LEAD_ID = 'lead-community';

    const listedRow = (overrides: Partial<Event>): Event =>
      ({
        id: 'listed-1',
        slug: 'listed-gathering',
        title: 'Listed gathering',
        hostId: 'host-1',
        startAt: new Date(Date.now() + 3_600_000),
        endAt: null,
        timezone: 'Europe/Lisbon',
        venue: null,
        isOnline: false,
        coverImageUrl: null,
        visibility: EventVisibility.Public,
        status: EventStatus.Published,
        capacity: null,
        communityId: LEAD_ID,
        listingId: null,
        runByListingId: null,
        neighbourhood: null,
        eventType: null,
        gatheringFamily: GatheringFamily.Care,
        formatDetails: {},
        cost: null,
        themes: [],
        costKind: null,
        seriesId: null,
        seriesIndex: null,
        showAttendeeCount: true,
        ...overrides,
      }) as unknown as Event;

    const leadRef = (accessTier: AccessTier) => ({
      id: LEAD_ID,
      parentId: null,
      slug: 'queer-runners',
      name: 'Queer Runners Lisboa',
      accessTier,
      avatarImageUrl: null,
    });

    // `summarize`'s grouped tally: nobody going yet.
    const emptyTallyQueryBuilder = () => {
      const queryBuilder: Record<string, jest.Mock> = {};
      for (const method of [
        'select',
        'addSelect',
        'where',
        'andWhere',
        'groupBy',
      ]) {
        queryBuilder[method] = jest.fn().mockReturnValue(queryBuilder);
      }
      queryBuilder.getRawMany = jest.fn().mockResolvedValue([]);
      return queryBuilder;
    };

    const browseRowsFor = async (viewerId: string, rows: Event[]) => {
      const { queryBuilder } = recordingListQueryBuilder();
      queryBuilder.getMany = jest.fn().mockResolvedValue(rows);
      events.createQueryBuilder.mockReturnValue(queryBuilder);
      rsvps.createQueryBuilder.mockImplementation(emptyTallyQueryBuilder);
      return service.list(viewerId, 'upcoming', 1);
    };

    it('names a public lead by id, slug and name', async () => {
      membership.tierRefsByIds.mockResolvedValue(
        new Map([[LEAD_ID, leadRef(AccessTier.Public)]]),
      );

      const [card] = await browseRowsFor('viewer-1', [listedRow({})]);

      expect(card?.hostingCommunity).toEqual({
        id: LEAD_ID,
        slug: 'queer-runners',
        name: 'Queer Runners Lisboa',
      });
      expect(card?.communityId).toBe(LEAD_ID);
      expect(membership.effectiveRolesFor).not.toHaveBeenCalled();
      expect(cohosts.find).not.toHaveBeenCalled();
    });

    it('reads every lead on the page in one batched call', async () => {
      membership.tierRefsByIds.mockResolvedValue(
        new Map([[LEAD_ID, leadRef(AccessTier.Public)]]),
      );

      await browseRowsFor('viewer-1', [
        listedRow({}),
        listedRow({ id: 'listed-2', slug: 'second-gathering' }),
      ]);

      expect(membership.tierRefsByIds).toHaveBeenCalledTimes(1);
      expect(membership.tierRefsByIds).toHaveBeenCalledWith([LEAD_ID, LEAD_ID]);
    });

    it('carries no community and reads none for a gathering without a lead', async () => {
      const [card] = await browseRowsFor('viewer-1', [
        listedRow({ communityId: null }),
      ]);

      expect(card?.hostingCommunity).toBeNull();
      expect(card?.communityId).toBeNull();
      expect(membership.tierRefsByIds).not.toHaveBeenCalled();
    });

    it('withholds a private lead, its id included, from a viewer off its roster', async () => {
      membership.tierRefsByIds.mockResolvedValue(
        new Map([[LEAD_ID, leadRef(AccessTier.Private)]]),
      );

      const [card] = await browseRowsFor('viewer-1', [listedRow({})]);

      expect(card?.hostingCommunity).toBeNull();
      expect(card?.communityId).toBeNull();
      expect(membership.effectiveRolesFor).toHaveBeenCalledWith(
        [leadRef(AccessTier.Private)],
        'viewer-1',
      );
      expect(cohosts.find).toHaveBeenCalledWith({
        where: { userId: 'viewer-1', eventId: In(['listed-1']) },
        select: { eventId: true },
      });
    });

    it('names a private lead to a member of its roster', async () => {
      membership.tierRefsByIds.mockResolvedValue(
        new Map([[LEAD_ID, leadRef(AccessTier.Private)]]),
      );
      membership.effectiveRolesFor.mockResolvedValue(
        new Map([[LEAD_ID, RosterRole.Member]]),
      );

      const [card] = await browseRowsFor('viewer-1', [listedRow({})]);

      expect(card?.hostingCommunity).toEqual(
        expect.objectContaining({ id: LEAD_ID, slug: 'queer-runners' }),
      );
      expect(card?.communityId).toBe(LEAD_ID);
      expect(cohosts.find).not.toHaveBeenCalled();
    });

    it('names a private lead to the gathering host', async () => {
      membership.tierRefsByIds.mockResolvedValue(
        new Map([[LEAD_ID, leadRef(AccessTier.Private)]]),
      );

      const [card] = await browseRowsFor('host-1', [listedRow({})]);

      expect(card?.hostingCommunity).toEqual(
        expect.objectContaining({ id: LEAD_ID }),
      );
      expect(card?.communityId).toBe(LEAD_ID);
      expect(cohosts.find).not.toHaveBeenCalled();
    });

    it('names a private lead to a co-host off its roster', async () => {
      membership.tierRefsByIds.mockResolvedValue(
        new Map([[LEAD_ID, leadRef(AccessTier.Private)]]),
      );
      cohosts.find.mockResolvedValue([{ eventId: 'listed-1' }]);

      const [card] = await browseRowsFor('cohost-1', [listedRow({})]);

      expect(card?.hostingCommunity).toEqual(
        expect.objectContaining({ id: LEAD_ID }),
      );
      expect(card?.communityId).toBe(LEAD_ID);
    });

    it('reuses the hosting roster for a co-host and asks about co-hosts once', async () => {
      membership.tierRefsByIds.mockResolvedValue(
        new Map([[LEAD_ID, leadRef(AccessTier.Private)]]),
      );
      events.find.mockResolvedValue([listedRow({})]);
      cohosts.find.mockResolvedValue([
        { eventId: 'listed-1', userId: 'cohost-1' },
      ]);
      rsvps.createQueryBuilder.mockImplementation(emptyTallyQueryBuilder);

      const [card] = await service.list('cohost-1', 'hosting', 1);

      expect(card?.hostingCommunity).toEqual(
        expect.objectContaining({ id: LEAD_ID }),
      );
      expect(cohosts.find).toHaveBeenCalledTimes(1);
      expect(cohosts.find).toHaveBeenCalledWith({
        where: { userId: 'cohost-1' },
      });
    });

    it('marks a co-hosted row true and a plain row false from one batched read', async () => {
      eventCommunities.find.mockResolvedValue([
        { eventId: 'listed-1' },
        { eventId: 'listed-1' },
      ]);

      const [coHostedCard, plainCard] = await browseRowsFor('viewer-1', [
        listedRow({}),
        listedRow({ id: 'listed-2', slug: 'second-gathering' }),
      ]);

      expect(coHostedCard?.isCoHosted).toBe(true);
      expect(plainCard?.isCoHosted).toBe(false);
      expect(eventCommunities.find).toHaveBeenCalledTimes(1);
      expect(eventCommunities.find).toHaveBeenCalledWith({
        where: {
          eventId: In(['listed-1', 'listed-2']),
          status: EventCommunityStatus.Accepted,
        },
        select: { eventId: true },
      });
    });

    it('reads no guest rows for an empty page', async () => {
      const cards = await browseRowsFor('viewer-1', []);

      expect(cards).toEqual([]);
      expect(eventCommunities.find).not.toHaveBeenCalled();
    });
  });

  describe('renaming moves the link', () => {
    const historyWrites = () =>
      (transactionQuery.mock.calls as Array<[string, unknown[]]>).filter(
        ([sql]) => sql.includes('"event_slug_history"'),
      );

    it('gives a renamed event a slug built from its new title and keeps the old one', async () => {
      events.findOne.mockResolvedValue({
        ...editableEvent(),
        slug: 'queerpulse-live',
        title: 'QueerPulse Live',
      });

      const detail = await service.update('queerpulse-live', 'u1', {
        title: 'QueerPulse GameNight',
      });

      expect(detail.slug).toBe('queerpulse-gamenight');
      const [insertHistory] = historyWrites();
      expect(insertHistory?.[0]).toContain('INSERT INTO "event_slug_history"');
      expect(insertHistory?.[1]).toEqual(['queerpulse-live', 'e1']);
      expect(transactionQuery).toHaveBeenCalledWith(
        expect.stringContaining('UPDATE "saved_item"'),
        ['queerpulse-live', 'queerpulse-gamenight'],
      );
    });

    it('keeps the link when the new title builds the same slug', async () => {
      events.findOne.mockResolvedValue({
        ...editableEvent(),
        slug: 'queerpulse-live',
        title: 'QueerPulse Live',
      });

      const detail = await service.update('queerpulse-live', 'u1', {
        title: 'QueerPulse: LIVE!',
      });

      expect(detail.slug).toBe('queerpulse-live');
      expect(historyWrites()).toHaveLength(0);
    });

    it('moves the link of an event renamed before links followed the title', async () => {
      events.findOne.mockResolvedValue({
        ...editableEvent(),
        slug: 'queerpulse-live',
        title: 'QueerPulse GameNight',
      });

      const detail = await service.update('queerpulse-live', 'u1', {
        title: 'QueerPulse GameNight',
      });

      expect(detail.slug).toBe('queerpulse-gamenight');
      const [insertHistory] = historyWrites();
      expect(insertHistory?.[1]).toEqual(['queerpulse-live', 'e1']);
    });

    it('never hands out a slug another event answers to as an old link', async () => {
      events.findOne.mockResolvedValue({
        ...editableEvent(),
        slug: 'queerpulse-live',
        title: 'QueerPulse Live',
      });
      // The transaction manager reads history through the events mock.
      events.exists.mockImplementation(
        (findOptions?: { where?: { slug?: string; eventId?: unknown } }) =>
          Promise.resolve(
            findOptions?.where?.eventId !== undefined &&
              findOptions.where.slug === 'game-night',
          ),
      );

      const detail = await service.update('queerpulse-live', 'u1', {
        title: 'Game Night',
      });

      expect(detail.slug).toMatch(/^game-night-[0-9a-f]{6}$/);
    });

    it('resolves an old link to the event under its current slug', async () => {
      events.findOne.mockImplementation(
        (findOptions?: { where?: { slug?: string; id?: string } }) =>
          Promise.resolve(
            findOptions?.where?.id === 'e1'
              ? { ...editableEvent(), slug: 'queerpulse-gamenight' }
              : null,
          ),
      );
      slugHistory.findOne.mockResolvedValue({
        slug: 'queerpulse-live',
        eventId: 'e1',
      });

      const detail = await service.update('queerpulse-live', 'u1', {
        description: 'Bring a friend',
      });

      expect(detail.slug).toBe('queerpulse-gamenight');
    });
  });

  describe('Pulse Live rules', () => {
    let manager: {
      query: jest.Mock;
      save: (entity: unknown, entityLike: Event) => Event;
      getRepository: () => unknown;
      delete: jest.Mock;
    };
    let isTransactionRolledBack: boolean;

    const quizEvent = (overrides: Record<string, unknown> = {}) => ({
      ...editableEvent(),
      gatheringFamily: GatheringFamily.Meet,
      eventType: 'quiz',
      formatDetails: { isAdultsOnly: true },
      ...overrides,
    });

    beforeEach(() => {
      isTransactionRolledBack = false;
      manager = {
        query: jest.fn().mockResolvedValue([{ exists: false }]),
        save: (_entity: unknown, entityLike: Event) => events.save(entityLike),
        getRepository: () => events,
        delete: transactionDelete,
      };
      (events.manager as unknown as { query: jest.Mock }).query = manager.query;
      events.manager.transaction.mockImplementation(
        async (runInTransaction: (transactionManager: unknown) => unknown) => {
          try {
            return await runInTransaction(manager);
          } catch (error) {
            isTransactionRolledBack = true;
            throw error;
          }
        },
      );
    });

    const readRefusal = async (
      attempt: Promise<unknown>,
    ): Promise<{ status: number; body: Record<string, unknown> }> => {
      try {
        await attempt;
      } catch (error) {
        const refusal = error as {
          getStatus: () => number;
          getResponse: () => Record<string, unknown>;
        };
        return { status: refusal.getStatus(), body: refusal.getResponse() };
      }
      throw new Error('Expected the call to be refused');
    };

    it('keeps the 18+ flag when a meet event is a quiz', async () => {
      await service.create('host-1', {
        title: 'Quiz night',
        description: 'Teams and trivia.',
        startAt: '2099-01-01T18:00:00.000Z',
        timezone: 'Europe/Lisbon',
        gatheringFamily: GatheringFamily.Meet,
        eventType: 'quiz',
        formatDetails: { isAdultsOnly: true },
      });

      const created = events.create.mock.calls[0]![0];
      expect(created.formatDetails).toEqual({ isAdultsOnly: true });
    });

    it('drops the 18+ flag when a quiz event changes format', async () => {
      events.findOne.mockResolvedValue(quizEvent());

      await service.update('x', 'u1', { eventType: 'karaoke' });

      expect(events.save).toHaveBeenCalledWith(
        expect.objectContaining({ formatDetails: null }),
      );
    });

    it('refuses to drop the 18+ flag while the quiz holds an adults round', async () => {
      events.findOne.mockResolvedValue(quizEvent());
      manager.query.mockResolvedValue([{ exists: true }]);

      const refusal = await readRefusal(
        service.update('x', 'u1', { formatDetails: { isAdultsOnly: false } }),
      );

      expect(refusal.status).toBe(409);
      expect(refusal.body.code).toBe('quizshow_quiz_has_adults_rounds');
      expect(events.save).not.toHaveBeenCalled();
    });

    it('checks every occurrence of a series edit', async () => {
      events.findOne.mockResolvedValue(
        quizEvent({ seriesId: 'series-1', seriesIndex: 0 }),
      );
      events.find.mockResolvedValue([
        quizEvent({
          id: 'e2',
          slug: 'x-2',
          seriesId: 'series-1',
          seriesIndex: 1,
        }),
      ]);
      manager.query
        .mockResolvedValueOnce([{ exists: false }])
        .mockResolvedValueOnce([{ exists: true }]);

      const refusal = await readRefusal(
        service.update('x', 'u1', { eventType: 'karaoke' }, 'future'),
      );

      expect(refusal.body.code).toBe('quizshow_quiz_has_adults_rounds');
      expect(manager.query).toHaveBeenCalledTimes(2);
      expect(isTransactionRolledBack).toBe(true);
    });

    it('announces one cancellation for every occurrence it took down', async () => {
      events.findOne.mockResolvedValue({
        ...editableEvent(),
        seriesId: 'series-1',
        seriesIndex: 0,
      });
      events.find.mockResolvedValue([
        { ...editableEvent(), id: 'e2', slug: 'x-2', seriesIndex: 1 },
      ]);

      await service.cancel('x', 'u1', 'future');

      expect(eventEmitter.emit).toHaveBeenCalledTimes(1);
      expect(eventEmitter.emit).toHaveBeenCalledWith(EVENT_CANCELLED, {
        eventIds: ['e1', 'e2'],
      });
    });

    it('serves a null Pulse Live block to a viewer without an early-access grant', async () => {
      events.findOne.mockResolvedValue(editableEvent());

      const detail = await service.getBySlug('x', 'u1');

      expect(detail.quizshow).toBeNull();
      // Only the grant read runs: the mock answers it with no grant, so the
      // summary read is skipped.
      expect(manager.query).toHaveBeenCalledTimes(1);
      expect(manager.query).toHaveBeenCalledWith(
        expect.stringContaining('"feature_early_access_grants"'),
        ['u1', 'quizshow'],
      );
    });
  });

  // `GET /profiles/:slug/events`. One base query (the member's hosted and
  // co-hosted events, published, moderation- and block-filtered, and
  // audience-gated for a visitor) is cloned into the two inner series-fold
  // queries (upcoming, then past), and each inner query feeds an outer one
  // that orders and caps the folded ids. The stub records every clause each
  // builder inherits and adds, so a test reads back exactly what each query
  // asked Postgres for.
  describe('listForMemberProfile', () => {
    const MEMBER_ID = 'member-1';
    const VISITOR_ID = 'visitor-1';
    // The owner's tier list as the `profileOwner` surface renders it.
    const OWNER_TIERS_SQL = `"e"."visibility" IN ('${EventVisibility.Public}', '${EventVisibility.Members}', '${EventVisibility.Network}', '${EventVisibility.Community}')`;

    interface RecordedProfileQuery {
      alias: string;
      whereCalls: RecordedWhereCall[];
      orderCalls: Array<[string, string]>;
      takeCalls: number[];
      selectCalls: Array<[string, string]>;
      distinctOnCalls: string[][];
      setParametersCalls: Array<Record<string, unknown>>;
    }

    // `events.createQueryBuilder` hands out the base first, then one outer
    // builder per list (upcoming, then past). `rowsByOuter[0]` answers the
    // upcoming outer query and `rowsByOuter[1]` the past one. An inner
    // (cloned) builder's `getQuery` answers `INNER_QUERY_<n>`, numbered in
    // clone order, and its `getParameters` merges every parameter its
    // clauses bound plus every `setParameter` (the read scope's marker).
    const profileEventsQueryBuilders = (rowsByOuter: Event[][] = [[], []]) => {
      const clones: RecordedProfileQuery[] = [];
      const outers: RecordedProfileQuery[] = [];
      const build = (
        alias: string,
        inheritedWhereCalls: RecordedWhereCall[],
        inheritedSetParameters: Record<string, unknown> = {},
      ) => {
        const setParameters: Record<string, unknown> = {
          ...inheritedSetParameters,
        };
        const recorded: RecordedProfileQuery = {
          alias,
          whereCalls: [...inheritedWhereCalls],
          orderCalls: [],
          takeCalls: [],
          selectCalls: [],
          distinctOnCalls: [],
          setParametersCalls: [],
        };
        const queryBuilder: Record<string, jest.Mock> = {};
        for (const method of ['where', 'andWhere']) {
          queryBuilder[method] = jest.fn(
            (clause: unknown, parameters: unknown) => {
              if (typeof clause === 'string') {
                recorded.whereCalls.push({
                  clause,
                  parameters:
                    parameters && typeof parameters === 'object'
                      ? (parameters as Record<string, unknown>)
                      : {},
                });
              }
              return queryBuilder;
            },
          );
        }
        for (const method of ['orderBy', 'addOrderBy']) {
          queryBuilder[method] = jest.fn(
            (column: string, direction: string) => {
              recorded.orderCalls.push([column, direction]);
              return queryBuilder;
            },
          );
        }
        queryBuilder.take = jest.fn((count: number) => {
          recorded.takeCalls.push(count);
          return queryBuilder;
        });
        queryBuilder.select = jest.fn(
          (selection: string, aliasName: string) => {
            recorded.selectCalls.push([selection, aliasName]);
            return queryBuilder;
          },
        );
        queryBuilder.distinctOn = jest.fn((expressions: string[]) => {
          recorded.distinctOnCalls.push(expressions);
          return queryBuilder;
        });
        queryBuilder.setParameters = jest.fn(
          (parameters: Record<string, unknown>) => {
            recorded.setParametersCalls.push(parameters);
            return queryBuilder;
          },
        );
        queryBuilder.setParameter = jest.fn((name: string, value: unknown) => {
          setParameters[name] = value;
          return queryBuilder;
        });
        queryBuilder.clone = jest.fn(() => {
          const child = build(
            recorded.alias,
            recorded.whereCalls,
            setParameters,
          );
          clones.push(child.recorded);
          return child.queryBuilder;
        });
        queryBuilder.getQuery = jest.fn(
          () => `INNER_QUERY_${clones.indexOf(recorded)}`,
        );
        queryBuilder.getParameters = jest.fn(
          () =>
            Object.assign(
              {},
              setParameters,
              ...recorded.whereCalls.map((call) => call.parameters),
            ) as Record<string, unknown>,
        );
        queryBuilder.getMany = jest.fn(() =>
          Promise.resolve(rowsByOuter[outers.indexOf(recorded)] ?? []),
        );
        return { queryBuilder, recorded };
      };
      const base = build('e', []);
      let hasHandedOutBase = false;
      const createQueryBuilder = jest.fn((alias: string) => {
        if (!hasHandedOutBase) {
          hasHandedOutBase = true;
          base.recorded.alias = alias;
          return base.queryBuilder;
        }
        const outer = build(alias, []);
        outers.push(outer.recorded);
        return outer.queryBuilder;
      });
      return {
        createQueryBuilder,
        queryBuilder: base.queryBuilder,
        base: base.recorded,
        clones,
        outers,
      };
    };

    const listedRow = (id: string, hostId: string | null): Event =>
      ({ id, slug: `${id}-slug`, hostId }) as unknown as Event;

    // `summarize` is covered by the list tests above. Here it only has to
    // hand back one card per row, in order, so the split and the role
    // mapping are what the assertions read.
    const spyOnSummarize = () =>
      jest
        .spyOn(
          service as unknown as {
            summarize: (
              rows: Event[],
              viewerId: string,
              knownCohostedIds?: ReadonlySet<string>,
            ) => Promise<EventSummary[]>;
          },
          'summarize',
        )
        .mockImplementation((rows: Event[]) =>
          Promise.resolve(
            rows.map((row) => ({ slug: row.slug }) as unknown as EventSummary),
          ),
        );

    const runFor = async (viewerId: string, rowsByOuter?: Event[][]) => {
      const stub = profileEventsQueryBuilders(rowsByOuter);
      events.createQueryBuilder.mockImplementation(stub.createQueryBuilder);
      const response = await service.listForMemberProfile(MEMBER_ID, viewerId);
      return { ...stub, response };
    };

    it('asks for hosted or co-hosted events in one predicate', async () => {
      const { base } = await runFor(VISITOR_ID);

      const memberClause = base.whereCalls[0]!;
      const collapsedClause = memberClause.clause.replace(/\s+/g, ' ');
      expect(collapsedClause).toMatch(/^e\.id IN \( SELECT /);
      expect(collapsedClause).toContain(
        'SELECT "member_hosted_event"."id" FROM "events" "member_hosted_event" WHERE "member_hosted_event"."host_id" = :memberId UNION SELECT',
      );
      expect(collapsedClause).toContain(
        'SELECT "member_cohosted_event"."event_id" FROM "event_cohosts" "member_cohosted_event" WHERE "member_cohosted_event"."user_id" = :memberId',
      );
      expect(collapsedClause).not.toContain(' OR ');
      expect(collapsedClause).not.toContain('EXISTS');
      expect(memberClause.parameters).toEqual({ memberId: MEMBER_ID });
    });

    it('reads no co-host rows ahead of the query', async () => {
      await runFor(VISITOR_ID);
      await runFor(MEMBER_ID);

      expect(cohosts.find).not.toHaveBeenCalled();
    });

    it('keeps published events only', async () => {
      const { base } = await runFor(VISITOR_ID);

      expect(
        base.whereCalls.some((call) =>
          call.clause.includes(`"e"."status" = '${EventStatus.Published}'`),
        ),
      ).toBe(true);
    });

    it('drops events whose host and the viewer blocked each other', async () => {
      const { queryBuilder } = await runFor(VISITOR_ID);

      expect(blockFilter.excludeBlocked).toHaveBeenCalledTimes(1);
      expect(blockFilter.excludeBlocked).toHaveBeenCalledWith(
        queryBuilder,
        VISITOR_ID,
        '"e"."host_id"',
      );
    });

    it('drops moderator takedowns', async () => {
      const { base } = await runFor(VISITOR_ID);

      const moderationCalls = base.whereCalls.filter((call) =>
        call.clause.includes('"content_moderation"'),
      );
      expect(moderationCalls).toHaveLength(1);
      expect(moderationCalls[0]!.clause).toContain(
        `"e_moderation"."subject_type" = 'event'`,
      );
    });

    it('keeps events from communities the viewer hid', async () => {
      events.manager.query.mockResolvedValue([{ community_id: 'c-1' }]);

      const { base, clones, outers } = await runFor(VISITOR_ID);

      expect(events.manager.query).not.toHaveBeenCalled();
      for (const recorded of [base, ...clones, ...outers]) {
        expect(
          recorded.whereCalls.filter((call) =>
            call.clause.includes('hiddenCommunityIds'),
          ),
        ).toHaveLength(0);
      }
    });

    it("applies the visitor's audience gate exactly as the browse does", async () => {
      connections.allAcceptedConnectionUserIds.mockResolvedValue([
        'connection-1',
      ]);

      const { base } = await runFor(VISITOR_ID);

      expect(connections.allAcceptedConnectionUserIds).toHaveBeenCalledTimes(1);
      expect(connections.allAcceptedConnectionUserIds).toHaveBeenCalledWith(
        VISITOR_ID,
      );
      const gateCalls = base.whereCalls.filter((call) =>
        call.clause.includes(
          '("e"."visibility" = :eventRead_e_networkTier AND "e"."host_id" IN (:...eventRead_e_connectionIds))',
        ),
      );
      expect(gateCalls).toHaveLength(1);
      expect(gateCalls[0]!.clause).toContain(
        `"e"."visibility" IN ('${EventVisibility.Public}', '${EventVisibility.Members}')`,
      );
      expect(gateCalls[0]!.parameters).toEqual({
        eventRead_e_networkTier: EventVisibility.Network,
        eventRead_e_connectionIds: ['connection-1'],
      });
      expect(
        base.whereCalls.filter((call) => call.clause.includes(OWNER_TIERS_SQL)),
      ).toHaveLength(0);
    });

    it.each<[string, string[]]>([
      ['no connections and no communities', []],
      ['connections and no communities', ['connection-1']],
    ])(
      'leaves the empty arms out for a visitor with %s',
      async (_label, connectionIds) => {
        connections.allAcceptedConnectionUserIds.mockResolvedValue(
          connectionIds,
        );

        const { base } = await runFor(VISITOR_ID);

        const gateCalls = base.whereCalls.filter((call) =>
          call.clause.includes(
            `"e"."visibility" IN ('${EventVisibility.Public}', '${EventVisibility.Members}')`,
          ),
        );
        expect(gateCalls).toHaveLength(1);
        expect(gateCalls[0]!.clause.includes(':eventRead_e_networkTier')).toBe(
          connectionIds.length > 0,
        );
        expect(gateCalls[0]!.clause).not.toContain(
          ':eventRead_e_communityTier',
        );
      },
    );

    it('picks the owner branch from the ids alone, whatever the gate would say', async () => {
      connections.allAcceptedConnectionUserIds.mockResolvedValue([
        'connection-1',
      ]);

      const { base } = await runFor(MEMBER_ID);

      expect(connections.allAcceptedConnectionUserIds).not.toHaveBeenCalled();
      expect(
        base.whereCalls.some((call) => call.clause.includes(OWNER_TIERS_SQL)),
      ).toBe(true);
    });

    it('skips the gate on the owner profile and lists every tier a profile shows', async () => {
      const { base } = await runFor(MEMBER_ID);

      expect(connections.allAcceptedConnectionUserIds).not.toHaveBeenCalled();
      const ownVisibilityCalls = base.whereCalls.filter((call) =>
        call.clause.includes(OWNER_TIERS_SQL),
      );
      expect(ownVisibilityCalls).toHaveLength(1);
      expect(ownVisibilityCalls[0]!.parameters).toEqual({});
      const ownVisibilityClause = ownVisibilityCalls[0]!.clause;
      expect(ownVisibilityClause).not.toContain(
        `'${EventVisibility.InviteOnly}'`,
      );
      expect(ownVisibilityClause).not.toContain(
        `'${EventVisibility.ExtendedNetwork}'`,
      );
    });

    it('still drops blocks and takedowns on the owner profile', async () => {
      const { queryBuilder, base } = await runFor(MEMBER_ID);

      expect(blockFilter.excludeBlocked).toHaveBeenCalledWith(
        queryBuilder,
        MEMBER_ID,
        '"e"."host_id"',
      );
      expect(
        base.whereCalls.some((call) =>
          call.clause.includes('"content_moderation"'),
        ),
      ).toBe(true);
    });

    // Inner query n is clone n; outer query n is the createQueryBuilder
    // call after the base. Upcoming builds first, then past.
    const foldFor = (
      stub: { clones: RecordedProfileQuery[]; outers: RecordedProfileQuery[] },
      listIndex: number,
    ) => ({ inner: stub.clones[listIndex]!, outer: stub.outers[listIndex]! });

    it('folds upcoming events to the earliest date of each series', async () => {
      const stub = await runFor(VISITOR_ID);

      expect(stub.clones).toHaveLength(2);
      const { inner } = foldFor(stub, 0);
      expect(inner.selectCalls).toEqual([['e.id', 'id']]);
      expect(inner.distinctOnCalls).toEqual([[SERIES_FOLD_KEY_SQL]]);
      const scheduleCalls = inner.whereCalls.filter((call) =>
        call.clause.includes(':now'),
      );
      expect(scheduleCalls).toHaveLength(1);
      expect(scheduleCalls[0]!.clause).toBe(UPCOMING_OR_UNDERWAY_SQL);
      expect(scheduleCalls[0]!.parameters.now).toBeInstanceOf(Date);
      expect(inner.orderCalls).toEqual([
        [SERIES_FOLD_KEY_SQL, 'ASC'],
        ['e.start_at', 'ASC'],
        ['e.id', 'ASC'],
      ]);
      expect(inner.takeCalls).toEqual([]);
    });

    it('folds past events to the latest date of each series', async () => {
      const stub = await runFor(VISITOR_ID);

      const { inner } = foldFor(stub, 1);
      expect(inner.selectCalls).toEqual([['e.id', 'id']]);
      expect(inner.distinctOnCalls).toEqual([[SERIES_FOLD_KEY_SQL]]);
      const scheduleCalls = inner.whereCalls.filter((call) =>
        call.clause.includes(':now'),
      );
      expect(scheduleCalls).toHaveLength(1);
      expect(scheduleCalls[0]!.clause).toBe(ENDED_SQL);
      expect(scheduleCalls[0]!.parameters.now).toBeInstanceOf(Date);
      expect(inner.orderCalls).toEqual([
        [SERIES_FOLD_KEY_SQL, 'ASC'],
        ['e.start_at', 'DESC'],
        ['e.id', 'DESC'],
      ]);
      expect(inner.takeCalls).toEqual([]);
    });

    it('orders the folded upcoming ids soonest first and takes 12', async () => {
      const stub = await runFor(VISITOR_ID);

      const { outer } = foldFor(stub, 0);
      expect(outer.alias).toBe('listed_event');
      expect(outer.whereCalls.map((call) => call.clause)).toEqual([
        'listed_event.id IN (INNER_QUERY_0)',
      ]);
      expect(outer.orderCalls).toEqual([
        ['listed_event.start_at', 'ASC'],
        ['listed_event.id', 'ASC'],
      ]);
      expect(outer.takeCalls).toEqual([MEMBER_PROFILE_UPCOMING_LIMIT]);
    });

    it('orders the folded past ids latest first and takes 6', async () => {
      const stub = await runFor(VISITOR_ID);

      const { outer } = foldFor(stub, 1);
      expect(outer.alias).toBe('listed_event');
      expect(outer.whereCalls.map((call) => call.clause)).toEqual([
        'listed_event.id IN (INNER_QUERY_1)',
      ]);
      expect(outer.orderCalls).toEqual([
        ['listed_event.start_at', 'DESC'],
        ['listed_event.id', 'DESC'],
      ]);
      expect(outer.takeCalls).toEqual([MEMBER_PROFILE_PAST_LIMIT]);
    });

    it('binds every inner parameter on the outer query', async () => {
      connections.allAcceptedConnectionUserIds.mockResolvedValue([
        'connection-1',
      ]);

      const stub = await runFor(VISITOR_ID);

      for (const listIndex of [0, 1]) {
        const { outer } = foldFor(stub, listIndex);
        expect(outer.setParametersCalls).toHaveLength(1);
        const boundParameters = outer.setParametersCalls[0]!;
        expect(boundParameters).toEqual(
          expect.objectContaining({
            memberId: MEMBER_ID,
            eventRead_e_scoped: true,
            eventRead_e_networkTier: EventVisibility.Network,
            eventRead_e_connectionIds: ['connection-1'],
          }),
        );
        expect(boundParameters.now).toBeInstanceOf(Date);
      }
    });

    it('carries every base clause into both inner queries', async () => {
      const { base, clones } = await runFor(VISITOR_ID);

      for (const recorded of clones) {
        expect(recorded.whereCalls.slice(0, base.whereCalls.length)).toEqual(
          base.whereCalls,
        );
      }
    });

    it('never joins attendance', async () => {
      const { base, clones, outers } = await runFor(VISITOR_ID);

      for (const recorded of [base, ...clones, ...outers]) {
        expect(
          recorded.whereCalls.filter(
            (call) =>
              call.clause.includes('event_rsvps') ||
              call.clause.includes('r.user_id'),
          ),
        ).toHaveLength(0);
      }
      expect(base.whereCalls[0]!.clause).not.toContain('rsvp');
    });

    it('summarizes both lists in one call and maps each role', async () => {
      const summarizeSpy = spyOnSummarize();
      const hostedUpcoming = listedRow('hosted-upcoming', MEMBER_ID);
      const cohostedUpcoming = listedRow('cohosted-upcoming', 'host-2');
      const cohostedPast = listedRow('cohosted-past', 'host-3');

      const { response } = await runFor(VISITOR_ID, [
        [hostedUpcoming, cohostedUpcoming],
        [cohostedPast],
      ]);

      expect(summarizeSpy).toHaveBeenCalledTimes(1);
      expect(summarizeSpy).toHaveBeenCalledWith(
        [hostedUpcoming, cohostedUpcoming, cohostedPast],
        VISITOR_ID,
      );
      expect(response.upcoming).toEqual([
        { slug: 'hosted-upcoming-slug', role: 'host' },
        { slug: 'cohosted-upcoming-slug', role: 'cohost' },
      ]);
      expect(response.past).toEqual([
        { slug: 'cohosted-past-slug', role: 'cohost' },
      ]);
    });

    it('summarizes for the owner as the viewer on their own profile', async () => {
      const summarizeSpy = spyOnSummarize();
      const cohostedUpcoming = listedRow('cohosted-1', 'host-2');

      const { response } = await runFor(MEMBER_ID, [[cohostedUpcoming], []]);

      expect(summarizeSpy).toHaveBeenCalledTimes(1);
      expect(summarizeSpy).toHaveBeenCalledWith([cohostedUpcoming], MEMBER_ID);
      expect(response.upcoming).toEqual([
        { slug: 'cohosted-1-slug', role: 'cohost' },
      ]);
    });

    it('answers two empty lists when the member runs nothing', async () => {
      const { response } = await runFor(VISITOR_ID);

      expect(response).toEqual({ upcoming: [], past: [] });
    });
  });

  // "Add a month of events" writes its events through the same pieces
  // `create` uses: the column builder, the slug allocator and the mention
  // fan-out. These tests pin that `create` still behaves as before through
  // them, and that the batch's transaction manager and exclusion list reach
  // where they need to.
  describe('helpers shared with the batch', () => {
    const quizNightInput = {
      title: 'Quiz Night',
      description: 'Bring a pen and a friend.',
      startAt: '2099-01-07T21:00:00.000Z',
      timezone: 'Europe/Lisbon',
    };
    const resolvedFields = () => ({
      startAt: new Date('2099-01-07T21:00:00.000Z'),
      endAt: null,
      visibility: EventVisibility.Public,
      status: EventStatus.Published,
      communityId: null,
      listingId: null,
      runByListingId: null,
      venueOwnerNotifiedAt: null,
      seriesId: null,
      seriesIndex: null,
    });
    let transactionEvents: { exists: jest.Mock; save: jest.Mock };
    let attemptManager: { getRepository: () => typeof transactionEvents };
    let transactionManager: {
      getRepository: jest.Mock;
      transaction: jest.Mock;
    };
    const asEntityManager = () =>
      transactionManager as unknown as EntityManager;

    beforeEach(() => {
      transactionEvents = {
        exists: jest.fn().mockResolvedValue(false),
        save: jest.fn(async (event: Event) => ({ ...event, id: 'event-1' })),
      };
      attemptManager = { getRepository: () => transactionEvents };
      transactionManager = {
        getRepository: jest.fn(() => transactionEvents),
        transaction: jest.fn(
          async (
            runAttempt: (manager: typeof attemptManager) => Promise<Event>,
          ) => runAttempt(attemptManager),
        ),
      };
    });

    it('create builds its event through buildNewEventEntity', async () => {
      const buildSpy = jest.spyOn(service, 'buildNewEventEntity');

      await service.create('u1', quizNightInput);

      expect(buildSpy).toHaveBeenCalledTimes(1);
      expect(buildSpy).toHaveBeenCalledWith(
        'u1',
        quizNightInput,
        expect.objectContaining({
          startAt: new Date(quizNightInput.startAt),
          endAt: null,
          visibility: EventVisibility.Public,
          status: EventStatus.Published,
          communityId: null,
          listingId: null,
          runByListingId: null,
          venueOwnerNotifiedAt: null,
          seriesId: null,
          seriesIndex: null,
        }),
      );
    });

    it('create writes outside any transaction, as before', async () => {
      await service.create('u1', quizNightInput);

      expect(events.manager.transaction).not.toHaveBeenCalled();
      expect(events.save).toHaveBeenCalledTimes(1);
    });

    it('buildNewEventEntity clears cost and payment fields on a free event', () => {
      service.buildNewEventEntity(
        'u1',
        {
          ...quizNightInput,
          costKind: 'free',
          cost: '10 EUR',
          paymentUrl: 'https://pay.example.com',
          paymentInstructions: 'MB Way',
        },
        resolvedFields(),
      );

      expect(events.create).toHaveBeenCalledWith(
        expect.objectContaining({
          cost: null,
          paymentUrl: null,
          paymentInstructions: null,
          venueConfirmation: EventVenueConfirmation.Pending,
        }),
      );
    });

    it('saveWithUniqueSlug without a manager saves through the events repository', async () => {
      const event = service.buildNewEventEntity(
        'u1',
        quizNightInput,
        resolvedFields(),
      );

      await service.saveWithUniqueSlug(event, quizNightInput.title);

      expect(events.save).toHaveBeenCalledWith(
        expect.objectContaining({ slug: 'quiz-night' }),
      );
      expect(transactionManager.transaction).not.toHaveBeenCalled();
    });

    it('saveWithUniqueSlug with a manager checks and saves inside it', async () => {
      const event = service.buildNewEventEntity(
        'u1',
        quizNightInput,
        resolvedFields(),
      );

      await service.saveWithUniqueSlug(
        event,
        quizNightInput.title,
        asEntityManager(),
      );

      expect(transactionEvents.exists).toHaveBeenCalledWith({
        where: { slug: 'quiz-night' },
      });
      expect(transactionEvents.save).toHaveBeenCalledTimes(1);
      expect(events.save).not.toHaveBeenCalled();
      expect(events.exists).not.toHaveBeenCalled();
    });

    it('sees a slug an earlier row of the same transaction took', async () => {
      transactionEvents.exists
        .mockResolvedValueOnce(true)
        .mockResolvedValue(false);
      const event = service.buildNewEventEntity(
        'u1',
        quizNightInput,
        resolvedFields(),
      );

      const saved = await service.saveWithUniqueSlug(
        event,
        quizNightInput.title,
        asEntityManager(),
      );

      expect(saved.slug).toMatch(/^quiz-night-[0-9a-f]{6}$/);
    });

    it('retries a lost slug race under a savepoint', async () => {
      transactionEvents.save.mockRejectedValueOnce({ code: '23505' });
      const event = service.buildNewEventEntity(
        'u1',
        quizNightInput,
        resolvedFields(),
      );

      const saved = await service.saveWithUniqueSlug(
        event,
        quizNightInput.title,
        asEntityManager(),
      );

      expect(transactionManager.transaction).toHaveBeenCalledTimes(2);
      expect(saved).toEqual(
        expect.objectContaining({ id: 'event-1', title: 'Quiz Night' }),
      );
    });

    it('rethrows after five lost races so the batch rolls back', async () => {
      transactionEvents.save.mockRejectedValue({ code: '23505' });
      const event = service.buildNewEventEntity(
        'u1',
        quizNightInput,
        resolvedFields(),
      );

      await expect(
        service.saveWithUniqueSlug(
          event,
          quizNightInput.title,
          asEntityManager(),
        ),
      ).rejects.toEqual({ code: '23505' });
      expect(transactionManager.transaction).toHaveBeenCalledTimes(5);
    });

    it('forwards the batch exclusions to the mention fan-out and returns who it reached', async () => {
      mentions.notify.mockResolvedValue(new Set(['ana-id']));
      alreadyNotifiedMentionRows = [
        { entityKind: 'member', entityRef: 'ben', userId: 'ben-id' },
      ];
      const event = {
        id: 'event-1',
        slug: 'quiz-night',
        seriesId: null,
        description: '@ana and @ben',
      } as Event;

      const reached = await service.notifyDescriptionMentions(
        event,
        event.description,
        'u1',
        ['cris-id'],
      );

      const excludedUserIds = mentions.notify.mock.calls[0]![3];
      expect(excludedUserIds).toEqual(
        expect.arrayContaining(['ben-id', 'cris-id']),
      );
      expect(reached).toEqual(new Set(['ana-id']));
    });

    it('returns an empty set when the fan-out throws', async () => {
      mentions.notify.mockRejectedValue(new Error('down'));
      const event = {
        id: 'event-1',
        slug: 'quiz-night',
        seriesId: null,
        description: '@ana',
      } as Event;

      await expect(
        service.notifyDescriptionMentions(event, event.description, 'u1'),
      ).resolves.toEqual(new Set());
    });
  });
});

describe('EventsService.addCohostByUserId', () => {
  let service: EventsService;
  // `manager` answers the house account read (`isHouseAccountId`) and opens
  // the seat transaction for a house Music event.
  let events: {
    findOne: jest.Mock;
    manager: { query: jest.Mock; transaction: jest.Mock };
  };
  let cohosts: { createQueryBuilder: jest.Mock };
  let usersService: { findById: jest.Mock };
  interface InsertBuilderStub {
    insert: jest.Mock;
    into: jest.Mock;
    values: jest.Mock;
    orIgnore: jest.Mock;
    execute: jest.Mock;
  }
  let insertBuilder: InsertBuilderStub;
  // The house Music seat insert, written through the transaction's manager.
  let seatInsertBuilder: InsertBuilderStub;
  let transactionManager: {
    query: jest.Mock;
    createQueryBuilder: jest.Mock;
  };

  const chainableInsertBuilder = (): InsertBuilderStub => {
    const builder: InsertBuilderStub = {
      insert: jest.fn(),
      into: jest.fn(),
      values: jest.fn(),
      orIgnore: jest.fn(),
      execute: jest.fn(),
    };
    builder.insert.mockReturnValue(builder);
    builder.into.mockReturnValue(builder);
    builder.values.mockReturnValue(builder);
    builder.orIgnore.mockReturnValue(builder);
    builder.execute.mockResolvedValue({});
    return builder;
  };

  // The seat lock answers nothing; the refusal read answers `refusal`.
  const answerSeatQueries = (refusal: string | null) =>
    jest.fn((sql: unknown) =>
      Promise.resolve(
        typeof sql === 'string' && sql.includes('pg_advisory_xact_lock')
          ? []
          : [{ refusal }],
      ),
    );

  const houseMusicEvent = () => ({
    id: 'e1',
    hostId: 'house-1',
    gatheringFamily: GatheringFamily.Music,
  });

  const hostAsHouse = () => {
    usersService.findById.mockResolvedValue({ isSystem: true });
    events.manager.query.mockResolvedValue([{ is_house: true }]);
  };

  const caughtFrom = async (pending: Promise<unknown>) => {
    const caught: unknown = await pending.catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(HttpException);
    return caught as HttpException;
  };

  beforeEach(() => {
    insertBuilder = chainableInsertBuilder();
    seatInsertBuilder = chainableInsertBuilder();
    transactionManager = {
      query: answerSeatQueries(null),
      createQueryBuilder: jest.fn(() => seatInsertBuilder),
    };

    events = {
      findOne: jest.fn(),
      manager: {
        query: jest.fn().mockResolvedValue([]),
        transaction: jest.fn(
          async (runInTransaction: (manager: unknown) => Promise<unknown>) =>
            runInTransaction(transactionManager),
        ),
      },
    };
    cohosts = { createQueryBuilder: jest.fn(() => insertBuilder) };
    usersService = { findById: jest.fn() };

    service = new EventsService(
      // `rosterCounts` reads `retention.eventAttendanceDays` through this to
      // decide whether a gathering's check-in count is still knowable. These
      // tests never reach it, so the default is enough.
      {
        get: (_key: string, fallback?: number) => fallback,
      } as unknown as ConfigService,
      events as unknown as Repository<Event>,
      cohosts as unknown as Repository<EventCohost>,
      {} as unknown as Repository<EventRsvp>,
      {} as unknown as Repository<EventInvite>,
      {} as unknown as Repository<EventSeries>,
      {} as unknown as Repository<EventAnnouncement>,
      {} as unknown as Repository<EventCommunity>,
      {} as unknown as Repository<Profile>,
      usersService as unknown as UsersService,
      {} as unknown as RsvpService,
      {} as unknown as NotificationsService,
      {} as unknown as BlockFilterService,
      {} as unknown as ContentModerationService,
      {} as unknown as CommunityMembershipService,
      {} as unknown as EventBookmarksService,
      {} as unknown as EventReadScopeService,
      {} as unknown as MediaCropService,
      {} as unknown as ListingLookupService,
      {} as unknown as EventEmitter2,
      {} as unknown as MentionNotificationService,
      {
        assertCanRunGatherings: jest.fn(),
        resolveForDisplay: jest.fn().mockResolvedValue(new Map()),
      } as unknown as ListingRunByService,
      // `loadEventOr404` asks for an old link when no event holds the slug.
      {
        findOne: jest.fn().mockResolvedValue(null),
      } as unknown as Repository<EventSlugHistory>,
      {} as unknown as EventAudienceGateService,
    );
  });

  it('throws NotFoundException when the event does not exist', async () => {
    events.findOne.mockResolvedValue(null);
    await expect(
      service.addCohostByUserId('missing-event', 'user-1'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('is a no-op when the user is already the host', async () => {
    events.findOne.mockResolvedValue({ id: 'e1', hostId: 'host-1' });
    await service.addCohostByUserId('e1', 'host-1');
    expect(cohosts.createQueryBuilder).not.toHaveBeenCalled();
  });

  it('inserts an idempotent cohost row for a non-host user', async () => {
    events.findOne.mockResolvedValue({ id: 'e1', hostId: 'host-1' });
    await service.addCohostByUserId('e1', 'user-2');
    expect(insertBuilder.values).toHaveBeenCalledWith({
      eventId: 'e1',
      userId: 'user-2',
    });
    expect(insertBuilder.orIgnore).toHaveBeenCalled();
  });

  it('refuses a grant holder seat on a house Music event with music_event_cohost_holds_grant', async () => {
    events.findOne.mockResolvedValue(houseMusicEvent());
    hostAsHouse();
    transactionManager.query = answerSeatQueries(
      'music_event_cohost_holds_grant',
    );

    const refusal = await caughtFrom(
      service.addCohostByUserId('e1', 'holder-1'),
    );

    expect(refusal.getStatus()).toBe(403);
    expect(refusal.getResponse()).toMatchObject({
      code: 'music_event_cohost_holds_grant',
    });
    expect(seatInsertBuilder.execute).not.toHaveBeenCalled();
    expect(cohosts.createQueryBuilder).not.toHaveBeenCalled();
  });

  it('refuses a moderator seat on a house Music event with music_event_cohost_is_staff_tier', async () => {
    events.findOne.mockResolvedValue(houseMusicEvent());
    hostAsHouse();
    transactionManager.query = answerSeatQueries(
      'music_event_cohost_is_staff_tier',
    );

    const refusal = await caughtFrom(
      service.addCohostByUserId('e1', 'moderator-1'),
    );

    expect(refusal.getStatus()).toBe(403);
    expect(refusal.getResponse()).toMatchObject({
      code: 'music_event_cohost_is_staff_tier',
    });
    expect(seatInsertBuilder.execute).not.toHaveBeenCalled();
    expect(cohosts.createQueryBuilder).not.toHaveBeenCalled();
  });

  it('seats a member on a house Music event inside one transaction after the lock', async () => {
    events.findOne.mockResolvedValue(houseMusicEvent());
    hostAsHouse();

    await service.addCohostByUserId('e1', 'member-1');

    expect(events.manager.transaction).toHaveBeenCalledTimes(1);
    const seatQueries = (
      transactionManager.query.mock.calls as Array<[string, unknown[]]>
    ).map(([sql, parameters]) => ({
      isLock: sql.includes('pg_advisory_xact_lock'),
      parameters,
    }));
    expect(seatQueries).toEqual([
      { isLock: true, parameters: ['music_event_cohost:member-1'] },
      { isLock: false, parameters: ['member-1', 'music_manager_producer'] },
    ]);
    expect(seatInsertBuilder.values).toHaveBeenCalledWith({
      eventId: 'e1',
      userId: 'member-1',
    });
    expect(seatInsertBuilder.orIgnore).toHaveBeenCalled();
    const [lockOrder] = transactionManager.query.mock.invocationCallOrder;
    const [insertOrder] = seatInsertBuilder.execute.mock.invocationCallOrder;
    expect(lockOrder).toBeLessThan(insertOrder!);
    expect(cohosts.createQueryBuilder).not.toHaveBeenCalled();
  });

  it('takes the cohost seat lock inside the caller transaction when a manager is given', async () => {
    events.findOne.mockResolvedValue(houseMusicEvent());
    hostAsHouse();
    const callerManager = {
      ...transactionManager,
      getRepository: jest.fn((entity: unknown) =>
        entity === Event ? events : cohosts,
      ),
    };

    await service.addCohostByUserId(
      'e1',
      'member-1',
      callerManager as unknown as EntityManager,
    );

    expect(events.manager.transaction).not.toHaveBeenCalled();
    const [firstQuery] = callerManager.query.mock.calls as Array<
      [string, unknown[]]
    >;
    expect(firstQuery?.[0]).toContain('pg_advisory_xact_lock');
    expect(firstQuery?.[1]).toEqual(['music_event_cohost:member-1']);
    expect(seatInsertBuilder.values).toHaveBeenCalledWith({
      eventId: 'e1',
      userId: 'member-1',
    });
    expect(cohosts.createQueryBuilder).not.toHaveBeenCalled();
  });

  it('inserts a co-host on a member-hosted Music event without locking or reading staff grants', async () => {
    events.findOne.mockResolvedValue({
      ...houseMusicEvent(),
      hostId: 'host-1',
    });
    usersService.findById.mockResolvedValue({ isSystem: false });

    await service.addCohostByUserId('e1', 'member-1');

    expect(usersService.findById).toHaveBeenCalledWith('host-1');
    expect(events.manager.query).not.toHaveBeenCalled();
    expect(events.manager.transaction).not.toHaveBeenCalled();
    expect(transactionManager.query).not.toHaveBeenCalled();
    expect(insertBuilder.values).toHaveBeenCalledWith({
      eventId: 'e1',
      userId: 'member-1',
    });
    expect(insertBuilder.orIgnore).toHaveBeenCalled();
  });
});
