import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';
import { DEFAULT_LIST_LIMIT } from '../common/pagination';
import {
  resetImageUrlBaseForTesting,
  setImageUrlBase,
} from '../common/image-url';
import { ContentModerationService } from '../content-moderation/content-moderation.service';
import { Event } from '../events/entities/event.entity';
import { MediaCropService } from '../media-crops/media-crops.service';
import { NotificationsService } from '../notifications/notifications.service';
import { SafeSpaceMemberVouch } from '../safe-space-vouches/entities/safe-space-vouch.entity';
import { SavedItem } from '../saved/entities/saved-item.entity';
import {
  foldedHaystack,
  foldedSearchTerm,
  foldedTextExpression,
} from '../search/search-text';
import { Profile } from '../users/entities/profile.entity';
import { SafeSpaceBadgeService } from '../safe-space-nominations/safe-space-badge.service';
import { ImageSlots } from '../storage/image-slot/image-slots.service';
import { InMemoryImageSlotStore } from '../storage/image-slot/in-memory-image-slot-store';
import { DirectoryService } from './directory.service';
import { ListingReviewHelpfulVote } from './entities/listing-review-helpful-vote.entity';
import { ListingReview } from './entities/listing-review.entity';
import {
  Listing,
  ListingOperatingState,
  ListingStatus,
  SafeSpaceStatus,
} from './entities/listing.entity';
import { listingReadSql } from './listing-read-surfaces';

/**
 * Covers the member-facing write paths added to the directory: editing your
 * own review and helpful votes. The read paths
 * this service has always had are exercised through the listings specs and are
 * deliberately not re-covered here. The one read covered below is the privacy
 * filter on `listByMemberSlug`, which decides whose name a profile publishes.
 */
