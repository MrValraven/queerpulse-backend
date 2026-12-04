import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import {
  resetImageUrlBaseForTesting,
  setImageUrlBase,
} from '../common/image-url';
import { getRepositoryToken } from '@nestjs/typeorm';
import {
  ArrayContains,
  DataSource,
  EntityManager,
  In,
  IsNull,
  MoreThan,
  Not,
} from 'typeorm';
import { DEFAULT_LIST_LIMIT } from '../common/pagination';
import { AdminQueueNotificationsService } from '../admin-queue-notifications/admin-queue-notifications.service';
import { SafeSpaceVisitsService } from '../safe-space-vouches/safe-space-visits.service';
import { ContentModerationService } from '../content-moderation/content-moderation.service';
import { ADULT_LISTING_CATEGORY_SLUG } from './listing-categories';
import { AdminQueueKey } from '../admin-queue-notifications/admin-queue.registry';
import { MediaCropService } from '../media-crops/media-crops.service';
import { MessagingService } from '../messaging/messaging.service';
import { NotificationType } from '../notifications/entities/notification.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { StorageService } from '../storage/storage.service';
import { SlotPhotoKeysService } from '../storage/slot-photo-keys.service';
import { ImageSlots } from '../storage/image-slot/image-slots.service';
import { InMemoryImageSlotStore } from '../storage/image-slot/in-memory-image-slot-store';
import { ReportsService } from '../reports/reports.service';
import {
  foldedHaystack,
  foldedSearchTerm,
  LISTING_NAME_SEARCH_COLUMNS,
} from '../search/search-text';
import { CreateListingDto } from './dto/create-listing.dto';
import { UpdateListingDto } from './dto/update-listing.dto';
import { AdminCreateListingDto } from './dto/admin-create-listing.dto';
import { AdminUpdateListingDto } from './dto/admin-update-listing.dto';
import { Profile } from '../users/entities/profile.entity';
import {
  ListingModerationAction,
  ListingModerationEvent,
} from './entities/listing-moderation-event.entity';
import { ListingQuestion } from './entities/listing-question.entity';
import { ListingReview } from './entities/listing-review.entity';
import {
  Listing,
  ListingOperatingState,
  ListingStatus,
  SafeSpaceStatus,
} from './entities/listing.entity';
import { emptyAccessibilityAnswers } from './listing-accessibility';
import { emptyListingOnlineDetails } from './listing-online-details';
import { emptyListingMobileDetails } from './listing-mobile-details';
import { ListingCoManagersService } from './listing-co-managers.service';
import { ReviewReplyNotifier } from '../submissions/review-reply-notifier.service';
import { ListingsService } from './listings.service';

// A chainable query-builder stub whose terminal methods resolve to empty
// results by default (mirrors `companies.service.spec.ts`'s `qbStub`).
// Includes the search/counts additions (`leftJoin`/`andWhere`/`select`/
// `addSelect`/`groupBy`/`getRawMany`) `listQueue`'s search+counts (item #8/#9)
// need on top of the original pagination chain. `getManyAndCount`/
// `getRawMany` are declared explicitly (not just via the index signature) so
// a test can reassign their resolved value with `noUncheckedIndexedAccess`
// on without an `| undefined` false positive.
interface QueryBuilderStub extends Record<string, jest.Mock> {
  getManyAndCount: jest.Mock;
  getRawMany: jest.Mock;
}

const qbStub = (): QueryBuilderStub => {
  const qb: Record<string, jest.Mock> = {};
  for (const m of [
    'where',
    'andWhere',
    'leftJoin',
    'orderBy',
    'skip',
    'take',
    'select',
    'addSelect',
    'groupBy',
  ]) {
    qb[m] = jest.fn().mockReturnValue(qb);
  }
  qb.getManyAndCount = jest.fn().mockResolvedValue([[], 0]);
  qb.getRawMany = jest.fn().mockResolvedValue([]);
  return qb as QueryBuilderStub;
};

// Stand-in for the `EntityManager` `dataSource.transaction(...)` hands the
// callback in `setStatus`/`removeByModerator`/`bulkSetStatus`/`bulkRemove`.
// `save` supports both call shapes the real service uses:
// `manager.save(listingInstance)` (one arg — the `Listing` itself, mirrors
// `listings.save`'s "synthesize generated columns" precedent) and
// `manager.save(EntityClass, partialObject)` (two args — a moderation-event
// write). `getRepository` always returns the `listings` mock, the only
// entity the bulk methods fetch a manager-scoped repository for.
//
// Built ONCE per test (`beforeEach` assigns it to the outer `transactionManager`
// and `dataSource.transaction` always hands the SAME instance to the
// callback) rather than fresh inside the `dataSource.transaction` mock body —
// a fresh-per-call manager is unobservable from a test, so `manager.save`
// assertions on moderation-event writes would silently check nothing.
const buildTransactionManager = (listingsRepo: Record<string, jest.Mock>) => {
  const manager = {
    save: jest.fn((first: unknown, second?: object) => {
      if (second !== undefined) {
        return Promise.resolve({ id: 'event-1', ...second });
      }
      return Promise.resolve({
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        updatedAt: new Date('2026-01-01T00:00:00.000Z'),
        ...(first as object),
      });
    }),
    remove: jest.fn((entity: object) => Promise.resolve(entity)),
    getRepository: jest.fn(() => listingsRepo),
  };
  return manager;
};

const baseListing = (overrides: Partial<Listing> = {}): Listing => ({
  id: 'listing-1',
  ref: 'QPL-2026-0001',
  slug: 'lux-cafe',
  ownerId: 'owner-1',
  createdByStaffId: null,
  suggestedByUserId: null,
  status: ListingStatus.Review,
  path: 'claim',
  verify: '',
  name: 'Lux Café',
  cats: [],
  hood: 'Arroios',
  city: '',
  timezone: '',
  badge: '',
  evidence: '',
  ownedBy: [],
  price: '',
  blurb: '',
  tagline: '',
  whatItIs: [],
  tags: [],
  goodFor: [],
  langs: [],
  attributes: [],
  highlights: [],
  entryMode: null,
  coverPolicy: null,
  coverFreeBefore: null,
  payments: [],
  issuesNifInvoices: null,
  inclusionPractices: [],
  saferSpacePolicyUrl: null,
  langsOther: '',
  online: false,
  address: '',
  geocoded: false,
  latitude: null,
  longitude: null,
  hours: {},
  hoursNote: '',
  hoursExceptions: [],
  social: { instagram: '', website: '', email: '', phone: '' },
  photoGallery: [],
  coverPhoto: null,
  // LEGACY derived mirror of the first four `photoGallery` entries.
  photos: { wide: '', d1: '', d2: '', vibe: '' },
  alt: { wide: '', d1: '', d2: '', vibe: '' },
  rel: '',
  ownerName: '',
  ownerRole: '',
  ownerBio: '',
  visibility: 'public',
  linkToProfile: false,
  contactEmail: '',
  notify: [],
  consentOuting: false,
  consentGuide: false,
  queerOwnedVerified: false,
  isPartneredWithQueerpulse: false,
  spaceType: '',
  capacity: null,
  hostNote: '',
  safeSpaceStatus: SafeSpaceStatus.None,
  safeSpaceTier: null,
  safeSpaceVerifier: '',
  safeSpaceReVerifiedAt: null,
  safeSpaceSub: '',
  safeSpacePromises: [],
  safeSpaceVouches: [],
  safeSpaceRemoval: null,
  operatingState: ListingOperatingState.Open,
  operatingStateNote: '',
  operatingStateSetAt: null,
  movedToAddress: '',
  movedToListingId: null,
  detailsConfirmedAt: null,
  accessibilityAnswers: emptyAccessibilityAnswers(),
  accessibilityNote: '',
  services: [],
  menu: { sections: [], file: null, link: '' },
  pricingMode: 'services',
  hasOnlineShop: false,
  onlineDetails: emptyListingOnlineDetails(),
  shopItems: [],
  mobile: false,
  mobileDetails: emptyListingMobileDetails(),
  queerOwnedVerifier: '',
  queerOwnedReVerifiedAt: null,
  queerOwnedBasis: '',
  queerOwnedExpiresAt: null,
  affirmingBaselineAcceptedAt: null,
  isHiddenByOwner: false,
  ownerHiddenAt: null,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  updatedAt: new Date('2026-01-01T00:00:00.000Z'),
  ...overrides,
});

/**
 * A `findOne` that scopes by owner exactly as the real repository does.
 * `loadOwnedOr404` puts the ownership check IN the query (`where: { ref,
 * ownerId }`), so a caller who does not own the listing gets no row at all and
 * the service answers 404 — deliberately not confirming that the ref exists.
 * Passing this rather than a bare `mockResolvedValue` is what keeps those
 * tests proving the scope instead of assuming it.
 */
const scopeFindOneToOwner = (
  findOne: jest.Mock,
  ownerId: string,
  listing: Listing,
) =>
  findOne.mockImplementation((options?: { where?: { ownerId?: string } }) =>
    Promise.resolve(
      options?.where?.ownerId === undefined || options.where.ownerId === ownerId
        ? listing
        : null,
    ),
  );

