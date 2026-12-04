import { NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, FindOperator } from 'typeorm';
import { ContentModerationService } from '../content-moderation/content-moderation.service';
import {
  Event,
  EventStatus,
  EventVenueConfirmation,
  EventVisibility,
} from '../events/entities/event.entity';
import {
  effectiveRoleSpaceSql,
  outsideEverySpaceSql,
} from '../events/event-read-surfaces';
import { MediaCropService } from '../media-crops/media-crops.service';
import { NotificationsService } from '../notifications/notifications.service';
import { SafeSpaceMemberVouch } from '../safe-space-vouches/entities/safe-space-vouch.entity';
import { SavedItem } from '../saved/entities/saved-item.entity';
import { ImageSlots } from '../storage/image-slot/image-slots.service';
import { InMemoryImageSlotStore } from '../storage/image-slot/in-memory-image-slot-store';
import { Profile } from '../users/entities/profile.entity';
import { SafeSpaceBadgeService } from '../safe-space-nominations/safe-space-badge.service';
import {
  ADULT_DIRECTORY_LIMIT,
  DirectoryService,
  HOSTED_GATHERING_LOOKBACK_DAYS,
} from './directory.service';
import { ListingReviewHelpfulVote } from './entities/listing-review-helpful-vote.entity';
import { ListingReview } from './entities/listing-review.entity';
import { Listing, SafeSpaceStatus } from './entities/listing.entity';
import {
  ListingAccessibilityAnswer,
  ListingAccessibilityAnswerMap,
} from './listing-accessibility';
import {
  DIRECTORY_CARD_HOURS_EXCEPTION_DAYS_AHEAD,
  toDirectoryCard,
} from './listing-response';
import { LISTING_ATTRIBUTE_GROUPS } from './listing-attributes';
import { listingReadSql } from './listing-read-surfaces';

/**
 * The public directory reads that changed with the 2026-08-25 "Local" build:
 *
 * - LOC-02: the venue detail's `upcoming` block must never carry a gathering
 *   scoped tighter than its viewer. Members only since 2026-12-02, so the
 *   viewer is always a signed-in active member (`MEMBER_VIEWER_ID`).
 * - LOC-11/LOC-12: the card now carries opening hours and the six accessibility
 *   answers, and `access=` filters on the latter with `unknown` NEVER counting
 *   as a match.
 */

const ALL_UNKNOWN: ListingAccessibilityAnswerMap = {
  'step-free-entrance': ListingAccessibilityAnswer.Unknown,
  'wheelchair-accessible-interior': ListingAccessibilityAnswer.Unknown,
  'accessible-toilet': ListingAccessibilityAnswer.Unknown,
  'gender-neutral-toilet': ListingAccessibilityAnswer.Unknown,
  'quiet-hours': ListingAccessibilityAnswer.Unknown,
  'assistance-animals-welcome': ListingAccessibilityAnswer.Unknown,
};

/** A listing complete enough for every public response builder to read. */
function makeListing(overrides: Partial<Listing> = {}): Listing {
  return {
    id: 'listing-1',
    ref: 'QPL-2026-0001',
    slug: 'casa-t',
    name: 'Casa T',
    ownerId: null,
    cats: ['space'],
    hood: 'Anjos',
    city: 'Lisbon',
    timezone: 'Europe/Lisbon',
    blurb: 'A community house.',
    tagline: '',
    tags: [],
    price: '',
    badge: '',
    photoGallery: [],
    alt: { wide: '', d1: '', d2: '', vibe: '' },
    photos: { wide: '', d1: '', d2: '', vibe: '' },
    hours: {
      Tue: { open: true, intervals: [{ from: '18:00', to: '23:00' }] },
    },
    hoursExceptions: [],
    hoursNote: '',
    langs: [],
    whatItIs: [],
    goodFor: [],
    services: [],
    menu: { sections: [], file: null, link: '' },
    pricingMode: 'services',
    accessibilityAnswers: ALL_UNKNOWN,
    accessibilityNote: '',
    social: {},
    address: 'R. dos Anjos 1',
    online: false,
    latitude: null,
    longitude: null,
    ownerName: '',
    ownerRole: '',
    ownerBio: '',
    visibility: 'anon',
    linkToProfile: false,
    movedToListingId: null,
    safeSpaceStatus: SafeSpaceStatus.None,
    safeSpaceTier: null,
    safeSpaceVerifier: '',
    safeSpaceReVerifiedAt: null,
    safeSpaceSub: '',
    safeSpacePromises: [],
    safeSpaceVouches: [],
    safeSpaceRemoval: null,
    ...overrides,
  } as unknown as Listing;
}

/** One `events` row, only the fields `toUpcomingEvent` reads. */
function makeEvent(overrides: Partial<Event> = {}): Event {
  return {
    id: 'event-1',
    slug: 'trans-peer-support',
    title: 'Trans peer support',
    startAt: new Date('2026-09-01T18:00:00.000Z'),
    ...overrides,
  } as unknown as Event;
}