describe('DirectoryService', () => {
  let service: DirectoryService;
  let listings: { findOne: jest.Mock; query: jest.Mock };
  let reviews: {
    findOne: jest.Mock;
    save: jest.Mock;
    find: jest.Mock;
    create: jest.Mock;
  };
  let helpfulVotes: Record<string, jest.Mock>;
  let profiles: { find: jest.Mock; findOne: jest.Mock };
  let contentModeration: { statesFor: jest.Mock; statesForAnyType: jest.Mock };
  let notifications: { create: jest.Mock };
  // The review photo slot runs through the real `ImageSlots` over an
  // in-memory store. SEC-160: copy on write copies a library photo the
  // requester owns that a case seeds. ENG-743: nothing else references a
  // replaced photo unless a case marks it; ENG-747: the store logs the
  // copies a failed write discards.
  let store: InMemoryImageSlotStore;
  let dataSource: { transaction: jest.Mock; getRepository: jest.Mock };
  let coManagerSeats: { exists: jest.Mock };
  let transactionManager: {
    createQueryBuilder: jest.Mock;
    findOne: jest.Mock;
    count: jest.Mock;
    update: jest.Mock;
    delete: jest.Mock;
  };

  const LIVE_LISTING = {
    id: 'listing-1',
    ref: 'QPL-2026-0001',
    slug: 'lux-cafe',
    name: 'Lux Cafe',
    ownerId: 'owner-1',
    status: ListingStatus.Live,
    isHiddenByOwner: false,
  } as unknown as Listing;

  const existingReview = (overrides: Partial<ListingReview> = {}) =>
    ({
      id: 'review-1',
      listingId: 'listing-1',
      reviewerId: 'member-1',
      reviewerName: 'Ana Silva',
      byline: 'she/her',
      stars: 2,
      text: 'The ramp was blocked.',
      photo: '',
      helpful: 0,
      ownerReplyText: null,
      ownerRepliedAt: null,
      editedAt: null,
      createdAt: new Date('2026-03-01T10:00:00.000Z'),
      ...overrides,
    }) as ListingReview;

  // The insert chain `voteHelpful` builds: `.insert().into().values()
  // .orIgnore().execute()`, every link returning the same object.
  const insertChain = () => {
    const chain: Record<string, jest.Mock> = {};
    for (const method of ['insert', 'into', 'values', 'orIgnore']) {
      chain[method] = jest.fn().mockReturnValue(chain);
    }
    chain.execute = jest.fn().mockResolvedValue({});
    return chain;
  };

  beforeEach(async () => {
    listings = {
      findOne: jest.fn().mockResolvedValue(LIVE_LISTING),
      query: jest.fn().mockResolvedValue([]),
    };
    reviews = {
      findOne: jest.fn(),
      // An insert gets `createdAt` from the database, as TypeORM fills the
      // create-date column on save; a loaded row keeps its own.
      save: jest.fn((row: object) =>
        Promise.resolve({
          createdAt: new Date('2026-03-02T10:00:00.000Z'),
          ...row,
        }),
      ),
      find: jest.fn().mockResolvedValue([]),
      create: jest.fn((row: object) => row),
    };
    helpfulVotes = {};
    profiles = {
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue(null),
    };
    contentModeration = {
      statesFor: jest.fn().mockResolvedValue(new Map()),
      statesForAnyType: jest.fn().mockResolvedValue(new Map()),
    };
    notifications = { create: jest.fn() };
    store = new InMemoryImageSlotStore();
    transactionManager = {
      createQueryBuilder: jest.fn(() => insertChain()),
      // Backs `lockReviewRow`'s `SELECT ... FOR UPDATE`.
      findOne: jest.fn().mockResolvedValue({ id: 'review-1' }),
      count: jest.fn().mockResolvedValue(1),
      update: jest.fn().mockResolvedValue({}),
      delete: jest.fn().mockResolvedValue({}),
    };
    coManagerSeats = { exists: jest.fn().mockResolvedValue(false) };
    dataSource = {
      transaction: jest.fn(
        (work: (manager: EntityManager) => Promise<number>) =>
          work(transactionManager as unknown as EntityManager),
      ),
      // `addReview` reads `ListingCoManager` seats through it (SEC-147).
      getRepository: jest.fn(() => coManagerSeats),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DirectoryService,
        { provide: getRepositoryToken(Listing), useValue: listings },
        { provide: getRepositoryToken(ListingReview), useValue: reviews },
        {
          provide: getRepositoryToken(ListingReviewHelpfulVote),
          useValue: helpfulVotes,
        },
        { provide: getRepositoryToken(Profile), useValue: profiles },
        { provide: getRepositoryToken(Event), useValue: { find: jest.fn() } },
        {
          provide: getRepositoryToken(SavedItem),
          useValue: { count: jest.fn() },
        },
        {
          provide: getRepositoryToken(SafeSpaceMemberVouch),
          useValue: { find: jest.fn() },
        },
        { provide: ContentModerationService, useValue: contentModeration },
        { provide: NotificationsService, useValue: notifications },
        {
          provide: MediaCropService,
          useValue: { getMany: jest.fn().mockResolvedValue(new Map()) },
        },
        { provide: ImageSlots, useValue: new ImageSlots(store) },
        { provide: DataSource, useValue: dataSource },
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
    setImageUrlBase('https://api.test');
  });

  afterEach(() => {
    resetImageUrlBaseForTesting();
  });

  describe('addReview', () => {
    it('refuses the listing owner with REVIEW_OWN_LISTING', async () => {
      await expect(
        service.addReview('lux-cafe', 'owner-1', {
          stars: 5,
          text: 'Best place in town.',
        }),
      ).rejects.toMatchObject({
        response: { code: 'REVIEW_OWN_LISTING' },
      });
      expect(reviews.save).not.toHaveBeenCalled();
    });

    it('refuses an active co-manager with the same code (SEC-147)', async () => {
      coManagerSeats.exists.mockResolvedValue(true);

      await expect(
        service.addReview('lux-cafe', 'co-manager-1', {
          stars: 5,
          text: 'Best place in town.',
        }),
      ).rejects.toMatchObject({
        response: { code: 'REVIEW_OWN_LISTING' },
      });
      expect(coManagerSeats.exists).toHaveBeenCalledWith({
        where: {
          listingId: LIVE_LISTING.id,
          userId: 'co-manager-1',
          status: 'active',
        },
      });
      expect(reviews.save).not.toHaveBeenCalled();
    });
  });

  describe('updateReview', () => {
    it('refuses to edit somebody else’s review', async () => {
      reviews.findOne.mockResolvedValue(
        existingReview({ reviewerId: 'someone-else' }),
      );

      await expect(
        service.updateReview('lux-cafe', 'review-1', 'member-1', {
          stars: 5,
          text: 'Actually lovely.',
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(reviews.save).not.toHaveBeenCalled();
    });

    it('refuses to edit a seeded review with no author at all', async () => {
      reviews.findOne.mockResolvedValue(existingReview({ reviewerId: null }));

      await expect(
        service.updateReview('lux-cafe', 'review-1', 'member-1', {
          stars: 5,
          text: 'Actually lovely.',
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('404s a review id that belongs to a different listing', async () => {
      reviews.findOne.mockResolvedValue(null);

      await expect(
        service.updateReview('lux-cafe', 'review-1', 'member-1', {
          stars: 5,
          text: 'Actually lovely.',
        }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('rejects a whitespace-only body post-trim', async () => {
      reviews.findOne.mockResolvedValue(existingReview());

      await expect(
        service.updateReview('lux-cafe', 'review-1', 'member-1', {
          stars: 4,
          text: '   ',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(reviews.save).not.toHaveBeenCalled();
    });

    it('writes the new stars and stamps editedAt', async () => {
      reviews.findOne.mockResolvedValue(existingReview());

      const dto = await service.updateReview(
        'lux-cafe',
        'review-1',
        'member-1',
        { stars: 5, text: '  They fixed the ramp.  ' },
      );

      expect(dto.stars).toBe(5);
      expect(dto.text).toBe('They fixed the ramp.');
      expect(dto.editedAt).toEqual(expect.any(String) as unknown);
    });

    it('KEEPS the owner reply and flags the review as edited after it', async () => {
      reviews.findOne.mockResolvedValue(
        existingReview({
          ownerReplyText: 'Sorry about that, we have moved the crates.',
          ownerRepliedAt: new Date('2026-03-02T10:00:00.000Z'),
        }),
      );

      const dto = await service.updateReview(
        'lux-cafe',
        'review-1',
        'member-1',
        { stars: 1, text: 'Worse than I first said.' },
      );

      // Clearing the reply here would hand the reviewer a delete button for
      // the business's public response.
      expect(dto.ownerReply).not.toBeNull();
      expect(dto.ownerReply?.text).toBe(
        'Sorry about that, we have moved the crates.',
      );
      // And the ordering is now visible instead of silent.
      expect(dto.isEditedAfterOwnerReply).toBe(true);
    });

    it('does not stamp an edit when nothing actually changed', async () => {
      const review = existingReview({
        ownerReplyText: 'Thanks for the note.',
        ownerRepliedAt: new Date('2026-03-02T10:00:00.000Z'),
      });
      reviews.findOne.mockResolvedValue(review);

      const dto = await service.updateReview(
        'lux-cafe',
        'review-1',
        'member-1',
        { stars: 2, text: 'The ramp was blocked.' },
      );

      // A re-save of an identical body must not manufacture an
      // "edited after the reply" flag against the owner.
      expect(dto.editedAt).toBeNull();
      expect(dto.isEditedAfterOwnerReply).toBe(false);
    });

    const OLD_REVIEW_PHOTO =
      'listing-photos/11111111-1111-4111-8111-111111111111/44444444-4444-4444-8444-444444444444.jpg';
    const NEW_REVIEW_PHOTO =
      'listing-photos/11111111-1111-4111-8111-111111111111/55555555-5555-4555-8555-555555555555.jpg';

    it('deletes the superseded photo object when the photo is replaced', async () => {
      store.seedObject(OLD_REVIEW_PHOTO);
      reviews.findOne.mockResolvedValue(
        existingReview({ photo: OLD_REVIEW_PHOTO }),
      );

      await service.updateReview('lux-cafe', 'review-1', 'member-1', {
        stars: 2,
        text: 'The ramp was blocked.',
        photo: NEW_REVIEW_PHOTO,
      });

      expect(store.deletedKeys).toEqual([OLD_REVIEW_PHOTO]);
      expect(store.hasObject(OLD_REVIEW_PHOTO)).toBe(false);
    });

    it('never fails the edit because the storage delete failed', async () => {
      reviews.findOne.mockResolvedValue(
        existingReview({ photo: OLD_REVIEW_PHOTO }),
      );
      const deleteReplaced = jest
        .spyOn(store, 'deleteReplaced')
        .mockRejectedValue(new Error('bucket'));

      await expect(
        service.updateReview('lux-cafe', 'review-1', 'member-1', {
          stars: 2,
          text: 'The ramp was blocked.',
          photo: '',
        }),
      ).resolves.toEqual(expect.objectContaining({ photoUrl: null }));
      expect(deleteReplaced).toHaveBeenCalledWith(OLD_REVIEW_PHOTO);
    });
  });

  // ENG-747: a copy made for a review write that then fails is removed with
  // its crop row; ENG-743: a replaced photo something else shows is kept.
  describe('review photo cleanup (ENG-743, ENG-747)', () => {
    const MEMBER_UUID = '11111111-1111-4111-8111-111111111111';
    const AVATAR_KEY = `avatars/${MEMBER_UUID}/22222222-2222-4222-8222-222222222222.webp`;
    const COPIED_KEY = `listing-photos/${MEMBER_UUID}/33333333-3333-4333-8333-333333333333.webp`;
    const OLD_REVIEW_PHOTO = `listing-photos/${MEMBER_UUID}/44444444-4444-4444-8444-444444444444.jpg`;

    it('discards the copy when a duplicate review answers 409', async () => {
      store.seedObject(AVATAR_KEY);
      reviews.save.mockRejectedValueOnce({
        code: '23505',
        constraint: 'UQ_listing_reviews_reviewer',
      });

      await expect(
        service.addReview('lux-cafe', MEMBER_UUID, {
          stars: 5,
          text: 'Best place in town.',
          photo: AVATAR_KEY,
        }),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(store.copiedKeys).toHaveLength(1);
      expect(store.deletedKeys).toEqual(store.copiedKeys);
      expect(store.hasObject(AVATAR_KEY)).toBe(true);
    });

    it('discards nothing when the failed review stored the photo it was sent', async () => {
      reviews.save.mockRejectedValueOnce({
        code: '23505',
        constraint: 'UQ_listing_reviews_reviewer',
      });

      await expect(
        service.addReview('lux-cafe', MEMBER_UUID, {
          stars: 5,
          text: 'Best place in town.',
          photo: COPIED_KEY,
        }),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(store.copiedKeys).toEqual([]);
      expect(store.deletedKeys).toEqual([]);
    });

    it('discards the copy and rethrows when a review edit fails to save', async () => {
      const saveFailure = new Error('connection terminated');
      store.seedObject(AVATAR_KEY);
      store.seedObject(OLD_REVIEW_PHOTO);
      reviews.findOne.mockResolvedValue(
        existingReview({ reviewerId: MEMBER_UUID, photo: OLD_REVIEW_PHOTO }),
      );
      reviews.save.mockRejectedValueOnce(saveFailure);

      await expect(
        service.updateReview('lux-cafe', 'review-1', MEMBER_UUID, {
          stars: 2,
          text: 'The ramp was blocked.',
          photo: AVATAR_KEY,
        }),
      ).rejects.toBe(saveFailure);
      expect(store.copiedKeys).toHaveLength(1);
      // The copy goes; the photo the review still holds stays.
      expect(store.deletedKeys).toEqual(store.copiedKeys);
      expect(store.hasObject(OLD_REVIEW_PHOTO)).toBe(true);
    });

    it('keeps a replaced review photo the reference check finds elsewhere', async () => {
      store.seedObject(OLD_REVIEW_PHOTO);
      store.markReferenced(OLD_REVIEW_PHOTO);
      const unreferencedValues = jest.spyOn(store, 'unreferencedValues');
      reviews.findOne.mockResolvedValue(
        existingReview({ photo: OLD_REVIEW_PHOTO }),
      );

      await service.updateReview('lux-cafe', 'review-1', 'member-1', {
        stars: 2,
        text: 'The ramp was blocked.',
        photo: '',
      });

      expect(unreferencedValues).toHaveBeenCalledWith([OLD_REVIEW_PHOTO]);
      expect(store.deletedKeys).toEqual([]);
      expect(store.hasObject(OLD_REVIEW_PHOTO)).toBe(true);
    });
  });

  describe('review photo copy on write (SEC-160)', () => {
    const MEMBER_UUID = '11111111-1111-4111-8111-111111111111';
    const AVATAR_KEY = `avatars/${MEMBER_UUID}/22222222-2222-4222-8222-222222222222.webp`;
    const COPIED_KEY = `listing-photos/${MEMBER_UUID}/33333333-3333-4333-8333-333333333333.webp`;
    const OLD_REVIEW_PHOTO = `listing-photos/${MEMBER_UUID}/44444444-4444-4444-8444-444444444444.jpg`;
    const COPIED_LISTING_PHOTO = new RegExp(
      `^listing-photos/${MEMBER_UUID}/[0-9a-f-]{36}\\.webp$`,
    );

    it('stores the listing-photo copy of an avatar picked for a new review', async () => {
      store.seedObject(AVATAR_KEY);

      await service.addReview('lux-cafe', MEMBER_UUID, {
        stars: 5,
        text: 'Best place in town.',
        photo: AVATAR_KEY,
      });

      expect(store.copiedKeys).toEqual([
        expect.stringMatching(COPIED_LISTING_PHOTO),
      ]);
      expect(reviews.save).toHaveBeenCalledWith(
        expect.objectContaining({ photo: store.copiedKeys[0] }),
      );
    });

    it('keeps an empty photo empty on a new review', async () => {
      await service.addReview('lux-cafe', 'member-1', {
        stars: 5,
        text: 'Best place in town.',
      });

      expect(store.copiedKeys).toEqual([]);
      expect(reviews.save).toHaveBeenCalledWith(
        expect.objectContaining({ photo: '' }),
      );
    });

    it('stores the copy on an edit and passes the stored photo as already stored', async () => {
      store.seedObject(AVATAR_KEY);
      store.seedObject(OLD_REVIEW_PHOTO);
      reviews.findOne.mockResolvedValue(
        existingReview({ reviewerId: MEMBER_UUID, photo: OLD_REVIEW_PHOTO }),
      );

      await service.updateReview('lux-cafe', 'review-1', MEMBER_UUID, {
        stars: 2,
        text: 'The ramp was blocked.',
        photo: AVATAR_KEY,
      });

      expect(store.copiedKeys).toEqual([
        expect.stringMatching(COPIED_LISTING_PHOTO),
      ]);
      expect(reviews.save).toHaveBeenCalledWith(
        expect.objectContaining({ photo: store.copiedKeys[0] }),
      );
      expect(store.deletedKeys).toEqual([OLD_REVIEW_PHOTO]);
    });

    it('keeps the stored photo sent back as it is, with no copy', async () => {
      store.seedObject(AVATAR_KEY);
      reviews.findOne.mockResolvedValue(
        existingReview({ reviewerId: MEMBER_UUID, photo: AVATAR_KEY }),
      );

      await service.updateReview('lux-cafe', 'review-1', MEMBER_UUID, {
        stars: 3,
        text: 'The ramp was blocked.',
        photo: AVATAR_KEY,
      });

      expect(store.copiedKeys).toEqual([]);
      expect(reviews.save).toHaveBeenCalledWith(
        expect.objectContaining({ photo: AVATAR_KEY }),
      );
      expect(store.deletedKeys).toEqual([]);
    });

    it('leaves a replaced avatar-kind photo in the member library', async () => {
      store.seedObject(AVATAR_KEY);
      reviews.findOne.mockResolvedValue(existingReview({ photo: AVATAR_KEY }));

      await service.updateReview('lux-cafe', 'review-1', 'member-1', {
        stars: 2,
        text: 'The ramp was blocked.',
        photo: COPIED_KEY,
      });

      expect(reviews.save).toHaveBeenCalledWith(
        expect.objectContaining({ photo: COPIED_KEY }),
      );
      expect(store.deletedKeys).toEqual([]);
      expect(store.hasObject(AVATAR_KEY)).toBe(true);
    });
  });

  describe('voteHelpful', () => {
    it('refuses a vote on your own review', async () => {
      reviews.findOne.mockResolvedValue(
        existingReview({ reviewerId: 'member-1' }),
      );

      await expect(
        service.voteHelpful('lux-cafe', 'review-1', 'member-1'),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('inserts with ON CONFLICT DO NOTHING so a double tap is not an error', async () => {
      reviews.findOne.mockResolvedValue(
        existingReview({ reviewerId: 'author-1' }),
      );
      const chain = insertChain();
      transactionManager.createQueryBuilder.mockReturnValue(chain);

      const first = await service.voteHelpful(
        'lux-cafe',
        'review-1',
        'member-1',
      );
      const second = await service.voteHelpful(
        'lux-cafe',
        'review-1',
        'member-1',
      );

      expect(chain.orIgnore).toHaveBeenCalled();
      // The review row is locked before the insert, so two members voting at
      // once cannot both count 1 and leave the column one short.
      expect(transactionManager.findOne).toHaveBeenCalledWith(
        ListingReview,
        expect.objectContaining({
          lock: { mode: 'pessimistic_write' },
        }),
      );
      expect(first).toEqual({
        reviewId: 'review-1',
        helpful: 1,
        hasVoted: true,
      });
      // Idempotent: the second call answers with the same tally, not a 409.
      expect(second).toEqual(first);
    });

    it('RECOUNTS the denormalized column rather than incrementing it', async () => {
      reviews.findOne.mockResolvedValue(
        existingReview({ reviewerId: 'author-1', helpful: 99 }),
      );
      transactionManager.count.mockResolvedValue(4);

      const result = await service.voteHelpful(
        'lux-cafe',
        'review-1',
        'member-1',
      );

      // The stale 99 on the row is irrelevant: the tally comes from the vote
      // rows, so the column cannot drift away from what it claims to count.
      expect(result.helpful).toBe(4);
      expect(transactionManager.update).toHaveBeenCalledWith(
        ListingReview,
        { id: 'review-1' },
        { helpful: 4 },
      );
    });

    it('404s a review that does not belong to this listing', async () => {
      reviews.findOne.mockResolvedValue(null);

      await expect(
        service.voteHelpful('lux-cafe', 'review-1', 'member-1'),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('withdrawHelpfulVote', () => {
    it('is idempotent when there was no vote to withdraw', async () => {
      reviews.findOne.mockResolvedValue(
        existingReview({ reviewerId: 'author-1' }),
      );
      transactionManager.count.mockResolvedValue(0);

      const result = await service.withdrawHelpfulVote(
        'lux-cafe',
        'review-1',
        'member-1',
      );

      expect(result).toEqual({
        reviewId: 'review-1',
        helpful: 0,
        hasVoted: false,
      });
      expect(transactionManager.delete).toHaveBeenCalledWith(
        ListingReviewHelpfulVote,
        { reviewId: 'review-1', voterId: 'member-1' },
      );
    });
  });

  describe('searchByText (ENG-445)', () => {
    type DirectoryQueryStub = Record<
      | 'where'
      | 'andWhere'
      | 'select'
      | 'orderBy'
      | 'addOrderBy'
      | 'setParameters'
      | 'take'
      | 'getMany',
      jest.Mock
    >;
    let directoryQuery: DirectoryQueryStub;

    beforeEach(() => {
      const chain = (): jest.Mock =>
        jest.fn(() => directoryQuery as unknown as object);
      directoryQuery = {
        where: chain(),
        andWhere: chain(),
        select: chain(),
        orderBy: chain(),
        addOrderBy: chain(),
        setParameters: chain(),
        take: chain(),
        getMany: jest.fn().mockResolvedValue([]),
      };
      Object.assign(listings, {
        createQueryBuilder: jest.fn().mockReturnValue(directoryQuery),
      });
    });

    it('reads only the rows the caller shows, capped at the requested limit', async () => {
      await service.searchByText('lux', 7);

      expect(directoryQuery.take).toHaveBeenCalledTimes(1);
      expect(directoryQuery.take).toHaveBeenCalledWith(7);
    });

    it('orders by name relevance first, then the grid badge and name order', async () => {
      await service.searchByText('  Lux ', 6);

      // The last `orderBy` wins in TypeORM: relevance replaces the grid's
      // leading key, and the grid's badge and name keys follow it.
      const lastOrderBy = directoryQuery.orderBy.mock.calls.at(-1) as [
        string,
        string,
      ];
      // Both sides of every relevance branch are accent-folded the same way.
      expect(lastOrderBy[0]).toContain(
        `${foldedTextExpression('"listing"."name"')} = ${foldedSearchTerm('directoryRankExact')}`,
      );
      expect(lastOrderBy[0]).toContain(
        `LIKE ${foldedSearchTerm('directoryRankPrefix')} ESCAPE`,
      );
      expect(lastOrderBy[1]).toBe('ASC');
      const addOrderByCalls = directoryQuery.addOrderBy.mock.calls.slice(
        -2,
      ) as [string, string][];
      expect(addOrderByCalls[0]![0]).toContain('safeSpaceStatus');
      expect(addOrderByCalls[1]).toEqual(['listing.name', 'ASC']);
      expect(directoryQuery.setParameters).toHaveBeenCalledWith({
        directoryRankExact: 'lux',
        directoryRankPrefix: 'lux%',
        directoryRankContains: '%lux%',
      });
    });

    it('escapes LIKE wildcards in the relevance patterns', async () => {
      await service.searchByText('50%_off', 6);

      expect(directoryQuery.setParameters).toHaveBeenCalledWith({
        directoryRankExact: '50%_off',
        directoryRankPrefix: '50\\%\\_off%',
        directoryRankContains: '%50\\%\\_off%',
      });
    });

    it('keeps every directory visibility filter: live, takedown, closed or paused', async () => {
      await service.searchByText('lux', 6);

      expect(directoryQuery.where).toHaveBeenCalledWith(
        listingReadSql('directoryGrid', 'listing'),
      );
      const [[visibility]] = directoryQuery.where.mock.calls as [[string]];
      expect(visibility).toContain(
        `"listing"."status" = '${ListingStatus.Live}'`,
      );
      expect(visibility).toContain('content_moderation');
      expect(visibility).toContain('"listing"."is_hidden_by_owner" = false');
      const predicates = directoryQuery.andWhere.mock.calls.map(
        (call: unknown[]) => String(call[0]),
      );
      expect(predicates).toContain(
        `${foldedHaystack('listing', ['name', 'blurb', 'hood'])} LIKE ${foldedSearchTerm('term')} ESCAPE '\\'`,
      );
    });
    it('reads only the result columns and runs none of the card lookups', async () => {
      directoryQuery.getMany.mockResolvedValue([
        {
          id: 'listing-1',
          slug: 'lux-cafe',
          name: 'Lux Cafe',
          cats: ['food'],
          hood: 'Anjos',
        },
        {
          id: 'listing-2',
          slug: 'no-cat',
          name: 'No Cat',
          cats: [],
          hood: 'Graça',
        },
      ]);
      const cardLookups = service as unknown as {
        mediaCropService: { getMany: jest.Mock };
        safeSpaceBadges: { openSuspensionsByListing: jest.Mock };
      };

      const rows = await service.searchByText('lux', 6);

      expect(directoryQuery.select).toHaveBeenCalledWith([
        'listing.id',
        'listing.slug',
        'listing.name',
        'listing.cats',
        'listing.hood',
      ]);
      expect(rows).toEqual([
        { slug: 'lux-cafe', name: 'Lux Cafe', cat: 'food', hood: 'Anjos' },
        { slug: 'no-cat', name: 'No Cat', cat: '', hood: 'Graça' },
      ]);
      expect(cardLookups.mediaCropService.getMany).not.toHaveBeenCalled();
      expect(
        cardLookups.safeSpaceBadges.openSuspensionsByListing,
      ).not.toHaveBeenCalled();
      expect(profiles.find).not.toHaveBeenCalled();
    });
  });

  /**
   * `GET /directory/by-member/:slug` backs the "Places <first name> runs"
   * strip on a PUBLIC profile, so every card it returns publishes the tie
   * between that member and the business. Only an owner who is publicly
   * named (`isOwnerPubliclyNamed`: linked AND visibility outside anon/role)
   * may appear there.
   */
  describe('listByMemberSlug owner naming', () => {
    const OWNER_SLUG = 'ana-silva';
    const OWNER_USER_ID = 'owner-1';

    let storedListings: Listing[];

    /** A live listing of the owner, complete enough for `toDirectoryCard`. */
    const ownedListing = (overrides: Partial<Listing>): Listing =>
      ({
        id: 'listing-public',
        slug: 'lux-cafe',
        name: 'Lux Cafe',
        ownerId: OWNER_USER_ID,
        status: ListingStatus.Live,
        operatingState: ListingOperatingState.Open,
        isHiddenByOwner: false,
        cats: ['food'],
        hood: 'Anjos',
        blurb: 'Coffee and zines.',
        tags: [],
        price: '',
        badge: 'owned',
        ownerName: 'Ana Silva',
        ownerRole: 'Founder',
        ownerBio: '',
        visibility: 'public',
        linkToProfile: true,
        photoGallery: [],
        hours: {},
        hoursExceptions: [],
        timezone: 'Europe/Lisbon',
        accessibilityAnswers: null,
        online: false,
        latitude: null,
        longitude: null,
        safeSpaceStatus: SafeSpaceStatus.None,
        safeSpaceTier: null,
        safeSpaceReVerifiedAt: null,
        createdAt: new Date('2026-03-01T10:00:00.000Z'),
        ...overrides,
      }) as unknown as Listing;

    type StripQueryStub = Record<
      'where' | 'andWhere' | 'orderBy' | 'take' | 'getMany',
      jest.Mock
    >;
    let stripQuery: StripQueryStub;

    // Evaluates the strip's query against an in-memory row: the visibility
    // text handed to `where` (the `runByMemberStrip` facts, takedown aside,
    // which the database answers) and each `andWhere` condition the read adds.
    // An `andWhere` text this matcher does not know throws, so the spec
    // asserts which rows the query admits and stays independent of how the
    // builder calls are chained.
    const isAdmittedByStripQuery = (listing: Listing): boolean => {
      const [[visibilityText]] = stripQuery.where.mock.calls as [[string]];
      if (visibilityText !== listingReadSql('runByMemberStrip', 'listing')) {
        throw new Error('Spec matcher lacks the strip visibility text');
      }
      const isVisible =
        listing.status === ListingStatus.Live &&
        !listing.isHiddenByOwner &&
        listing.operatingState !== ListingOperatingState.PermanentlyClosed &&
        !listing.cats.includes('intimacy');
      const conditionCalls = stripQuery.andWhere.mock.calls as [
        string,
        Record<string, unknown>,
      ][];
      return (
        isVisible &&
        conditionCalls.every(([conditionText, parameters]) => {
          if (conditionText === 'listing.ownerId = :ownerUserId') {
            return listing.ownerId === parameters.ownerUserId;
          }
          if (conditionText === 'listing.linkToProfile = :isLinkedToProfile') {
            return listing.linkToProfile === parameters.isLinkedToProfile;
          }
          if (
            conditionText ===
            'listing.visibility NOT IN (:...hiddenOwnerVisibilities)'
          ) {
            return !(parameters.hiddenOwnerVisibilities as string[]).includes(
              listing.visibility,
            );
          }
          throw new Error(`Spec matcher lacks condition "${conditionText}"`);
        })
      );
    };

    beforeEach(() => {
      storedListings = [];
      // `MemberLookup.userIdForSlug` resolves the slug through a query
      // builder joined to active users.
      const slugQuery: Record<string, jest.Mock> = {};
      slugQuery.innerJoin = jest.fn().mockReturnValue(slugQuery);
      slugQuery.where = jest.fn().mockReturnValue(slugQuery);
      slugQuery.getMany = jest
        .fn()
        .mockResolvedValue([{ slug: OWNER_SLUG, userId: OWNER_USER_ID }]);
      Object.assign(profiles, {
        createQueryBuilder: jest.fn().mockReturnValue(slugQuery),
      });
      const chain = (): jest.Mock =>
        jest.fn(() => stripQuery as unknown as object);
      stripQuery = {
        where: chain(),
        andWhere: chain(),
        orderBy: chain(),
        take: chain(),
        getMany: jest.fn(() =>
          Promise.resolve(storedListings.filter(isAdmittedByStripQuery)),
        ),
      };
      Object.assign(listings, {
        createQueryBuilder: jest.fn().mockReturnValue(stripQuery),
      });
    });

    it('carries the takedown in the query and takes a full page of what is left', async () => {
      storedListings = [ownedListing({})];

      await service.listByMemberSlug(OWNER_SLUG);

      const [[visibilityText]] = stripQuery.where.mock.calls as [[string]];
      expect(visibilityText).toBe(
        listingReadSql('runByMemberStrip', 'listing'),
      );
      expect(visibilityText).toContain('content_moderation');
      expect(stripQuery.take).toHaveBeenCalledWith(DEFAULT_LIST_LIMIT);
      // The takedown is the query's, so no row is dropped after `take`.
      expect(contentModeration.statesFor).not.toHaveBeenCalled();
      expect(contentModeration.statesForAnyType).not.toHaveBeenCalled();
    });

    it('lists a live listing whose owner is public and linked to the profile', async () => {
      storedListings = [ownedListing({})];

      const cards = await service.listByMemberSlug(OWNER_SLUG);

      expect(cards.map((card) => card.slug)).toEqual(['lux-cafe']);
    });

    it('leaves out a listing whose owner chose to stay anonymous', async () => {
      storedListings = [ownedListing({ slug: 'anon-bar', visibility: 'anon' })];

      await expect(service.listByMemberSlug(OWNER_SLUG)).resolves.toEqual([]);
    });

    it('leaves out a listing whose owner shows only their role', async () => {
      storedListings = [
        ownedListing({ slug: 'role-studio', visibility: 'role' }),
      ];

      await expect(service.listByMemberSlug(OWNER_SLUG)).resolves.toEqual([]);
    });

    it('leaves out a public listing the owner kept off their profile', async () => {
      storedListings = [
        ownedListing({ slug: 'unlinked-shop', linkToProfile: false }),
      ];

      await expect(service.listByMemberSlug(OWNER_SLUG)).resolves.toEqual([]);
    });

    it('keeps only the publicly named listing out of a mixed set', async () => {
      storedListings = [
        ownedListing({
          id: 'listing-anon',
          slug: 'anon-bar',
          visibility: 'anon',
        }),
        ownedListing({
          id: 'listing-role',
          slug: 'role-studio',
          visibility: 'role',
        }),
        ownedListing({
          id: 'listing-unlinked',
          slug: 'unlinked-shop',
          linkToProfile: false,
        }),
        ownedListing({}),
      ];

      const cards = await service.listByMemberSlug(OWNER_SLUG);

      expect(cards.map((card) => card.slug)).toEqual(['lux-cafe']);
    });

    it('treats an unset legacy visibility as public, like isOwnerPubliclyNamed', async () => {
      storedListings = [ownedListing({ slug: 'legacy-cafe', visibility: '' })];

      const cards = await service.listByMemberSlug(OWNER_SLUG);

      expect(cards.map((card) => card.slug)).toEqual(['legacy-cafe']);
    });

    it('looks up crops for the gallery photos a card shows and leaves shop item photos out', async () => {
      storedListings = [
        ownedListing({
          hasOnlineShop: true,
          photoGallery: [
            { image: 'listing-photos/owner-1/cover.jpg', alt: '', caption: '' },
          ],
          shopItems: [
            {
              id: 'item-1',
              name: 'Zine',
              price: '',
              link: '',
              photo: {
                image: 'listing-photos/owner-1/zine.jpg',
                alt: 'A zine',
                caption: '',
              },
            },
          ],
        }),
      ];
      const cardLookups = service as unknown as {
        mediaCropService: { getMany: jest.Mock };
      };

      await service.listByMemberSlug(OWNER_SLUG);

      expect(cardLookups.mediaCropService.getMany).toHaveBeenCalledWith([
        'listing-photos/owner-1/cover.jpg',
      ]);
    });

    it('leaves an 18+ listing off the strip, whoever is looking', async () => {
      storedListings = [
        ownedListing({}),
        ownedListing({
          id: 'listing-adult',
          slug: 'velvet-box',
          cats: ['intimacy'],
          online: true,
        }),
      ];

      const cards = await service.listByMemberSlug(OWNER_SLUG);

      expect(cards.map((card) => card.slug)).toEqual(['lux-cafe']);
    });
  });

  /**
   * `listPartnerSpaces` and `listSafeSpaces` apply every listing read fact in
   * the query (`partnerSpaces`, `safeSpacesHub`), so a taken-down listing
   * never uses up a slot of `take` and a page cannot come back short.
   */
  describe('partner spaces and safe spaces hub read in one query', () => {
    let hubQuery: Record<
      'where' | 'andWhere' | 'orderBy' | 'take' | 'getMany',
      jest.Mock
    >;

    beforeEach(() => {
      const chain = (): jest.Mock =>
        jest.fn(() => hubQuery as unknown as object);
      hubQuery = {
        where: chain(),
        andWhere: chain(),
        orderBy: chain(),
        take: chain(),
        getMany: jest.fn().mockResolvedValue([]),
      };
      Object.assign(listings, {
        createQueryBuilder: jest.fn().mockReturnValue(hubQuery),
      });
    });

    it('carries the takedown in the partner spaces query and drops nothing after take', async () => {
      await service.listPartnerSpaces();

      expect(hubQuery.where).toHaveBeenCalledWith(
        listingReadSql('partnerSpaces', 'listing'),
      );
      const [[visibilityText]] = hubQuery.where.mock.calls as [[string]];
      expect(visibilityText).toContain('content_moderation');
      expect(hubQuery.andWhere).toHaveBeenCalledWith(
        'listing.isPartneredWithQueerpulse = :isPartnered',
        { isPartnered: true },
      );
      expect(hubQuery.orderBy).toHaveBeenCalledWith('listing.name', 'ASC');
      expect(hubQuery.take).toHaveBeenCalledWith(DEFAULT_LIST_LIMIT);
      expect(contentModeration.statesFor).not.toHaveBeenCalled();
      expect(contentModeration.statesForAnyType).not.toHaveBeenCalled();
    });

    it('carries the takedown in the safe spaces hub query and drops nothing after take', async () => {
      await service.listSafeSpaces();

      expect(hubQuery.where).toHaveBeenCalledWith(
        listingReadSql('safeSpacesHub', 'listing'),
      );
      const [[visibilityText]] = hubQuery.where.mock.calls as [[string]];
      expect(visibilityText).toContain('content_moderation');
      expect(hubQuery.andWhere).toHaveBeenCalledWith(
        'listing.safeSpaceStatus <> :noSafeSpaceStatus',
        { noSafeSpaceStatus: SafeSpaceStatus.None },
      );
      expect(hubQuery.orderBy).toHaveBeenCalledWith('listing.name', 'ASC');
      expect(hubQuery.take).toHaveBeenCalledWith(DEFAULT_LIST_LIMIT);
      expect(contentModeration.statesFor).not.toHaveBeenCalled();
      expect(contentModeration.statesForAnyType).not.toHaveBeenCalled();
    });
  });

  // C6 (2026-12-03): pins the review author's avatar as the directory served
  // it before the photo gate moved into `common/member-ref.ts`. The editing
  // member is the review's subject, so every case is also the owner case.
  describe('review author avatar gate (C6 pin)', () => {
    const AUTHOR_AVATAR_KEY =
      'avatars/11111111-1111-1111-1111-111111111111/22222222-2222-2222-2222-222222222222.jpg';

    const editOwnReview = () =>
      service.updateReview('lux-cafe', 'review-1', 'member-1', {
        stars: 4,
        text: 'Better now.',
      });

    beforeEach(() => {
      reviews.findOne.mockResolvedValue(existingReview());
    });

    it('serves the resolved avatar URL while the photo is visible', async () => {
      profiles.findOne.mockResolvedValue({
        slug: 'ana-silva',
        avatarUrl: AUTHOR_AVATAR_KEY,
        photoVisible: true,
      });

      const dto = await editOwnReview();

      expect(dto.avatarUrl).toBe(`https://api.test/files/${AUTHOR_AVATAR_KEY}`);
      expect(dto.authorSlug).toBe('ana-silva');
    });

    it('serves no avatar while the photo is hidden and keeps the profile link', async () => {
      profiles.findOne.mockResolvedValue({
        slug: 'ana-silva',
        avatarUrl: AUTHOR_AVATAR_KEY,
        photoVisible: false,
      });

      const dto = await editOwnReview();

      expect(dto.avatarUrl).toBeNull();
      expect(dto.authorSlug).toBe('ana-silva');
    });

    it('gives the author no owner exception: their own hidden photo stays hidden', async () => {
      profiles.findOne.mockResolvedValue({
        slug: 'ana-silva',
        avatarUrl: AUTHOR_AVATAR_KEY,
        photoVisible: false,
      });

      const dto = await editOwnReview();

      expect(profiles.findOne).toHaveBeenCalledWith({
        where: { userId: 'member-1' },
        select: { slug: true, avatarUrl: true, photoVisible: true },
      });
      expect(dto.avatarUrl).toBeNull();
    });

    it('serves neither avatar nor link when no profile is linked to the review', async () => {
      profiles.findOne.mockResolvedValue(null);

      const dto = await editOwnReview();

      expect(dto.avatarUrl).toBeNull();
      expect(dto.authorSlug).toBeNull();
    });
  });
});
