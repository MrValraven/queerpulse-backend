import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, FindOperator } from 'typeorm';
import { ContentModerationService } from '../content-moderation/content-moderation.service';
import { Event } from '../events/entities/event.entity';
import { MediaCropService } from '../media-crops/media-crops.service';
import { NotificationsService } from '../notifications/notifications.service';
import { SafeSpaceBadgeService } from '../safe-space-nominations/safe-space-badge.service';
import { SafeSpaceMemberVouch } from '../safe-space-vouches/entities/safe-space-vouch.entity';
import { SavedItem } from '../saved/entities/saved-item.entity';
import { SlotPhotoKeysService } from '../storage/slot-photo-keys.service';
import { StorageService } from '../storage/storage.service';
import { Profile } from '../users/entities/profile.entity';
import { DirectoryService } from './directory.service';
import { ListingReviewHelpfulVote } from './entities/listing-review-helpful-vote.entity';
import { ListingReview } from './entities/listing-review.entity';
import { Listing, SafeSpaceStatus } from './entities/listing.entity';
import {
  ListingAccessibilityAnswer,
  ListingAccessibilityAnswerMap,
} from './listing-accessibility';

/**
 * `hasVoted` on the directory review reads (`listReviews` and the reviews
 * embedded in `getDirectoryBySlug`): true only for a review the READING member
 * marked helpful, read in one batched vote lookup per read.
 */

const ALL_UNKNOWN: ListingAccessibilityAnswerMap = {
  'step-free-entrance': ListingAccessibilityAnswer.Unknown,
  'wheelchair-accessible-interior': ListingAccessibilityAnswer.Unknown,
  'accessible-toilet': ListingAccessibilityAnswer.Unknown,
  'gender-neutral-toilet': ListingAccessibilityAnswer.Unknown,
  'quiet-hours': ListingAccessibilityAnswer.Unknown,
  'assistance-animals-welcome': ListingAccessibilityAnswer.Unknown,
};

/** A listing complete enough for every response builder to read. */
function makeListing(): Listing {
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
    hours: {},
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
  } as unknown as Listing;
}

/** One review row, only the fields `toReviewDTO` reads. */
function makeReview(id: string): ListingReview {
  return {
    id,
    listingId: 'listing-1',
    reviewerId: null,
    reviewerName: 'Ana Silva',
    byline: 'she/her',
    stars: 4,
    text: 'Warm welcome at the door.',
    photo: '',
    helpful: 1,
    ownerReplyText: null,
    ownerRepliedAt: null,
    editedAt: null,
    createdAt: new Date('2026-11-01T10:00:00.000Z'),
  } as unknown as ListingReview;
}

const VIEWER_ID = 'viewer-1';
const OTHER_MEMBER_ID = 'member-2';

/** The review the viewer marked helpful. */
const VOTED_BY_VIEWER = 'review-voted-by-viewer';
/** The review nobody marked helpful. */
const VOTED_BY_NOBODY = 'review-voted-by-nobody';
/** The review only another member marked helpful. */
const VOTED_BY_OTHER = 'review-voted-by-other';

/** Every vote row in the fake `listing_review_helpful_votes` table. */
const VOTE_ROWS: Pick<ListingReviewHelpfulVote, 'reviewId' | 'voterId'>[] = [
  { reviewId: VOTED_BY_VIEWER, voterId: VIEWER_ID },
  { reviewId: VOTED_BY_OTHER, voterId: OTHER_MEMBER_ID },
];