/** The signed-in active member every detail read is made for. */
const MEMBER_VIEWER_ID = 'viewer-1';

describe('DirectoryService public reads', () => {
  let service: DirectoryService;
  let listings: {
    findOne: jest.Mock;
    createQueryBuilder: jest.Mock;
    query: jest.Mock;
  };
  let events: { find: jest.Mock };
  let queryBuilder: Record<string, jest.Mock>;
  /** The manager `loadMemberViewTeam` reads the team through. */
  let dataSourceManager: { query: jest.Mock; find: jest.Mock };

  /** The chain `buildDirectoryQuery` builds, every link returning itself. */
  const makeQueryBuilder = () => {
    const chain: Record<string, jest.Mock> = {};
    for (const method of [
      'select',
      'addSelect',
      'where',
      'andWhere',
      'orderBy',
      'addOrderBy',
      'take',
      'setParameter',
    ]) {
      chain[method] = jest.fn().mockReturnValue(chain);
    }
    chain.getMany = jest.fn().mockResolvedValue([]);
    // The first page's facet scans (`countDirectoryFacets`) read one
    // aggregate row each; none means every count is 0.
    chain.getRawOne = jest.fn().mockResolvedValue(undefined);
    return chain;
  };

  /** Every `andWhere(condition, params)` call, as `[condition, params]`. */
  const andWhereCalls = () =>
    (queryBuilder['andWhere'] as jest.Mock).mock.calls as [
      unknown,
      Record<string, unknown>?,
    ][];

  beforeEach(async () => {
    queryBuilder = makeQueryBuilder();
    listings = {
      findOne: jest.fn().mockResolvedValue(makeListing()),
      createQueryBuilder: jest.fn(() => queryBuilder),
      query: jest.fn().mockResolvedValue([]),
    };
    events = { find: jest.fn().mockResolvedValue([]) };
    dataSourceManager = {
      query: jest.fn().mockResolvedValue([]),
      find: jest.fn().mockResolvedValue([]),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DirectoryService,
        { provide: getRepositoryToken(Listing), useValue: listings },
        {
          provide: getRepositoryToken(ListingReview),
          useValue: { find: jest.fn().mockResolvedValue([]) },
        },
        {
          provide: getRepositoryToken(ListingReviewHelpfulVote),
          useValue: {},
        },
        {
          provide: getRepositoryToken(Profile),
          useValue: {
            find: jest.fn().mockResolvedValue([]),
            findOne: jest.fn().mockResolvedValue(null),
          },
        },
        { provide: getRepositoryToken(Event), useValue: events },
        {
          provide: getRepositoryToken(SavedItem),
          useValue: { count: jest.fn().mockResolvedValue(0) },
        },
        {
          provide: getRepositoryToken(SafeSpaceMemberVouch),
          useValue: { find: jest.fn().mockResolvedValue([]) },
        },
        // The review photo slot; no case here writes a review.
        {
          provide: ImageSlots,
          useValue: new ImageSlots(new InMemoryImageSlotStore()),
        },
        {
          provide: ContentModerationService,
          useValue: {
            statesFor: jest.fn().mockResolvedValue(new Map()),
            statesForAnyType: jest.fn().mockResolvedValue(new Map()),
          },
        },
        { provide: NotificationsService, useValue: { create: jest.fn() } },
        {
          provide: MediaCropService,
          useValue: { getMany: jest.fn().mockResolvedValue(new Map()) },
        },
        {
          provide: DataSource,
          useValue: { transaction: jest.fn(), manager: dataSourceManager },
        },
        // The batched open-suspension lookup every public card read now makes.
        // No suspensions in these fixtures, so it answers with an empty Map.
        {
          provide: SafeSpaceBadgeService,
          useValue: {
            openSuspensionsByListing: jest.fn().mockResolvedValue(new Map()),
          },
        },
      ],
    }).compile();
    service = module.get(DirectoryService);
  });

  // --- LOC-02: private gatherings must not leak onto a public venue page ----
  describe('getDirectoryBySlug upcoming events', () => {
    /** The `where` object handed to the events repository. */
    const eventsWhere = (): Record<string, unknown> => {
      const [firstCall] = events.find.mock.calls as [
        { where: Record<string, unknown> | Record<string, unknown>[] },
      ][];
      if (firstCall === undefined) return {};
      const { where } = firstCall[0];
      // The query ORs its arms; the first venue arm carries every narrowing
      // condition the venue arms share.
      return Array.isArray(where) ? (where[0] ?? {}) : where;
    };

    it('asks for public and members gatherings, and never invite-only, network or community ones', async () => {
      await service.getDirectoryBySlug('casa-t', MEMBER_VIEWER_ID);

      // `In([...])` keeps the requested values on `_value`; a bare enum member
      // is compared directly. Flatten both shapes to one array of strings.
      const filter = eventsWhere()['visibility'] as
        string | { _value?: string[]; value?: string[] };
      const requested =
        typeof filter === 'string'
          ? [filter]
          : (filter._value ?? filter.value ?? []);

      expect(requested).toEqual(
        expect.arrayContaining([
          EventVisibility.Public,
          EventVisibility.Members,
        ]),
      );
      expect(requested).not.toContain(EventVisibility.InviteOnly);
      expect(requested).not.toContain(EventVisibility.Network);
      expect(requested).not.toContain(EventVisibility.ExtendedNetwork);
      expect(requested).not.toContain(EventVisibility.Community);
    });

    it('still restricts to published events at this listing', async () => {
      await service.getDirectoryBySlug('casa-t', MEMBER_VIEWER_ID);

      expect(eventsWhere()['listingId']).toBe('listing-1');
      expect(eventsWhere()['status']).toBe(EventStatus.Published);
    });
  });

  // --- LOC-16: what a PENDING venue attachment does on the member page -----
  //
  // A gathering attaches itself to a business by picking it out of the
  // directory. The owner is asked, and until they answer the attachment is
  // `pending`. Most listings are unclaimed or belong to somebody who may
  // never sign in, so hiding every pending attachment until an owner acts
  // would make real gatherings undiscoverable indefinitely. The member page
  // carries it with `venueConfirmed: false`: inside the community, flagged,
  // an unconfirmed attachment is legible as one member's claim.
  describe('getDirectoryBySlug pending venue attachments', () => {
    const eventsWhere = (): Record<string, unknown> => {
      const [firstCall] = events.find.mock.calls as [
        { where: Record<string, unknown> | Record<string, unknown>[] },
      ][];
      if (firstCall === undefined) return {};
      const { where } = firstCall[0];
      // The query ORs its arms; the first venue arm carries every narrowing
      // condition the venue arms share.
      return Array.isArray(where) ? (where[0] ?? {}) : where;
    };

    it('lets a member see pending attachments too', async () => {
      await service.getDirectoryBySlug('casa-t', MEMBER_VIEWER_ID);

      expect(eventsWhere()['venueConfirmation']).toBeUndefined();
    });

    it('flags a pending attachment on the member payload as unconfirmed by the venue', async () => {
      events.find.mockResolvedValue([
        makeEvent({
          id: 'event-confirmed',
          slug: 'open-mic',
          venueConfirmation: EventVenueConfirmation.Confirmed,
        }),
        makeEvent({
          id: 'event-pending',
          slug: 'basement-party',
          venueConfirmation: EventVenueConfirmation.Pending,
        }),
      ]);

      const member = await service.getDirectoryBySlug(
        'casa-t',
        MEMBER_VIEWER_ID,
      );

      expect(
        member.upcoming.map((event) => [event.slug, event.venueConfirmed]),
      ).toEqual([
        ['open-mic', true],
        ['basement-party', false],
      ]);
    });
  });

  // --- "Run by": gatherings the listing's own business runs ---------------
  describe('getDirectoryBySlug run-by gatherings', () => {
    /** Every arm the events query ORs, in order. */
    const upcomingArms = (): Record<string, unknown>[] => {
      const [firstCall] = events.find.mock.calls as [
        { where: Record<string, unknown>[] },
      ][];
      return firstCall === undefined ? [] : firstCall[0].where;
    };

    it('adds a run-by pair carrying published and the venue pair tier, with no venue condition', async () => {
      await service.getDirectoryBySlug('casa-t', MEMBER_VIEWER_ID);

      const arms = upcomingArms();
      expect(arms).toHaveLength(4);
      for (const runByArm of arms.slice(2)) {
        expect(runByArm['runByListingId']).toBe('listing-1');
        expect(runByArm['status']).toBe(EventStatus.Published);
        expect(runByArm['visibility']).toEqual(arms[0]?.['visibility']);
        expect(runByArm).not.toHaveProperty('listingId');
        expect(runByArm).not.toHaveProperty('venueConfirmation');
      }
      expect(arms[2]).toHaveProperty('startAt');
      expect(arms[3]).toHaveProperty('endAt');
    });

    it('keeps the venue pair on this listing with pending attachments admitted', async () => {
      await service.getDirectoryBySlug('casa-t', MEMBER_VIEWER_ID);

      const arms = upcomingArms();
      expect(arms[0]).not.toHaveProperty('venueConfirmation');
      expect(arms[1]).not.toHaveProperty('venueConfirmation');
      expect(arms[0]?.['listingId']).toBe('listing-1');
      expect(arms[1]?.['listingId']).toBe('listing-1');
    });

    it('drops taken-down gatherings in-query on every arm', async () => {
      // A post-filter would let `take: 4` come back short, so the exclusion
      // has to ride on each OR arm as a Raw operator on `id`.
      await service.getDirectoryBySlug('casa-t', MEMBER_VIEWER_ID);

      const arms = upcomingArms();
      expect(arms).toHaveLength(4);
      for (const arm of arms) {
        const idFilter = arm['id'] as FindOperator<unknown>;
        expect(idFilter).toBeInstanceOf(FindOperator);
        expect(idFilter.type).toBe('raw');
        expect(idFilter.objectLiteralParameters).toEqual({
          eventSubjectType: 'event',
          upcomingViewerId: MEMBER_VIEWER_ID,
        });
        const sql = idFilter.getSql?.('"Event"."id"') ?? '';
        expect(sql).toContain('NOT EXISTS');
        expect(sql).toContain('"content_moderation"');
        // `CAST(... AS text)` is required: TypeORM only quotes the
        // `Event.id` path inside a `find()` when a space, `=`, `)` or `,`
        // follows it, so a `::text` cast reached Postgres raw and 500'd the
        // page.
        expect(sql).toContain('= CAST("Event"."id" AS text)');
        expect(sql).not.toContain('::text');
        expect(sql).toContain('"hidden_at" IS NOT NULL');
        expect(sql).toContain('"removed_at" IS NOT NULL');
      }
    });

    it('shows a space gathering only to a viewer with a role in the space or its organizers, on every arm (F5)', async () => {
      await service.getDirectoryBySlug('casa-t', MEMBER_VIEWER_ID);

      const arms = upcomingArms();
      expect(arms).toHaveLength(4);
      for (const arm of arms) {
        const idFilter = arm['id'] as FindOperator<unknown>;
        const sql = idFilter.getSql?.('"Event"."id"') ?? '';
        expect(sql).toContain('FROM "events" "upcoming_event"');
        expect(sql).toContain(
          `"upcoming_event"."id" = "Event"."id" AND ${effectiveRoleSpaceSql(
            'upcoming_event',
            'upcomingViewerId',
            'hostOrCohost',
          )}`,
        );
        expect(sql).not.toContain('::text');
      }
    });

    it('drops every space gathering for a viewer with no id (F5)', async () => {
      await service.getDirectoryBySlug('casa-t', '');

      const arms = upcomingArms();
      expect(arms).toHaveLength(4);
      for (const arm of arms) {
        const idFilter = arm['id'] as FindOperator<unknown>;
        expect(idFilter.objectLiteralParameters).toEqual({
          eventSubjectType: 'event',
        });
        const sql = idFilter.getSql?.('"Event"."id"') ?? '';
        expect(sql).toContain(
          `"upcoming_event"."id" = "Event"."id" AND ${outsideEverySpaceSql('upcoming_event')}`,
        );
        expect(sql).not.toContain(':upcomingViewerId');
      }
    });

    it('still takes four, soonest first', async () => {
      await service.getDirectoryBySlug('casa-t', MEMBER_VIEWER_ID);

      const [firstCall] = events.find.mock.calls as [
        { order: unknown; take: number },
      ][];
      expect(firstCall?.[0].order).toEqual({ startAt: 'ASC' });
      expect(firstCall?.[0].take).toBe(4);
    });

    it('lists a gathering run by and held at the listing once, as run by', async () => {
      events.find.mockResolvedValue([
        makeEvent({
          id: 'event-walk',
          slug: 'queer-history-walk',
          listingId: 'listing-1',
          runByListingId: 'listing-1',
          venueConfirmation: EventVenueConfirmation.Confirmed,
        }),
      ]);

      const detail = await service.getDirectoryBySlug(
        'casa-t',
        MEMBER_VIEWER_ID,
      );

      expect(detail.upcoming).toHaveLength(1);
      expect(detail.upcoming[0]).toMatchObject({
        slug: 'queer-history-walk',
        role: 'runBy',
      });
    });

    it('reads a gathering held here and run by another business as a venue item', async () => {
      events.find.mockResolvedValue([
        makeEvent({
          listingId: 'listing-1',
          runByListingId: 'listing-other',
          venueConfirmation: EventVenueConfirmation.Confirmed,
        }),
      ]);

      const detail = await service.getDirectoryBySlug(
        'casa-t',
        MEMBER_VIEWER_ID,
      );

      expect(detail.upcoming[0]?.role).toBe('venue');
    });
  });

  // --- LOC-12: `access=` filters on the jsonb answers, `yes` only -----------
  describe('listDirectory access filter', () => {
    /** The `accessibilityAnswers @> ...` predicate, if one was added. */
    const containmentCall = () =>
      andWhereCalls().find(
        (call) =>
          typeof call[0] === 'string' &&
          call[0].includes('listing.accessibilityAnswers @>'),
      );

    it('adds no accessibility predicate when `access` is absent', async () => {
      await service.listDirectory({});

      expect(containmentCall()).toBeUndefined();
    });

    it('adds no accessibility predicate for an empty `access` array', async () => {
      await service.listDirectory({ access: [] });

      expect(containmentCall()).toBeUndefined();
    });

    it('requires a stored `yes`, so `unknown` is not a match', async () => {
      await service.listDirectory({ access: ['step-free-entrance'] });

      const call = containmentCall();
      expect(call).toBeDefined();
      const requirement = JSON.parse(
        String(call?.[1]?.accessRequirement),
      ) as Record<string, string>;
      expect(requirement).toEqual({ 'step-free-entrance': 'yes' });
      // The two answers that must never satisfy an access requirement.
      expect(Object.values(requirement)).not.toContain(
        ListingAccessibilityAnswer.Unknown,
      );
      expect(Object.values(requirement)).not.toContain(
        ListingAccessibilityAnswer.No,
      );
    });

    it('ANDs several requirements into one containment test', async () => {
      await service.listDirectory({
        access: ['step-free-entrance', 'accessible-toilet'],
      });

      const call = containmentCall();
      expect(JSON.parse(String(call?.[1]?.accessRequirement))).toEqual({
        'step-free-entrance': 'yes',
        'accessible-toilet': 'yes',
      });
      // ONE predicate for N requirements — that is what the GIN index serves.
      expect(
        andWhereCalls().filter(
          (each) =>
            typeof each[0] === 'string' &&
            each[0].includes('listing.accessibilityAnswers @>'),
        ),
      ).toHaveLength(1);
    });

    it('casts the requirement to jsonb so Postgres compares jsonb, not text', async () => {
      await service.listDirectory({ access: ['quiet-hours'] });

      expect(String(containmentCall()?.[0])).toContain(
        'CAST(:accessRequirement AS jsonb)',
      );
    });
  });

  describe('listDirectory owned filter', () => {
    /** The `listing.ownedBy && ...` predicate, if one was added. */
    const overlapCall = () =>
      andWhereCalls().find(
        (call) =>
          typeof call[0] === 'string' && call[0].includes('listing.ownedBy'),
      );

    it('adds no ownedBy predicate when `owned` is absent', async () => {
      await service.listDirectory({});

      expect(overlapCall()).toBeUndefined();
    });

    it('adds no ownedBy predicate for an empty `owned` array', async () => {
      await service.listDirectory({ owned: [] });

      expect(overlapCall()).toBeUndefined();
    });

    it('matches on array overlap, so several values are an OR', async () => {
      await service.listDirectory({ owned: ['women', 'trans'] });

      const call = overlapCall();
      expect(call?.[0]).toBe('listing.ownedBy && :ownedBy');
      expect(call?.[1]).toEqual({ ownedBy: ['women', 'trans'] });
      // ONE predicate for N values: an OR, never an AND of N tests.
      expect(
        andWhereCalls().filter(
          (each) =>
            typeof each[0] === 'string' && each[0].includes('listing.ownedBy'),
        ),
      ).toHaveLength(1);
    });

    it('filters on migrant like any other owned value', async () => {
      await service.listDirectory({ owned: ['migrant'] });

      expect(overlapCall()?.[1]).toEqual({ ownedBy: ['migrant'] });
    });

    it('applies the filter in the paged query, so `total` counts only matches', async () => {
      queryBuilder['skip'] = jest.fn().mockReturnValue(queryBuilder);
      queryBuilder['getManyAndCount'] = jest.fn().mockResolvedValue([[], 0]);

      const page = await service.listDirectoryPage({
        owned: ['nonbinary'],
        page: 1,
      });

      expect(overlapCall()?.[1]).toEqual({ ownedBy: ['nonbinary'] });
      expect(queryBuilder['getManyAndCount']).toHaveBeenCalledTimes(1);
      expect(page.total).toBe(0);
    });
  });

  // --- the attribute vocabulary for the owner picker and the filters --------
  describe('listAttributeVocabulary', () => {
    it('serves every attribute group in contract order, with its scope', () => {
      const vocabulary = service.listAttributeVocabulary();

      expect(vocabulary.groups.map((group) => group.id)).toEqual(
        LISTING_ATTRIBUTE_GROUPS.map((group) => group.id),
      );
      expect(
        vocabulary.groups.find((group) => group.id === 'grooming'),
      ).toMatchObject({ kinds: ['place', 'mobile'], categories: ['grooming'] });
      expect(vocabulary.sensitive).toEqual([
        'sexual-health-prep',
        'trans-care-experience',
      ]);
      expect(vocabulary.languages).toHaveLength(17);
    });

    it('hands out copies, so a caller mutating the response leaves the vocabulary intact', () => {
      service.listAttributeVocabulary().groups[0]?.attributes.push('invented');

      expect(LISTING_ATTRIBUTE_GROUPS[0]?.attributes).not.toContain('invented');
    });

    it('never reads the database', () => {
      service.listAttributeVocabulary();

      expect(listings.createQueryBuilder).not.toHaveBeenCalled();
      expect(listings.query).not.toHaveBeenCalled();
    });
  });

  // --- the attribute and getting-in filters -----------------------------------
  describe('listDirectory attribute, entry, payment, language and practice filters', () => {
    it('ANDs attributes in one containment test on the attributes column', async () => {
      await service.listDirectory({ attr: ['terrace', 'wifi'] });

      expect(andWhereCalls()).toContainEqual([
        '"listing"."attributes" @> CAST(:attributeFilter AS text[])',
        { attributeFilter: ['terrace', 'wifi'] },
      ]);
    });

    it('matches one way in exactly', async () => {
      await service.listDirectory({ entry: 'walkIn' });

      expect(andWhereCalls()).toContainEqual([
        '"listing"."entry_mode" = :entryModeFilter',
        { entryModeFilter: 'walkIn' },
      ]);
    });

    it('ANDs ways to pay in one containment test', async () => {
      await service.listDirectory({ pay: ['mbway', 'cash'] });

      expect(andWhereCalls()).toContainEqual([
        '"listing"."payments" @> CAST(:paymentFilter AS text[])',
        { paymentFilter: ['mbway', 'cash'] },
      ]);
    });

    it('ORs languages in one overlap test', async () => {
      await service.listDirectory({ lang: ['pt', 'pt-BR'] });

      expect(andWhereCalls()).toContainEqual([
        '"listing"."langs" && CAST(:languageFilter AS text[])',
        { languageFilter: ['pt', 'pt-BR'] },
      ]);
    });

    it('ANDs inclusion practices in one containment test', async () => {
      await service.listDirectory({ practice: ['chosen-name'] });

      expect(andWhereCalls()).toContainEqual([
        '"listing"."inclusion_practices" @> CAST(:practiceFilter AS text[])',
        { practiceFilter: ['chosen-name'] },
      ]);
    });

    it('adds none of these conditions when the query carries none, or empty lists', async () => {
      await service.listDirectory({
        attr: [],
        pay: [],
        lang: [],
        practice: [],
      });

      const conditions = andWhereCalls().map(([condition]) =>
        String(condition),
      );
      for (const column of [
        '"listing"."attributes"',
        '"listing"."entry_mode"',
        '"listing"."payments"',
        '"listing"."langs"',
        '"listing"."inclusion_practices"',
      ]) {
        expect(conditions.some((condition) => condition.includes(column))).toBe(
          false,
        );
      }
    });

    it('applies the filters in the paged query, so total counts only matches', async () => {
      queryBuilder['skip'] = jest.fn().mockReturnValue(queryBuilder);
      queryBuilder['getManyAndCount'] = jest.fn().mockResolvedValue([[], 0]);

      const page = await service.listDirectoryPage({
        attr: ['terrace'],
        lang: ['en'],
        page: 1,
      });

      expect(andWhereCalls()).toContainEqual([
        '"listing"."attributes" @> CAST(:attributeFilter AS text[])',
        { attributeFilter: ['terrace'] },
      ]);
      expect(queryBuilder['getManyAndCount']).toHaveBeenCalledTimes(1);
      expect(page.total).toBe(0);
    });
  });

  // --- hostsGatherings: worked out from the gatherings themselves ---------
  describe('hostsGatherings', () => {
    it('asks only about public, published gatherings in the window, with confirmed venues, in one query per page', async () => {
      (queryBuilder['getMany'] as jest.Mock).mockResolvedValue([
        makeListing({ id: 'listing-1' }),
        makeListing({ id: 'listing-2', slug: 'b-side' }),
      ]);
      listings.query.mockResolvedValue([{ listingId: 'listing-2' }]);

      const cards = await service.listDirectory({});

      expect(listings.query).toHaveBeenCalledTimes(1);
      const [sql, parameters] = listings.query.mock.calls[0] as [
        string,
        unknown[],
      ];
      expect(parameters).toEqual([
        ['listing-1', 'listing-2'],
        EventStatus.Published,
        EventVisibility.Public,
        EventVenueConfirmation.Confirmed,
        HOSTED_GATHERING_LOOKBACK_DAYS,
        'event',
      ]);
      expect(HOSTED_GATHERING_LOOKBACK_DAYS).toBe(180);
      expect(sql).toContain('"event"."status" = $2');
      expect(sql).toContain('"event"."visibility" = $3');
      expect(sql).toContain('"event"."run_by_listing_id" = "listing"."id"');
      expect(sql).toContain('"event"."listing_id" = "listing"."id"');
      expect(sql).toContain('"event"."venue_confirmation" = $4');
      expect(sql).toContain('"event"."start_at" >= now()');
      expect(sql).toContain("($5::int * interval '1 day')");
      expect(cards.map((card) => card.hostsGatherings)).toEqual([false, true]);
    });

    it('never counts a gathering a moderator took down', async () => {
      (queryBuilder['getMany'] as jest.Mock).mockResolvedValue([
        makeListing({ id: 'listing-1' }),
      ]);

      await service.listDirectory({});

      const [sql, parameters] = listings.query.mock.calls[0] as [
        string,
        unknown[],
      ];
      expect(parameters[5]).toBe('event');
      expect(sql).toContain('NOT EXISTS');
      expect(sql).toContain('"content_moderation" "cm"');
      expect(sql).toContain('"cm"."subject_type" = $6');
      expect(sql).toContain('"cm"."subject_id" = "event"."id"::text');
      expect(sql).toContain(
        '("cm"."hidden_at" IS NOT NULL OR "cm"."removed_at" IS NOT NULL)',
      );
    });

    // F48: the card reads the same for every viewer, so a space's gathering
    // never sets the flag (the excluded-for-everyone space rule).
    it('never counts a gathering a space hosts, in the same one query', async () => {
      (queryBuilder['getMany'] as jest.Mock).mockResolvedValue([
        makeListing({ id: 'listing-1' }),
      ]);

      await service.listDirectory({});

      expect(listings.query).toHaveBeenCalledTimes(1);
      const [sql, parameters] = listings.query.mock.calls[0] as [
        string,
        unknown[],
      ];
      expect(sql).toContain(`AND ${outsideEverySpaceSql('event')}`);
      expect(parameters).toHaveLength(6);
    });

    it('makes no gatherings query for an empty page', async () => {
      await service.listDirectory({});

      expect(listings.query).not.toHaveBeenCalled();
    });

    it('carries hostsGatherings on the detail', async () => {
      listings.query.mockResolvedValue([{ listingId: 'listing-1' }]);

      const detail = await service.getDirectoryBySlug(
        'casa-t',
        MEMBER_VIEWER_ID,
      );

      expect(detail.hostsGatherings).toBe(true);
      expect(listings.query).toHaveBeenCalledWith(expect.any(String), [
        ['listing-1'],
        EventStatus.Published,
        EventVisibility.Public,
        EventVenueConfirmation.Confirmed,
        HOSTED_GATHERING_LOOKBACK_DAYS,
        'event',
      ]);
    });
  });

  describe('online and 18+ reads', () => {
    const ADULT_PREDICATE = `NOT ('intimacy' = ANY("listing"."cats"))`;
    const ONLY_ADULT_PREDICATE = `'intimacy' = ANY("listing"."cats")`;
    const ONLINE_PREDICATE =
      '("listing"."online" = true OR "listing"."has_online_shop" = true)';

    const predicateTexts = () => andWhereCalls().map((call) => String(call[0]));

    /** The condition handed to the builder's `where`: the read's visibility. */
    const whereText = (): string => {
      const [firstCall] = (queryBuilder['where'] as jest.Mock).mock.calls as [
        string,
      ][];
      return firstCall?.[0] ?? '';
    };

    it('narrows to listings that sell online when online=true', async () => {
      await service.listDirectory({ online: 'true' });

      expect(predicateTexts()).toContain(ONLINE_PREDICATE);
    });

    it('adds no online predicate when the filter is absent', async () => {
      await service.listDirectory({});

      expect(predicateTexts()).not.toContain(ONLINE_PREDICATE);
    });

    it('leaves 18+ listings out of the public grid, in the query itself', async () => {
      await service.listDirectory({});

      expect(queryBuilder['where']).toHaveBeenCalledWith(
        listingReadSql('directoryGrid', 'listing'),
      );
      expect(whereText()).toContain(ADULT_PREDICATE);
    });

    it('keeps only 18+ listings on the members’ list, capped at 100', async () => {
      await service.listAdultDirectory({ cat: ['intimacy'] });

      expect(queryBuilder['where']).toHaveBeenCalledWith(
        listingReadSql('adultDirectory', 'listing'),
      );
      expect(whereText()).toContain(ONLY_ADULT_PREDICATE);
      expect(whereText()).not.toContain(ADULT_PREDICATE);
      expect(predicateTexts()).not.toContain(ADULT_PREDICATE);
      expect(queryBuilder['take']).toHaveBeenCalledWith(ADULT_DIRECTORY_LIMIT);
      expect(ADULT_DIRECTORY_LIMIT).toBe(100);
    });

    it('shows a member the 18+ detail page', async () => {
      listings.findOne.mockResolvedValue(
        makeListing({ cats: ['intimacy'], online: true }),
      );

      const detail = await service.getDirectoryBySlug(
        'casa-t',
        MEMBER_VIEWER_ID,
      );

      expect(detail.isAdultsOnly).toBe(true);
    });

    it('opens an 18+ safe space for a member, flagged isAdultsOnly like the directory detail', async () => {
      listings.findOne.mockResolvedValue(
        makeListing({
          cats: ['intimacy'],
          online: true,
          safeSpaceStatus: SafeSpaceStatus.Verified,
        }),
      );

      const detail = await service.getSafeSpaceBySlug('casa-t');

      expect(detail.status).toBe('verified');
      expect(detail.isAdultsOnly).toBe(true);
    });

    it('flags a removed 18+ safe space isAdultsOnly and a plain one not', async () => {
      listings.findOne.mockResolvedValueOnce(
        makeListing({
          cats: ['intimacy'],
          online: true,
          safeSpaceStatus: SafeSpaceStatus.Removed,
        }),
      );
      const removedAdultDetail = await service.getSafeSpaceBySlug('casa-t');
      listings.findOne.mockResolvedValueOnce(
        makeListing({ safeSpaceStatus: SafeSpaceStatus.Verified }),
      );
      const plainDetail = await service.getSafeSpaceBySlug('casa-t');

      expect(removedAdultDetail.status).toBe('removed');
      expect(removedAdultDetail.isAdultsOnly).toBe(true);
      expect(plainDetail.isAdultsOnly).toBe(false);
    });

    it('answers a taken-down safe space with the same 404 as a missing one', async () => {
      const moderation = (
        service as unknown as {
          contentModeration: { statesForAnyType: jest.Mock };
        }
      ).contentModeration;
      listings.findOne.mockResolvedValueOnce(
        makeListing({ safeSpaceStatus: SafeSpaceStatus.Verified }),
      );
      moderation.statesForAnyType.mockResolvedValueOnce(
        new Map([['casa-t', { hidden: true, removed: false }]]),
      );
      const takenDownError: unknown = await service
        .getSafeSpaceBySlug('casa-t')
        .catch((error: unknown) => error);
      listings.findOne.mockResolvedValueOnce(null);
      const missingError: unknown = await service
        .getSafeSpaceBySlug('no-such-space')
        .catch((error: unknown) => error);

      expect(takenDownError).toBeInstanceOf(NotFoundException);
      expect(missingError).toBeInstanceOf(NotFoundException);
      expect((takenDownError as NotFoundException).getResponse()).toEqual(
        (missingError as NotFoundException).getResponse(),
      );
      expect((takenDownError as NotFoundException).message).toBe(
        'Safe space not found',
      );
    });
  });

  describe('getDirectoryBySlug team', () => {
    it('carries an empty team on a listing with no members', async () => {
      const detail = await service.getDirectoryBySlug(
        'casa-t',
        MEMBER_VIEWER_ID,
      );

      expect(detail.team).toEqual([]);
      expect(dataSourceManager.find).not.toHaveBeenCalled();
    });

    it('passes the member viewer to the team read as its second parameter', async () => {
      await service.getDirectoryBySlug('casa-t', MEMBER_VIEWER_ID);

      const teamCalls = dataSourceManager.query.mock.calls as [
        string,
        unknown[],
      ][];
      expect(teamCalls[0]?.[1]).toEqual(['listing-1', MEMBER_VIEWER_ID]);
    });
  });
});