describe('ListingsService', () => {
  let service: ListingsService;
  let listings: {
    findOne: jest.Mock;
    find: jest.Mock;
    exists: jest.Mock;
    create: jest.Mock;
    save: jest.Mock;
    remove: jest.Mock;
    createQueryBuilder: jest.Mock;
  };
  let profiles: { find: jest.Mock; findOne: jest.Mock };
  let reviews: { findOne: jest.Mock; save: jest.Mock };
  let moderationEvents: {
    save: jest.Mock;
    find: jest.Mock;
    findAndCount: jest.Mock;
    findOne: jest.Mock;
  };
  let questions: {
    findOne: jest.Mock;
    find: jest.Mock;
    create: jest.Mock;
    save: jest.Mock;
  };
  let messaging: { deliverEnquiry: jest.Mock };
  let notifications: { create: jest.Mock };
  // PRD-47: the shared "the subject answered your review" emit, which
  // `replyToReview` calls. Mocked rather than exercised end to end, so
  // these tests assert on the NOTICE this service composes; the notifier's
  // own guards live in `submissions/`.
  let reviewReplies: { notifyReviewReplied: jest.Mock };
  let dataSource: {
    query: jest.Mock;
    transaction: jest.Mock;
    getRepository: jest.Mock;
  };
  // The `ListingCoManager` repository `getOwnerListingHistory` reaches through
  // `dataSource.getRepository` for the team's accepted-seat member ids.
  let coManagerSeats: { find: jest.Mock };
  let coManagers: {
    isActiveCoManager: jest.Mock;
    listingIdsCoManagedBy: jest.Mock;
  };
  let adminQueueNotifications: { announce: jest.Mock };
  // The takedown half of the public-link rule (ENG-742): which successor
  // slugs a moderator has hidden or removed. Empty by default.
  let contentModeration: { statesForAnyType: jest.Mock };
  // ENG-743: `replacedPhotosSafeToDelete` passes every value through by
  // default (nothing else references it).
  let slotPhotoKeys: { replacedPhotosSafeToDelete: jest.Mock };
  // SEC-160: the listing photo slots run through the real `ImageSlots` over
  // an in-memory store, which copies a library photo the requester owns
  // that a case seeds. ENG-747: the store logs the copies a failed write
  // discards.
  let store: InMemoryImageSlotStore;
  let reports: { create: jest.Mock };
  // The stub `EntityManager` every `dataSource.transaction(...)` call in a
  // given test is handed — see `buildTransactionManager`'s doc comment for
  // why this must be a single instance rather than built fresh per call.
  let transactionManager: ReturnType<typeof buildTransactionManager>;

  beforeEach(async () => {
    listings = {
      findOne: jest.fn(),
      // Backs `bulkSetStatus`/`bulkRemove`'s single batched prefetch
      // (`find({ where: { ref: In(refs) } })`) instead of one `findOne` per
      // ref.
      find: jest.fn().mockResolvedValue([]),
      exists: jest.fn().mockResolvedValue(false),
      create: jest.fn((v: object) => v),
      // Synthesizes generated columns so a mapper reading them off a
      // `save()` result never sees `undefined` (mirrors
      // `partners.service.spec.ts`'s identical precedent). `id` defaults to
      // 'listing-new' only when `v` does not already carry one (every call
      // outside `create` passes an already-loaded entity with a real id),
      // which is what proves the admin-queue announce below fires with the
      // row `save()` actually produced rather than one it started with.
      save: jest.fn((v: object) =>
        Promise.resolve({
          id: 'listing-new',
          createdAt: new Date('2026-01-01T00:00:00.000Z'),
          updatedAt: new Date('2026-01-01T00:00:00.000Z'),
          ...v,
        }),
      ),
      remove: jest.fn().mockResolvedValue(undefined),
      createQueryBuilder: jest.fn(() => qbStub()),
    };
    profiles = {
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue(null),
    };
    reviews = {
      findOne: jest.fn(),
      save: jest.fn((v: object) => Promise.resolve(v)),
    };
    moderationEvents = {
      save: jest.fn((v: object) => Promise.resolve({ id: 'event-1', ...v })),
      find: jest.fn().mockResolvedValue([]),
      // Backs `getOwnerListingHistory`'s paginated read (the admin
      // `getListingHistory` still uses the unpaginated `find`).
      findAndCount: jest.fn().mockResolvedValue([[], 0]),
      // Backs `getOwnerListingHistory`'s latest-transfer read. `null` means
      // the listing was never transferred.
      findOne: jest.fn().mockResolvedValue(null),
    };
    questions = {
      findOne: jest.fn(),
      find: jest.fn().mockResolvedValue([]),
      create: jest.fn((v: object) => v),
      save: jest.fn((v: object) =>
        Promise.resolve({
          id: 'question-1',
          createdAt: new Date('2026-01-01T00:00:00.000Z'),
          ...v,
        }),
      ),
    };
    messaging = { deliverEnquiry: jest.fn() };
    notifications = { create: jest.fn() };
    reviewReplies = { notifyReviewReplied: jest.fn() };
    coManagers = {
      isActiveCoManager: jest.fn().mockResolvedValue(false),
      listingIdsCoManagedBy: jest.fn().mockResolvedValue([]),
    };
    contentModeration = {
      statesForAnyType: jest.fn().mockResolvedValue(new Map()),
    };
    slotPhotoKeys = {
      replacedPhotosSafeToDelete: jest.fn((values: string[]) =>
        Promise.resolve(values),
      ),
    };
    store = new InMemoryImageSlotStore();
    adminQueueNotifications = {
      announce: jest.fn().mockResolvedValue(undefined),
    };
    reports = { create: jest.fn() };
    transactionManager = buildTransactionManager(listings);
    coManagerSeats = { find: jest.fn().mockResolvedValue([]) };
    dataSource = {
      getRepository: jest.fn(() => coManagerSeats),
      query: jest.fn().mockResolvedValue([{ seq: '1' }]),
      // `setStatus`/`removeByModerator`/`bulkSetStatus`/`bulkRemove` all run
      // their writes through `dataSource.transaction(...)` — invoke the
      // callback with the single, per-test `transactionManager` stub (scoped
      // to the `listings` mock) rather than a real transaction, so a test can
      // assert on `transactionManager.save`/`.remove` afterward.
      transaction: jest.fn(
        (work: (manager: EntityManager) => Promise<unknown>) =>
          work(transactionManager as unknown as EntityManager),
      ),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ListingsService,
        { provide: getRepositoryToken(Listing), useValue: listings },
        { provide: getRepositoryToken(Profile), useValue: profiles },
        { provide: getRepositoryToken(ListingReview), useValue: reviews },
        {
          provide: getRepositoryToken(ListingModerationEvent),
          useValue: moderationEvents,
        },
        { provide: getRepositoryToken(ListingQuestion), useValue: questions },
        { provide: DataSource, useValue: dataSource },
        { provide: MessagingService, useValue: messaging },
        { provide: NotificationsService, useValue: notifications },
        {
          provide: StorageService,
          useValue: { deleteObjectByReference: jest.fn() },
        },
        // Item #13: disputes + owner-notify tasks file through the shared
        // reports pipeline. A create reaches `create` only for a suggestion,
        // so a bare mock suffices for the existing cases.
        { provide: ReportsService, useValue: reports },
        {
          provide: MediaCropService,
          useValue: { getMany: jest.fn().mockResolvedValue(new Map()) },
        },
        // The second management gate's data source. Every case in THIS file is
        // an owner or a stranger, so the default answer is "no seat" and the
        // owner-vs-stranger behaviour under test is unchanged. The co-manager
        // boundary itself is covered in
        // `listing-co-manager-permissions.spec.ts`, where the answer is varied
        // deliberately.
        { provide: ListingCoManagersService, useValue: coManagers },
        { provide: ReviewReplyNotifier, useValue: reviewReplies },
        {
          provide: AdminQueueNotificationsService,
          useValue: adminQueueNotifications,
        },
        // `ListingsService` takes it for the safe-space visit count; no case
        // here reaches that read.
        {
          provide: SafeSpaceVisitsService,
          useValue: { countIndependentVisits: jest.fn() },
        },
        { provide: ContentModerationService, useValue: contentModeration },
        { provide: SlotPhotoKeysService, useValue: slotPhotoKeys },
        { provide: ImageSlots, useValue: new ImageSlots(store) },
      ],
    }).compile();
    service = module.get(ListingsService);
    // The listing mapper resolves photos through `toImageUrl`, which throws
    // `Service temporarily unavailable` when the base was never wired. Only
    // storage-key fixtures reach it (the M1 foreign-photo cases).
    setImageUrlBase('https://api.test');
  });

  afterEach(() => {
    resetImageUrlBaseForTesting();
  });

  describe('create', () => {
    it('allocates a QPL-<year>-<seq> ref and a slug, defaulting to Review', async () => {
      const dto = { name: 'Lux Café' } as CreateListingDto;
      const result = await service.create('owner-1', dto);

      const year = new Date().getFullYear();
      expect(result.ref).toBe(`QPL-${year}-0001`);
      expect(result.slug).toBe('lux-cafe');
      expect(result.status).toBe(ListingStatus.Review);
      expect(listings.save).toHaveBeenCalledWith(
        expect.objectContaining({
          ownerId: 'owner-1',
          status: ListingStatus.Review,
          name: 'Lux Café',
        }),
      );
    });

    it('defaults every optional draft field so nothing is undefined', async () => {
      await service.create('owner-1', { name: 'Lux Café' } as CreateListingDto);

      expect(listings.save).toHaveBeenCalledWith(
        expect.objectContaining({
          cats: [],
          attributes: [],
          social: { instagram: '', website: '', email: '', phone: '' },
          photos: { wide: '', d1: '', d2: '', vibe: '' },
          consentOuting: false,
        }),
      );
    });

    it('stores the owner’s ownedBy in canonical order and returns it', async () => {
      const result = await service.create('owner-1', {
        name: 'Lux Café',
        ownedBy: ['nonbinary', 'trans'],
      } as CreateListingDto);

      expect(listings.save).toHaveBeenCalledWith(
        expect.objectContaining({ ownedBy: ['trans', 'nonbinary'] }),
      );
      expect(result.ownedBy).toEqual(['trans', 'nonbinary']);
    });

    it('stores an empty ownedBy when the body leaves it out', async () => {
      const result = await service.create('owner-1', {
        name: 'Lux Café',
      } as CreateListingDto);

      expect(listings.save).toHaveBeenCalledWith(
        expect.objectContaining({ ownedBy: [] }),
      );
      expect(result.ownedBy).toEqual([]);
    });

    // A suggester cannot declare the owner's gender or racial identity for
    // them, so the suggest path blanks it with the other owner-personal
    // answers.
    it('stores none of a suggester’s ownedBy', async () => {
      const result = await service.create('member-1', {
        name: 'Lux Café',
        path: 'suggest',
        ownedBy: ['women'],
      } as CreateListingDto);

      expect(listings.save).toHaveBeenCalledWith(
        expect.objectContaining({ ownerId: null, ownedBy: [] }),
      );
      expect(result.ownedBy).toEqual([]);
    });

    // `contactEmail` is retired. A stale cached frontend may still send it, so
    // the DTO accepts it, and the service must drop it on the floor.
    it('ignores a stale contactEmail: never stored and never returned', async () => {
      const result = await service.create('owner-1', {
        name: 'Lux Café',
        contactEmail: 'ana@example.com',
      } as CreateListingDto);

      const [savedListing] = listings.save.mock.calls[0] as [
        Record<string, unknown>,
      ];
      expect(savedListing).not.toHaveProperty('contactEmail');
      expect(result).not.toHaveProperty('contactEmail');
    });

    it('retries the slug on a 23505 unique-violation race', async () => {
      listings.exists
        .mockResolvedValueOnce(true) // first candidate taken
        .mockResolvedValueOnce(false);

      const result = await service.create('owner-1', {
        name: 'Lux Café',
      } as CreateListingDto);
      expect(result.slug).toBeDefined();
      expect(listings.exists).toHaveBeenCalledTimes(2);
    });

    it('tells the listing-submission queue with the saved row id', async () => {
      await service.create('owner-1', { name: 'Lux Café' } as CreateListingDto);

      expect(adminQueueNotifications.announce).toHaveBeenCalledWith(
        AdminQueueKey.ListingSubmissions,
        'listing-new',
      );
    });

    it('tells nobody when the listing is never saved', async () => {
      listings.save.mockRejectedValueOnce(new Error('write failed'));

      await expect(
        service.create('owner-1', { name: 'Lux Café' } as CreateListingDto),
      ).rejects.toThrow('write failed');
      expect(adminQueueNotifications.announce).not.toHaveBeenCalled();
    });

    describe('who holds the new listing', () => {
      /** What `listings.save` was handed, which is the row as it was written. */
      const savedRow = (): Record<string, unknown> => {
        const [firstCall] = listings.save.mock.calls as [
          Record<string, unknown>,
        ][];
        expect(firstCall).toBeDefined();
        return firstCall![0];
      };

      it('keeps a suggestion with the platform and records the suggester apart', async () => {
        await service.create('member-1', {
          name: 'Lux Café',
          path: 'suggest',
          ownerName: 'Ana',
          visibility: 'anon',
          linkToProfile: true,
        } as CreateListingDto);

        const row = savedRow();
        expect(row).toEqual(
          expect.objectContaining({
            ownerId: null,
            suggestedByUserId: 'member-1',
            affirmingBaselineAcceptedAt: null,
            ownerName: '',
            visibility: '',
            linkToProfile: false,
          }),
        );
      });

      it('makes the claimant the owner, with an acceptance and no suggester', async () => {
        await service.create('member-1', {
          name: 'Lux Café',
          path: 'claim',
          hours: {
            Mon: { open: true, intervals: [{ from: '09:00', to: '17:00' }] },
          },
          photoGallery: [
            { image: 'https://example.com/front.jpg', alt: 'The front door' },
          ],
        } as CreateListingDto);

        const row = savedRow();
        expect(row).toEqual(expect.objectContaining({ ownerId: 'member-1' }));
        // `normalizeCreate` omits the column and the claim path passes no
        // overrides, so the create call carries no such property at all.
        expect(row.suggestedByUserId).toBeUndefined();
        expect(row.affirmingBaselineAcceptedAt).toBeInstanceOf(Date);
      });
    });

    describe('owner outreach', () => {
      /** The reason codes of every report the create filed. */
      const filedReasonCodes = (): unknown[] =>
        (reports.create.mock.calls as [string, { reasonCode: string }][]).map(
          ([, reportBody]) => reportBody.reasonCode,
        );

      // `badge: 'friendly'` says the business is LGBTQ+ friendly as opposed
      // to queer-owned. On the claim path the submitter is its owner, so
      // nobody needs to reach out to the business.
      it('files no owner-outreach task for a claim-path create with the friendly badge', async () => {
        await service.create('member-1', {
          name: 'Lux Café',
          path: 'claim',
          badge: 'friendly',
          hours: {
            Mon: { open: true, intervals: [{ from: '09:00', to: '17:00' }] },
          },
          photoGallery: [
            { image: 'https://example.com/front.jpg', alt: 'The front door' },
          ],
        } as CreateListingDto);

        expect(listings.save).toHaveBeenCalled();
        expect(filedReasonCodes()).not.toContain('listing_owner_notify');
      });

      it('files an owner-outreach task for a suggestion', async () => {
        await service.create('member-1', {
          name: 'Lux Café',
          path: 'suggest',
        } as CreateListingDto);

        expect(reports.create).toHaveBeenCalledWith(
          'member-1',
          expect.objectContaining({
            reasonCode: 'listing_owner_notify',
            detail: expect.stringContaining(
              'Owner outreach: suggested listing',
            ) as unknown,
          }),
        );
      });
    });

    describe('listing attributes', () => {
      it('stores the attribute fields as the rules resolve them', async () => {
        await service.create('owner-1', {
          name: 'Lux Café',
          cats: ['nightlife'],
          attributes: [' DJ-nights', 'terrace'],
          highlights: ['dj-nights'],
          entryMode: 'walkIn',
          coverPolicy: 'freeBefore',
          coverFreeBefore: '23:00',
          payments: ['cash', 'card'],
          inclusionPractices: ['safer-space-policy', 'chosen-name'],
          saferSpacePolicyUrl: 'luxcafe.pt/safer-space',
          langs: ['pt', 'en'],
          langsOther: ' Tetum ',
        } as CreateListingDto);

        expect(listings.save).toHaveBeenCalledWith(
          expect.objectContaining({
            attributes: ['dj-nights', 'terrace'],
            highlights: ['dj-nights'],
            entryMode: 'walkIn',
            coverPolicy: 'freeBefore',
            coverFreeBefore: '23:00',
            payments: ['card', 'cash'],
            inclusionPractices: ['chosen-name', 'safer-space-policy'],
            saferSpacePolicyUrl: 'https://luxcafe.pt/safer-space',
            langs: ['pt', 'en'],
            langsOther: 'Tetum',
          }),
        );
      });

      it('400s an unknown attribute before drawing a ref or saving', async () => {
        const attempt = service.create('owner-1', {
          name: 'Lux Café',
          cats: ['food'],
          attributes: ['terrace', 'rooftop-pool'],
        } as CreateListingDto);

        await expect(attempt).rejects.toBeInstanceOf(BadRequestException);
        await expect(attempt).rejects.toThrow(
          'Unknown listing attributes: "rooftop-pool". Pick from GET /directory/attributes.',
        );
        expect(dataSource.query).not.toHaveBeenCalled();
        expect(listings.save).not.toHaveBeenCalled();
      });

      it('400s an attribute the categories are not offered', async () => {
        await expect(
          service.create('owner-1', {
            name: 'Navalha',
            cats: ['grooming'],
            attributes: ['dj-nights'],
          } as CreateListingDto),
        ).rejects.toThrow(
          'Attribute "dj-nights" is not offered to this listing.',
        );
        expect(listings.save).not.toHaveBeenCalled();
      });

      it('accepts the retired tags and goodFor and stores neither', async () => {
        await service.create('owner-1', {
          name: 'Lux Café',
          tags: ['Terrace'],
          goodFor: ['Solo-friendly'],
        } as CreateListingDto);

        const [savedListing] = listings.save.mock.calls[0] as [Listing];
        expect(savedListing).not.toHaveProperty('tags');
        expect(savedListing).not.toHaveProperty('goodFor');
      });

      it('stores a suggestion’s attributes like any other listing, and none of its ownedBy', async () => {
        await service.create('member-1', {
          name: 'Lux Café',
          path: 'suggest',
          cats: ['food'],
          attributes: ['vegan-options'],
          highlights: ['vegan-options'],
          ownedBy: ['migrant'],
        } as CreateListingDto);

        expect(listings.save).toHaveBeenCalledWith(
          expect.objectContaining({
            attributes: ['vegan-options'],
            highlights: ['vegan-options'],
            ownedBy: [],
          }),
        );
      });
    });
  });

  describe('listings with no fixed premises', () => {
    const OWNER_ID = 'owner-1';
    const MEETING_POINT = {
      hood: 'Santa Maria Maior',
      address: 'Praça do Comércio',
      latitude: 38.7075,
      longitude: -9.1364,
    };
    const SCISSORS_PHOTO_URL = 'https://images.unsplash.com/photo-scissors.jpg';
    const ONLINE_AND_MOBILE =
      'A listing that is out and about (mobile) cannot also be online only.';

    const mobileBody = (overrides: Partial<CreateListingDto> = {}) =>
      ({
        name: 'Corte Móvel',
        cats: ['grooming'],
        mobile: true,
        mobileDetails: {
          allOfCity: false,
          parishes: ['Arroios', 'Penha de França', 'Estrela'],
        },
        ...overrides,
      }) as CreateListingDto;

    const storedMobileListing = (overrides: Partial<Listing> = {}) =>
      baseListing({
        ownerId: OWNER_ID,
        cats: ['tours'],
        mobile: true,
        hood: '',
        address: '',
        latitude: null,
        longitude: null,
        mobileDetails: emptyListingMobileDetails(),
        ...overrides,
      });

    const savedRow = () =>
      (listings.save.mock.calls.at(-1) as [Listing] | undefined)?.[0];

    describe('create', () => {
      it('stores a mobile listing with no meeting point and no location', async () => {
        const result = await service.create(
          OWNER_ID,
          mobileBody({
            hood: 'Arroios',
            address: 'Rua do Benformoso 12',
            latitude: 38.72,
            city: 'Lisboa',
          }),
        );

        expect(savedRow()).toEqual(
          expect.objectContaining({
            online: false,
            mobile: true,
            hood: '',
            address: '',
            geocoded: false,
            latitude: null,
            longitude: null,
            city: 'Lisbon',
          }),
        );
        expect(savedRow()?.mobileDetails).toEqual({
          allOfCity: false,
          parishes: ['Arroios', 'Estrela', 'Penha de França'],
          alsoTravelsTo: [],
          byAppointment: false,
        });
        expect(result.mobile).toBe(true);
        expect(result.mobileDetails.parishes).toHaveLength(3);
      });

      it('keeps a meeting point that has both coordinates', async () => {
        await service.create(
          OWNER_ID,
          mobileBody({
            cats: ['tours'],
            mobileDetails: { allOfCity: true },
            geocoded: true,
            ...MEETING_POINT,
          }),
        );

        expect(savedRow()).toEqual(
          expect.objectContaining({
            mobile: true,
            geocoded: true,
            ...MEETING_POINT,
          }),
        );
      });

      it('refuses online and mobile together before drawing a ref, ahead of any category rule', async () => {
        await expect(
          service.create(OWNER_ID, mobileBody({ online: true })),
        ).rejects.toThrow(ONLINE_AND_MOBILE);
        expect(dataSource.query).not.toHaveBeenCalled();
        expect(listings.save).not.toHaveBeenCalled();
      });

      it('refuses "some parishes" with none picked', async () => {
        await expect(
          service.create(
            OWNER_ID,
            mobileBody({ mobileDetails: { allOfCity: false, parishes: [] } }),
          ),
        ).rejects.toThrow(
          'mobileDetails.parishes needs at least one parish when allOfCity is false.',
        );
        expect(listings.save).not.toHaveBeenCalled();
      });

      it('refuses a parish outside the 24', async () => {
        await expect(
          service.create(
            OWNER_ID,
            mobileBody({
              mobileDetails: { allOfCity: false, parishes: ['Anjos'] },
            }),
          ),
        ).rejects.toThrow(
          'mobileDetails.parishes holds a name outside the 24 Lisbon parishes: "Anjos".',
        );
      });

      it('offers the place categories, the two new ones included, to a mobile listing', async () => {
        await expect(
          service.create(
            OWNER_ID,
            mobileBody({ cats: ['tours', 'home-services'] }),
          ),
        ).resolves.toBeDefined();
        await expect(
          service.create(OWNER_ID, mobileBody({ cats: ['apparel'] })),
        ).rejects.toThrow(
          'Category "apparel" is not offered to place listings',
        );
      });

      it('lets a mobile listing also sell online, as a place does', async () => {
        await service.create(
          OWNER_ID,
          mobileBody({
            hasOnlineShop: true,
            onlineDetails: {
              mainLink: { url: 'cortemovel.pt', kind: 'booking' },
            },
          }),
        );

        expect(savedRow()?.hasOnlineShop).toBe(true);
        expect(savedRow()?.onlineDetails.mainLink).toEqual({
          url: 'https://cortemovel.pt',
          kind: 'booking',
        });
      });

      it('gives a place the default details whatever the body sent', async () => {
        await service.create(OWNER_ID, {
          name: 'Casa',
          cats: ['food'],
          mobileDetails: { allOfCity: false, parishes: ['Arroios'] },
        } as CreateListingDto);

        expect(savedRow()?.mobile).toBe(false);
        expect(savedRow()?.mobileDetails).toEqual(emptyListingMobileDetails());
      });

      it('applies the mobile rules to a staff create', async () => {
        await service.adminCreate('admin-1', {
          name: 'Mudanças Arco-Íris',
          cats: ['home-services'],
          mobile: true,
          mobileDetails: {
            allOfCity: true,
            alsoTravelsTo: ['Oeiras', 'Almada'],
            byAppointment: true,
          },
          hood: 'Arroios',
          address: 'Rua X 1',
          publishState: 'review',
        } as AdminCreateListingDto);

        expect(savedRow()).toEqual(
          expect.objectContaining({
            mobile: true,
            hood: '',
            address: '',
            latitude: null,
            longitude: null,
          }),
        );
        expect(savedRow()?.mobileDetails).toEqual({
          allOfCity: true,
          parishes: [],
          alsoTravelsTo: ['Almada', 'Oeiras'],
          byAppointment: true,
        });
      });

      it('refuses online and mobile together on a staff create', async () => {
        await expect(
          service.adminCreate('admin-1', {
            name: 'Both',
            cats: ['tours'],
            online: true,
            mobile: true,
            publishState: 'review',
          } as AdminCreateListingDto),
        ).rejects.toThrow(ONLINE_AND_MOBILE);
        expect(listings.save).not.toHaveBeenCalled();
      });
    });

    describe('the claim path', () => {
      const claimedMobile = (overrides: Partial<CreateListingDto> = {}) =>
        mobileBody({
          path: 'claim',
          photoGallery: [
            { image: SCISSORS_PHOTO_URL, alt: 'Scissors on a towel' },
          ],
          ...overrides,
        });

      it('answers an online and mobile claim with the online+mobile rule, ahead of the claim-presence rule', async () => {
        await expect(
          service.create(OWNER_ID, claimedMobile({ online: true })),
        ).rejects.toThrow(ONLINE_AND_MOBILE);
      });

      it('asks a mobile listing for opening hours or "by appointment only"', async () => {
        await expect(service.create(OWNER_ID, claimedMobile())).rejects.toThrow(
          'Claiming a listing requires opening hours or "by appointment only".',
        );
      });

      it('takes "by appointment only" in place of opening hours', async () => {
        await expect(
          service.create(
            OWNER_ID,
            claimedMobile({
              mobileDetails: { allOfCity: true, byAppointment: true },
            }),
          ),
        ).resolves.toBeDefined();
      });

      it('takes one open day', async () => {
        await expect(
          service.create(
            OWNER_ID,
            claimedMobile({
              hours: {
                Mon: {
                  open: true,
                  intervals: [{ from: '09:00', to: '18:00' }],
                },
              },
            }),
          ),
        ).resolves.toBeDefined();
      });

      it('asks nothing of a suggested mobile listing', async () => {
        await expect(
          service.create('member-1', mobileBody({ path: 'suggest' })),
        ).resolves.toBeDefined();
      });
    });

    describe('edits', () => {
      it('blanks the location when a PATCH turns a place into a mobile listing with no coordinates', async () => {
        listings.findOne.mockResolvedValue(
          baseListing({
            ownerId: OWNER_ID,
            cats: ['grooming'],
            address: 'Rua do Benformoso 12',
            geocoded: true,
            latitude: 38.72,
            longitude: -9.135,
          }),
        );

        const dto = await service.update('QPL-2026-0001', OWNER_ID, {
          mobile: true,
          mobileDetails: { allOfCity: true },
          latitude: null as unknown as number,
          longitude: null as unknown as number,
        });

        expect(savedRow()).toEqual(
          expect.objectContaining({
            mobile: true,
            hood: '',
            address: '',
            geocoded: false,
            latitude: null,
            longitude: null,
          }),
        );
        expect(dto.mobile).toBe(true);
      });

      it('keeps the stored pin as the meeting point when a PATCH turning a place mobile sends no coordinates', async () => {
        listings.findOne.mockResolvedValue(
          baseListing({
            ownerId: OWNER_ID,
            cats: ['tours'],
            geocoded: true,
            ...MEETING_POINT,
          }),
        );

        await service.update('QPL-2026-0001', OWNER_ID, { mobile: true });

        expect(savedRow()).toEqual(
          expect.objectContaining({ mobile: true, ...MEETING_POINT }),
        );
      });

      it('resets the details when a mobile listing becomes a place', async () => {
        listings.findOne.mockResolvedValue(
          storedMobileListing({
            mobileDetails: {
              allOfCity: false,
              parishes: ['Arroios'],
              alsoTravelsTo: [],
              byAppointment: true,
            },
          }),
        );

        await service.update('QPL-2026-0001', OWNER_ID, {
          mobile: false,
          hood: 'Arroios',
          address: 'Rua X 1',
          latitude: 38.72,
          longitude: -9.135,
        });

        expect(savedRow()?.mobile).toBe(false);
        expect(savedRow()?.mobileDetails).toEqual(emptyListingMobileDetails());
        expect(savedRow()?.address).toBe('Rua X 1');
      });

      it('refuses a PATCH that makes a mobile listing online and leaves mobile set', async () => {
        listings.findOne.mockResolvedValue(storedMobileListing());

        await expect(
          service.update('QPL-2026-0001', OWNER_ID, {
            online: true,
            cats: ['classes'],
          }),
        ).rejects.toThrow(ONLINE_AND_MOBILE);
        expect(listings.save).not.toHaveBeenCalled();
      });

      it('moves a mobile listing online when the same PATCH clears mobile', async () => {
        listings.findOne.mockResolvedValue(storedMobileListing());

        await service.update('QPL-2026-0001', OWNER_ID, {
          online: true,
          mobile: false,
          cats: ['classes'],
          onlineDetails: {
            mainLink: { url: 'lisboaape.pt', kind: 'booking' },
          },
        });

        expect(savedRow()).toEqual(
          expect.objectContaining({ online: true, mobile: false }),
        );
        expect(savedRow()?.mobileDetails).toEqual(emptyListingMobileDetails());
      });

      it.each([
        [
          'a place',
          baseListing({
            ownerId: OWNER_ID,
            status: ListingStatus.Live,
            blurb: 'Same blurb',
            mobile: false,
            mobileDetails: {} as Listing['mobileDetails'],
          }),
        ],
        [
          'a mobile listing',
          storedMobileListing({
            status: ListingStatus.Live,
            blurb: 'Same blurb',
            mobileDetails: {} as Listing['mobileDetails'],
          }),
        ],
      ])(
        'writes no audit row for an unrelated PATCH on %s from before the mobile fields',
        async (_label, storedRow) => {
          listings.findOne.mockResolvedValue(storedRow);

          const dto = await service.update('QPL-2026-0001', OWNER_ID, {
            blurb: 'Same blurb',
          });

          expect(dto.detailsConfirmedAt).toBeNull();
          expect(transactionManager.save).not.toHaveBeenCalled();
        },
      );

      it('names a change to where the business works in the owner_edited audit row', async () => {
        listings.findOne.mockResolvedValue(
          storedMobileListing({ status: ListingStatus.Live }),
        );

        await service.update('QPL-2026-0001', OWNER_ID, {
          mobileDetails: { allOfCity: false, parishes: ['Belém'] },
        });

        expect(transactionManager.save).toHaveBeenCalledWith(
          ListingModerationEvent,
          expect.objectContaining({
            changedFields: ['mobileDetails'],
            reason: expect.stringContaining(
              'where the business works',
            ) as unknown,
          }),
        );
      });
    });

    describe('listManaged', () => {
      const runnableScope = {
        status: ListingStatus.Live,
        isHiddenByOwner: false,
        operatingState: Not(ListingOperatingState.PermanentlyClosed),
        cats: Not(ArrayContains([ADULT_LISTING_CATEGORY_SLUG])),
      };

      it('lists the runnable listings the member owns or co-manages, by name, with kind and meeting point', async () => {
        coManagers.listingIdsCoManagedBy.mockResolvedValue(['listing-co']);
        listings.find.mockResolvedValue([
          storedMobileListing({
            id: 'listing-co',
            ref: 'QPL-2026-0002',
            slug: 'lisboa-a-pe',
            name: 'Lisboa a Pé',
            ...MEETING_POINT,
          }),
          baseListing({
            id: 'listing-1',
            ref: 'QPL-2026-0001',
            slug: 'lux-cafe',
            name: 'Lux Café',
          }),
        ]);

        const items = await service.listManaged(OWNER_ID);

        expect(listings.find).toHaveBeenCalledWith({
          where: [
            { ...runnableScope, ownerId: OWNER_ID },
            { ...runnableScope, id: In(['listing-co']) },
          ],
          // Only the columns `toManagedListingItem` reads.
          select: [
            'id',
            'ref',
            'slug',
            'name',
            'online',
            'mobile',
            'address',
            'hood',
            'latitude',
            'longitude',
          ],
          order: { name: 'ASC' },
          take: DEFAULT_LIST_LIMIT,
        });
        expect(items).toEqual([
          {
            id: 'listing-co',
            ref: 'QPL-2026-0002',
            slug: 'lisboa-a-pe',
            name: 'Lisboa a Pé',
            kind: 'mobile',
            meetingPoint: {
              address: 'Praça do Comércio',
              hood: 'Santa Maria Maior',
              latitude: 38.7075,
              longitude: -9.1364,
            },
          },
          {
            id: 'listing-1',
            ref: 'QPL-2026-0001',
            slug: 'lux-cafe',
            name: 'Lux Café',
            kind: 'place',
            meetingPoint: null,
          },
        ]);
      });

      it('leaves 18+ businesses out of both the owned and the co-managed branch, as the run-by check refuses them (D6)', async () => {
        coManagers.listingIdsCoManagedBy.mockResolvedValue(['listing-co']);

        await service.listManaged(OWNER_ID);

        const [options] = listings.find.mock.calls.at(-1) as [
          { where: { cats: unknown }[] },
        ];
        expect(options.where).toHaveLength(2);
        for (const branch of options.where) {
          expect(branch.cats).toEqual(
            Not(ArrayContains([ADULT_LISTING_CATEGORY_SLUG])),
          );
        }
      });

      it('asks for the owned listings alone when the member co-manages none', async () => {
        await service.listManaged(OWNER_ID);

        expect(listings.find).toHaveBeenCalledWith(
          expect.objectContaining({
            where: [{ ...runnableScope, ownerId: OWNER_ID }],
          }),
        );
      });
    });
  });

  describe('listMine', () => {
    it('scopes the query to the caller and paginates', async () => {
      await service.listMine('owner-1', { page: 2 });

      const qb = listings.createQueryBuilder.mock.results[0]!.value as {
        where: jest.Mock;
        skip: jest.Mock;
      };
      expect(qb.where).toHaveBeenCalledWith('l.owner_id = :userId', {
        userId: 'owner-1',
      });
      expect(qb.skip).toHaveBeenCalled();
    });
  });

  describe('getByRef', () => {
    it('404s an unknown ref', async () => {
      listings.findOne.mockResolvedValue(null);
      await expect(
        service.getByRef('QPL-2026-9999', 'owner-1'),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('404s a caller who does not own the listing', async () => {
      scopeFindOneToOwner(
        listings.findOne,
        'owner-1',
        baseListing({ ownerId: 'owner-1' }),
      );
      await expect(
        service.getByRef('QPL-2026-0001', 'someone-else'),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('returns the listing to its owner', async () => {
      listings.findOne.mockResolvedValue(baseListing({ ownerId: 'owner-1' }));
      const dto = await service.getByRef('QPL-2026-0001', 'owner-1');
      expect(dto.ref).toBe('QPL-2026-0001');
      expect(dto.name).toBe('Lux Café');
    });
  });

  describe('loadOwnedOrCoManagedOr404', () => {
    it('answers the owner with isOwner true, an active co-manager with false and anyone else with the plain 404', async () => {
      const listing = baseListing({ ownerId: 'owner-1' });
      listings.findOne.mockResolvedValue(listing);

      await expect(
        service.loadOwnedOrCoManagedOr404('QPL-2026-0001', 'owner-1'),
      ).resolves.toEqual({ listing, isOwner: true });
      expect(coManagers.isActiveCoManager).not.toHaveBeenCalled();

      coManagers.isActiveCoManager.mockResolvedValueOnce(true);
      await expect(
        service.loadOwnedOrCoManagedOr404('QPL-2026-0001', 'co-manager-1'),
      ).resolves.toEqual({ listing, isOwner: false });
      expect(coManagers.isActiveCoManager).toHaveBeenLastCalledWith(
        'listing-1',
        'co-manager-1',
      );

      coManagers.isActiveCoManager.mockResolvedValueOnce(false);
      const strangerCall = service.loadOwnedOrCoManagedOr404(
        'QPL-2026-0001',
        'stranger-1',
      );
      await expect(strangerCall).rejects.toBeInstanceOf(NotFoundException);
      await expect(strangerCall).rejects.toMatchObject({
        response: {
          statusCode: 404,
          message: 'Listing not found',
          error: 'Not Found',
        },
      });
      await expect(strangerCall).rejects.not.toHaveProperty('response.code');
    });
  });

  describe('update', () => {
    it('404s a non-owner and writes nothing', async () => {
      scopeFindOneToOwner(
        listings.findOne,
        'owner-1',
        baseListing({ ownerId: 'owner-1' }),
      );
      await expect(
        service.update('QPL-2026-0001', 'someone-else', { blurb: 'nope' }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(listings.save).not.toHaveBeenCalled();
    });

    it('patches only the given fields for the owner', async () => {
      listings.findOne.mockResolvedValue(
        baseListing({ ownerId: 'owner-1', blurb: 'old' }),
      );

      const dto = await service.update('QPL-2026-0001', 'owner-1', {
        blurb: 'new blurb',
      });

      expect(dto.blurb).toBe('new blurb');
      expect(dto.name).toBe('Lux Café'); // untouched field preserved
    });

    it('accepts a stale path in the patch and keeps the path the listing came in on', async () => {
      // An older cached frontend still sends `path`. It is fixed at creation,
      // so the PATCH succeeds and the stored value stays as it was.
      listings.findOne.mockResolvedValue(
        baseListing({ ownerId: 'owner-1', path: 'suggest' }),
      );

      const dto = await service.update('QPL-2026-0001', 'owner-1', {
        path: 'claim',
      });

      expect(dto.path).toBe('suggest');
      expect(listings.save).toHaveBeenCalledWith(
        expect.objectContaining({ path: 'suggest' }),
      );
    });

    it('merges partial social/photos patches instead of replacing the whole object', async () => {
      listings.findOne.mockResolvedValue(
        baseListing({
          ownerId: 'owner-1',
          social: {
            instagram: '@lux',
            website: '',
            email: 'a@b.com',
            phone: '',
          },
        }),
      );

      const dto = await service.update('QPL-2026-0001', 'owner-1', {
        social: { phone: '+351123' },
      });

      expect(dto.social).toEqual({
        instagram: '@lux',
        website: '',
        email: 'a@b.com',
        phone: '+351123',
      });
    });

    // Regression test: `changedListingFields` used to compare jsonb columns
    // with a plain `JSON.stringify`, which is sensitive to key order. Postgres
    // reorders jsonb object keys on read (shorter keys first) independent of
    // how `applyUpdate`/`normalizeListingMenu` wrote them, so the "before"
    // listing's `menu` carried a different key order than the freshly
    // normalized "after" value even when nothing about the menu had changed:
    // every owner PATCH falsely stamped `detailsConfirmedAt` and wrote an
    // `owner_edited` audit row. This mimics that jsonb reordering directly in
    // the fixture (`{ file, link, sections }` instead of the normalizer's own
    // `{ sections, file, link }`) since the mocked repository does not round-
    // trip through Postgres.
    it('does not treat a same-content, differently-ordered menu as changed', async () => {
      listings.findOne.mockResolvedValue(
        baseListing({
          ownerId: 'owner-1',
          status: ListingStatus.Live,
          menu: { file: null, link: '', sections: [] },
        }),
      );

      const dto = await service.update('QPL-2026-0001', 'owner-1', {
        menu: { sections: [], file: null, link: '' },
      });

      expect(dto.detailsConfirmedAt).toBeNull();
      expect(transactionManager.save).not.toHaveBeenCalled();
      expect(listings.save).toHaveBeenCalled();
    });

    // A row saved before menus had a currency holds no `currency` key. The
    // edit path heals it before the "before" snapshot, so an unrelated PATCH
    // compares like with like and records nothing.
    it('records no edit for an unrelated PATCH on a menu saved before currencies', async () => {
      listings.findOne.mockResolvedValue(
        baseListing({
          ownerId: 'owner-1',
          status: ListingStatus.Live,
          menu: {
            sections: [
              {
                title: 'Coffee',
                items: [
                  {
                    name: 'Bica',
                    price: 'market price',
                    description: '',
                    dietary: [],
                  },
                ],
              },
            ],
            file: null,
            link: '',
          },
        }),
      );

      const dto = await service.update('QPL-2026-0001', 'owner-1', {
        contactEmail: 'ana@example.com',
      });

      expect(dto.detailsConfirmedAt).toBeNull();
      expect(transactionManager.save).not.toHaveBeenCalled();
      const [savedListing] = listings.save.mock.calls[0] as [Listing];
      expect(savedListing.menu.currency).toBe('EUR');
      expect(savedListing.menu.sections[0]?.items[0]?.price).toBe(
        'market price',
      );
    });

    // A row saved before sub-sections holds sections with no `subsections`
    // key. The normalizer writes `subsections: []` on every section, so the
    // edit path heals the stored sections first and re-sending the same menu
    // compares equal.
    it('records no edit when a PATCH re-sends a menu stored without subsections', async () => {
      listings.findOne.mockResolvedValue(
        baseListing({
          ownerId: 'owner-1',
          status: ListingStatus.Live,
          menu: {
            sections: [
              {
                title: 'Coffee',
                items: [
                  {
                    name: 'Bica',
                    price: '0.90',
                    description: '',
                    dietary: [],
                  },
                ],
              },
            ],
            file: null,
            link: '',
          },
        }),
      );

      const dto = await service.update('QPL-2026-0001', 'owner-1', {
        menu: {
          sections: [
            {
              title: 'Coffee',
              items: [
                { name: 'Bica', price: '0.90', description: '', dietary: [] },
              ],
            },
          ],
          file: null,
          link: '',
        },
      });

      expect(dto.detailsConfirmedAt).toBeNull();
      expect(transactionManager.save).not.toHaveBeenCalled();
    });

    it('heals a section stored without subsections on an unrelated PATCH and records no edit', async () => {
      listings.findOne.mockResolvedValue(
        baseListing({
          ownerId: 'owner-1',
          status: ListingStatus.Live,
          menu: {
            sections: [{ title: 'Coffee', items: [] }],
            file: null,
            link: '',
          },
        }),
      );

      const dto = await service.update('QPL-2026-0001', 'owner-1', {
        contactEmail: 'ana@example.com',
      });

      expect(dto.detailsConfirmedAt).toBeNull();
      expect(transactionManager.save).not.toHaveBeenCalled();
      const [savedListing] = listings.save.mock.calls[0] as [Listing];
      expect(savedListing.menu.sections[0]?.subsections).toEqual([]);
    });

    // Postgres hands jsonb keys back in its own order, so the stored
    // sub-section item below lists its keys differently from the
    // normalizer's own `name, price, priceGlass, priceBottle, ...` order.
    it('does not treat a differently-ordered sub-section item as a change', async () => {
      listings.findOne.mockResolvedValue(
        baseListing({
          ownerId: 'owner-1',
          status: ListingStatus.Live,
          menu: {
            link: '',
            file: null,
            sections: [
              {
                subsections: [
                  {
                    items: [
                      {
                        dietary: ['vegan'],
                        name: 'Douro',
                        priceBottle: '24.00',
                        priceGlass: '5.50',
                        price: '',
                        description: '',
                      },
                    ],
                    title: 'Red',
                  },
                ],
                items: [],
                title: 'Wines',
              },
            ],
          },
        }),
      );

      const dto = await service.update('QPL-2026-0001', 'owner-1', {
        menu: {
          sections: [
            {
              title: 'Wines',
              items: [],
              subsections: [
                {
                  title: 'Red',
                  items: [
                    {
                      name: 'Douro',
                      price: '',
                      priceGlass: '5.50',
                      priceBottle: '24.00',
                      description: '',
                      dietary: ['vegan'],
                    },
                  ],
                },
              ],
            },
          ],
          file: null,
          link: '',
        },
      });

      expect(dto.detailsConfirmedAt).toBeNull();
      expect(transactionManager.save).not.toHaveBeenCalled();
    });

    // `contactEmail` is retired: a stale client may still PATCH it, and the
    // service leaves the stored value alone, so no `owner_edited` row or
    // freshness stamp can ever name it.
    it('ignores a stale contactEmail on a live listing and records no edit for it', async () => {
      listings.findOne.mockResolvedValue(
        baseListing({
          ownerId: 'owner-1',
          status: ListingStatus.Live,
          contactEmail: 'stored-before-retirement@example.com',
        }),
      );

      const dto = await service.update('QPL-2026-0001', 'owner-1', {
        contactEmail: 'ana@example.com',
      });

      const [savedListing] = listings.save.mock.calls[0] as [Listing];
      expect(savedListing.contactEmail).toBe(
        'stored-before-retirement@example.com',
      );
      expect(dto).not.toHaveProperty('contactEmail');
      expect(dto.detailsConfirmedAt).toBeNull();
      expect(transactionManager.save).not.toHaveBeenCalled();
    });

    describe('listing attributes', () => {
      it('saves an unrelated edit on a listing that carries an attribute it is no longer offered', async () => {
        listings.findOne.mockResolvedValue(
          baseListing({
            ownerId: 'owner-1',
            cats: ['grooming'],
            attributes: ['dj-nights'],
            highlights: ['dj-nights'],
          }),
        );

        const result = await service.update('QPL-2026-0001', 'owner-1', {
          blurb: 'Now a barbershop.',
        });

        expect(result).toMatchObject({
          attributes: ['dj-nights'],
          highlights: ['dj-nights'],
        });
      });

      it('leaves every attribute field alone when the patch does not mention them', async () => {
        listings.findOne.mockResolvedValue(
          baseListing({
            ownerId: 'owner-1',
            cats: ['nightlife'],
            attributes: ['dj-nights', 'terrace'],
            highlights: ['dj-nights'],
            entryMode: 'membersOnly',
            coverPolicy: 'freeBefore',
            coverFreeBefore: '23:00',
            payments: ['card', 'cash'],
            issuesNifInvoices: true,
            inclusionPractices: ['chosen-name', 'safer-space-policy'],
            saferSpacePolicyUrl: 'https://luxcafe.pt/safer-space',
            langs: ['pt', 'en'],
            langsOther: 'Tetum',
          }),
        );

        const result = await service.update('QPL-2026-0001', 'owner-1', {
          blurb: 'new blurb',
        });

        expect(result).toMatchObject({
          attributes: ['dj-nights', 'terrace'],
          highlights: ['dj-nights'],
          entryMode: 'membersOnly',
          coverPolicy: 'freeBefore',
          coverFreeBefore: '23:00',
          payments: ['card', 'cash'],
          issuesNifInvoices: true,
          inclusionPractices: ['chosen-name', 'safer-space-policy'],
          saferSpacePolicyUrl: 'https://luxcafe.pt/safer-space',
          langs: ['pt', 'en'],
          langsOther: 'Tetum',
        });
      });

      it('keeps a carried attribute when the owner re-sends it beside a new one', async () => {
        listings.findOne.mockResolvedValue(
          baseListing({
            ownerId: 'owner-1',
            cats: ['grooming'],
            attributes: ['dj-nights'],
          }),
        );

        const result = await service.update('QPL-2026-0001', 'owner-1', {
          attributes: ['dj-nights', 'priced-by-service'],
        });

        expect(result.attributes).toEqual(['dj-nights', 'priced-by-service']);
      });

      it('400s a new attribute the categories are not offered and writes nothing', async () => {
        listings.findOne.mockResolvedValue(
          baseListing({ ownerId: 'owner-1', cats: ['grooming'] }),
        );

        await expect(
          service.update('QPL-2026-0001', 'owner-1', {
            attributes: ['dj-nights'],
          }),
        ).rejects.toThrow(
          'Attribute "dj-nights" is not offered to this listing.',
        );
        expect(listings.save).not.toHaveBeenCalled();
      });

      it('drops the highlight of an attribute the owner unticked', async () => {
        listings.findOne.mockResolvedValue(
          baseListing({
            ownerId: 'owner-1',
            cats: ['nightlife'],
            attributes: ['dj-nights', 'live-music'],
            highlights: ['dj-nights', 'live-music'],
          }),
        );

        const result = await service.update('QPL-2026-0001', 'owner-1', {
          attributes: ['live-music'],
        });

        expect(result).toMatchObject({
          attributes: ['live-music'],
          highlights: ['live-music'],
        });
      });

      it('checks a highlight-only PATCH against the stored attributes', async () => {
        listings.findOne.mockResolvedValue(
          baseListing({
            ownerId: 'owner-1',
            cats: ['nightlife'],
            attributes: ['dj-nights'],
          }),
        );

        await expect(
          service.update('QPL-2026-0001', 'owner-1', {
            highlights: ['live-music'],
          }),
        ).rejects.toThrow(
          'Highlight "live-music" is not one of this listing\'s attributes.',
        );
        expect(listings.save).not.toHaveBeenCalled();
      });

      it('refuses a sensitive highlight', async () => {
        listings.findOne.mockResolvedValue(
          baseListing({
            ownerId: 'owner-1',
            cats: ['health'],
            attributes: ['sexual-health-prep', 'takes-insurance'],
          }),
        );

        await expect(
          service.update('QPL-2026-0001', 'owner-1', {
            highlights: ['sexual-health-prep'],
          }),
        ).rejects.toThrow('"sexual-health-prep" cannot be a highlight.');
      });

      it('forces the in-person facts empty on an online listing', async () => {
        listings.findOne.mockResolvedValue(
          baseListing({
            ownerId: 'owner-1',
            online: true,
            cats: ['classes'],
            hood: '',
          }),
        );

        const result = await service.update('QPL-2026-0001', 'owner-1', {
          entryMode: 'walkIn',
          payments: ['cash'],
          issuesNifInvoices: true,
        });

        expect(result).toMatchObject({
          entryMode: null,
          payments: [],
          issuesNifInvoices: true,
        });
      });

      it('clears the cover when the PATCH drops the nightlife category', async () => {
        listings.findOne.mockResolvedValue(
          baseListing({
            ownerId: 'owner-1',
            cats: ['nightlife'],
            coverPolicy: 'freeBefore',
            coverFreeBefore: '23:00',
          }),
        );

        const result = await service.update('QPL-2026-0001', 'owner-1', {
          cats: ['food'],
        });

        expect(result).toMatchObject({
          coverPolicy: null,
          coverFreeBefore: null,
        });
      });

      it('asks for the time when the cover becomes freeBefore', async () => {
        listings.findOne.mockResolvedValue(
          baseListing({ ownerId: 'owner-1', cats: ['nightlife'] }),
        );

        await expect(
          service.update('QPL-2026-0001', 'owner-1', {
            coverPolicy: 'freeBefore',
          }),
        ).rejects.toThrow(
          'coverFreeBefore is required when coverPolicy is freeBefore.',
        );
      });

      it('stores the safer-space policy link with https://', async () => {
        listings.findOne.mockResolvedValue(
          baseListing({ ownerId: 'owner-1', cats: ['food'] }),
        );

        const result = await service.update('QPL-2026-0001', 'owner-1', {
          inclusionPractices: ['safer-space-policy'],
          saferSpacePolicyUrl: 'luxcafe.pt/safer-space',
        });

        expect(result.saferSpacePolicyUrl).toBe(
          'https://luxcafe.pt/safer-space',
        );
      });

      it('asks for the policy link when safer-space-policy is set without one', async () => {
        listings.findOne.mockResolvedValue(
          baseListing({ ownerId: 'owner-1', cats: ['food'] }),
        );

        await expect(
          service.update('QPL-2026-0001', 'owner-1', {
            inclusionPractices: ['safer-space-policy'],
          }),
        ).rejects.toThrow(
          'saferSpacePolicyUrl is required when safer-space-policy is set.',
        );
      });

      it('stores language codes and the other languages trimmed', async () => {
        listings.findOne.mockResolvedValue(baseListing({ ownerId: 'owner-1' }));

        const result = await service.update('QPL-2026-0001', 'owner-1', {
          langs: ['pt', 'kea'],
          langsOther: '  Tetum ',
        });

        expect(result).toMatchObject({
          langs: ['pt', 'kea'],
          langsOther: 'Tetum',
        });
      });

      it('stores an empty other-languages line when the PATCH sends null', async () => {
        listings.findOne.mockResolvedValue(
          baseListing({ ownerId: 'owner-1', langsOther: 'Tetum' }),
        );

        const result = await service.update('QPL-2026-0001', 'owner-1', {
          langsOther: null,
        } as unknown as UpdateListingDto);

        const [savedListing] = listings.save.mock.calls[0] as [Listing];
        expect(savedListing.langsOther).toBe('');
        expect(result.langsOther).toBe('');
      });
    });

    // Finding M1: `ListingsController.update` keeps the interceptor's
    // foreign-upload exemption (a claimed listing has more than one editor),
    // so the service is the line that stops a member introducing a NEW photo
    // that is not theirs while still letting a co-editor re-save one a
    // different collaborator uploaded.
    describe('foreign photo ownership (M1)', () => {
      const OWNER_ID = 'owner-1';
      const OTHER_ID = '22222222-2222-2222-2222-222222222222';
      const FILE_SEGMENT = '33333333-3333-3333-3333-333333333333';
      // A well-formed key whose embedded owner segment is NOT the requester.
      const FOREIGN_KEY = `listing-photos/${OTHER_ID}/${FILE_SEGMENT}.jpg`;

      it('allows re-saving a photo slot the listing already carries', async () => {
        listings.findOne.mockResolvedValue(
          baseListing({
            ownerId: OWNER_ID,
            photos: { wide: FOREIGN_KEY, d1: '', d2: '', vibe: '' },
          }),
        );
        await expect(
          service.update('QPL-2026-0001', OWNER_ID, {
            photos: { wide: FOREIGN_KEY },
          }),
        ).resolves.toBeDefined();
      });

      it('rejects a new foreign photo the listing does not carry', async () => {
        listings.findOne.mockResolvedValue(
          baseListing({
            ownerId: OWNER_ID,
            photos: { wide: '', d1: '', d2: '', vibe: '' },
          }),
        );
        await expect(
          service.update('QPL-2026-0001', OWNER_ID, {
            photos: { wide: FOREIGN_KEY },
          }),
        ).rejects.toBeInstanceOf(ForbiddenException);
        expect(listings.save).not.toHaveBeenCalled();
      });

      it('allows re-sending a gallery photo the listing already carries', async () => {
        listings.findOne.mockResolvedValue(
          baseListing({
            ownerId: OWNER_ID,
            photoGallery: [
              {
                image: FOREIGN_KEY,
                alt: 'Uploaded by a co-editor',
                caption: '',
              },
            ],
          }),
        );
        await expect(
          service.update('QPL-2026-0001', OWNER_ID, {
            photoGallery: [
              { image: FOREIGN_KEY, alt: 'Uploaded by a co-editor' },
            ],
          }),
        ).resolves.toBeDefined();
      });

      it('rejects a new foreign photo introduced through the gallery', async () => {
        listings.findOne.mockResolvedValue(
          baseListing({ ownerId: OWNER_ID, photoGallery: [] }),
        );
        await expect(
          service.update('QPL-2026-0001', OWNER_ID, {
            photoGallery: [{ image: FOREIGN_KEY, alt: 'Not mine' }],
          }),
        ).rejects.toBeInstanceOf(ForbiddenException);
        expect(listings.save).not.toHaveBeenCalled();
      });
    });

    // The ordered gallery is the source of truth; the legacy `photos`/`alt`
    // slot pair is a derived mirror of its first four entries.
    describe('ordered photo gallery', () => {
      // Absolute `https://` values, because `toImageUrl` resolves a stored
      // image to a URL and drops anything that is neither one of our storage
      // keys nor an absolute https URL. A bare `photo-0.jpg` would come back
      // as `null` on the response and the assertions below would be reading
      // the mapper's rejection rather than the gallery.
      const imageUrlOf = (name: string) => `https://images.test/${name}.jpg`;
      const galleryOf = (count: number) =>
        Array.from({ length: count }, (_unused, index) => ({
          image: imageUrlOf(`photo-${index}`),
          alt: `Photo ${index}`,
          caption: index === 4 ? 'Open studio night' : '',
        }));

      it('replaces the gallery wholesale and rewrites the legacy mirror', async () => {
        listings.findOne.mockResolvedValue(
          baseListing({ ownerId: 'owner-1', photoGallery: galleryOf(3) }),
        );

        const dto = await service.update('QPL-2026-0001', 'owner-1', {
          photoGallery: [{ image: imageUrlOf('only'), alt: 'The only photo' }],
        });

        expect(dto.photoGallery).toHaveLength(1);
        expect(dto.photoGallery[0]?.alt).toBe('The only photo');
        // The mirror follows the gallery rather than merging with what was
        // there before, so a removed photo is really removed.
        expect(dto.photos.d1).toBeNull();
        expect(dto.photos.d2).toBeNull();
      });

      it('applies a legacy slot patch without deleting a fifth photo or a caption', async () => {
        listings.findOne.mockResolvedValue(
          baseListing({ ownerId: 'owner-1', photoGallery: galleryOf(5) }),
        );

        const dto = await service.update('QPL-2026-0001', 'owner-1', {
          photos: { d1: imageUrlOf('replaced') },
        });

        expect(dto.photoGallery).toHaveLength(5);
        expect(dto.photoGallery[1]?.image).toContain('replaced.jpg');
        expect(dto.photoGallery[4]?.caption).toBe('Open studio night');
      });
    });
  });

  describe('online listings', () => {
    const OWNER_ID = 'owner-1';
    const OTHER_ID = '22222222-2222-2222-2222-222222222222';
    const FILE_SEGMENT = '44444444-4444-4444-4444-444444444444';
    const FOREIGN_KEY = `listing-photos/${OTHER_ID}/${FILE_SEGMENT}.jpg`;
    const MUG_PHOTO_URL = 'https://images.unsplash.com/photo-mug.jpg';
    const STORED_STAMP = '2026-10-01T09:00:00.000Z';
    const FORGED_STAMP = '2020-01-01T00:00:00.000Z';

    const onlineBody = (overrides: Partial<CreateListingDto> = {}) =>
      ({
        name: 'Fio Rosa',
        online: true,
        cats: ['handmade'],
        onlineDetails: { mainLink: { url: 'fiorosa.pt', kind: 'shop' } },
        ...overrides,
      }) as CreateListingDto;

    const sellingDetails = () => ({
      ...emptyListingOnlineDetails(),
      mainLink: { url: 'https://fiorosa.pt', kind: 'shop' as const },
    });

    const storedOnlineListing = (overrides: Partial<Listing> = {}) =>
      baseListing({
        ownerId: OWNER_ID,
        online: true,
        cats: ['handmade'],
        hood: '',
        address: '',
        onlineDetails: sellingDetails(),
        ...overrides,
      });

    const savedRow = () =>
      (listings.save.mock.calls.at(-1) as [Listing] | undefined)?.[0];

    it('stores an online listing with no location, its own city, and no online shop flag', async () => {
      const result = await service.create(
        OWNER_ID,
        onlineBody({
          hasOnlineShop: true,
          city: ' Porto ',
          hood: 'Anjos',
          address: 'Rua X 1',
          latitude: 38.7,
          longitude: -9.1,
        }),
      );

      expect(savedRow()).toEqual(
        expect.objectContaining({
          online: true,
          hasOnlineShop: false,
          hood: '',
          address: '',
          latitude: null,
          longitude: null,
          city: 'Porto',
          pricingMode: 'services',
        }),
      );
      expect(savedRow()?.onlineDetails.mainLink).toEqual({
        url: 'https://fiorosa.pt',
        kind: 'shop',
      });
      expect(result.city).toBe('Porto');
    });

    it('refuses a place category on an online listing before drawing a ref', async () => {
      await expect(
        service.create(OWNER_ID, onlineBody({ cats: ['nightlife'] })),
      ).rejects.toThrow(
        'Category "nightlife" is not offered to online listings',
      );
      expect(dataSource.query).not.toHaveBeenCalled();
      expect(listings.save).not.toHaveBeenCalled();
    });

    it('refuses an online category on a place', async () => {
      await expect(
        service.create(OWNER_ID, {
          name: 'Casa',
          cats: ['apparel'],
        } as CreateListingDto),
      ).rejects.toThrow('Category "apparel" is not offered to place listings');
    });

    it('requires a main link from a listing that sells online', async () => {
      await expect(
        service.create(OWNER_ID, onlineBody({ onlineDetails: {} })),
      ).rejects.toThrow('onlineDetails.mainLink is required');
      await expect(
        service.create(OWNER_ID, {
          name: 'Casa',
          cats: ['food'],
          hasOnlineShop: true,
        } as CreateListingDto),
      ).rejects.toThrow('onlineDetails.mainLink is required');
    });

    it('empties the online fields of a place that does not sell online', async () => {
      await service.create(OWNER_ID, {
        name: 'Casa',
        cats: ['food'],
        pricingMode: 'shop',
        onlineDetails: {
          replyNote: 'Stale',
          mainLink: { url: 'casa.pt', kind: 'shop' },
        },
        shopItems: [{ id: 'item-1', name: 'Mug' }],
      } as CreateListingDto);

      expect(savedRow()?.onlineDetails).toEqual(emptyListingOnlineDetails());
      expect(savedRow()?.shopItems).toEqual([]);
      expect(savedRow()?.pricingMode).toBe('menu');
    });

    it('leaves pick-up out for a place that also sells online', async () => {
      await service.create(OWNER_ID, {
        name: 'Casa',
        cats: ['food'],
        hasOnlineShop: true,
        onlineDetails: {
          mainLink: { url: 'casa.pt', kind: 'shop' },
          fulfilment: ['pickupLisbon', 'shipsEu'],
          pickupNote: 'At the counter',
        },
      } as CreateListingDto);

      expect(savedRow()?.onlineDetails.fulfilment).toEqual(['shipsEu']);
      expect(savedRow()?.onlineDetails.pickupNote).toBe('');
      expect(savedRow()?.hasOnlineShop).toBe(true);
    });

    describe('the claim path', () => {
      const claimedOnline = (
        onlineDetails: CreateListingDto['onlineDetails'],
      ) =>
        onlineBody({
          path: 'claim',
          onlineDetails,
          photoGallery: [{ image: MUG_PHOTO_URL, alt: 'Yarn on a table' }],
        });

      it('asks an online listing for a delivery option or a session format', async () => {
        await expect(
          service.create(
            OWNER_ID,
            claimedOnline({ mainLink: { url: 'fiorosa.pt', kind: 'shop' } }),
          ),
        ).rejects.toThrow(
          'Claiming a listing requires a way people get it (a delivery option or a session format).',
        );
      });

      it('accepts a session format alone, and asks for no opening hours', async () => {
        await expect(
          service.create(
            OWNER_ID,
            claimedOnline({
              mainLink: { url: 'fiorosa.pt', kind: 'booking' },
              sessionFormats: ['video'],
            }),
          ),
        ).resolves.toBeDefined();
      });

      it('asks nothing of a suggested online listing', async () => {
        await expect(
          service.create(
            'member-1',
            onlineBody({
              path: 'suggest',
              onlineDetails: { mainLink: { url: 'fiorosa.pt', kind: 'shop' } },
            }),
          ),
        ).resolves.toBeDefined();
      });
    });

    describe('the 18+ terms', () => {
      it('refuses the 18+ category with no acceptance', async () => {
        const failure: unknown = await service
          .create(OWNER_ID, onlineBody({ cats: ['intimacy'] }))
          .catch((error: unknown) => error);

        expect(failure).toBeInstanceOf(BadRequestException);
        expect((failure as BadRequestException).getResponse()).toMatchObject({
          code: 'adult_terms_required',
        });
        expect(listings.save).not.toHaveBeenCalled();
      });

      it('stamps the first acceptance from the server clock', async () => {
        await service.create(
          OWNER_ID,
          onlineBody({ cats: ['intimacy'], adultTermsAccepted: true }),
        );

        const stamp = savedRow()?.onlineDetails.adultTermsAcceptedAt;
        expect(stamp).toEqual(expect.any(String));
        expect(Date.now() - Date.parse(stamp as string)).toBeLessThan(60_000);
      });

      it('refuses a suggestion in the 18+ category even when the suggester accepts', async () => {
        const failure: unknown = await service
          .create(
            'member-1',
            onlineBody({
              path: 'suggest',
              cats: ['intimacy'],
              adultTermsAccepted: true,
            }),
          )
          .catch((error: unknown) => error);

        expect(failure).toBeInstanceOf(BadRequestException);
        expect((failure as BadRequestException).getResponse()).toMatchObject({
          code: 'adult_terms_required',
        });
        expect(dataSource.query).not.toHaveBeenCalled();
        expect(listings.save).not.toHaveBeenCalled();
      });

      it('stamps a claim in the 18+ category when the claimant accepts', async () => {
        await service.create(
          OWNER_ID,
          onlineBody({
            path: 'claim',
            cats: ['intimacy'],
            adultTermsAccepted: true,
            onlineDetails: {
              mainLink: { url: 'fiorosa.pt', kind: 'shop' },
              fulfilment: ['shipsPortugal'],
            },
            photoGallery: [{ image: MUG_PHOTO_URL, alt: 'Yarn on a table' }],
          }),
        );

        expect(savedRow()?.ownerId).toBe(OWNER_ID);
        expect(savedRow()?.onlineDetails.adultTermsAcceptedAt).toEqual(
          expect.any(String),
        );
      });

      it('stores no acceptance stamp a create body carries', async () => {
        await service.create(
          OWNER_ID,
          onlineBody({
            onlineDetails: {
              mainLink: { url: 'fiorosa.pt', kind: 'shop' },
              adultTermsAcceptedAt: FORGED_STAMP,
            },
          }),
        );

        expect(savedRow()?.onlineDetails.adultTermsAcceptedAt).toBeNull();
      });

      it('replaces a forged stamp in a create body with the server clock', async () => {
        await service.create(
          OWNER_ID,
          onlineBody({
            cats: ['intimacy'],
            adultTermsAccepted: true,
            onlineDetails: {
              mainLink: { url: 'fiorosa.pt', kind: 'shop' },
              adultTermsAcceptedAt: FORGED_STAMP,
            },
          }),
        );

        const stamp = savedRow()?.onlineDetails.adultTermsAcceptedAt;
        expect(stamp).toEqual(expect.any(String));
        expect(stamp).not.toBe(FORGED_STAMP);
      });

      it('lets a later edit through with no second acceptance, stamp unchanged', async () => {
        listings.findOne.mockResolvedValue(
          storedOnlineListing({
            cats: ['intimacy'],
            onlineDetails: {
              ...sellingDetails(),
              adultTermsAcceptedAt: STORED_STAMP,
            },
          }),
        );

        const dto = await service.update('QPL-2026-0001', OWNER_ID, {
          blurb: 'New blurb',
          onlineDetails: { mainLink: { url: 'fiorosa.pt', kind: 'shop' } },
        });

        expect(dto.onlineDetails.adultTermsAcceptedAt).toBe(STORED_STAMP);
      });

      it('keeps the stored stamp when an update carries a forged one', async () => {
        listings.findOne.mockResolvedValue(
          storedOnlineListing({
            cats: ['intimacy'],
            onlineDetails: {
              ...sellingDetails(),
              adultTermsAcceptedAt: STORED_STAMP,
            },
          }),
        );

        await service.update('QPL-2026-0001', OWNER_ID, {
          onlineDetails: {
            mainLink: { url: 'fiorosa.pt', kind: 'shop' },
            adultTermsAcceptedAt: FORGED_STAMP,
          },
        });

        expect(savedRow()?.onlineDetails.adultTermsAcceptedAt).toBe(
          STORED_STAMP,
        );
      });

      it('ignores an acceptance stamp a client sends', async () => {
        listings.findOne.mockResolvedValue(storedOnlineListing());

        const failure: unknown = await service
          .update('QPL-2026-0001', OWNER_ID, {
            cats: ['intimacy'],
            onlineDetails: {
              mainLink: { url: 'fiorosa.pt', kind: 'shop' },
              adultTermsAcceptedAt: FORGED_STAMP,
            },
          })
          .catch((error: unknown) => error);

        expect((failure as BadRequestException).getResponse()).toMatchObject({
          code: 'adult_terms_required',
        });
        expect(listings.save).not.toHaveBeenCalled();
      });

      it('stamps an owner who accepts on an edit that adds the 18+ category', async () => {
        listings.findOne.mockResolvedValue(storedOnlineListing());

        await service.update('QPL-2026-0001', OWNER_ID, {
          cats: ['intimacy'],
          adultTermsAccepted: true,
        });

        expect(savedRow()?.cats).toEqual(['intimacy']);
        expect(savedRow()?.onlineDetails.adultTermsAcceptedAt).toEqual(
          expect.any(String),
        );
      });
    });

    describe('edits', () => {
      it('writes no audit row for an unrelated PATCH on a row from before the online fields', async () => {
        listings.findOne.mockResolvedValue(
          baseListing({
            ownerId: OWNER_ID,
            status: ListingStatus.Live,
            blurb: 'Same blurb',
            onlineDetails: {} as Listing['onlineDetails'],
            shopItems: undefined as unknown as Listing['shopItems'],
          }),
        );

        const dto = await service.update('QPL-2026-0001', OWNER_ID, {
          blurb: 'Same blurb',
        });

        expect(dto.detailsConfirmedAt).toBeNull();
        expect(transactionManager.save).not.toHaveBeenCalled();
      });

      it('writes no audit row for an unrelated PATCH on an online row that kept a neighbourhood', async () => {
        listings.findOne.mockResolvedValue(
          storedOnlineListing({
            status: ListingStatus.Live,
            blurb: 'Same blurb',
            hood: 'Anjos',
          }),
        );

        const dto = await service.update('QPL-2026-0001', OWNER_ID, {
          blurb: 'Same blurb',
        });

        expect(dto.detailsConfirmedAt).toBeNull();
        expect(transactionManager.save).not.toHaveBeenCalled();
        expect(savedRow()?.hood).toBe('');
      });

      it('lets an online listing with no main link save an unrelated edit', async () => {
        listings.findOne.mockResolvedValue(
          storedOnlineListing({ onlineDetails: emptyListingOnlineDetails() }),
        );

        const dto = await service.update('QPL-2026-0001', OWNER_ID, {
          blurb: 'New blurb',
        });

        expect(dto.blurb).toBe('New blurb');
        expect(dto.onlineDetails.mainLink).toBeNull();
      });

      it('lets an online listing with no main link save its shop items', async () => {
        listings.findOne.mockResolvedValue(
          storedOnlineListing({ onlineDetails: emptyListingOnlineDetails() }),
        );

        await service.update('QPL-2026-0001', OWNER_ID, {
          shopItems: [{ id: 'item-1', name: 'Zine' }],
        });

        expect(savedRow()?.shopItems).toEqual([
          { id: 'item-1', name: 'Zine', price: '', link: '', photo: null },
        ]);
      });

      it('asks for a main link once the PATCH touches the ordering section', async () => {
        listings.findOne.mockResolvedValue(
          storedOnlineListing({ onlineDetails: emptyListingOnlineDetails() }),
        );

        await expect(
          service.update('QPL-2026-0001', OWNER_ID, {
            onlineDetails: { fulfilment: ['shipsEu'] },
          }),
        ).rejects.toThrow('onlineDetails.mainLink is required');
        expect(listings.save).not.toHaveBeenCalled();
      });

      it('asks for a main link when a place turns on its online shop', async () => {
        listings.findOne.mockResolvedValue(
          baseListing({ ownerId: OWNER_ID, cats: ['food'] }),
        );

        await expect(
          service.update('QPL-2026-0001', OWNER_ID, { hasOnlineShop: true }),
        ).rejects.toThrow('onlineDetails.mainLink is required');
      });

      it('lets a legacy category through on an edit that leaves categories alone', async () => {
        listings.findOne.mockResolvedValue(
          baseListing({ ownerId: OWNER_ID, cats: ['café'] }),
        );

        await expect(
          service.update('QPL-2026-0001', OWNER_ID, { blurb: 'New blurb' }),
        ).resolves.toBeDefined();
      });

      it('checks the categories when the PATCH carries them', async () => {
        listings.findOne.mockResolvedValue(
          baseListing({ ownerId: OWNER_ID, cats: ['food'] }),
        );

        await expect(
          service.update('QPL-2026-0001', OWNER_ID, { cats: ['apparel'] }),
        ).rejects.toThrow(
          'Category "apparel" is not offered to place listings',
        );
        expect(listings.save).not.toHaveBeenCalled();
      });

      it('checks the stored categories when the PATCH turns a place online-only', async () => {
        listings.findOne.mockResolvedValue(
          baseListing({ ownerId: OWNER_ID, cats: ['nightlife'] }),
        );

        await expect(
          service.update('QPL-2026-0001', OWNER_ID, {
            online: true,
            onlineDetails: { mainLink: { url: 'casa.pt', kind: 'shop' } },
          }),
        ).rejects.toThrow(
          'Category "nightlife" is not offered to online listings',
        );
        expect(listings.save).not.toHaveBeenCalled();
      });

      it('blanks the location when a place turns online-only, and keeps its new city', async () => {
        listings.findOne.mockResolvedValue(
          baseListing({
            ownerId: OWNER_ID,
            cats: ['food'],
            address: 'Rua X 1',
            latitude: 38.7,
            longitude: -9.1,
            geocoded: true,
          }),
        );

        const dto = await service.update('QPL-2026-0001', OWNER_ID, {
          online: true,
          city: 'Braga',
          onlineDetails: { mainLink: { url: 'casa.pt', kind: 'shop' } },
        });

        expect(savedRow()).toEqual(
          expect.objectContaining({
            hood: '',
            address: '',
            latitude: null,
            longitude: null,
            geocoded: false,
            city: 'Braga',
          }),
        );
        expect(dto.city).toBe('Braga');
      });

      it('gives an online listing turning into a place the one city when the PATCH names none', async () => {
        listings.findOne.mockResolvedValue(
          storedOnlineListing({ city: 'Porto' }),
        );

        const dto = await service.update('QPL-2026-0001', OWNER_ID, {
          online: false,
          cats: ['design'],
        });

        expect(savedRow()).toEqual(
          expect.objectContaining({ online: false, city: 'Lisbon' }),
        );
        expect(dto.city).toBe('Lisbon');
      });

      it('leaves the stored city of a place alone on an edit that names none', async () => {
        listings.findOne.mockResolvedValue(
          baseListing({ ownerId: OWNER_ID, cats: ['food'], city: '' }),
        );

        await service.update('QPL-2026-0001', OWNER_ID, { blurb: 'New blurb' });

        expect(savedRow()?.city).toBe('');
      });

      it('names a shop item change in the owner_edited audit row', async () => {
        listings.findOne.mockResolvedValue(
          storedOnlineListing({ status: ListingStatus.Live }),
        );

        await service.update('QPL-2026-0001', OWNER_ID, {
          shopItems: [{ id: 'item-1', name: 'Zine', price: '6 EUR' }],
        });

        expect(transactionManager.save).toHaveBeenCalledWith(
          ListingModerationEvent,
          expect.objectContaining({
            changedFields: ['shopItems'],
            reason: expect.stringContaining('the shop items') as unknown,
          }),
        );
      });
    });

    // Staff bodies omit `adultTermsAccepted`, so a staff write can never
    // accept the 18+ terms for a business. The service passes false on the
    // staff paths whatever the body holds, which the cast bodies below pin.
    describe('staff writes and the 18+ category', () => {
      it('refuses a staff create in the 18+ category', async () => {
        const failure: unknown = await service
          .adminCreate('admin-1', {
            name: 'Velvet Box',
            online: true,
            cats: ['intimacy'],
            onlineDetails: {
              mainLink: { url: 'velvet.example.pt', kind: 'shop' },
            },
            publishState: 'review',
          } as AdminCreateListingDto)
          .catch((error: unknown) => error);

        expect((failure as BadRequestException).getResponse()).toMatchObject({
          code: 'adult_terms_required',
        });
        expect(listings.save).not.toHaveBeenCalled();
      });

      it('refuses a staff create in the 18+ category even with the flag smuggled in', async () => {
        const failure: unknown = await service
          .adminCreate('admin-1', {
            name: 'Velvet Box',
            online: true,
            cats: ['intimacy'],
            onlineDetails: {
              mainLink: { url: 'velvet.example.pt', kind: 'shop' },
            },
            publishState: 'review',
            adultTermsAccepted: true,
          } as unknown as AdminCreateListingDto)
          .catch((error: unknown) => error);

        expect((failure as BadRequestException).getResponse()).toMatchObject({
          code: 'adult_terms_required',
        });
        expect(listings.save).not.toHaveBeenCalled();
      });

      it('keeps the 18+ category on a staff edit of a listing whose owner accepted', async () => {
        listings.findOne.mockResolvedValue(
          storedOnlineListing({
            ownerId: null,
            cats: ['intimacy'],
            onlineDetails: {
              ...sellingDetails(),
              adultTermsAcceptedAt: STORED_STAMP,
            },
          }),
        );

        const dto = await service.adminUpdate('QPL-2026-0001', 'admin-1', {
          blurb: 'Staff correction',
        });

        expect(dto.onlineDetails.adultTermsAcceptedAt).toBe(STORED_STAMP);
      });

      it('refuses a staff edit that adds the 18+ category to an unaccepted listing', async () => {
        listings.findOne.mockResolvedValue(
          storedOnlineListing({ ownerId: null }),
        );

        const failure: unknown = await service
          .adminUpdate('QPL-2026-0001', 'admin-1', { cats: ['intimacy'] })
          .catch((error: unknown) => error);

        expect((failure as BadRequestException).getResponse()).toMatchObject({
          code: 'adult_terms_required',
        });
        expect(transactionManager.save).not.toHaveBeenCalled();
      });

      it('refuses a staff edit that adds the 18+ category even with the flag smuggled in', async () => {
        listings.findOne.mockResolvedValue(
          storedOnlineListing({ ownerId: null }),
        );

        const failure: unknown = await service
          .adminUpdate('QPL-2026-0001', 'admin-1', {
            cats: ['intimacy'],
            adultTermsAccepted: true,
          } as unknown as AdminUpdateListingDto)
          .catch((error: unknown) => error);

        expect((failure as BadRequestException).getResponse()).toMatchObject({
          code: 'adult_terms_required',
        });
        expect(transactionManager.save).not.toHaveBeenCalled();
      });
    });

    // I5: a menu file is an upload too, so it takes part in the
    // unchanged-value rule the photos follow.
    describe('menu file', () => {
      const FOREIGN_MENU_KEY = FOREIGN_KEY.replace(/^[^/]+/, 'listing-menus');

      it('refuses a new foreign upload introduced as the menu file', async () => {
        listings.findOne.mockResolvedValue(storedOnlineListing());

        await expect(
          service.update('QPL-2026-0001', OWNER_ID, {
            menu: {
              sections: [],
              file: { url: FOREIGN_MENU_KEY, fileName: 'Menu.pdf' },
              link: '',
            },
          }),
        ).rejects.toBeInstanceOf(ForbiddenException);
        expect(listings.save).not.toHaveBeenCalled();
      });

      it('passes the menu file the listing already carries', async () => {
        listings.findOne.mockResolvedValue(
          storedOnlineListing({
            menu: {
              sections: [],
              file: {
                url: FOREIGN_MENU_KEY,
                contentType: 'application/pdf',
                fileName: 'Menu.pdf',
              },
              link: '',
            },
          }),
        );

        let failure: unknown = null;
        await service
          .update('QPL-2026-0001', OWNER_ID, {
            menu: {
              sections: [],
              file: { url: FOREIGN_MENU_KEY, fileName: 'Menu.pdf' },
              link: '',
            },
          })
          .catch((error: unknown) => {
            failure = error;
          });
        // Whatever else the save decides, the foreign-upload rule lets it by.
        expect(failure).not.toBeInstanceOf(ForbiddenException);
      });
    });

    describe('shop item photos', () => {
      it('refuses a new foreign upload introduced through a shop item', async () => {
        listings.findOne.mockResolvedValue(storedOnlineListing());

        await expect(
          service.update('QPL-2026-0001', OWNER_ID, {
            shopItems: [
              {
                id: 'item-1',
                name: 'Mug',
                photo: { image: FOREIGN_KEY, alt: 'Not mine' },
              },
            ],
          }),
        ).rejects.toBeInstanceOf(ForbiddenException);
        expect(listings.save).not.toHaveBeenCalled();
      });

      it('lets an edit re-save a shop item photo someone else uploaded once it is stored', async () => {
        listings.findOne.mockResolvedValue(
          storedOnlineListing({
            shopItems: [
              {
                id: 'item-1',
                name: 'Mug',
                price: '',
                link: '',
                photo: { image: FOREIGN_KEY, alt: 'A mug', caption: '' },
              },
            ],
          }),
        );

        await expect(
          service.update('QPL-2026-0001', OWNER_ID, {
            shopItems: [
              {
                id: 'item-1',
                name: 'Blue mug',
                photo: { image: FOREIGN_KEY, alt: 'A mug' },
              },
            ],
          }),
        ).resolves.toBeDefined();
      });

      it('keeps a photo moved from the gallery into a shop item', async () => {
        listings.findOne.mockResolvedValue(
          storedOnlineListing({
            photoGallery: [
              { image: MUG_PHOTO_URL, alt: 'A blue mug', caption: '' },
            ],
          }),
        );
        const storage = (
          service as unknown as {
            storage: { deleteObjectByReference: jest.Mock };
          }
        ).storage;

        await service.update('QPL-2026-0001', OWNER_ID, {
          photoGallery: [],
          shopItems: [
            {
              id: 'item-1',
              name: 'Mug',
              photo: { image: MUG_PHOTO_URL, alt: 'A blue mug' },
            },
          ],
        });

        expect(storage.deleteObjectByReference).not.toHaveBeenCalledWith(
          MUG_PHOTO_URL,
        );
      });

      it('cleans up a shop item photo the edit removes', async () => {
        listings.findOne.mockResolvedValue(
          storedOnlineListing({
            shopItems: [
              {
                id: 'item-1',
                name: 'Mug',
                price: '',
                link: '',
                photo: { image: MUG_PHOTO_URL, alt: 'A mug', caption: '' },
              },
            ],
          }),
        );
        const storage = (
          service as unknown as {
            storage: { deleteObjectByReference: jest.Mock };
          }
        ).storage;

        await service.update('QPL-2026-0001', OWNER_ID, { shopItems: [] });

        expect(storage.deleteObjectByReference).toHaveBeenCalledWith(
          MUG_PHOTO_URL,
        );
      });
    });
  });

  describe('remove', () => {
    it('404s a non-owner and does not delete', async () => {
      scopeFindOneToOwner(
        listings.findOne,
        'owner-1',
        baseListing({ ownerId: 'owner-1' }),
      );
      await expect(
        service.remove('QPL-2026-0001', 'someone-else'),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(listings.remove).not.toHaveBeenCalled();
    });

    it('removes the listing for its owner', async () => {
      const listing = baseListing({ ownerId: 'owner-1' });
      listings.findOne.mockResolvedValue(listing);

      await service.remove('QPL-2026-0001', 'owner-1');
      expect(listings.remove).toHaveBeenCalledWith(listing);
    });
  });

  describe('setQueerOwnedVerified', () => {
    it('refuses a moderator granting the badge to their own listing (SEC-144)', async () => {
      listings.findOne.mockResolvedValue(baseListing({ ownerId: 'mod-1' }));

      await expect(
        service.setQueerOwnedVerified('QPL-2026-0001', 'mod-1', {
          verified: true,
        }),
      ).rejects.toMatchObject({
        response: { code: 'LISTING_BADGE_SELF_REVIEW' },
      });
      expect(listings.save).not.toHaveBeenCalled();
    });

    it('refuses a moderator granting the badge to a listing they co-manage (SEC-144)', async () => {
      listings.findOne.mockResolvedValue(baseListing({ ownerId: 'owner-1' }));
      coManagers.isActiveCoManager.mockResolvedValue(true);

      await expect(
        service.setQueerOwnedVerified('QPL-2026-0001', 'mod-1', {
          verified: true,
        }),
      ).rejects.toMatchObject({
        response: { code: 'LISTING_BADGE_SELF_REVIEW' },
      });
      expect(listings.save).not.toHaveBeenCalled();
    });
  });

  describe('setOperatingState', () => {
    const SUCCESSOR_ID = '6f1c2a34-5b6d-4e7f-8a9b-0c1d2e3f4a5b';

    it('refuses a successor listing somebody else runs (SEC-148)', async () => {
      listings.findOne
        .mockResolvedValueOnce(baseListing({ ownerId: 'owner-1' }))
        .mockResolvedValueOnce(
          baseListing({
            id: SUCCESSOR_ID,
            ownerId: 'competitor-1',
            status: ListingStatus.Live,
          }),
        );

      await expect(
        service.setOperatingState('QPL-2026-0001', 'owner-1', {
          state: ListingOperatingState.Moved,
          movedToAddress: 'Rua Nova 1',
          movedToListingId: SUCCESSOR_ID,
        }),
      ).rejects.toMatchObject({
        response: { code: 'MOVED_TO_LISTING_NOT_YOURS' },
      });
      expect(listings.save).not.toHaveBeenCalled();
    });

    it('answers a successor id that does not exist the same way (SEC-148)', async () => {
      listings.findOne
        .mockResolvedValueOnce(baseListing({ ownerId: 'owner-1' }))
        .mockResolvedValueOnce(null);

      await expect(
        service.setOperatingState('QPL-2026-0001', 'owner-1', {
          state: ListingOperatingState.Moved,
          movedToAddress: 'Rua Nova 1',
          movedToListingId: SUCCESSOR_ID,
        }),
      ).rejects.toMatchObject({
        response: { code: 'MOVED_TO_LISTING_NOT_YOURS' },
      });
      expect(listings.save).not.toHaveBeenCalled();
    });

    it('accepts a live successor the caller co-manages (ENG-742)', async () => {
      listings.findOne
        .mockResolvedValueOnce(baseListing({ ownerId: 'owner-1' }))
        .mockResolvedValueOnce(
          baseListing({
            id: SUCCESSOR_ID,
            ownerId: 'partner-1',
            status: ListingStatus.Live,
          }),
        );
      coManagers.listingIdsCoManagedBy.mockResolvedValue([SUCCESSOR_ID]);

      await service.setOperatingState('QPL-2026-0001', 'owner-1', {
        state: ListingOperatingState.Moved,
        movedToAddress: 'Rua Nova 1',
        movedToListingId: SUCCESSOR_ID,
      });

      expect(listings.save).toHaveBeenCalledWith(
        expect.objectContaining({ movedToListingId: SUCCESSOR_ID }),
      );
    });

    it.each([
      [
        'permanently closed',
        { operatingState: ListingOperatingState.PermanentlyClosed },
        false,
      ],
      ['in the 18+ category', { cats: [ADULT_LISTING_CATEGORY_SLUG] }, false],
      ['taken down by a moderator', {}, true],
    ])(
      'refuses an own successor that is %s, as the banner would drop it (ENG-742)',
      async (_case, successorOverrides, isTakenDown) => {
        listings.findOne
          .mockResolvedValueOnce(baseListing({ ownerId: 'owner-1' }))
          .mockResolvedValueOnce(
            baseListing({
              id: SUCCESSOR_ID,
              slug: 'new-home',
              ownerId: 'owner-1',
              status: ListingStatus.Live,
              ...successorOverrides,
            }),
          );
        if (isTakenDown) {
          contentModeration.statesForAnyType.mockResolvedValue(
            new Map([['new-home', { hidden: true, removed: false }]]),
          );
        }

        await expect(
          service.setOperatingState('QPL-2026-0001', 'owner-1', {
            state: ListingOperatingState.Moved,
            movedToAddress: 'Rua Nova 1',
            movedToListingId: SUCCESSOR_ID,
          }),
        ).rejects.toMatchObject({
          response: { code: 'MOVED_TO_LISTING_NOT_LIVE' },
        });
        expect(listings.save).not.toHaveBeenCalled();
      },
    );
  });

  describe('listMovedToCandidates (ENG-742)', () => {
    it('offers only what the successor check accepts', async () => {
      const editedListing = baseListing({ ownerId: 'owner-1' });
      listings.findOne.mockResolvedValueOnce(editedListing);
      coManagers.listingIdsCoManagedBy.mockResolvedValue(['co-managed-1']);
      listings.find.mockResolvedValueOnce([
        baseListing({
          id: 'owned-live',
          slug: 'owned-live',
          name: 'Owned Live',
          address: ' Rua Nova 1 ',
          ownerId: 'owner-1',
          status: ListingStatus.Live,
        }),
        baseListing({
          id: 'co-managed-1',
          slug: 'co-managed',
          name: 'Co Managed',
          address: '',
          ownerId: 'partner-1',
          status: ListingStatus.Live,
        }),
        baseListing({
          id: 'owned-hidden',
          ownerId: 'owner-1',
          status: ListingStatus.Live,
          isHiddenByOwner: true,
        }),
        baseListing({
          id: 'owned-in-review',
          ownerId: 'owner-1',
          status: ListingStatus.Review,
        }),
        { ...editedListing, status: ListingStatus.Live },
      ]);

      await expect(
        service.listMovedToCandidates('QPL-2026-0001', 'owner-1'),
      ).resolves.toEqual([
        {
          id: 'owned-live',
          slug: 'owned-live',
          name: 'Owned Live',
          address: 'Rua Nova 1',
        },
        {
          id: 'co-managed-1',
          slug: 'co-managed',
          name: 'Co Managed',
          address: null,
        },
      ]);
    });

    it('leaves out a permanently closed, an 18+ and a taken-down listing', async () => {
      listings.findOne.mockResolvedValueOnce(
        baseListing({ ownerId: 'owner-1' }),
      );
      listings.find.mockResolvedValueOnce([
        baseListing({
          id: 'owned-closed',
          slug: 'owned-closed',
          ownerId: 'owner-1',
          status: ListingStatus.Live,
          operatingState: ListingOperatingState.PermanentlyClosed,
        }),
        baseListing({
          id: 'owned-adult',
          slug: 'owned-adult',
          ownerId: 'owner-1',
          status: ListingStatus.Live,
          cats: [ADULT_LISTING_CATEGORY_SLUG],
        }),
        baseListing({
          id: 'owned-taken-down',
          slug: 'owned-taken-down',
          ownerId: 'owner-1',
          status: ListingStatus.Live,
        }),
        baseListing({
          id: 'owned-moved',
          slug: 'owned-moved',
          name: 'Owned Moved',
          address: '',
          ownerId: 'owner-1',
          status: ListingStatus.Live,
          operatingState: ListingOperatingState.Moved,
        }),
      ]);
      contentModeration.statesForAnyType.mockResolvedValue(
        new Map([['owned-taken-down', { hidden: false, removed: true }]]),
      );

      await expect(
        service.listMovedToCandidates('QPL-2026-0001', 'owner-1'),
      ).resolves.toEqual([
        {
          id: 'owned-moved',
          slug: 'owned-moved',
          name: 'Owned Moved',
          address: null,
        },
      ]);
    });

    it('404s a caller who does not manage the listing', async () => {
      scopeFindOneToOwner(
        listings.findOne,
        'owner-1',
        baseListing({ ownerId: 'owner-1' }),
      );

      await expect(
        service.listMovedToCandidates('QPL-2026-0001', 'someone-else'),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(listings.find).not.toHaveBeenCalled();
    });
  });

  describe('setStatus', () => {
    it('404s an unknown ref', async () => {
      listings.findOne.mockResolvedValue(null);
      await expect(
        service.setStatus('QPL-2026-9999', ListingStatus.Live, 'mod-1'),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('refuses a moderator setting their own listing live (SEC-144)', async () => {
      listings.findOne.mockResolvedValue(
        baseListing({ status: ListingStatus.Review, ownerId: 'mod-1' }),
      );

      await expect(
        service.setStatus('QPL-2026-0001', ListingStatus.Live, 'mod-1'),
      ).rejects.toMatchObject({
        response: { code: 'LISTING_STATUS_SELF_REVIEW' },
      });
      expect(transactionManager.save).not.toHaveBeenCalled();
    });

    it('refuses a moderator setting the status of a listing they co-manage (SEC-144)', async () => {
      listings.findOne.mockResolvedValue(
        baseListing({ status: ListingStatus.Review, ownerId: 'owner-1' }),
      );
      coManagers.isActiveCoManager.mockResolvedValue(true);

      await expect(
        service.setStatus('QPL-2026-0001', ListingStatus.Live, 'mod-1'),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(coManagers.isActiveCoManager).toHaveBeenCalledWith(
        'listing-1',
        'mod-1',
      );
      expect(transactionManager.save).not.toHaveBeenCalled();
    });

    it('refuses a moderator approving a listing they suggested (SEC-144)', async () => {
      listings.findOne.mockResolvedValue(
        baseListing({
          status: ListingStatus.Review,
          ownerId: null,
          suggestedByUserId: 'mod-1',
        }),
      );

      await expect(
        service.setStatus('QPL-2026-0001', ListingStatus.Live, 'mod-1'),
      ).rejects.toMatchObject({
        response: { code: 'LISTING_STATUS_SELF_REVIEW' },
      });
    });

    it('transitions review -> live, records a status_changed event, and creates the ListingApproved notification (not a DM)', async () => {
      listings.findOne.mockResolvedValue(
        baseListing({
          status: ListingStatus.Review,
          ownerId: 'owner-1',
          slug: 'lux-cafe',
        }),
      );
      const dto = await service.setStatus(
        'QPL-2026-0001',
        ListingStatus.Live,
        'mod-1',
      );
      expect(dto.status).toBe(ListingStatus.Live);
      expect(transactionManager.save).toHaveBeenCalledWith(
        ListingModerationEvent,
        expect.objectContaining({
          listingId: 'listing-1',
          actorId: 'mod-1',
          action: ListingModerationAction.StatusChanged,
          fromStatus: ListingStatus.Review,
          toStatus: ListingStatus.Live,
        }),
      );
      expect(notifications.create).toHaveBeenCalledWith(
        'owner-1',
        NotificationType.ListingApproved,
        expect.objectContaining({ listingSlug: 'lux-cafe' }),
      );
      // No "send back" DM on an approval into Live — the persisted
      // ListingApproved notification above covers it.
      expect(messaging.deliverEnquiry).not.toHaveBeenCalled();
    });

    it('transitions review -> question, records the event, and best-effort DMs the submitter with the reason', async () => {
      listings.findOne.mockResolvedValue(
        baseListing({
          status: ListingStatus.Review,
          ownerId: 'owner-1',
          name: 'Lux Café',
        }),
      );
      const dto = await service.setStatus(
        'QPL-2026-0001',
        ListingStatus.Question,
        'mod-1',
        'need opening hours',
      );
      expect(dto.status).toBe(ListingStatus.Question);
      expect(transactionManager.save).toHaveBeenCalledWith(
        ListingModerationEvent,
        expect.objectContaining({
          listingId: 'listing-1',
          actorId: 'mod-1',
          action: ListingModerationAction.StatusChanged,
          fromStatus: ListingStatus.Review,
          toStatus: ListingStatus.Question,
          reason: 'need opening hours',
        }),
      );
      expect(messaging.deliverEnquiry).toHaveBeenCalledWith(
        'mod-1',
        'owner-1',
        expect.stringContaining('need opening hours'),
      );
      // Not an approval — no persisted notification.
      expect(notifications.create).not.toHaveBeenCalled();
    });

    it('tells the suggester with a bell notification when a suggestion the platform holds goes live', async () => {
      listings.findOne.mockResolvedValue(
        baseListing({
          status: ListingStatus.Review,
          path: 'suggest',
          ownerId: null,
          suggestedByUserId: 'suggester-1',
          name: 'Lux Café',
        }),
      );

      await service.setStatus('QPL-2026-0001', ListingStatus.Live, 'mod-1');

      // PRD-433. No actor: the bell never names the moderator. The slug opens
      // the public directory page.
      expect(notifications.create).toHaveBeenCalledTimes(1);
      expect(notifications.create).toHaveBeenCalledWith(
        'suggester-1',
        NotificationType.ListingSuggestionLive,
        { source: 'listing', listingSlug: 'lux-cafe', listingName: 'Lux Café' },
      );
      // The `ListingApproved` notification says "your listing", which a
      // suggester does not hold, and the moderator no longer DMs them.
      expect(notifications.create).not.toHaveBeenCalledWith(
        expect.anything(),
        NotificationType.ListingApproved,
        expect.anything(),
      );
      expect(messaging.deliverEnquiry).not.toHaveBeenCalled();
    });

    it('keeps the moderator change when the suggester notification fails to write', async () => {
      listings.findOne.mockResolvedValue(
        baseListing({
          status: ListingStatus.Review,
          path: 'suggest',
          ownerId: null,
          suggestedByUserId: 'suggester-1',
        }),
      );
      notifications.create.mockRejectedValue(new Error('db down'));

      const dto = await service.setStatus(
        'QPL-2026-0001',
        ListingStatus.Live,
        'mod-1',
      );

      expect(dto.status).toBe(ListingStatus.Live);
    });

    it('notifies the suggester that their suggestion needs more information', async () => {
      listings.findOne.mockResolvedValue(
        baseListing({
          status: ListingStatus.Review,
          path: 'suggest',
          ownerId: null,
          suggestedByUserId: 'suggester-1',
          name: 'Lux Café',
        }),
      );

      await service.setStatus(
        'QPL-2026-0001',
        ListingStatus.Question,
        'mod-1',
        'need opening hours',
      );

      expect(notifications.create).toHaveBeenCalledWith(
        'suggester-1',
        NotificationType.ListingSuggestionNeedsInfo,
        {
          source: 'listing',
          listingRef: 'QPL-2026-0001',
          listingName: 'Lux Café',
          reason: 'need opening hours',
        },
      );
      expect(messaging.deliverEnquiry).not.toHaveBeenCalled();
    });

    it('notifies the suggester that their suggestion was sent back to review', async () => {
      listings.findOne.mockResolvedValue(
        baseListing({
          status: ListingStatus.Live,
          path: 'suggest',
          ownerId: null,
          suggestedByUserId: 'suggester-1',
          name: 'Lux Café',
        }),
      );

      await service.setStatus('QPL-2026-0001', ListingStatus.Review, 'mod-1');

      // No reason given, so the payload carries none.
      expect(notifications.create).toHaveBeenCalledWith(
        'suggester-1',
        NotificationType.ListingSuggestionSentBack,
        {
          source: 'listing',
          listingRef: 'QPL-2026-0001',
          listingName: 'Lux Café',
        },
      );
      expect(messaging.deliverEnquiry).not.toHaveBeenCalled();
    });

    it('keeps the owner wording for an owned listing sent to question', async () => {
      listings.findOne.mockResolvedValue(
        baseListing({
          status: ListingStatus.Review,
          ownerId: 'owner-1',
          suggestedByUserId: 'suggester-1',
          name: 'Lux Café',
        }),
      );

      await service.setStatus(
        'QPL-2026-0001',
        ListingStatus.Question,
        'mod-1',
        'need opening hours',
      );

      expect(messaging.deliverEnquiry).toHaveBeenCalledWith(
        'mod-1',
        'owner-1',
        'Your listing "Lux Café" needs more information before it can go live. Reason: need opening hours',
      );
    });

    it('keeps the owner wording for an owned listing sent back to review', async () => {
      listings.findOne.mockResolvedValue(
        baseListing({
          status: ListingStatus.Live,
          ownerId: 'owner-1',
          name: 'Lux Café',
        }),
      );

      await service.setStatus('QPL-2026-0001', ListingStatus.Review, 'mod-1');

      expect(messaging.deliverEnquiry).toHaveBeenCalledWith(
        'mod-1',
        'owner-1',
        'Your listing "Lux Café" was sent back to review.',
      );
    });
  });

  describe('removeByModerator', () => {
    it('notifies the suggester that their suggestion was removed', async () => {
      listings.findOne.mockResolvedValue(
        baseListing({
          path: 'suggest',
          ownerId: null,
          suggestedByUserId: 'suggester-1',
          name: 'Lux Café',
        }),
      );

      await service.removeByModerator(
        'QPL-2026-0001',
        'mod-1',
        'policy violation',
      );

      expect(notifications.create).toHaveBeenCalledWith(
        'suggester-1',
        NotificationType.ListingSuggestionRemoved,
        {
          source: 'listing',
          listingRef: 'QPL-2026-0001',
          listingName: 'Lux Café',
          reason: 'policy violation',
        },
      );
      expect(messaging.deliverEnquiry).not.toHaveBeenCalled();
    });

    it('keeps the owner wording when the listing has an owner', async () => {
      listings.findOne.mockResolvedValue(
        baseListing({ ownerId: 'owner-1', name: 'Lux Café' }),
      );

      await service.removeByModerator('QPL-2026-0001', 'mod-1');

      expect(messaging.deliverEnquiry).toHaveBeenCalledWith(
        'mod-1',
        'owner-1',
        'Your listing "Lux Café" was removed from QueerPulse.',
      );
    });
  });

  describe('askQuestion', () => {
    it('asks the suggester with a needs-info notification carrying the question, and no DM', async () => {
      listings.findOne.mockResolvedValue(
        baseListing({
          path: 'suggest',
          ownerId: null,
          suggestedByUserId: 'suggester-id',
          status: ListingStatus.Review,
          name: 'Lux Café',
        }),
      );

      const dto = await service.askQuestion(
        'QPL-2026-0001',
        'mod-1',
        'Which street is it on?',
      );

      // PRD-433. The question is the notification's reason; no moderator is
      // named and the moderator's personal account sends nothing.
      expect(dto.status).toBe(ListingStatus.Question);
      expect(notifications.create).toHaveBeenCalledWith(
        'suggester-id',
        NotificationType.ListingSuggestionNeedsInfo,
        {
          source: 'listing',
          listingRef: 'QPL-2026-0001',
          listingName: 'Lux Café',
          reason: 'Which street is it on?',
        },
      );
      expect(messaging.deliverEnquiry).not.toHaveBeenCalled();
      // The Q&A thread row and the audit event are kept.
      expect(questions.save).toHaveBeenCalledWith(
        expect.objectContaining({
          listingId: 'listing-1',
          askedBy: 'mod-1',
          body: 'Which street is it on?',
        }),
      );
      expect(moderationEvents.save).toHaveBeenCalledWith(
        expect.objectContaining({
          action: ListingModerationAction.QuestionAsked,
          fromStatus: ListingStatus.Review,
          toStatus: ListingStatus.Question,
        }),
      );
    });

    it('reverts the status and throws when the suggester notification fails to write', async () => {
      const listing = baseListing({
        path: 'suggest',
        ownerId: null,
        suggestedByUserId: 'suggester-id',
        status: ListingStatus.Review,
      });
      listings.findOne.mockResolvedValue(listing);
      notifications.create.mockRejectedValue(new Error('bell is down'));

      await expect(
        service.askQuestion('QPL-2026-0001', 'mod-1', 'Which street is it on?'),
      ).rejects.toThrow('bell is down');

      // Saved once into Question, then once more back to Review.
      expect(listings.save).toHaveBeenCalledTimes(2);
      expect(listings.save).toHaveBeenLastCalledWith(
        expect.objectContaining({ status: ListingStatus.Review }),
      );
      expect(questions.save).not.toHaveBeenCalled();
      expect(moderationEvents.save).not.toHaveBeenCalled();
      expect(messaging.deliverEnquiry).not.toHaveBeenCalled();
    });

    it('keeps the DM for an owner and writes no notification', async () => {
      listings.findOne.mockResolvedValue(
        baseListing({ ownerId: 'owner-1', status: ListingStatus.Review }),
      );

      await service.askQuestion(
        'QPL-2026-0001',
        'mod-1',
        'Which street is it on?',
      );

      expect(messaging.deliverEnquiry).toHaveBeenCalledWith(
        'mod-1',
        'owner-1',
        'Which street is it on?',
      );
      expect(notifications.create).not.toHaveBeenCalled();
    });

    it('400s a house-authored listing with nobody to ask', async () => {
      listings.findOne.mockResolvedValue(
        baseListing({ ownerId: null, suggestedByUserId: null }),
      );

      await expect(
        service.askQuestion('QPL-2026-0001', 'mod-1', 'Which street is it on?'),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(messaging.deliverEnquiry).not.toHaveBeenCalled();
      expect(listings.save).not.toHaveBeenCalled();
    });
  });

  describe('replyToReview', () => {
    const baseReview = {
      id: 'review-1',
      listingId: 'listing-1',
      reviewerId: 'member-1',
      reviewerName: 'Alex',
      byline: 'they/them',
      stars: 5,
      text: 'Loved it',
      helpful: 0,
      ownerReplyText: null,
      ownerRepliedAt: null,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    };

    it('404s an unknown listing ref', async () => {
      listings.findOne.mockResolvedValue(null);
      await expect(
        service.replyToReview('QPL-2026-9999', 'owner-1', 'review-1', {
          text: 'Thanks!',
        }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(reviews.save).not.toHaveBeenCalled();
    });

    it('404s a caller who does not own the listing', async () => {
      scopeFindOneToOwner(
        listings.findOne,
        'owner-1',
        baseListing({ ownerId: 'owner-1' }),
      );
      await expect(
        service.replyToReview('QPL-2026-0001', 'someone-else', 'review-1', {
          text: 'Thanks!',
        }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(reviews.findOne).not.toHaveBeenCalled();
      expect(reviews.save).not.toHaveBeenCalled();
    });

    it('404s a review that does not belong to this listing', async () => {
      listings.findOne.mockResolvedValue(baseListing({ ownerId: 'owner-1' }));
      reviews.findOne.mockResolvedValue(null);

      await expect(
        service.replyToReview('QPL-2026-0001', 'owner-1', 'review-1', {
          text: 'Thanks!',
        }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(reviews.findOne).toHaveBeenCalledWith({
        where: { id: 'review-1', listingId: 'listing-1' },
      });
      expect(reviews.save).not.toHaveBeenCalled();
    });

    it('400s a whitespace-only reply without saving', async () => {
      listings.findOne.mockResolvedValue(baseListing({ ownerId: 'owner-1' }));
      reviews.findOne.mockResolvedValue({ ...baseReview });

      await expect(
        service.replyToReview('QPL-2026-0001', 'owner-1', 'review-1', {
          text: '   ',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(reviews.save).not.toHaveBeenCalled();
    });

    it('sets a trimmed reply + timestamp for the owner', async () => {
      listings.findOne.mockResolvedValue(baseListing({ ownerId: 'owner-1' }));
      reviews.findOne.mockResolvedValue({ ...baseReview });

      const dto = await service.replyToReview(
        'QPL-2026-0001',
        'owner-1',
        'review-1',
        { text: '  Thanks for the kind words!  ' },
      );

      expect(reviews.save).toHaveBeenCalledWith(
        expect.objectContaining({
          ownerReplyText: 'Thanks for the kind words!',
          ownerRepliedAt: expect.any(Date) as unknown,
        }),
      );
      expect(dto.ownerReply).toEqual({
        text: 'Thanks for the kind words!',
        at: expect.any(String) as unknown,
      });
    });

    it('overwrites an existing reply', async () => {
      listings.findOne.mockResolvedValue(baseListing({ ownerId: 'owner-1' }));
      reviews.findOne.mockResolvedValue({
        ...baseReview,
        ownerReplyText: 'Old reply',
        ownerRepliedAt: new Date('2026-01-02T00:00:00.000Z'),
      });

      const dto = await service.replyToReview(
        'QPL-2026-0001',
        'owner-1',
        'review-1',
        { text: 'New reply' },
      );

      expect(dto.ownerReply?.text).toBe('New reply');
    });

    // PRD-47. The directory was the precedent the employer and housing review
    // replies were built from, and it was the one that answered the reviewer
    // in silence.
    describe('telling the review author about it', () => {
      it('tells the author, deep-linking the business page the reply is on', async () => {
        listings.findOne.mockResolvedValue(baseListing({ ownerId: 'owner-1' }));
        reviews.findOne.mockResolvedValue({ ...baseReview });

        await service.replyToReview('QPL-2026-0001', 'owner-1', 'review-1', {
          text: 'Thanks for the kind words!',
        });

        expect(reviewReplies.notifyReviewReplied).toHaveBeenCalledTimes(1);
        expect(reviewReplies.notifyReviewReplied).toHaveBeenCalledWith({
          reviewAuthorId: 'member-1',
          // `linkToProfile` is false on the fixture, so the page does not name
          // the owner and neither does the bell.
          replyingSubjectId: null,
          // The gate actor is the real replier even so, which is the whole
          // point of the second field: withholding the name must not withhold
          // the block/mute gate.
          blockGateActorId: 'owner-1',
          subjectLabel: 'Lux Café',
          deepLinkSource: 'listing',
          deepLinkSlug: 'lux-cafe',
        });
      });

      it('names the owner only where the public page already links them', async () => {
        listings.findOne.mockResolvedValue(
          baseListing({
            ownerId: 'owner-1',
            visibility: 'public',
            linkToProfile: true,
          }),
        );
        reviews.findOne.mockResolvedValue({ ...baseReview });

        await service.replyToReview('QPL-2026-0001', 'owner-1', 'review-1', {
          text: 'Thanks!',
        });

        expect(reviewReplies.notifyReviewReplied).toHaveBeenCalledWith(
          expect.objectContaining({ replyingSubjectId: 'owner-1' }),
        );
      });

      it('never names an owner who chose to stay anonymous', async () => {
        // `visibility: 'anon'` is a safety decision about being publicly known
        // as a queer business owner. An actor on this row would put their name,
        // face and profile link in the reviewer's bell and undo it.
        listings.findOne.mockResolvedValue(
          baseListing({
            ownerId: 'owner-1',
            visibility: 'anon',
            linkToProfile: true,
          }),
        );
        reviews.findOne.mockResolvedValue({ ...baseReview });

        await service.replyToReview('QPL-2026-0001', 'owner-1', 'review-1', {
          text: 'Thanks!',
        });

        expect(reviewReplies.notifyReviewReplied).toHaveBeenCalledWith(
          expect.objectContaining({ replyingSubjectId: null }),
        );
      });

      it('still gates an anonymous owner on block and mute, having withheld their name', async () => {
        // The regression this exists for: `replyingSubjectId` used to be both
        // the name and the block/mute gate, so hiding the name here silently
        // handed the row to a reviewer who had blocked this owner.
        listings.findOne.mockResolvedValue(
          baseListing({
            ownerId: 'owner-1',
            visibility: 'anon',
            linkToProfile: true,
          }),
        );
        reviews.findOne.mockResolvedValue({ ...baseReview });

        await service.replyToReview('QPL-2026-0001', 'owner-1', 'review-1', {
          text: 'Thanks!',
        });

        expect(reviewReplies.notifyReviewReplied).toHaveBeenCalledWith(
          expect.objectContaining({
            replyingSubjectId: null,
            blockGateActorId: 'owner-1',
          }),
        );
      });

      it('never names a co-manager, who is invisible on the public page', async () => {
        listings.findOne.mockResolvedValue(
          baseListing({
            ownerId: 'owner-1',
            visibility: 'public',
            linkToProfile: true,
          }),
        );
        coManagers.isActiveCoManager.mockResolvedValue(true);
        reviews.findOne.mockResolvedValue({ ...baseReview });

        await service.replyToReview(
          'QPL-2026-0001',
          'co-manager-1',
          'review-1',
          { text: 'Thanks!' },
        );

        expect(reviewReplies.notifyReviewReplied).toHaveBeenCalledWith(
          expect.objectContaining({
            replyingSubjectId: null,
            // A blocked co-manager stays unreachable too, on the same field.
            blockGateActorId: 'co-manager-1',
          }),
        );
      });

      it('stays silent when the owner edits a reply they already published', async () => {
        // The harassment vector: one listing carries ONE reply and this method
        // overwrites it, so notifying per save would let an owner ring the
        // reviewer's bell as often as they cared to retype it.
        listings.findOne.mockResolvedValue(baseListing({ ownerId: 'owner-1' }));
        reviews.findOne.mockResolvedValue({
          ...baseReview,
          ownerReplyText: 'Old reply',
          ownerRepliedAt: new Date('2026-01-02T00:00:00.000Z'),
        });

        await service.replyToReview('QPL-2026-0001', 'owner-1', 'review-1', {
          text: 'New reply',
        });

        expect(reviewReplies.notifyReviewReplied).not.toHaveBeenCalled();
        // The edit itself still lands.
        expect(reviews.save).toHaveBeenCalledWith(
          expect.objectContaining({ ownerReplyText: 'New reply' }),
        );
      });

      it('writes nothing when the review author has erased their account', async () => {
        // `listing_reviews.reviewer_id` is ON DELETE SET NULL: the review
        // survives for other readers with nobody left to tell.
        listings.findOne.mockResolvedValue(baseListing({ ownerId: 'owner-1' }));
        reviews.findOne.mockResolvedValue({
          ...baseReview,
          reviewerId: null,
        });

        const dto = await service.replyToReview(
          'QPL-2026-0001',
          'owner-1',
          'review-1',
          { text: 'Thanks!' },
        );

        expect(reviewReplies.notifyReviewReplied).not.toHaveBeenCalled();
        expect(dto.ownerReply?.text).toBe('Thanks!');
      });

      it('does not notify a co-manager who replied to their own review', async () => {
        // Still reachable: `DirectoryService.addReview` refuses the owner and
        // active co-managers (SEC-147), but a member who reviewed the listing
        // before taking a seat keeps that review. The notifier guards it too,
        // off `blockGateActorId`, but this service is where a reader learns
        // the case exists, so it is caught here as well.
        listings.findOne.mockResolvedValue(baseListing({ ownerId: 'owner-1' }));
        coManagers.isActiveCoManager.mockResolvedValue(true);
        reviews.findOne.mockResolvedValue({
          ...baseReview,
          reviewerId: 'co-manager-1',
        });

        await service.replyToReview(
          'QPL-2026-0001',
          'co-manager-1',
          'review-1',
          { text: 'Thanks!' },
        );

        expect(reviewReplies.notifyReviewReplied).not.toHaveBeenCalled();
      });

      it('never fails the reply when the bell write fails', async () => {
        listings.findOne.mockResolvedValue(baseListing({ ownerId: 'owner-1' }));
        reviews.findOne.mockResolvedValue({ ...baseReview });
        reviewReplies.notifyReviewReplied.mockRejectedValue(
          new Error('bell down'),
        );

        await expect(
          service.replyToReview('QPL-2026-0001', 'owner-1', 'review-1', {
            text: 'Thanks!',
          }),
        ).resolves.toBeDefined();
      });
    });
  });

  describe('listQueue', () => {
    it('applies status/search/sort filters and computes per-status counts with one grouped query', async () => {
      const searchQb = qbStub();
      const countsQb = qbStub();
      countsQb.getRawMany.mockResolvedValue([
        { status: ListingStatus.Review, count: '2' },
        { status: ListingStatus.Live, count: '5' },
      ]);
      // `listQueue` builds two independent query builders (the page + the
      // counts) — see `createQueryBuilder`'s call order in the service.
      listings.createQueryBuilder
        .mockReturnValueOnce(searchQb)
        .mockReturnValueOnce(countsQb);

      const result = await service.listQueue({
        status: ListingStatus.Review,
        q: 'lux',
        sort: 'name',
      });

      // Joined on the owner, falling back to the suggester, so a moderator
      // searching a suggester's name still finds the suggestions they sent.
      expect(searchQb.leftJoin).toHaveBeenCalledWith(
        expect.anything(),
        'submitter',
        'submitter.user_id = COALESCE(l.owner_id, l.suggested_by_user_id)',
      );
      // Name and submitter first name are accent-folded; the ASCII ref keeps
      // its plain ILIKE. One assertion per branch, so dropping any of the
      // three fails here.
      expect(searchQb.andWhere).toHaveBeenCalledWith(
        expect.stringContaining(
          `(${foldedHaystack('l', LISTING_NAME_SEARCH_COLUMNS)} LIKE ${foldedSearchTerm('pattern')} ESCAPE '\\'`,
        ) as unknown,
        { pattern: '%lux%' },
      );
      expect(searchQb.andWhere).toHaveBeenCalledWith(
        expect.stringContaining(
          `${foldedHaystack('submitter', ['first_name'])} LIKE ${foldedSearchTerm('pattern')}`,
        ) as unknown,
        { pattern: '%lux%' },
      );
      expect(searchQb.andWhere).toHaveBeenCalledWith(
        expect.stringContaining(' OR l.ref ILIKE :pattern)') as unknown,
        { pattern: '%lux%' },
      );
      expect(searchQb.orderBy).toHaveBeenCalledWith('l.name', 'ASC');
      // Exactly one grouped counts query — never one query per status.
      expect(countsQb.getRawMany).toHaveBeenCalledTimes(1);
      expect(result.counts).toEqual({
        all: 7,
        review: 2,
        question: 0,
        live: 5,
      });
    });

    it('credits the suggester on a suggestion the platform holds', async () => {
      const searchQb = qbStub();
      searchQb.getManyAndCount.mockResolvedValue([
        [
          baseListing({
            path: 'suggest',
            ownerId: null,
            suggestedByUserId: 'suggester-1',
          }),
        ],
        1,
      ]);
      listings.createQueryBuilder
        .mockReturnValueOnce(searchQb)
        .mockReturnValueOnce(qbStub());
      profiles.find.mockResolvedValue([
        {
          userId: 'suggester-1',
          slug: 'bea-costa',
          firstName: 'Bea',
          lastName: 'Costa',
          pronouns: null,
          avatarUrl: null,
          photoVisible: true,
        },
      ]);

      const result = await service.listQueue({});

      const [row] = result.items;
      expect(row?.submittedBy).toBeNull();
      expect(row?.suggestedBy).toEqual(
        expect.objectContaining({ slug: 'bea-costa', firstName: 'Bea' }),
      );
      // Owners and suggesters resolve in one profile read.
      expect(profiles.find).toHaveBeenCalledTimes(1);
    });

    it('credits the staff author on a listing an admin added', async () => {
      const searchQb = qbStub();
      searchQb.getManyAndCount.mockResolvedValue([
        [
          baseListing({
            path: 'admin-added',
            ownerId: null,
            suggestedByUserId: null,
            createdByStaffId: 'staff-1',
          }),
        ],
        1,
      ]);
      listings.createQueryBuilder
        .mockReturnValueOnce(searchQb)
        .mockReturnValueOnce(qbStub());
      profiles.find.mockResolvedValue([
        {
          userId: 'staff-1',
          slug: 'rui-staff',
          firstName: 'Rui',
          lastName: 'Staff',
          pronouns: null,
          avatarUrl: null,
          photoVisible: true,
        },
      ]);

      const result = await service.listQueue({});

      const [row] = result.items;
      expect(row?.submittedBy).toBeNull();
      expect(row?.suggestedBy).toBeNull();
      expect(row?.addedByStaff).toEqual(
        expect.objectContaining({ slug: 'rui-staff', firstName: 'Rui' }),
      );
      // The staff author joins the same batched profile read.
      expect(profiles.find).toHaveBeenCalledTimes(1);
    });
  });

  describe('findSimilar', () => {
    it('keeps an accented name match the folded query returned when no coordinates are given', async () => {
      const similarQb = qbStub();
      // The SQL branch folds accents, so the database hands back "Café Lux"
      // for "Cafe Lux"; the JS post-filter must agree with it.
      similarQb.getMany = jest.fn().mockResolvedValue([
        baseListing({
          name: 'Café Lux',
          slug: 'cafe-lux',
          status: ListingStatus.Live,
          cats: ['cafe'],
        }),
      ]);
      listings.createQueryBuilder.mockReturnValueOnce(similarQb);

      const result = await service.findSimilar(
        'Cafe Lux',
        undefined,
        undefined,
        undefined,
        { isActiveMember: true },
      );

      expect(result).toEqual([
        {
          name: 'Café Lux',
          cat: 'cafe',
          hood: 'Arroios',
          slug: 'cafe-lux',
          distanceM: null,
        },
      ]);
    });

    it('leaves a taken-down listing out of the query for any viewer (R3-06)', async () => {
      for (const isActiveMember of [true, false]) {
        const similarQb = qbStub();
        similarQb.getMany = jest.fn().mockResolvedValue([]);
        listings.createQueryBuilder.mockReturnValueOnce(similarQb);

        await service.findSimilar('Cafe Lux', undefined, undefined, undefined, {
          isActiveMember,
        });

        const [whereSql] = similarQb.where!.mock.calls[0] as [string];
        expect(whereSql).toContain('NOT EXISTS');
        expect(whereSql).toContain('FROM "content_moderation"');
      }
    });

    it('leaves an 18+ listing out of the query when the submitter is not an active member (R3-06)', async () => {
      const similarQb = qbStub();
      similarQb.getMany = jest.fn().mockResolvedValue([]);
      listings.createQueryBuilder.mockReturnValueOnce(similarQb);

      await service.findSimilar('Cafe Lux', undefined, undefined, undefined, {
        isActiveMember: false,
      });

      const [whereSql] = similarQb.where!.mock.calls[0] as [string];
      expect(whereSql).toContain(
        `NOT ('${ADULT_LISTING_CATEGORY_SLUG}' = ANY("listing"."cats"))`,
      );
    });

    it('keeps an 18+ listing in the query for an active member (R3-06)', async () => {
      const similarQb = qbStub();
      similarQb.getMany = jest.fn().mockResolvedValue([]);
      listings.createQueryBuilder.mockReturnValueOnce(similarQb);

      await service.findSimilar('Cafe Lux', undefined, undefined, undefined, {
        isActiveMember: true,
      });

      const [whereSql] = similarQb.where!.mock.calls[0] as [string];
      expect(whereSql).not.toContain(ADULT_LISTING_CATEGORY_SLUG);
    });
  });

  describe('bulkSetStatus', () => {
    it('refuses the whole batch when it holds a listing the actor runs, naming that ref (SEC-144)', async () => {
      listings.find.mockResolvedValue([
        baseListing({
          id: 'listing-1',
          ref: 'QPL-2026-0001',
          ownerId: 'owner-1',
          status: ListingStatus.Review,
        }),
        baseListing({
          id: 'listing-2',
          ref: 'QPL-2026-0002',
          ownerId: 'owner-2',
          status: ListingStatus.Review,
        }),
      ]);
      coManagers.listingIdsCoManagedBy.mockResolvedValue(['listing-2']);

      await expect(
        service.bulkSetStatus(
          ['QPL-2026-0001', 'QPL-2026-0002'],
          ListingStatus.Live,
          'mod-1',
        ),
      ).rejects.toMatchObject({
        response: {
          code: 'LISTING_STATUS_SELF_REVIEW',
          refs: ['QPL-2026-0002'],
        },
      });
      expect(listings.save).not.toHaveBeenCalled();
    });

    it('bulk-approves found refs to Live: records a bulk_status event, creates the ListingApproved notification (not a DM), and reports unknown refs as failed', async () => {
      const listing = baseListing({
        ref: 'QPL-2026-0001',
        ownerId: 'owner-1',
        slug: 'lux-cafe',
        status: ListingStatus.Review,
      });
      listings.find.mockResolvedValue([listing]);

      const result = await service.bulkSetStatus(
        ['QPL-2026-0001', 'QPL-2026-9999'],
        ListingStatus.Live,
        'mod-1',
        'batch approve',
      );

      expect(result).toEqual({
        updated: ['QPL-2026-0001'],
        failed: ['QPL-2026-9999'],
      });
      expect(listings.save).toHaveBeenCalledWith(
        expect.objectContaining({ status: ListingStatus.Live }),
      );
      expect(transactionManager.save).toHaveBeenCalledWith(
        ListingModerationEvent,
        expect.objectContaining({
          listingId: 'listing-1',
          actorId: 'mod-1',
          action: ListingModerationAction.BulkStatus,
          fromStatus: ListingStatus.Review,
          toStatus: ListingStatus.Live,
          reason: 'batch approve',
        }),
      );
      expect(notifications.create).toHaveBeenCalledWith(
        'owner-1',
        NotificationType.ListingApproved,
        expect.objectContaining({ listingSlug: 'lux-cafe' }),
      );
      // Bulk approval creates the persisted notification, never a DM.
      expect(messaging.deliverEnquiry).not.toHaveBeenCalled();
    });

    it('best-effort DMs each affected submitter and records the event on a non-approval bulk transition', async () => {
      const listing = baseListing({
        ref: 'QPL-2026-0001',
        ownerId: 'owner-1',
        name: 'Lux Café',
        status: ListingStatus.Live,
      });
      listings.find.mockResolvedValue([listing]);

      await service.bulkSetStatus(
        ['QPL-2026-0001'],
        ListingStatus.Review,
        'mod-1',
        'needs another look',
      );

      expect(transactionManager.save).toHaveBeenCalledWith(
        ListingModerationEvent,
        expect.objectContaining({
          action: ListingModerationAction.BulkStatus,
          fromStatus: ListingStatus.Live,
          toStatus: ListingStatus.Review,
          reason: 'needs another look',
        }),
      );
      expect(messaging.deliverEnquiry).toHaveBeenCalledWith(
        'mod-1',
        'owner-1',
        expect.stringContaining('needs another look'),
      );
      // Not an approval — no persisted notification.
      expect(notifications.create).not.toHaveBeenCalled();
    });

    it('notifies a suggester when a bulk transition sends their suggestion back', async () => {
      listings.find.mockResolvedValue([
        baseListing({
          ref: 'QPL-2026-0001',
          path: 'suggest',
          ownerId: null,
          suggestedByUserId: 'suggester-1',
          name: 'Lux Café',
          status: ListingStatus.Live,
        }),
      ]);

      await service.bulkSetStatus(
        ['QPL-2026-0001'],
        ListingStatus.Review,
        'mod-1',
        'needs another look',
      );

      expect(notifications.create).toHaveBeenCalledWith(
        'suggester-1',
        NotificationType.ListingSuggestionSentBack,
        {
          source: 'listing',
          listingRef: 'QPL-2026-0001',
          listingName: 'Lux Café',
          reason: 'needs another look',
        },
      );
      expect(messaging.deliverEnquiry).not.toHaveBeenCalled();
    });

    it('tells a suggester with a bell notification when a bulk approval puts their suggestion live', async () => {
      listings.find.mockResolvedValue([
        baseListing({
          ref: 'QPL-2026-0001',
          path: 'suggest',
          ownerId: null,
          suggestedByUserId: 'suggester-1',
          name: 'Lux Café',
          status: ListingStatus.Review,
        }),
      ]);

      await service.bulkSetStatus(
        ['QPL-2026-0001'],
        ListingStatus.Live,
        'mod-1',
      );

      expect(notifications.create).toHaveBeenCalledTimes(1);
      expect(notifications.create).toHaveBeenCalledWith(
        'suggester-1',
        NotificationType.ListingSuggestionLive,
        { source: 'listing', listingSlug: 'lux-cafe', listingName: 'Lux Café' },
      );
      expect(messaging.deliverEnquiry).not.toHaveBeenCalled();
    });

    it('counts an already-at-target-status ref as updated but writes no event, DM, or notification', async () => {
      const listing = baseListing({
        ref: 'QPL-2026-0001',
        ownerId: 'owner-1',
        status: ListingStatus.Live,
      });
      listings.find.mockResolvedValue([listing]);

      const result = await service.bulkSetStatus(
        ['QPL-2026-0001'],
        ListingStatus.Live,
        'mod-1',
      );

      expect(result).toEqual({ updated: ['QPL-2026-0001'], failed: [] });
      expect(listings.save).not.toHaveBeenCalled();
      expect(transactionManager.save).not.toHaveBeenCalled();
      expect(messaging.deliverEnquiry).not.toHaveBeenCalled();
      expect(notifications.create).not.toHaveBeenCalled();
    });
  });

  describe('bulkRemove', () => {
    it('removes found refs, records one removed event each, DMs submitters, and reports unknown refs as failed', async () => {
      const listing = baseListing({
        ref: 'QPL-2026-0001',
        ownerId: 'owner-1',
        name: 'Lux Café',
        status: ListingStatus.Live,
      });
      listings.find.mockResolvedValue([listing]);

      const result = await service.bulkRemove(
        ['QPL-2026-0001', 'QPL-2026-9999'],
        'mod-1',
        'policy violation',
      );

      expect(result).toEqual({
        updated: ['QPL-2026-0001'],
        failed: ['QPL-2026-9999'],
      });
      expect(listings.remove).toHaveBeenCalledWith(listing);
      expect(transactionManager.save).toHaveBeenCalledWith(
        ListingModerationEvent,
        expect.objectContaining({
          listingId: 'listing-1',
          actorId: 'mod-1',
          action: ListingModerationAction.Removed,
          fromStatus: ListingStatus.Live,
          toStatus: null,
          reason: 'policy violation',
        }),
      );
      expect(messaging.deliverEnquiry).toHaveBeenCalledWith(
        'mod-1',
        'owner-1',
        'Your listing "Lux Café" was removed from QueerPulse. Reason: policy violation',
      );
    });

    it('notifies a suggester when their suggestion is bulk-removed', async () => {
      listings.find.mockResolvedValue([
        baseListing({
          ref: 'QPL-2026-0001',
          path: 'suggest',
          ownerId: null,
          suggestedByUserId: 'suggester-1',
          name: 'Lux Café',
        }),
      ]);

      await service.bulkRemove(['QPL-2026-0001'], 'mod-1', 'policy violation');

      expect(notifications.create).toHaveBeenCalledWith(
        'suggester-1',
        NotificationType.ListingSuggestionRemoved,
        {
          source: 'listing',
          listingRef: 'QPL-2026-0001',
          listingName: 'Lux Café',
          reason: 'policy violation',
        },
      );
      expect(messaging.deliverEnquiry).not.toHaveBeenCalled();
    });
  });

  describe('getListingHistory', () => {
    it('404s an unknown ref', async () => {
      listings.findOne.mockResolvedValue(null);
      await expect(
        service.getListingHistory('QPL-2026-9999'),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('returns events and questions, both newest-first per the repo query', async () => {
      listings.findOne.mockResolvedValue(baseListing());
      moderationEvents.find.mockResolvedValue([
        {
          id: 'event-1',
          listingId: 'listing-1',
          actorId: 'mod-1',
          action: ListingModerationAction.StatusChanged,
          fromStatus: ListingStatus.Review,
          toStatus: ListingStatus.Live,
          reason: null,
          createdAt: new Date('2026-01-02T00:00:00.000Z'),
        },
      ]);
      questions.find.mockResolvedValue([
        {
          id: 'question-1',
          listingId: 'listing-1',
          askedBy: 'mod-1',
          body: 'What are your hours?',
          answer: null,
          answeredAt: null,
          createdAt: new Date('2026-01-02T00:00:00.000Z'),
        },
      ]);

      const history = await service.getListingHistory('QPL-2026-0001');

      expect(moderationEvents.find).toHaveBeenCalledWith(
        expect.objectContaining({ order: { createdAt: 'DESC' } }),
      );
      expect(questions.find).toHaveBeenCalledWith(
        expect.objectContaining({ order: { createdAt: 'DESC' } }),
      );
      expect(history.events).toHaveLength(1);
      expect(history.events[0]?.action).toBe(
        ListingModerationAction.StatusChanged,
      );
      expect(history.questions).toHaveLength(1);
      expect(history.questions[0]?.body).toBe('What are your hours?');
    });
  });

  describe('getOwnerListingHistory', () => {
    const ownerEditedEvent = {
      id: 'event-owner-edit',
      listingId: 'listing-1',
      actorId: 'owner-1',
      action: ListingModerationAction.OwnerEdited,
      fromStatus: null,
      toStatus: null,
      reason: 'The owner updated the opening hours.',
      createdAt: new Date('2026-01-03T00:00:00.000Z'),
    };
    const sentBackEvent = {
      id: 'event-sent-back',
      listingId: 'listing-1',
      actorId: 'mod-1',
      action: ListingModerationAction.StatusChanged,
      fromStatus: ListingStatus.Live,
      toStatus: ListingStatus.Review,
      reason: 'Internal note: owner has a prior warning on file.',
      createdAt: new Date('2026-01-02T00:00:00.000Z'),
    };
    const transferEvent = {
      id: 'event-transfer',
      listingId: 'listing-1',
      actorId: 'mod-1',
      action: ListingModerationAction.OwnershipTransferred,
      fromStatus: null,
      toStatus: null,
      reason:
        "Ownership transferred on an approved claim. Claimant's note: I am Ana, I manage the bar.",
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    };

    it('404s a caller who does not own the listing, without reading any event', async () => {
      scopeFindOneToOwner(
        listings.findOne,
        'owner-1',
        baseListing({ ownerId: 'owner-1' }),
      );

      await expect(
        service.getOwnerListingHistory('QPL-2026-0001', 'someone-else'),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(moderationEvents.findAndCount).not.toHaveBeenCalled();
    });

    it('scopes the read to the listing and pages newest-first', async () => {
      listings.findOne.mockResolvedValue(baseListing({ ownerId: 'owner-1' }));
      moderationEvents.findAndCount.mockResolvedValue([[ownerEditedEvent], 41]);

      const history = await service.getOwnerListingHistory(
        'QPL-2026-0001',
        'owner-1',
        2,
      );

      // The seat check moved off the query and into
      // `loadOwnedOrCoManagedOr404`, which loads by `ref` alone and then
      // decides owner / co-manager / 404. `listing-co-manager-permissions.spec`
      // holds the access side of that gate.
      expect(listings.findOne).toHaveBeenCalledWith({
        where: { ref: 'QPL-2026-0001' },
      });
      expect(moderationEvents.findAndCount).toHaveBeenCalledWith({
        where: { listingId: 'listing-1' },
        order: { createdAt: 'DESC' },
        skip: 20,
        take: 20,
      });
      // The team's accepted seats are read on the same listing, with only the
      // two columns the current-team filter needs.
      expect(coManagerSeats.find).toHaveBeenCalledWith({
        where: { listingId: 'listing-1', acceptedAt: Not(IsNull()) },
        select: { userId: true, endedAt: true },
      });
      // The latest transfer is read on the same listing, timestamp only.
      expect(moderationEvents.findOne).toHaveBeenCalledWith({
        where: {
          listingId: 'listing-1',
          action: ListingModerationAction.OwnershipTransferred,
        },
        order: { createdAt: 'DESC' },
        select: { createdAt: true },
      });
      // With no transfer on the listing, the whole Q&A thread comes back.
      expect(questions.find).toHaveBeenCalledWith({
        where: { listingId: 'listing-1' },
        order: { createdAt: 'DESC' },
        take: DEFAULT_LIST_LIMIT,
      });
      expect(history.page).toBe(2);
      expect(history.pageSize).toBe(20);
      expect(history.totalEvents).toBe(41);
    });

    it("shows the platform-composed owner_edited reason, so the owner sees their own edit's audit row", async () => {
      listings.findOne.mockResolvedValue(baseListing({ ownerId: 'owner-1' }));
      moderationEvents.findAndCount.mockResolvedValue([[ownerEditedEvent], 1]);

      const history = await service.getOwnerListingHistory(
        'QPL-2026-0001',
        'owner-1',
      );

      expect(history.events[0]?.reason).toBe(
        'The owner updated the opening hours.',
      );
      expect(history.events[0]?.hasModeratorNote).toBe(false);
    });

    it("withholds a moderator's note and the claimant's transfer note, flagging only the note that was DM'd", async () => {
      listings.findOne.mockResolvedValue(baseListing({ ownerId: 'owner-1' }));
      moderationEvents.findAndCount.mockResolvedValue([
        [sentBackEvent, transferEvent],
        2,
      ]);

      const history = await service.getOwnerListingHistory(
        'QPL-2026-0001',
        'owner-1',
      );

      expect(history.events[0]?.reason).toBeNull();
      // The send-back note reached the owner through `setStatus`'s DM.
      expect(history.events[0]?.hasModeratorNote).toBe(true);
      expect(history.events[1]?.reason).toBeNull();
      // The transfer note was never messaged to the owner, so no flag.
      expect(history.events[1]?.hasModeratorNote).toBe(false);
      // The claimant's self-identifying note must not appear anywhere in the
      // payload, in any field.
      expect(JSON.stringify(history)).not.toContain('Ana');
    });

    it('reads a staff row as moderation and looks up no profile for it', async () => {
      listings.findOne.mockResolvedValue(baseListing({ ownerId: 'owner-1' }));
      moderationEvents.findAndCount.mockResolvedValue([[sentBackEvent], 1]);
      questions.find.mockResolvedValue([
        {
          id: 'question-1',
          listingId: 'listing-1',
          askedBy: 'mod-1',
          body: 'What are your hours?',
          answer: null,
          answeredAt: null,
          createdAt: new Date('2026-01-02T00:00:00.000Z'),
        },
      ]);

      const history = await service.getOwnerListingHistory(
        'QPL-2026-0001',
        'owner-1',
      );

      expect(history.events[0]?.actor).toEqual({ kind: 'moderation' });
      expect(history.questions[0]).not.toHaveProperty('askedBy');
      expect(history.questions[0]?.body).toBe('What are your hours?');
      expect(profiles.find).not.toHaveBeenCalled();
    });

    it('hides who made team edits before the latest transfer and names the current team after it', async () => {
      listings.findOne.mockResolvedValue(baseListing({ ownerId: 'owner-2' }));
      const olderOwnerEdit = {
        ...ownerEditedEvent,
        id: 'event-old-owner-edit',
        actorId: 'owner-1',
        createdAt: new Date('2025-12-31T00:00:00.000Z'),
      };
      const newerOwnerEdit = {
        ...ownerEditedEvent,
        id: 'event-new-owner-edit',
        actorId: 'owner-2',
        createdAt: new Date('2026-01-03T00:00:00.000Z'),
      };
      moderationEvents.findAndCount.mockResolvedValue([
        [newerOwnerEdit, transferEvent, olderOwnerEdit],
        3,
      ]);
      moderationEvents.findOne.mockResolvedValue({
        createdAt: transferEvent.createdAt,
      });
      profiles.find.mockResolvedValue([
        {
          userId: 'owner-2',
          slug: 'bea-costa',
          firstName: 'Bea',
          lastName: 'Costa',
          pronouns: null,
          avatarUrl: null,
          photoVisible: true,
        },
      ]);

      const history = await service.getOwnerListingHistory(
        'QPL-2026-0001',
        'owner-2',
      );

      expect(history.events[0]?.actor).toEqual({
        kind: 'team',
        member: {
          slug: 'bea-costa',
          firstName: 'Bea',
          lastName: 'Costa',
          pronouns: null,
          avatarUrl: null,
        },
      });
      expect(history.events[1]?.actor).toEqual({ kind: 'moderation' });
      expect(history.events[2]?.actor).toEqual({ kind: 'previous_team' });
      // Only the current team's actor is looked up; the previous owner and
      // the moderator who ran the transfer never reach the profile read.
      expect(profiles.find).toHaveBeenCalledTimes(1);
      const [profileQuery] = profiles.find.mock.calls[0] as [
        { where: { userId: { value: string[] } } },
      ];
      expect(profileQuery.where.userId.value).toEqual(['owner-2']);
    });

    it('reads a pre-transfer row as the previous team on a page that does not hold the transfer', async () => {
      listings.findOne.mockResolvedValue(baseListing({ ownerId: 'owner-2' }));
      const olderOwnerEdit = {
        ...ownerEditedEvent,
        id: 'event-old-owner-edit',
        actorId: 'owner-1',
        createdAt: new Date('2025-12-31T00:00:00.000Z'),
      };
      moderationEvents.findAndCount.mockResolvedValue([[olderOwnerEdit], 21]);
      moderationEvents.findOne.mockResolvedValue({
        createdAt: transferEvent.createdAt,
      });

      const history = await service.getOwnerListingHistory(
        'QPL-2026-0001',
        'owner-2',
        2,
      );

      expect(history.events[0]?.actor).toEqual({ kind: 'previous_team' });
      expect(history.events[0]?.reason).toBeNull();
      expect(profiles.find).not.toHaveBeenCalled();
    });

    it('keeps an admin who revoked a seat unnamed and names a current co-manager', async () => {
      listings.findOne.mockResolvedValue(baseListing({ ownerId: 'owner-1' }));
      coManagerSeats.find.mockResolvedValue([
        { userId: 'co-manager-1', endedAt: null },
      ]);
      const adminRevokeEvent = {
        id: 'event-admin-revoke',
        listingId: 'listing-1',
        actorId: 'admin-1',
        action: ListingModerationAction.CoManagerRemoved,
        fromStatus: null,
        toStatus: null,
        reason: 'Rui Alves was removed as a co-manager of this listing.',
        createdAt: new Date('2026-01-04T00:00:00.000Z'),
      };
      const coManagerEdit = {
        ...ownerEditedEvent,
        id: 'event-co-manager-edit',
        actorId: 'co-manager-1',
      };
      moderationEvents.findAndCount.mockResolvedValue([
        [adminRevokeEvent, coManagerEdit],
        2,
      ]);
      profiles.find.mockResolvedValue([
        {
          userId: 'co-manager-1',
          slug: 'bea-costa',
          firstName: 'Bea',
          lastName: 'Costa',
          pronouns: null,
          avatarUrl: null,
          photoVisible: true,
        },
      ]);

      const history = await service.getOwnerListingHistory(
        'QPL-2026-0001',
        'owner-1',
      );

      expect(history.events[0]?.actor).toEqual({ kind: 'moderation' });
      expect(history.events[1]?.actor).toEqual({
        kind: 'team',
        member: {
          slug: 'bea-costa',
          firstName: 'Bea',
          lastName: 'Costa',
          pronouns: null,
          avatarUrl: null,
        },
      });
      // The admin's id never reaches the profile read.
      expect(profiles.find).toHaveBeenCalledTimes(1);
      const [profileQuery] = profiles.find.mock.calls[0] as [
        { where: { userId: { value: string[] } } },
      ];
      expect(profileQuery.where.userId.value).toEqual(['co-manager-1']);
    });

    it('reads a member whose seat ended at the transfer as moderation on a later team action', async () => {
      listings.findOne.mockResolvedValue(baseListing({ ownerId: 'owner-2' }));
      moderationEvents.findOne.mockResolvedValue({
        createdAt: transferEvent.createdAt,
      });
      // Revoked by the transfer itself, so the seat ended at its instant.
      coManagerSeats.find.mockResolvedValue([
        { userId: 'former-co-manager', endedAt: transferEvent.createdAt },
      ]);
      const laterSeatEvent = {
        id: 'event-later-seat-change',
        listingId: 'listing-1',
        actorId: 'former-co-manager',
        action: ListingModerationAction.CoManagerRemoved,
        fromStatus: null,
        toStatus: null,
        reason: 'Rui Alves was removed as a co-manager of this listing.',
        createdAt: new Date('2026-01-05T00:00:00.000Z'),
      };
      moderationEvents.findAndCount.mockResolvedValue([[laterSeatEvent], 1]);

      const history = await service.getOwnerListingHistory(
        'QPL-2026-0001',
        'owner-2',
      );

      expect(history.events[0]?.actor).toEqual({ kind: 'moderation' });
      expect(profiles.find).not.toHaveBeenCalled();
    });

    it('returns only the questions asked after the latest transfer', async () => {
      listings.findOne.mockResolvedValue(baseListing({ ownerId: 'owner-2' }));
      moderationEvents.findOne.mockResolvedValue({
        createdAt: transferEvent.createdAt,
      });
      questions.find.mockResolvedValue([
        {
          id: 'question-after-transfer',
          listingId: 'listing-1',
          askedBy: 'mod-1',
          body: 'Are the new opening hours final?',
          answer: null,
          answeredAt: null,
          createdAt: new Date('2026-01-06T00:00:00.000Z'),
        },
      ]);

      const history = await service.getOwnerListingHistory(
        'QPL-2026-0001',
        'owner-2',
      );

      // The boundary is in the query, so the previous owner's answers never
      // leave the database.
      expect(questions.find).toHaveBeenCalledWith({
        where: {
          listingId: 'listing-1',
          createdAt: MoreThan(transferEvent.createdAt),
        },
        order: { createdAt: 'DESC' },
        take: DEFAULT_LIST_LIMIT,
      });
      expect(history.questions).toHaveLength(1);
      expect(history.questions[0]?.id).toBe('question-after-transfer');
    });
  });

  describe('answerQuestion', () => {
    it('404s a non-owner', async () => {
      scopeFindOneToOwner(
        listings.findOne,
        'owner-1',
        baseListing({ ownerId: 'owner-1' }),
      );
      await expect(
        service.answerQuestion(
          'QPL-2026-0001',
          'question-1',
          'someone-else',
          'Sure, opens at 9am.',
        ),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('404s a question that does not belong to this listing', async () => {
      listings.findOne.mockResolvedValue(baseListing({ ownerId: 'owner-1' }));
      questions.findOne.mockResolvedValue(null);

      await expect(
        service.answerQuestion(
          'QPL-2026-0001',
          'question-1',
          'owner-1',
          'Sure, opens at 9am.',
        ),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('sets the answer + timestamp and records an answered event', async () => {
      listings.findOne.mockResolvedValue(baseListing({ ownerId: 'owner-1' }));
      questions.findOne.mockResolvedValue({
        id: 'question-1',
        listingId: 'listing-1',
        askedBy: 'mod-1',
        body: 'What are your hours?',
        answer: null,
        answeredAt: null,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      });

      const dto = await service.answerQuestion(
        'QPL-2026-0001',
        'question-1',
        'owner-1',
        'We open at 9am.',
      );

      expect(dto.answer).toBe('We open at 9am.');
      expect(dto.answeredAt).toEqual(expect.any(String) as unknown);
      expect(moderationEvents.save).toHaveBeenCalledWith(
        expect.objectContaining({ action: ListingModerationAction.Answered }),
      );
    });
  });

  // The owner's cover is one optional photo kept apart from the ordered
  // gallery. Cards show it, falling back to the first gallery photo.
  describe('cover photo', () => {
    // Real user ids, so the cover keys below parse as storage keys and the
    // foreign-upload rule reads their uploader segment.
    const OWNER_ID = '11111111-1111-4111-8111-111111111111';
    const CO_MANAGER_ID = '44444444-4444-4444-8444-444444444444';
    const OTHER_USER_ID = '22222222-2222-4222-8222-222222222222';
    const coverKeyOf = (userId: string) =>
      `listing-covers/${userId}/33333333-3333-4333-8333-333333333333.webp`;
    const replacementCoverKeyOf = (userId: string) =>
      `listing-covers/${userId}/55555555-5555-4555-8555-555555555555.webp`;

    /** The minimum a claim-path create needs to pass the claim gate. */
    const claimBody = (overrides: Partial<CreateListingDto> = {}) =>
      ({
        name: 'Lux Café',
        path: 'claim',
        hours: {
          Mon: { open: true, intervals: [{ from: '09:00', to: '17:00' }] },
        },
        photoGallery: [
          { image: 'https://example.com/front.jpg', alt: 'The front door' },
        ],
        ...overrides,
      }) as CreateListingDto;

    /** What `listings.save` was last handed, which is the row as written. */
    const lastSavedRow = (): Listing => {
      const saveCalls = listings.save.mock.calls as [Listing][];
      const lastCall = saveCalls[saveCalls.length - 1];
      expect(lastCall).toBeDefined();
      return lastCall![0];
    };

    const storage = () =>
      (
        service as unknown as {
          storage: { deleteObjectByReference: jest.Mock };
        }
      ).storage;

    it('stores the cover on create', async () => {
      await service.create(
        OWNER_ID,
        claimBody({
          coverPhoto: { image: coverKeyOf(OWNER_ID), alt: 'Front door' },
        }),
      );

      expect(lastSavedRow().coverPhoto).toEqual({
        image: coverKeyOf(OWNER_ID),
        alt: 'Front door',
      });
    });

    it('stores no cover on create when the body leaves it out', async () => {
      await service.create(OWNER_ID, claimBody());

      expect(lastSavedRow().coverPhoto).toBeNull();
    });

    it('leaves the cover alone when a PATCH omits it', async () => {
      listings.findOne.mockResolvedValue(
        baseListing({
          ownerId: OWNER_ID,
          coverPhoto: { image: coverKeyOf(OWNER_ID), alt: 'Front door' },
        }),
      );

      await service.update('QPL-2026-0001', OWNER_ID, { name: 'Renamed' });

      expect(lastSavedRow().coverPhoto).toEqual({
        image: coverKeyOf(OWNER_ID),
        alt: 'Front door',
      });
      expect(storage().deleteObjectByReference).not.toHaveBeenCalledWith(
        coverKeyOf(OWNER_ID),
      );
    });

    it('clears the cover on null and deletes the old object', async () => {
      listings.findOne.mockResolvedValue(
        baseListing({
          ownerId: OWNER_ID,
          coverPhoto: { image: coverKeyOf(OWNER_ID), alt: 'Front door' },
        }),
      );

      await service.update('QPL-2026-0001', OWNER_ID, { coverPhoto: null });

      expect(lastSavedRow().coverPhoto).toBeNull();
      expect(storage().deleteObjectByReference).toHaveBeenCalledWith(
        coverKeyOf(OWNER_ID),
      );
    });

    it('clears the cover when the PATCH sends an empty image', async () => {
      listings.findOne.mockResolvedValue(
        baseListing({
          ownerId: OWNER_ID,
          coverPhoto: { image: coverKeyOf(OWNER_ID), alt: 'Front door' },
        }),
      );

      await service.update('QPL-2026-0001', OWNER_ID, {
        coverPhoto: { image: '', alt: 'Front door' },
      });

      expect(lastSavedRow().coverPhoto).toBeNull();
    });

    it('deletes the old object when the cover is replaced', async () => {
      listings.findOne.mockResolvedValue(
        baseListing({
          ownerId: OWNER_ID,
          coverPhoto: { image: coverKeyOf(OWNER_ID), alt: 'Front door' },
        }),
      );

      await service.update('QPL-2026-0001', OWNER_ID, {
        coverPhoto: { image: replacementCoverKeyOf(OWNER_ID), alt: ' Bar ' },
      });

      expect(lastSavedRow().coverPhoto).toEqual({
        image: replacementCoverKeyOf(OWNER_ID),
        alt: 'Bar',
      });
      expect(storage().deleteObjectByReference).toHaveBeenCalledWith(
        coverKeyOf(OWNER_ID),
      );
      expect(storage().deleteObjectByReference).not.toHaveBeenCalledWith(
        replacementCoverKeyOf(OWNER_ID),
      );
    });

    it('keeps a key that moves from the cover into the gallery', async () => {
      listings.findOne.mockResolvedValue(
        baseListing({
          ownerId: OWNER_ID,
          coverPhoto: { image: coverKeyOf(OWNER_ID), alt: 'Front door' },
        }),
      );

      await service.update('QPL-2026-0001', OWNER_ID, {
        coverPhoto: null,
        photoGallery: [{ image: coverKeyOf(OWNER_ID), alt: 'Front door' }],
      });

      const savedRow = lastSavedRow();
      expect(savedRow.coverPhoto).toBeNull();
      expect(savedRow.photoGallery).toEqual([
        { image: coverKeyOf(OWNER_ID), alt: 'Front door', caption: '' },
      ]);
      expect(storage().deleteObjectByReference).not.toHaveBeenCalledWith(
        coverKeyOf(OWNER_ID),
      );
    });

    it('keeps a key that moves from the gallery into the cover', async () => {
      listings.findOne.mockResolvedValue(
        baseListing({
          ownerId: OWNER_ID,
          photoGallery: [
            { image: coverKeyOf(OWNER_ID), alt: 'Front door', caption: '' },
          ],
        }),
      );

      await service.update('QPL-2026-0001', OWNER_ID, {
        photoGallery: [],
        coverPhoto: { image: coverKeyOf(OWNER_ID), alt: 'Front door' },
      });

      const savedRow = lastSavedRow();
      expect(savedRow.photoGallery).toEqual([]);
      expect(savedRow.coverPhoto).toEqual({
        image: coverKeyOf(OWNER_ID),
        alt: 'Front door',
      });
      expect(storage().deleteObjectByReference).not.toHaveBeenCalledWith(
        coverKeyOf(OWNER_ID),
      );
    });

    describe('co-editors', () => {
      beforeEach(() => {
        coManagers.isActiveCoManager.mockResolvedValue(true);
      });

      it('refuses a co-editor pointing the cover at a new upload of someone else', async () => {
        listings.findOne.mockResolvedValue(
          baseListing({ ownerId: OWNER_ID, coverPhoto: null }),
        );

        await expect(
          service.update('QPL-2026-0001', CO_MANAGER_ID, {
            coverPhoto: { image: coverKeyOf(OTHER_USER_ID), alt: 'Front door' },
          }),
        ).rejects.toBeInstanceOf(ForbiddenException);
        expect(listings.save).not.toHaveBeenCalled();
      });

      it('lets a co-editor re-send the stored cover', async () => {
        listings.findOne.mockResolvedValue(
          baseListing({
            ownerId: OWNER_ID,
            coverPhoto: {
              image: coverKeyOf(OTHER_USER_ID),
              alt: 'Front door',
            },
          }),
        );

        await expect(
          service.update('QPL-2026-0001', CO_MANAGER_ID, {
            coverPhoto: { image: coverKeyOf(OTHER_USER_ID), alt: 'Front door' },
          }),
        ).resolves.toBeDefined();
      });

      it('lets a co-editor move a stored gallery photo into the cover', async () => {
        listings.findOne.mockResolvedValue(
          baseListing({
            ownerId: OWNER_ID,
            photoGallery: [
              {
                image: coverKeyOf(OTHER_USER_ID),
                alt: 'Front door',
                caption: '',
              },
            ],
          }),
        );

        await expect(
          service.update('QPL-2026-0001', CO_MANAGER_ID, {
            coverPhoto: { image: coverKeyOf(OTHER_USER_ID), alt: 'Front door' },
          }),
        ).resolves.toBeDefined();
      });
    });

    describe('claim gate', () => {
      it('passes with a cover and no gallery', async () => {
        await expect(
          service.create(
            OWNER_ID,
            claimBody({
              photoGallery: [],
              photos: undefined,
              coverPhoto: { image: coverKeyOf(OWNER_ID), alt: 'Front door' },
            }),
          ),
        ).resolves.toBeDefined();
      });

      it('fails on a cover with blank alt even when the gallery photo has alt', async () => {
        await expect(
          service.create(
            OWNER_ID,
            claimBody({
              photoGallery: [{ image: coverKeyOf(OWNER_ID), alt: 'Bar' }],
              coverPhoto: { image: coverKeyOf(OWNER_ID), alt: '   ' },
            }),
          ),
        ).rejects.toThrow('alt text for the cover photo');
        expect(listings.save).not.toHaveBeenCalled();
      });

      it('fails with neither a cover nor a gallery photo', async () => {
        await expect(
          service.create(
            OWNER_ID,
            claimBody({
              photoGallery: [],
              photos: undefined,
              coverPhoto: null,
            }),
          ),
        ).rejects.toThrow('a main photo');
      });

      it('still asks for alt text on the first gallery photo when there is no cover', async () => {
        await expect(
          service.create(
            OWNER_ID,
            claimBody({
              photoGallery: [{ image: coverKeyOf(OWNER_ID), alt: '  ' }],
              coverPhoto: null,
            }),
          ),
        ).rejects.toThrow('alt text for the main photo');
      });

      // The detail page leads with the first gallery photo whatever the cover
      // is, so a described cover leaves that lead photo still needing alt.
      it('asks for alt text on the first gallery photo when the cover has alt', async () => {
        await expect(
          service.create(
            OWNER_ID,
            claimBody({
              photoGallery: [{ image: coverKeyOf(OWNER_ID), alt: '  ' }],
              coverPhoto: { image: coverKeyOf(OWNER_ID), alt: 'Front door' },
            }),
          ),
        ).rejects.toThrow('alt text for the main photo');
        expect(listings.save).not.toHaveBeenCalled();
      });
    });
  });

  describe('library photo copy on write (SEC-160)', () => {
    const OWNER_ID = '11111111-1111-4111-8111-111111111111';
    const AVATAR_KEY = `avatars/${OWNER_ID}/22222222-2222-4222-8222-222222222222.webp`;
    const COPIED_PHOTO_KEY = `listing-photos/${OWNER_ID}/33333333-3333-4333-8333-333333333333.webp`;
    const OLD_PHOTO_KEY = `listing-photos/${OWNER_ID}/55555555-5555-4555-8555-555555555555.webp`;
    const UUID_PATTERN =
      '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
    const COPIED_PHOTO = new RegExp(
      `^listing-photos/${OWNER_ID}/${UUID_PATTERN}\\.webp$`,
    );
    const COPIED_COVER = new RegExp(
      `^listing-covers/${OWNER_ID}/${UUID_PATTERN}\\.webp$`,
    );

    const lastSavedRow = (): Listing => {
      const saveCalls = listings.save.mock.calls as [Listing][];
      const lastCall = saveCalls[saveCalls.length - 1];
      expect(lastCall).toBeDefined();
      return lastCall![0];
    };

    const storage = () =>
      (
        service as unknown as {
          storage: { deleteObjectByReference: jest.Mock };
        }
      ).storage;

    it('stores the listing-photo copy of an avatar picked for the gallery', async () => {
      store.seedObject(AVATAR_KEY);
      listings.findOne.mockResolvedValue(baseListing({ ownerId: OWNER_ID }));

      await service.update('QPL-2026-0001', OWNER_ID, {
        photoGallery: [{ image: AVATAR_KEY, alt: 'The bar' }],
      });

      expect(store.copiedKeys).toEqual([expect.stringMatching(COPIED_PHOTO)]);
      expect(lastSavedRow().photoGallery?.[0]?.image).toBe(store.copiedKeys[0]);
      expect(store.hasObject(AVATAR_KEY)).toBe(true);
    });

    it('keeps a listing-kind photo the listing already stores, with no copy', async () => {
      listings.findOne.mockResolvedValue(
        baseListing({
          ownerId: OWNER_ID,
          photoGallery: [
            { image: COPIED_PHOTO_KEY, alt: 'The bar', caption: '' },
          ],
        }),
      );

      await service.update('QPL-2026-0001', OWNER_ID, {
        photoGallery: [{ image: COPIED_PHOTO_KEY, alt: 'The bar' }],
      });

      expect(store.copiedKeys).toEqual([]);
      expect(lastSavedRow().photoGallery?.[0]?.image).toBe(COPIED_PHOTO_KEY);
    });

    it('adopts the cover as a listing-cover on create', async () => {
      store.seedObject(AVATAR_KEY);

      await service.create(OWNER_ID, {
        name: 'Lux Café',
        path: 'claim',
        hours: {
          Mon: { open: true, intervals: [{ from: '09:00', to: '17:00' }] },
        },
        photoGallery: [
          { image: 'https://example.com/front.jpg', alt: 'The front door' },
        ],
        coverPhoto: { image: AVATAR_KEY, alt: 'Front door' },
      } as CreateListingDto);

      expect(store.copiedKeys).toEqual([expect.stringMatching(COPIED_COVER)]);
      expect(lastSavedRow().coverPhoto?.image).toBe(store.copiedKeys[0]);
    });

    it('copies one value sent to two slots once', async () => {
      store.seedObject(AVATAR_KEY);
      listings.findOne.mockResolvedValue(baseListing({ ownerId: OWNER_ID }));

      await service.update('QPL-2026-0001', OWNER_ID, {
        photoGallery: [{ image: AVATAR_KEY, alt: 'The bar' }],
        coverPhoto: { image: AVATAR_KEY, alt: 'The bar' },
      });

      expect(store.copiedKeys).toHaveLength(1);
      expect(lastSavedRow().photoGallery?.[0]?.image).toBe(store.copiedKeys[0]);
      expect(lastSavedRow().coverPhoto?.image).toBe(store.copiedKeys[0]);
    });

    it('never deletes a replaced avatar-kind photo from the member library', async () => {
      listings.findOne.mockResolvedValue(
        baseListing({
          ownerId: OWNER_ID,
          photoGallery: [
            { image: AVATAR_KEY, alt: 'The bar', caption: '' },
            { image: OLD_PHOTO_KEY, alt: 'The door', caption: '' },
          ],
        }),
      );

      await service.update('QPL-2026-0001', OWNER_ID, { photoGallery: [] });

      expect(storage().deleteObjectByReference).not.toHaveBeenCalledWith(
        AVATAR_KEY,
      );
      expect(storage().deleteObjectByReference).toHaveBeenCalledWith(
        OLD_PHOTO_KEY,
      );
    });

    // ENG-743: a listing-kind photo may be a library photo another listing,
    // review or forum post still shows.
    it('keeps a replaced photo the reference check finds elsewhere', async () => {
      listings.findOne.mockResolvedValue(
        baseListing({
          ownerId: OWNER_ID,
          photoGallery: [
            { image: OLD_PHOTO_KEY, alt: 'The door', caption: '' },
          ],
        }),
      );
      slotPhotoKeys.replacedPhotosSafeToDelete.mockResolvedValue([]);

      await service.update('QPL-2026-0001', OWNER_ID, { photoGallery: [] });

      expect(slotPhotoKeys.replacedPhotosSafeToDelete).toHaveBeenCalledWith([
        OLD_PHOTO_KEY,
      ]);
      expect(storage().deleteObjectByReference).not.toHaveBeenCalled();
    });

    it('keeps every replaced photo when the reference check fails', async () => {
      listings.findOne.mockResolvedValue(
        baseListing({
          ownerId: OWNER_ID,
          photoGallery: [
            { image: OLD_PHOTO_KEY, alt: 'The door', caption: '' },
          ],
        }),
      );
      slotPhotoKeys.replacedPhotosSafeToDelete.mockRejectedValue(
        new Error('connection terminated'),
      );

      await expect(
        service.update('QPL-2026-0001', OWNER_ID, { photoGallery: [] }),
      ).resolves.toBeDefined();
      expect(storage().deleteObjectByReference).not.toHaveBeenCalled();
    });

    // ENG-747: copies made for a write that fails are removed, and the
    // write's own error reaches the caller.
    it('removes the copies made before a later slot copy fails', async () => {
      const STORY_COVER_KEY = `story-covers/${OWNER_ID}/66666666-6666-4666-8666-666666666666.webp`;
      const copyFailure = new Error('copy failed');
      store.seedObject(AVATAR_KEY);
      store.seedObject(STORY_COVER_KEY);
      listings.findOne.mockResolvedValue(baseListing({ ownerId: OWNER_ID }));
      const copyToSlotKind = store.copyToSlotKind.bind(store);
      jest
        .spyOn(store, 'copyToSlotKind')
        .mockImplementation((sourceKey, ownerUserId, slotKind) =>
          sourceKey === STORY_COVER_KEY
            ? Promise.reject(copyFailure)
            : copyToSlotKind(sourceKey, ownerUserId, slotKind),
        );

      await expect(
        service.update('QPL-2026-0001', OWNER_ID, {
          photoGallery: [{ image: AVATAR_KEY, alt: 'The bar' }],
          coverPhoto: { image: STORY_COVER_KEY, alt: 'The bar' },
        }),
      ).rejects.toBe(copyFailure);
      expect(store.copiedKeys).toEqual([expect.stringMatching(COPIED_PHOTO)]);
      expect(store.deletedKeys).toEqual(store.copiedKeys);
      expect(listings.save).not.toHaveBeenCalled();
    });

    it('removes the copy when the create insert fails', async () => {
      const insertFailure = new Error('connection terminated');
      store.seedObject(AVATAR_KEY);
      listings.save.mockRejectedValueOnce(insertFailure);

      await expect(
        service.create(OWNER_ID, {
          name: 'Lux Café',
          path: 'claim',
          hours: {
            Mon: { open: true, intervals: [{ from: '09:00', to: '17:00' }] },
          },
          photoGallery: [
            { image: 'https://example.com/front.jpg', alt: 'The front door' },
          ],
          coverPhoto: { image: AVATAR_KEY, alt: 'Front door' },
        } as CreateListingDto),
      ).rejects.toBe(insertFailure);
      expect(store.copiedKeys).toEqual([expect.stringMatching(COPIED_COVER)]);
      expect(store.deletedKeys).toEqual(store.copiedKeys);
      expect(store.hasObject(AVATAR_KEY)).toBe(true);
    });

    it('removes nothing when a failed write made no copy', async () => {
      const insertFailure = new Error('connection terminated');
      listings.save.mockRejectedValueOnce(insertFailure);

      await expect(
        service.create(OWNER_ID, {
          name: 'Lux Café',
          path: 'claim',
          hours: {
            Mon: { open: true, intervals: [{ from: '09:00', to: '17:00' }] },
          },
          photoGallery: [
            { image: 'https://example.com/front.jpg', alt: 'The front door' },
          ],
        } as CreateListingDto),
      ).rejects.toBe(insertFailure);
      expect(store.copiedKeys).toEqual([]);
      expect(store.deletedKeys).toEqual([]);
    });
  });
});