describe('DirectoryService review reads hasVoted', () => {
  let service: DirectoryService;
  let reviewRows: ListingReview[];
  let reviewQueryBuilder: Record<string, jest.Mock>;
  let helpfulVotes: { find: jest.Mock };

  /** The chain `listReviews` builds and `paginate` runs. */
  const makeReviewQueryBuilder = () => {
    const chain: Record<string, jest.Mock> = {};
    for (const method of ['where', 'andWhere', 'orderBy', 'skip', 'take']) {
      chain[method] = jest.fn().mockReturnValue(chain);
    }
    chain.getManyAndCount = jest.fn(() =>
      Promise.resolve([reviewRows, reviewRows.length]),
    );
    return chain;
  };

  /** Answers the vote lookup the way Postgres would: rows for this voter
   * whose review id is in the `In(...)` list. */
  const findVotes = (options: {
    where: { voterId: string; reviewId: FindOperator<string[]> };
  }) => {
    const reviewIds = options.where.reviewId.value;
    return Promise.resolve(
      VOTE_ROWS.filter(
        (vote) =>
          vote.voterId === options.where.voterId &&
          reviewIds.includes(vote.reviewId),
      ).map((vote) => ({ reviewId: vote.reviewId })),
    );
  };

  beforeEach(async () => {
    reviewRows = [
      makeReview(VOTED_BY_VIEWER),
      makeReview(VOTED_BY_NOBODY),
      makeReview(VOTED_BY_OTHER),
    ];
    reviewQueryBuilder = makeReviewQueryBuilder();
    helpfulVotes = { find: jest.fn(findVotes) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DirectoryService,
        {
          provide: getRepositoryToken(Listing),
          useValue: {
            findOne: jest.fn().mockResolvedValue(makeListing()),
            query: jest.fn().mockResolvedValue([]),
          },
        },
        {
          provide: getRepositoryToken(ListingReview),
          useValue: {
            find: jest.fn(() => Promise.resolve(reviewRows)),
            createQueryBuilder: jest.fn(() => reviewQueryBuilder),
          },
        },
        {
          provide: getRepositoryToken(ListingReviewHelpfulVote),
          useValue: helpfulVotes,
        },
        {
          provide: getRepositoryToken(Profile),
          useValue: {
            find: jest.fn().mockResolvedValue([]),
            findOne: jest.fn().mockResolvedValue(null),
          },
        },
        {
          provide: getRepositoryToken(Event),
          useValue: { find: jest.fn().mockResolvedValue([]) },
        },
        {
          provide: getRepositoryToken(SavedItem),
          useValue: { count: jest.fn().mockResolvedValue(0) },
        },
        {
          provide: getRepositoryToken(SafeSpaceMemberVouch),
          useValue: { find: jest.fn().mockResolvedValue([]) },
        },
        {
          provide: SlotPhotoKeysService,
          useValue: {
            adoptPhotoKeyForSlot: jest.fn((value: string) =>
              Promise.resolve(value),
            ),
            replacedPhotosSafeToDelete: jest.fn((values: string[]) =>
              Promise.resolve(values),
            ),
            discardSlotPhotoCopies: jest.fn().mockResolvedValue(undefined),
          },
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
        { provide: StorageService, useValue: {} },
        {
          provide: DataSource,
          useValue: {
            transaction: jest.fn(),
            manager: {
              query: jest.fn().mockResolvedValue([]),
              find: jest.fn().mockResolvedValue([]),
            },
          },
        },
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

  /** `hasVoted` keyed by review id, from any list of served reviews. */
  const hasVotedById = (reviews: { id: string; hasVoted: boolean }[]) =>
    Object.fromEntries(reviews.map((review) => [review.id, review.hasVoted]));

  describe('listReviews', () => {
    it('marks a review the viewer voted on as hasVoted true', async () => {
      const page = await service.listReviews('casa-t', VIEWER_ID);

      expect(hasVotedById(page.items)[VOTED_BY_VIEWER]).toBe(true);
    });

    it('marks a review with no votes as hasVoted false', async () => {
      const page = await service.listReviews('casa-t', VIEWER_ID);

      expect(hasVotedById(page.items)[VOTED_BY_NOBODY]).toBe(false);
    });

    it('marks a review only another member voted on as hasVoted false for this viewer', async () => {
      const page = await service.listReviews('casa-t', VIEWER_ID);

      expect(hasVotedById(page.items)[VOTED_BY_OTHER]).toBe(false);
    });

    it('reads the vote state in one batched query for the whole page', async () => {
      await service.listReviews('casa-t', VIEWER_ID);

      expect(helpfulVotes.find).toHaveBeenCalledTimes(1);
      const [options] = helpfulVotes.find.mock.calls[0] as [
        { where: { voterId: string; reviewId: FindOperator<string[]> } },
      ];
      expect(options.where.voterId).toBe(VIEWER_ID);
      expect(options.where.reviewId.value).toEqual([
        VOTED_BY_VIEWER,
        VOTED_BY_NOBODY,
        VOTED_BY_OTHER,
      ]);
    });

    it('skips the vote lookup when the page holds no reviews', async () => {
      reviewRows = [];

      const page = await service.listReviews('casa-t', VIEWER_ID);

      expect(page.items).toEqual([]);
      expect(helpfulVotes.find).not.toHaveBeenCalled();
    });
  });

  describe('getDirectoryBySlug embedded reviews', () => {
    it('gives each embedded review the same hasVoted as listReviews', async () => {
      const detail = await service.getDirectoryBySlug('casa-t', VIEWER_ID);

      expect(hasVotedById(detail.reviews)).toEqual({
        [VOTED_BY_VIEWER]: true,
        [VOTED_BY_NOBODY]: false,
        [VOTED_BY_OTHER]: false,
      });
    });

    it('reads the vote state in one batched query for the detail read', async () => {
      await service.getDirectoryBySlug('casa-t', VIEWER_ID);

      expect(helpfulVotes.find).toHaveBeenCalledTimes(1);
    });
  });
});