// --- LOC-11 / LOC-12: what the CARD now carries ---------------------------
describe('toDirectoryCard hours and accessibility', () => {
  it('carries the weekly grid and the venue timezone', () => {
    const card = toDirectoryCard(makeListing());

    expect(card.hours['Tue']?.open).toBe(true);
    expect(card.timezone).toBe('Europe/Lisbon');
  });

  it('reads an empty timezone column as null, so the client can default', () => {
    expect(toDirectoryCard(makeListing({ timezone: '' })).timezone).toBeNull();
  });

  it('carries only the near-term dated exceptions', () => {
    const now = new Date('2026-09-10T12:00:00.000Z');
    const card = toDirectoryCard(
      makeListing({
        hoursExceptions: [
          { date: '2026-09-09', open: false, intervals: [], note: 'yesterday' },
          { date: '2026-09-10', open: false, intervals: [], note: 'today' },
          { date: '2026-12-24', open: false, intervals: [], note: 'far off' },
        ],
      }),
      new Map(),
      now,
    );

    expect(card.hoursExceptions.map((each) => each.date)).toEqual([
      '2026-09-09',
      '2026-09-10',
    ]);
    expect(DIRECTORY_CARD_HOURS_EXCEPTION_DAYS_AHEAD).toBeGreaterThan(0);
  });

  it('carries every answer, keeping `unknown` distinct from `no`', () => {
    const card = toDirectoryCard(
      makeListing({
        accessibilityAnswers: {
          ...ALL_UNKNOWN,
          'step-free-entrance': ListingAccessibilityAnswer.Yes,
          'accessible-toilet': ListingAccessibilityAnswer.No,
        },
      }),
    );

    expect(card.accessibilityAnswers['step-free-entrance']).toBe('yes');
    expect(card.accessibilityAnswers['accessible-toilet']).toBe('no');
    expect(card.accessibilityAnswers['quiet-hours']).toBe('unknown');
    expect(Object.keys(card.accessibilityAnswers)).toHaveLength(10);
  });

  it('carries the owner’s ownedBy', () => {
    expect(
      toDirectoryCard(makeListing({ ownedBy: ['trans', 'nonbinary'] })).ownedBy,
    ).toEqual(['trans', 'nonbinary']);
  });

  it('reads a row missing the ownedBy column as [], never undefined', () => {
    const listing = makeListing();
    delete (listing as Partial<Listing>).ownedBy;

    expect(toDirectoryCard(listing).ownedBy).toEqual([]);
  });

  it('fills a row written before a question existed with `unknown`, never `yes`', () => {
    const card = toDirectoryCard(
      makeListing({
        accessibilityAnswers: {
          'step-free-entrance': ListingAccessibilityAnswer.Yes,
        } as ListingAccessibilityAnswerMap,
      }),
    );

    expect(card.accessibilityAnswers['assistance-animals-welcome']).toBe(
      'unknown',
    );
  });
});
