import { mediaReferenceVersion } from '../storage/media-reference-version';
import {
  Listing,
  ListingOperatingState,
  ListingStatus,
  SafeSpaceStatus,
} from './entities/listing.entity';
import { Event, EventVenueConfirmation } from '../events/entities/event.entity';
import { ListingReview } from './entities/listing-review.entity';
import { emptyAccessibilityAnswers } from './listing-accessibility';
import { emptyListingMobileDetails } from './listing-mobile-details';
import { emptyListingOnlineDetails } from './listing-online-details';
import {
  resetImageUrlBaseForTesting,
  setImageUrlBase,
  toImageUrl,
} from '../common/image-url';
import type { CropRect } from '../media-crops/crop-rect';
import {
  listingCardPhotoKeys,
  listingPhotoKeys,
  mapSafeSpaceCategory,
  toCoverPhoto,
  toDirectoryCard,
  toDirectoryDetail,
  toGalleryView,
  toListingDTO,
  toManagedListingItem,
  toRemovedSpaceCard,
  toReviewDTO,
  toSafeSpaceCard,
  toSafeSpaceDetail,
} from './listing-response';

// Real storage keys, so `toImageUrl` resolves them to `/files/<key>` URLs.
// Shared by the cover photo tests below.
const coverKey =
  'listing-covers/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222.webp';
const galleryKey =
  'listing-photos/11111111-1111-4111-8111-111111111111/33333333-3333-4333-8333-333333333333.webp';
// The uploader segment of both keys above, and a listing row id, for the
// opaque reference tests (SEC-04).
const UPLOADER_UUID = '11111111-1111-4111-8111-111111111111';
const LISTING_UUID = '44444444-4444-4444-8444-444444444444';
// A saved photo framing, shared by the framing tests below.
const framing = { focusX: 0.25, focusY: 0.75, zoom: 2 };

function makeListing(): Listing {
  return {
    slug: 'purex',
    name: 'Purex',
    cats: ['food', 'nightlife'],
    hood: 'Intendente',
    blurb: 'A long-running queer bar.',
    // The retired column, still served by the deprecated `tags`/`metaPills`.
    tags: ['Bar', 'Trans-welcoming'],
    attributes: ['solo-friendly', 'alcohol-free-drinks', 'sexual-health-prep'],
    highlights: ['solo-friendly'],
    inclusionPractices: ['chosen-name', 'named-contact'],
    address: 'R. de São Lázaro 11',
    langs: ['PT', 'EN'],
    safeSpaceStatus: SafeSpaceStatus.Verified,
    safeSpaceTier: 1,
    safeSpaceVerifier: 'Mod team · 2 visits',
    safeSpaceReVerifiedAt: '2026-05-02',
    safeSpaceSub: 'A long-running queer bar.',
    safeSpacePromises: [{ title: 'Staff intervene.', desc: 'Always.' }],
    safeSpaceVouches: [
      { name: 'Kai L', byline: 'Member', text: 'Safe.', when: 'Apr 2026' },
    ],
    safeSpaceRemoval: null,
  } as unknown as Listing;
}

// A listing with everything the public directory builders read, plus a
// nameable owner. Override `visibility` per test.
function makeDirectoryListing(overrides: Partial<Listing> = {}): Listing {
  return {
    slug: 'atelier-pulso',
    name: 'Atelier Pulso',
    cats: ['design'],
    hood: 'Marvila',
    blurb: 'A shared ceramics studio.',
    tagline: 'Hands in clay.',
    tags: ['Studio'],
    price: '€€',
    photoGallery: [],
    // LEGACY derived mirror of the first four `photoGallery` entries.
    alt: { wide: '', d1: '', d2: '', vibe: '' },
    photos: { wide: '', d1: '', d2: '', vibe: '' },
    hours: {},
    langs: [],
    whatItIs: [],
    goodFor: [],
    hoursNote: '',
    social: {},
    address: 'R. do Açúcar 10',
    ownerName: 'Inês Marques',
    ownerRole: 'Ceramicist',
    ownerBio: 'Runs the studio since 2019.',
    visibility: 'public',
    linkToProfile: true,
    // A plain (non-safe-space) directory listing: the detail builder reads
    // these safe-space columns (and spreads `safeSpaceVouches`), so they must
    // be present and iterable even though this listing carries no badge.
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

describe('directory owner visibility', () => {
  it('exposes the full owner identity when visibility is public', () => {
    const detail = toDirectoryDetail(
      makeDirectoryListing(),
      [],
      [],
      0,
      new Set(),
    );
    expect(detail.owner.name).toBe('Inês Marques');
    expect(detail.owner.role).toBe('Ceramicist');
    expect(detail.owner.bio).toBe('Runs the studio since 2019.');
    expect(detail.owner.first).toBe('Inês');
    expect(detail.owner.inQueerPulse).toBe(true);
    expect(detail.memberFirst).toBe('Inês');
  });

  it('withholds the real name and profile link for role-only visibility', () => {
    const detail = toDirectoryDetail(
      makeDirectoryListing({ visibility: 'role' }),
      [],
      [],
      0,
      new Set(),
    );
    expect(detail.owner.name).toBe('Ceramicist');
    expect(detail.owner.name).not.toContain('Inês');
    expect(detail.owner.first).toBe('');
    expect(detail.owner.inQueerPulse).toBe(false);
    expect(detail.owner.bio).toBe('Runs the studio since 2019.');
    expect(detail.memberFirst).toBeNull();
  });

  it('reveals nothing identifying for an anonymous owner', () => {
    const detail = toDirectoryDetail(
      makeDirectoryListing({ visibility: 'anon' }),
      [],
      [],
      0,
      new Set(),
    );
    expect(detail.owner.name).toBe('');
    expect(detail.owner.initials).toBe('');
    expect(detail.owner.role).toBe('');
    expect(detail.owner.bio).toBe('');
    expect(detail.owner.first).toBe('');
    expect(detail.owner.inQueerPulse).toBe(false);
    expect(detail.memberFirst).toBeNull();
  });

  it('drops the grid "run by <first>" line for anon/role listings', () => {
    expect(toDirectoryCard(makeDirectoryListing()).memberFirst).toBe('Inês');
    expect(
      toDirectoryCard(makeDirectoryListing({ visibility: 'anon' })).memberFirst,
    ).toBeNull();
    expect(
      toDirectoryCard(makeDirectoryListing({ visibility: 'role' })).memberFirst,
    ).toBeNull();
  });

  it('redacts the owner photo exactly as it redacts the first name', () => {
    const photo = 'https://cdn.example/ines.jpg';
    expect(
      toDirectoryCard(makeDirectoryListing(), new Map(), undefined, photo)
        .memberAvatarUrl,
    ).toBe(photo);
    // A face names its owner as plainly as a first name does, so every case
    // that withholds the name withholds the photo with it.
    expect(
      toDirectoryCard(
        makeDirectoryListing({ visibility: 'anon' }),
        new Map(),
        undefined,
        photo,
      ).memberAvatarUrl,
    ).toBeNull();
    expect(
      toDirectoryCard(
        makeDirectoryListing({ visibility: 'role' }),
        new Map(),
        undefined,
        photo,
      ).memberAvatarUrl,
    ).toBeNull();
    expect(
      toDirectoryCard(
        makeDirectoryListing({ linkToProfile: false }),
        new Map(),
        undefined,
        photo,
      ).memberAvatarUrl,
    ).toBeNull();
  });
});

describe('toDirectoryDetail', () => {
  it('surfaces real photo urls, alt text, hours and langs on the detail DTO', () => {
    const listing = makeDirectoryListing();
    listing.photoGallery = [
      {
        image: 'https://cdn.example.com/wide.jpg',
        alt: 'Main room',
        caption: '',
      },
      { image: 'https://cdn.example.com/d1.jpg', alt: 'The bar', caption: '' },
      { image: 'https://cdn.example.com/vibe.jpg', alt: 'Crowd', caption: '' },
    ];
    listing.hours = {
      Fri: { open: true, intervals: [{ from: '18:00', to: '02:00' }] },
    };
    listing.langs = ['pt', 'en'];

    const detail = toDirectoryDetail(listing, [], [], 0, new Set());

    // The ordered gallery is the shape the frontend builds against.
    expect(detail.photoGallery.map((photo) => photo.image)).toEqual([
      'https://cdn.example.com/wide.jpg',
      'https://cdn.example.com/d1.jpg',
      'https://cdn.example.com/vibe.jpg',
    ]);
    expect(detail.photoGallery[0]?.alt).toBe('Main room');
    // The LEGACY four-slot fields are derived from the gallery IN ORDER, so a
    // three-photo listing fills wide/d1/d2 and leaves `vibe` empty. They are a
    // compatibility surface, never a second source of truth.
    expect(detail.photos.wide).toBe('https://cdn.example.com/wide.jpg');
    expect(detail.photos.d1).toBe('https://cdn.example.com/d1.jpg');
    expect(detail.photos.d2).toBe('https://cdn.example.com/vibe.jpg');
    expect(detail.photos.vibe).toBeNull(); // no fourth photo → null
    expect(detail.alt.wide).toBe('Main room');
    // Hours pass through in the current interval-based shape (the flat
    // open/from/to model was superseded by the RewriteListingHoursToIntervals
    // migration — see `ListingDayHours`).
    expect(detail.hours.Fri).toEqual({
      open: true,
      intervals: [{ from: '18:00', to: '02:00' }],
    });
    expect(detail.langs).toEqual(['pt', 'en']);
  });

  it('carries framing on the public photoGallery', () => {
    // A real storage key resolves through `toImageUrl`, which needs the base.
    setImageUrlBase('https://api.test');
    try {
      const listing = makeDirectoryListing({
        photoGallery: [{ image: galleryKey, alt: 'Bar', caption: '', framing }],
      });
      expect(
        toDirectoryDetail(listing, [], [], 0, new Set()).photoGallery[0]
          ?.framing,
      ).toEqual(framing);
    } finally {
      resetImageUrlBaseForTesting();
    }
  });

  it('passes the saved-item count straight through as savedCount', () => {
    const withNone = toDirectoryDetail(
      makeDirectoryListing(),
      [],
      [],
      0,
      new Set(),
    );
    expect(withNone.savedCount).toBe(0);

    const withSome = toDirectoryDetail(
      makeDirectoryListing(),
      [],
      [],
      7,
      new Set(),
    );
    expect(withSome.savedCount).toBe(7);
  });

  describe('isUnclaimed', () => {
    it('is true for a listing with no owner', () => {
      const detail = toDirectoryDetail(
        makeDirectoryListing({ ownerId: null }),
        [],
        [],
        0,
        new Set(),
      );
      expect(detail.isUnclaimed).toBe(true);
    });

    it('is false for an owned listing', () => {
      const detail = toDirectoryDetail(
        makeDirectoryListing({ ownerId: 'member-1' }),
        [],
        [],
        0,
        new Set(),
      );
      expect(detail.isUnclaimed).toBe(false);
    });

    // The whole point of this flag: an owner who chose `anon` visibility
    // blanks the same name fields an unowned listing blanks, so a flag
    // derived from those fields could not tell the two apart. Deriving it
    // from `ownerId` keeps them distinguishable. This stays false here even
    // though `owner.name` reads empty, exactly like an unclaimed listing's
    // does. A future edit that reads `isUnclaimed` off the blank name
    // fields would fail this assertion.
    it('stays false for an owned anonymous listing, which still blanks the owner name', () => {
      const detail = toDirectoryDetail(
        makeDirectoryListing({ ownerId: 'member-1', visibility: 'anon' }),
        [],
        [],
        0,
        new Set(),
      );
      expect(detail.isUnclaimed).toBe(false);
      expect(detail.owner.name).toBe('');
      expect(detail.owner.role).toBe('');
      expect(detail.owner.bio).toBe('');
      expect(detail.owner.first).toBe('');
    });
  });
});

describe('safe-space adapters', () => {
  it('maps a nightlife listing with no club attribute to Bar', () => {
    expect(mapSafeSpaceCategory(['nightlife'], ['karaoke'])).toBe('Bar');
  });

  it('maps a nightlife listing with a dancefloor or DJ nights to Club', () => {
    expect(mapSafeSpaceCategory(['nightlife'], ['dancefloor'])).toBe('Club');
    expect(mapSafeSpaceCategory(['food', 'nightlife'], ['dj-nights'])).toBe(
      'Club',
    );
  });

  it('maps a food listing without nightlife to Cafe', () => {
    expect(mapSafeSpaceCategory(['food'], ['dancefloor'])).toBe('Cafe');
  });

  it('lets a culture primary win over nightlife', () => {
    expect(mapSafeSpaceCategory(['culture', 'nightlife'], ['dancefloor'])).toBe(
      'Arts',
    );
  });

  it('keeps the health and grooming primaries', () => {
    expect(mapSafeSpaceCategory(['health', 'nightlife'], [])).toBe('Health');
    expect(mapSafeSpaceCategory(['grooming', 'food'], [])).toBe('Services');
  });

  it('falls back to Services for unmapped categories', () => {
    expect(mapSafeSpaceCategory(['mystery'], [])).toBe('Services');
  });

  it('no longer reads the retired tags for the facet', () => {
    const listing = {
      ...makeListing(),
      cats: ['food'],
      tags: ['Club night', 'Bar'],
      attributes: [],
    } as unknown as Listing;
    expect(toSafeSpaceCard(listing, []).cat).toBe('Cafe');
  });

  it('serves highlights and inclusion practices on the card, with the deprecated tags', () => {
    const card = toSafeSpaceCard(makeListing(), []);
    expect(card.highlights).toEqual(['solo-friendly']);
    expect(card.inclusionPractices).toEqual(['chosen-name', 'named-contact']);
    expect(card.tags).toEqual(['Bar', 'Trans-welcoming']);
  });

  it('serves every attribute on the detail, the sensitive ones included, as the directory detail does', () => {
    const detail = toSafeSpaceDetail(makeListing(), []);
    expect(detail.attributes).toEqual([
      'solo-friendly',
      'alcohol-free-drinks',
      'sexual-health-prep',
    ]);
    expect(detail.metaPills).toEqual([
      { label: 'Bar', accent: false },
      { label: 'Trans-welcoming', accent: true },
    ]);
  });

  it('derives the removed card facet from attributes', () => {
    const listing = {
      ...makeListing(),
      cats: ['nightlife'],
      attributes: ['dancefloor'],
      safeSpaceStatus: SafeSpaceStatus.Removed,
    };
    expect(toRemovedSpaceCard(listing).cat).toBe('Club');
  });

  it('builds a card with derived rating from reviews', () => {
    const reviews = [{ stars: 5 }, { stars: 4 }] as ListingReview[];
    const card = toSafeSpaceCard(makeListing(), reviews);
    expect(card.name).toBe('Purex');
    expect(card.cat).toBe('Bar');
    expect(card.rating).toBe('4.5');
    expect(card.reviews).toBe(2);
    expect(card.tier).toBe(1);
  });

  it('derives vouch initials in the detail payload', () => {
    const detail = toSafeSpaceDetail(makeListing(), []);
    expect(detail.status).toBe('verified');
    expect(detail.vouches[0]!.initials).toBe('KL');
    expect(detail.promises).toHaveLength(1);
  });
});

describe('toReviewDTO', () => {
  const WRITTEN_AT = new Date('2026-03-01T10:00:00.000Z');

  function makeReview(overrides: Partial<ListingReview> = {}): ListingReview {
    return {
      id: 'review-1',
      listingId: 'listing-1',
      reviewerId: 'member-1',
      reviewerName: 'Ana Silva',
      byline: 'she/her',
      stars: 4,
      text: 'Warm staff, easy to get into.',
      photo: '',
      helpful: 0,
      ownerReplyText: null,
      ownerRepliedAt: null,
      editedAt: null,
      createdAt: WRITTEN_AT,
      ...overrides,
    } as ListingReview;
  }

  it('dates the review, which is the whole point of exposing createdAt', () => {
    const dto = toReviewDTO(makeReview());
    expect(dto.createdAt).toBe('2026-03-01T10:00:00.000Z');
    expect(dto.editedAt).toBeNull();
    expect(dto.isEditedAfterOwnerReply).toBe(false);
  });

  it('reports an edit that came after the owner replied', () => {
    const dto = toReviewDTO(
      makeReview({
        ownerReplyText: 'Thanks for coming by.',
        ownerRepliedAt: new Date('2026-03-02T10:00:00.000Z'),
        editedAt: new Date('2026-03-03T10:00:00.000Z'),
      }),
    );

    // The reply is still there. An edit must never be able to delete the
    // business's public response.
    expect(dto.ownerReply).toEqual({
      text: 'Thanks for coming by.',
      at: '2026-03-02T10:00:00.000Z',
    });
    // And the page can say the words changed after that reply was written.
    expect(dto.isEditedAfterOwnerReply).toBe(true);
  });

  it('does not report an edit that came BEFORE the owner replied', () => {
    const dto = toReviewDTO(
      makeReview({
        ownerReplyText: 'Thanks, we have fixed the ramp.',
        ownerRepliedAt: new Date('2026-03-05T10:00:00.000Z'),
        editedAt: new Date('2026-03-03T10:00:00.000Z'),
      }),
    );

    // The owner replied to the review as it now stands, so there is nothing to
    // flag — this is the ordinary case and must not be marked as suspicious.
    expect(dto.editedAt).toBe('2026-03-03T10:00:00.000Z');
    expect(dto.isEditedAfterOwnerReply).toBe(false);
  });

  it('stays false for an edited review nobody replied to', () => {
    const dto = toReviewDTO(
      makeReview({ editedAt: new Date('2026-03-03T10:00:00.000Z') }),
    );
    expect(dto.isEditedAfterOwnerReply).toBe(false);
  });

  it('reads an empty photo slot as no photo', () => {
    expect(toReviewDTO(makeReview()).photoUrl).toBeNull();
  });

  it("addresses a member's review photo by the review's reference (SEC-04)", () => {
    setImageUrlBase('https://api.test');
    try {
      const reviewId = '55555555-5555-4555-8555-555555555555';
      const dto = toReviewDTO(makeReview({ id: reviewId, photo: galleryKey }));
      expect(dto.photoUrl).toBe(
        `https://api.test/files/listing-reviews/${reviewId}/photo?v=${mediaReferenceVersion(galleryKey, `listing-reviews/${reviewId}/photo`)}`,
      );
    } finally {
      resetImageUrlBaseForTesting();
    }
  });
});

describe('listing photo gallery on the response DTOs', () => {
  const galleryListing = () =>
    makeDirectoryListing({
      photoGallery: [
        {
          image: 'listing-photos/u/cover.jpg',
          alt: 'The shopfront',
          caption: 'Since 2019',
        },
        {
          image: 'listing-photos/u/second.jpg',
          alt: 'The wheel room',
          caption: '',
        },
        {
          image: 'listing-photos/u/third.jpg',
          alt: 'Glaze shelf',
          caption: '',
        },
        { image: 'listing-photos/u/fourth.jpg', alt: 'The kiln', caption: '' },
        {
          image: 'listing-photos/u/fifth.jpg',
          alt: 'Open studio night',
          caption: 'Every first Friday',
        },
      ],
    });

  it('keeps alt text and caption as separate per-photo fields', () => {
    const detail = toDirectoryDetail(galleryListing(), [], [], 0, new Set());
    const cover = detail.photoGallery[0];
    expect(cover?.alt).toBe('The shopfront');
    expect(cover?.caption).toBe('Since 2019');
    // A photo with a caption and one without both keep a real alt string.
    expect(detail.photoGallery[1]?.alt).toBe('The wheel room');
    expect(detail.photoGallery[1]?.caption).toBe('');
  });

  it('serves every photo past the fourth, which the old slots could not hold', () => {
    const detail = toDirectoryDetail(galleryListing(), [], [], 0, new Set());
    expect(detail.photoGallery).toHaveLength(5);
    expect(detail.photoGallery[4]?.alt).toBe('Open studio night');
  });

  it('puts the first gallery entry on the card as the cover photo', () => {
    const card = toDirectoryCard(galleryListing());
    expect(card.coverPhoto?.alt).toBe('The shopfront');
    expect(card.coverPhoto?.caption).toBe('Since 2019');
  });

  it('gives a photoless listing a null cover and an empty gallery', () => {
    const card = toDirectoryCard(makeDirectoryListing());
    expect(card.coverPhoto).toBeNull();
    const detail = toDirectoryDetail(
      makeDirectoryListing(),
      [],
      [],
      0,
      new Set(),
    );
    expect(detail.photoGallery).toEqual([]);
  });

  it('falls back to alt text for the legacy caption strip, preferring a real caption', () => {
    const detail = toDirectoryDetail(galleryListing(), [], [], 0, new Set());
    expect(detail.gallery).toEqual([
      'Since 2019',
      'The wheel room',
      'Glaze shelf',
      'The kiln',
      'Every first Friday',
    ]);
  });
});

describe('the menu and pricing mode on the response DTOs', () => {
  const menuListing = (
    sections: NonNullable<Listing['menu']>['sections'] = [
      {
        title: 'Coffee',
        items: [
          {
            name: 'Bica',
            price: '0.90',
            description: '',
            dietary: ['vegan'],
          },
        ],
      },
    ],
  ) =>
    makeDirectoryListing({
      pricingMode: 'menu',
      menu: {
        sections,
        file: null,
        link: '',
        currency: 'GBP',
      },
    });

  it('carries the pricing mode and the menu on the detail response', () => {
    const detail = toDirectoryDetail(menuListing(), [], [], 0, new Set());
    expect(detail.pricingMode).toBe('menu');
    expect(detail.menu.sections[0]?.items[0]?.name).toBe('Bica');
    expect(detail.menu.currency).toBe('GBP');
  });

  it('answers an empty subsections list on a section stored before sub-sections', () => {
    const detail = toDirectoryDetail(menuListing(), [], [], 0, new Set());
    expect(detail.menu.sections[0]?.subsections).toEqual([]);
  });

  it('carries the stored sub-sections with their glass and bottle prices', () => {
    const detail = toDirectoryDetail(
      menuListing([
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
      ]),
      [],
      [],
      0,
      new Set(),
    );
    expect(detail.menu.sections[0]?.subsections).toEqual([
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
    ]);
  });

  it('keeps the menu off the card response', () => {
    const card = toDirectoryCard(menuListing());
    expect(card).not.toHaveProperty('menu');
    expect(card).not.toHaveProperty('pricingMode');
  });
});

describe('ownedBy on the public directory responses', () => {
  it('is on the card and the detail, and the two agree', () => {
    const listing = makeDirectoryListing({ ownedBy: ['women', 'nonbinary'] });
    expect(toDirectoryCard(listing).ownedBy).toEqual(['women', 'nonbinary']);
    expect(toDirectoryDetail(listing, [], [], 0, new Set()).ownedBy).toEqual([
      'women',
      'nonbinary',
    ]);
  });

  it('is a real empty array on a listing that never declared any, not undefined', () => {
    const listing = makeDirectoryListing();
    expect(toDirectoryCard(listing)).toHaveProperty('ownedBy', []);
    expect(toDirectoryDetail(listing, [], [], 0, new Set())).toHaveProperty(
      'ownedBy',
      [],
    );
  });

  it('serves stored values in canonical order and drops anything unknown', () => {
    const card = toDirectoryCard(
      makeDirectoryListing({
        ownedBy: ['nonbinary', 'retired-value', 'women'] as Listing['ownedBy'],
      }),
    );
    expect(card.ownedBy).toEqual(['women', 'nonbinary']);
  });

  it('is independent of the queer-owned claim and its verification', () => {
    const card = toDirectoryCard(
      makeDirectoryListing({ ownedBy: ['trans'], badge: 'friendly' }),
    );
    expect(card.ownedBy).toEqual(['trans']);
    expect(card.owned).toBe(false);
    expect(card.queerOwnedVerified).toBe(false);
  });
});

describe('toListingDTO (the owner/managed response)', () => {
  // Every column `toListingDTO` reads, directly or through one of the
  // sub-mappers it calls (`accessibilityView`, `toGalleryView`,
  // `legacyPhotoSetView`, `queerOwnedVerificationView`,
  // `affirmingBaselineView`, `operatingStateView`, `directoryVisibilityView`).
  function makeManagedListing(overrides: Partial<Listing> = {}): Listing {
    return {
      id: 'listing-1',
      ref: 'QPL-2026-0001',
      slug: 'lux-cafe',
      status: ListingStatus.Live,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      path: 'claim',
      name: 'Lux Café',
      cats: ['food'],
      hood: 'Arroios',
      badge: '',
      evidence: '',
      ownedBy: [],
      price: '',
      blurb: 'A queer café',
      tagline: '',
      whatItIs: [],
      tags: [],
      goodFor: [],
      accessibilityAnswers: emptyAccessibilityAnswers(),
      accessibilityNote: '',
      services: [],
      pricingMode: 'menu',
      menu: {
        sections: [
          {
            title: 'Coffee',
            items: [
              {
                name: 'Bica',
                price: '0.90',
                description: '',
                dietary: ['vegan'],
              },
            ],
          },
        ],
        file: null,
        link: '',
        currency: 'GBP',
      },
      langs: [],
      online: false,
      address: 'Rua X 1',
      geocoded: true,
      latitude: 38.7167,
      longitude: -9.149,
      hours: {},
      hoursNote: '',
      hoursExceptions: [],
      social: { instagram: '', website: '', email: '', phone: '' },
      photoGallery: [],
      photos: { wide: '', d1: '', d2: '', vibe: '' },
      alt: { wide: '', d1: '', d2: '', vibe: '' },
      rel: 'own',
      ownerName: 'Inês',
      ownerRole: 'Founder',
      ownerBio: '',
      visibility: 'public',
      linkToProfile: true,
      consentOuting: true,
      consentGuide: true,
      queerOwnedVerified: false,
      queerOwnedVerifier: '',
      queerOwnedReVerifiedAt: null,
      queerOwnedBasis: '',
      queerOwnedExpiresAt: null,
      affirmingBaselineAcceptedAt: null,
      operatingState: ListingOperatingState.Open,
      operatingStateNote: '',
      operatingStateSetAt: null,
      movedToAddress: '',
      movedToListingId: null,
      detailsConfirmedAt: null,
      isHiddenByOwner: false,
      ownerHiddenAt: null,
      ...overrides,
    } as unknown as Listing;
  }

  it('carries pricingMode and the menu, same as the public detail response', () => {
    const dto = toListingDTO(makeManagedListing(), null);
    expect(dto.pricingMode).toBe('menu');
    expect(dto.menu).toEqual({
      sections: [
        {
          title: 'Coffee',
          items: [
            {
              name: 'Bica',
              price: '0.90',
              description: '',
              dietary: ['vegan'],
            },
          ],
          subsections: [],
        },
      ],
      file: null,
      link: '',
      currency: 'GBP',
    });
  });

  it('carries stored sub-sections on the owner response and heals a legacy section', () => {
    const dto = toListingDTO(
      makeManagedListing({
        menu: {
          sections: [
            {
              title: 'Wines',
              items: [],
              subsections: [
                {
                  title: 'White',
                  items: [
                    {
                      name: 'Alvarinho',
                      price: '',
                      priceBottle: '28.00',
                      description: '',
                      dietary: [],
                    },
                  ],
                },
              ],
            },
            { title: 'Coffee', items: [] },
          ],
          file: null,
          link: '',
          currency: 'GBP',
        },
      }),
      null,
    );
    expect(dto.menu.sections[0]?.subsections[0]?.items[0]?.priceBottle).toBe(
      '28.00',
    );
    expect(dto.menu.sections[1]?.subsections).toEqual([]);
  });

  it('answers EUR for a stored menu saved before currencies', () => {
    const dto = toListingDTO(
      makeManagedListing({ menu: { sections: [], file: null, link: '' } }),
      null,
    );
    expect(dto.menu.currency).toBe('EUR');
  });

  it('carries ownedBy for the owner’s edit wizard, always as an array', () => {
    expect(toListingDTO(makeManagedListing(), null).ownedBy).toEqual([]);
    expect(
      toListingDTO(makeManagedListing({ ownedBy: ['trans'] }), null).ownedBy,
    ).toEqual(['trans']);
  });

  it('never serves the retired contactEmail, even when an old row still holds one', () => {
    const dto = toListingDTO(
      makeManagedListing({
        contactEmail: 'stored-before-retirement@example.com',
      }),
      null,
    );
    expect(dto).not.toHaveProperty('contactEmail');
  });

  it('carries the full online details, the 18+ acceptance stamp included', () => {
    const dto = toListingDTO(
      makeManagedListing({
        online: true,
        city: 'Porto',
        onlineDetails: {
          ...emptyListingOnlineDetails(),
          mainLink: { url: 'https://fiorosa.pt', kind: 'shop' },
          adultTermsAcceptedAt: '2026-10-07T10:00:00.000Z',
        },
      }),
      null,
    );

    expect(dto.onlineDetails.adultTermsAcceptedAt).toBe(
      '2026-10-07T10:00:00.000Z',
    );
    expect(dto.city).toBe('Porto');
    expect(dto.hasOnlineShop).toBe(false);
  });

  it('reads missing online columns as empty values', () => {
    const dto = toListingDTO(makeManagedListing(), null);

    expect(dto.onlineDetails).toEqual(emptyListingOnlineDetails());
    expect(dto.shopItems).toEqual([]);
    expect(dto.hasOnlineShop).toBe(false);
    expect(Object.keys(dto.accessibility.answers)).toHaveLength(10);
  });

  it('carries the mobile flag and the full details of a mobile listing', () => {
    const dto = toListingDTO(
      makeManagedListing({
        mobile: true,
        hood: '',
        address: '',
        mobileDetails: {
          allOfCity: false,
          parishes: ['Estrela', 'Arroios'],
          alsoTravelsTo: [],
          byAppointment: true,
        },
      }),
      null,
    );

    expect(dto.mobile).toBe(true);
    expect(dto.mobileDetails).toEqual({
      allOfCity: false,
      parishes: ['Arroios', 'Estrela'],
      alsoTravelsTo: [],
      byAppointment: true,
    });
  });

  it('reads missing mobile columns as a place with the default details', () => {
    const dto = toListingDTO(makeManagedListing(), null);

    expect(dto.mobile).toBe(false);
    expect(dto.mobileDetails).toEqual(emptyListingMobileDetails());
  });

  describe('coverPhoto', () => {
    beforeAll(() => {
      setImageUrlBase('https://api.test');
    });

    afterAll(() => {
      resetImageUrlBaseForTesting();
    });

    it("emits only the owner's own cover", () => {
      const withCover = toListingDTO(
        makeManagedListing({
          coverPhoto: { image: coverKey, alt: 'Front door' },
        }),
        null,
      );
      expect(withCover.coverPhoto).toEqual({
        image: toImageUrl(coverKey),
        alt: 'Front door',
      });

      const withoutCover = toListingDTO(
        makeManagedListing({
          coverPhoto: null,
          photoGallery: [{ image: galleryKey, alt: 'Bar', caption: '' }],
        }),
        null,
      );
      expect(withoutCover.coverPhoto).toBeNull();
    });

    it('keeps the gallery on the storage key, whose form re-sends it', () => {
      const dto = toListingDTO(
        makeManagedListing({
          photoGallery: [{ image: galleryKey, alt: 'Bar', caption: '' }],
        }),
        null,
      );
      expect(dto.photoGallery[0]?.image).toBe(toImageUrl(galleryKey));
    });

    it('carries the cover crop from the batched map', () => {
      const crop: CropRect = {
        x: 0,
        y: 0.1,
        width: 1,
        height: 0.4,
        aspect: '7:3',
      };
      const dto = toListingDTO(
        makeManagedListing({ coverPhoto: { image: coverKey, alt: '' } }),
        null,
        new Map([[coverKey, crop]]),
      );
      expect(dto.coverPhoto?.crop).toEqual(crop);
    });
  });

  it('carries framing on the owner wire photoGallery', () => {
    // A real storage key resolves through `toImageUrl`, which needs the base.
    setImageUrlBase('https://api.test');
    try {
      const dto = toListingDTO(
        makeManagedListing({
          photoGallery: [
            { image: galleryKey, alt: 'Bar', caption: '', framing },
          ],
        }),
        null,
      );
      expect(dto.photoGallery[0]?.framing).toEqual(framing);
    } finally {
      resetImageUrlBaseForTesting();
    }
  });

  it('carries every attribute field to the owner and serves tags and goodFor empty', () => {
    const dto = toListingDTO(
      makeManagedListing({
        attributes: ['terrace'],
        highlights: ['terrace'],
        entryMode: 'bookingRecommended',
        coverPolicy: null,
        coverFreeBefore: null,
        payments: ['mbway'],
        issuesNifInvoices: false,
        inclusionPractices: ['chosen-name'],
        saferSpacePolicyUrl: null,
        langs: ['pt'],
        langsOther: 'Tetum',
        tags: ['Terrace'],
        goodFor: ['Solo-friendly'],
      }),
      null,
    );

    expect(dto).toMatchObject({
      attributes: ['terrace'],
      highlights: ['terrace'],
      entryMode: 'bookingRecommended',
      coverPolicy: null,
      coverFreeBefore: null,
      payments: ['mbway'],
      issuesNifInvoices: false,
      inclusionPractices: ['chosen-name'],
      saferSpacePolicyUrl: null,
      langs: ['pt'],
      langsOther: 'Tetum',
    });
    // Deprecated by contract amendment 2: empty whatever the old columns hold.
    expect(dto.tags).toEqual([]);
    expect(dto.goodFor).toEqual([]);
  });
});

describe('online listings on the public directory responses', () => {
  const ZINE_PHOTO_URL = 'https://images.unsplash.com/photo-zine.jpg';

  const onlineShop = (overrides: Partial<Listing> = {}) =>
    makeDirectoryListing({
      online: true,
      city: 'Porto',
      hood: '',
      cats: ['handmade'],
      hasOnlineShop: false,
      onlineDetails: {
        ...emptyListingOnlineDetails(),
        mainLink: { url: 'https://fiorosa.pt', kind: 'shop' },
        fulfilment: ['shipsEu', 'digital'],
        shipsFrom: 'outsideEu',
        isVatIncluded: true,
        replyNote: 'Orders packed Tuesdays.',
        adultTermsAcceptedAt: '2026-10-07T10:00:00.000Z',
      },
      shopItems: [
        {
          id: 'item-1',
          name: 'Zine',
          price: '6 EUR',
          link: '',
          photo: {
            image: ZINE_PHOTO_URL,
            alt: 'A risograph zine',
            caption: '',
          },
        },
      ],
      ...overrides,
    });

  it('prints an online listing’s own city, and nothing when it gave none', () => {
    expect(toDirectoryCard(onlineShop()).city).toBe('Porto');
    expect(toDirectoryCard(onlineShop({ city: '' })).city).toBe('');
  });

  it('prints Lisbon for a place whose row holds no city', () => {
    expect(toDirectoryCard(makeDirectoryListing({ city: '' })).city).toBe(
      'Lisbon',
    );
  });

  it('summarises the main link, delivery and sessions on the card', () => {
    expect(toDirectoryCard(onlineShop()).onlineSummary).toEqual({
      mainLink: { url: 'https://fiorosa.pt', kind: 'shop' },
      fulfilment: ['shipsEu', 'digital'],
      sessionFormats: [],
    });
  });

  it('gives a place that does not sell online no summary, no ordering block and no shop', () => {
    const place = makeDirectoryListing();
    expect(toDirectoryCard(place).onlineSummary).toBeNull();
    const detail = toDirectoryDetail(place, [], [], 0, new Set());
    expect(detail.onlineDetails).toBeNull();
    expect(detail.shopItems).toEqual([]);
  });

  it('serves a place that also sells online its pill flag and its ordering block', () => {
    const place = makeDirectoryListing({
      hasOnlineShop: true,
      onlineDetails: {
        ...emptyListingOnlineDetails(),
        mainLink: { url: 'https://casa.example.pt', kind: 'shop' },
      },
    });
    expect(toDirectoryCard(place).hasOnlineShop).toBe(true);
    expect(
      toDirectoryDetail(place, [], [], 0, new Set()).onlineDetails?.mainLink
        ?.url,
    ).toBe('https://casa.example.pt');
  });

  it('never flags an online-only listing as a place with an online shop', () => {
    expect(
      toDirectoryCard(onlineShop({ hasOnlineShop: true })).hasOnlineShop,
    ).toBe(false);
  });

  it('keeps the 18+ acceptance stamp off the public detail', () => {
    const detail = toDirectoryDetail(onlineShop(), [], [], 0, new Set());
    expect(detail.onlineDetails).not.toHaveProperty('adultTermsAcceptedAt');
    expect(JSON.stringify(detail)).not.toContain('2026-10-07T10:00:00.000Z');
  });

  it('marks an 18+ listing on the card', () => {
    expect(
      toDirectoryCard(onlineShop({ cats: ['intimacy'] })).isAdultsOnly,
    ).toBe(true);
    expect(toDirectoryCard(onlineShop()).isAdultsOnly).toBe(false);
  });

  it('reads an old online row with no details as a complete, empty block', () => {
    const detail = toDirectoryDetail(
      onlineShop({
        onlineDetails: undefined as unknown as Listing['onlineDetails'],
        shopItems: undefined as unknown as Listing['shopItems'],
      }),
      [],
      [],
      0,
      new Set(),
    );
    const { adultTermsAcceptedAt: _adultTermsAcceptedAt, ...emptyPublic } =
      emptyListingOnlineDetails();

    expect(detail.onlineDetails).toEqual(emptyPublic);
    expect(detail.shopItems).toEqual([]);
  });

  it('resolves shop item photos like gallery photos, alt text kept', () => {
    expect(
      toDirectoryDetail(onlineShop(), [], [], 0, new Set()).shopItems,
    ).toEqual([
      {
        id: 'item-1',
        name: 'Zine',
        price: '6 EUR',
        link: '',
        photo: { image: ZINE_PHOTO_URL, alt: 'A risograph zine', caption: '' },
      },
    ]);
  });

  it('answers all ten accessibility questions on the card', () => {
    const card = toDirectoryCard(onlineShop());
    expect(Object.keys(card.accessibilityAnswers)).toHaveLength(10);
    expect(card.accessibilityAnswers['image-descriptions']).toBe('unknown');
  });
});

describe('the crop lookup keys', () => {
  const listingWithShopPhoto = makeDirectoryListing({
    hasOnlineShop: true,
    photoGallery: [
      { image: 'listing-photos/u/cover.jpg', alt: '', caption: '' },
    ],
    shopItems: [
      {
        id: 'item-1',
        name: 'Zine',
        price: '',
        link: '',
        photo: { image: 'listing-photos/u/zine.jpg', alt: '', caption: '' },
      },
    ],
  });

  it('gives a card the gallery photos only', () => {
    expect(listingCardPhotoKeys(listingWithShopPhoto)).toEqual([
      'listing-photos/u/cover.jpg',
    ]);
  });

  it('gives the detail page and the owner wire the shop item photos too', () => {
    expect(listingPhotoKeys(listingWithShopPhoto)).toEqual([
      'listing-photos/u/cover.jpg',
      'listing-photos/u/zine.jpg',
    ]);
  });
});

describe('mobile listings on the public directory responses', () => {
  const movingDetails = {
    allOfCity: true,
    parishes: [],
    alsoTravelsTo: ['Almada', 'Oeiras'],
    byAppointment: true,
  };

  it('carries the mobile flag and its details on the card and the detail', () => {
    const listing = makeDirectoryListing({
      online: false,
      mobile: true,
      mobileDetails: movingDetails,
      hood: '',
      address: '',
      latitude: null,
      longitude: null,
    });

    const card = toDirectoryCard(listing);
    expect(card.mobile).toBe(true);
    expect(card.mobileDetails).toEqual(movingDetails);

    const detail = toDirectoryDetail(listing, [], [], 0, new Set());
    expect(detail.mobile).toBe(true);
    expect(detail.mobileDetails).toEqual(movingDetails);
  });

  it('reads a stored "{}" on a mobile row as the full default', () => {
    const card = toDirectoryCard(
      makeDirectoryListing({
        mobile: true,
        mobileDetails: {} as Listing['mobileDetails'],
      }),
    );
    expect(card.mobileDetails).toEqual(emptyListingMobileDetails());
  });

  it('gives a place the default details whatever its column holds', () => {
    const card = toDirectoryCard(
      makeDirectoryListing({ mobile: false, mobileDetails: movingDetails }),
    );
    expect(card.mobile).toBe(false);
    expect(card.mobileDetails).toEqual(emptyListingMobileDetails());
  });

  it('reads a row carrying both flags as online', () => {
    const card = toDirectoryCard(
      makeDirectoryListing({
        online: true,
        mobile: true,
        mobileDetails: movingDetails,
      }),
    );
    expect(card.mobile).toBe(false);
    expect(card.mobileDetails).toEqual(emptyListingMobileDetails());
  });
});

describe('the Upcoming block on a listing detail', () => {
  const LISTING_ID = 'listing-1';

  const upcomingEvent = (overrides: Partial<Event>): Event =>
    ({
      id: 'event-1',
      slug: 'queer-history-walk',
      title: 'Queer history walk',
      startAt: new Date('2026-11-01T10:00:00.000Z'),
      venueConfirmation: EventVenueConfirmation.Confirmed,
      listingId: null,
      runByListingId: null,
      ...overrides,
    }) as unknown as Event;

  const upcomingOf = (events: Event[]) =>
    toDirectoryDetail(
      makeDirectoryListing({ id: LISTING_ID }),
      [],
      events,
      0,
      new Set(),
    ).upcoming;

  it('reads a gathering held at the listing as a venue item', () => {
    expect(
      upcomingOf([upcomingEvent({ listingId: LISTING_ID })])[0],
    ).toMatchObject({ slug: 'queer-history-walk', role: 'venue' });
  });

  it('reads a gathering the listing runs as a run-by item', () => {
    expect(
      upcomingOf([
        upcomingEvent({
          runByListingId: LISTING_ID,
          listingId: 'listing-cafe',
          venueConfirmation: EventVenueConfirmation.Pending,
        }),
      ])[0],
    ).toMatchObject({ role: 'runBy', venueConfirmed: false });
  });

  it('reads a gathering both run by and held at the listing as run by, once', () => {
    const upcoming = upcomingOf([
      upcomingEvent({ listingId: LISTING_ID, runByListingId: LISTING_ID }),
    ]);
    expect(upcoming).toHaveLength(1);
    expect(upcoming[0]?.role).toBe('runBy');
  });
});

describe('toManagedListingItem', () => {
  const managedRow = (overrides: Partial<Listing>): Listing =>
    ({
      id: '6f1c2a54-8d3e-4b7a-9c21-0e5f4d3b2a10',
      ref: 'QPL-2026-0042',
      slug: 'lisboa-a-pe',
      name: 'Lisboa a Pé',
      online: false,
      mobile: true,
      address: ' Praça do Comércio ',
      hood: 'Santa Maria Maior',
      latitude: 38.7075,
      longitude: -9.1364,
      ...overrides,
    }) as unknown as Listing;

  it('hands a mobile listing its meeting point, trimmed', () => {
    expect(toManagedListingItem(managedRow({}))).toEqual({
      id: '6f1c2a54-8d3e-4b7a-9c21-0e5f4d3b2a10',
      ref: 'QPL-2026-0042',
      slug: 'lisboa-a-pe',
      name: 'Lisboa a Pé',
      kind: 'mobile',
      meetingPoint: {
        address: 'Praça do Comércio',
        hood: 'Santa Maria Maior',
        latitude: 38.7075,
        longitude: -9.1364,
      },
    });
  });

  it('gives a mobile listing with no meeting point none', () => {
    expect(
      toManagedListingItem(
        managedRow({ latitude: null, longitude: null, address: '', hood: '' }),
      ).meetingPoint,
    ).toBeNull();
  });

  it('gives a place and an online listing their kind and no meeting point', () => {
    const place = toManagedListingItem(managedRow({ mobile: false }));
    expect(place.kind).toBe('place');
    expect(place.meetingPoint).toBeNull();

    const online = toManagedListingItem(
      managedRow({
        online: true,
        mobile: false,
        latitude: null,
        longitude: null,
      }),
    );
    expect(online.kind).toBe('online');
    expect(online.meetingPoint).toBeNull();
  });
});

describe('toGalleryView framing', () => {
  beforeAll(() => {
    setImageUrlBase('https://api.test');
  });

  afterAll(() => {
    resetImageUrlBaseForTesting();
  });

  it('emits the stored framing beside the crop', () => {
    const crop: CropRect = {
      x: 0,
      y: 0.1,
      width: 1,
      height: 0.4,
      aspect: '7:3',
    };
    const listing = makeDirectoryListing({
      photoGallery: [{ image: galleryKey, alt: 'Bar', caption: '', framing }],
    });
    const view = toGalleryView(
      listing,
      new Map([[galleryKey, crop]]),
      'storage-key',
    );
    expect(view[0]).toEqual({
      image: toImageUrl(galleryKey),
      alt: 'Bar',
      caption: '',
      crop,
      framing,
    });
  });

  it('leaves the framing key off an unframed photo', () => {
    const listing = makeDirectoryListing({
      photoGallery: [{ image: galleryKey, alt: 'Bar', caption: '' }],
    });
    expect(toGalleryView(listing)[0]).not.toHaveProperty('framing');
  });
});

describe('toCoverPhoto', () => {
  beforeAll(() => {
    setImageUrlBase('https://api.test');
  });

  afterAll(() => {
    resetImageUrlBaseForTesting();
  });

  it('leaves framing off the gallery photo it falls back to', () => {
    const listing = makeDirectoryListing({
      coverPhoto: null,
      photoGallery: [{ image: galleryKey, alt: 'Bar', caption: '', framing }],
    });
    expect(toCoverPhoto(listing)).not.toHaveProperty('framing');
    expect(toDirectoryCard(listing).coverPhoto).not.toHaveProperty('framing');
  });

  it('prefers the cover photo over the first gallery photo', () => {
    const listing = makeDirectoryListing({
      coverPhoto: { image: coverKey, alt: 'Front door' },
      photoGallery: [{ image: galleryKey, alt: 'Bar', caption: '' }],
    });
    expect(toCoverPhoto(listing, undefined, 'storage-key')).toEqual({
      image: toImageUrl(coverKey),
      alt: 'Front door',
      caption: '',
    });
  });

  it('keeps the cover alt even when it is empty', () => {
    const listing = makeDirectoryListing({
      id: LISTING_UUID,
      coverPhoto: { image: coverKey, alt: '' },
      photoGallery: [{ image: galleryKey, alt: 'Bar', caption: '' }],
    });
    expect(toCoverPhoto(listing)?.alt).toBe('');
    // The card carries the same cover, with the cover's own (empty) alt,
    // addressed by the listing's opaque reference (SEC-04).
    const card = toDirectoryCard(listing);
    expect(card.coverPhoto?.image).toBe(
      `https://api.test/files/listings/${LISTING_UUID}/cover?v=${mediaReferenceVersion(coverKey, `listings/${LISTING_UUID}/cover`)}`,
    );
    expect(card.coverPhoto?.alt).toBe('');
  });

  it('keeps the uploader id out of every public photo URL (SEC-04)', () => {
    const listing = makeDirectoryListing({
      id: LISTING_UUID,
      visibility: 'anon',
      coverPhoto: null,
      photoGallery: [
        { image: galleryKey, alt: 'Bar', caption: '' },
        { image: 'https://cdn.example.com/seeded.jpg', alt: '', caption: '' },
      ],
    });
    const detail = toDirectoryDetail(listing, [], [], 0, new Set());
    expect(detail.coverPhoto?.image).toBe(
      `https://api.test/files/listings/${LISTING_UUID}/photos/0?v=${mediaReferenceVersion(galleryKey, `listings/${LISTING_UUID}/photos/0`)}`,
    );
    expect(detail.photoGallery.map((photo) => photo.image)).toEqual([
      `https://api.test/files/listings/${LISTING_UUID}/photos/0?v=${mediaReferenceVersion(galleryKey, `listings/${LISTING_UUID}/photos/0`)}`,
      // An external URL names nobody and passes through.
      'https://cdn.example.com/seeded.jpg',
    ]);
    expect(detail.photos.wide).toBe(
      `https://api.test/files/listings/${LISTING_UUID}/photos/0?v=${mediaReferenceVersion(galleryKey, `listings/${LISTING_UUID}/photos/0`)}`,
    );
    expect(JSON.stringify(detail)).not.toContain(UPLOADER_UUID);
  });

  it('keeps the storage key on the owner wire, whose form re-sends it', () => {
    const listing = makeDirectoryListing({
      id: LISTING_UUID,
      photoGallery: [{ image: galleryKey, alt: 'Bar', caption: '' }],
    });
    expect(toGalleryView(listing, undefined, 'storage-key')[0]?.image).toBe(
      toImageUrl(galleryKey),
    );
  });

  it('addresses gallery and cover by reference when no addressing is named', () => {
    // C2: the default fails closed, so a caller that forgets to name the
    // owner wire leaks no uploader id.
    const listing = makeDirectoryListing({
      id: LISTING_UUID,
      coverPhoto: { image: coverKey, alt: 'Front door' },
      photoGallery: [{ image: galleryKey, alt: 'Bar', caption: '' }],
    });
    expect(toGalleryView(listing)[0]?.image).toBe(
      `https://api.test/files/listings/${LISTING_UUID}/photos/0?v=${mediaReferenceVersion(galleryKey, `listings/${LISTING_UUID}/photos/0`)}`,
    );
    expect(toCoverPhoto(listing)?.image).toBe(
      `https://api.test/files/listings/${LISTING_UUID}/cover?v=${mediaReferenceVersion(coverKey, `listings/${LISTING_UUID}/cover`)}`,
    );
    expect(JSON.stringify(toCoverPhoto(listing))).not.toContain(UPLOADER_UUID);
  });

  it('addresses shop item photos and the menu file by reference on the public detail', () => {
    const menuKey = `listing-menus/${UPLOADER_UUID}/77777777-7777-4777-8777-777777777777.pdf`;
    const listing = makeDirectoryListing({
      id: LISTING_UUID,
      shopItems: [
        {
          id: 'item-1',
          name: 'Mug',
          price: '12',
          link: '',
          photo: { image: galleryKey, alt: 'A mug', caption: '' },
        },
      ],
      menu: {
        sections: [],
        file: {
          url: menuKey,
          contentType: 'application/pdf',
          fileName: 'Menu.pdf',
        },
        link: '',
      },
    });
    const detail = toDirectoryDetail(listing, [], [], 0, new Set());
    expect(detail.shopItems[0]?.photo?.image).toBe(
      `https://api.test/files/listings/${LISTING_UUID}/shop-items/0/photo?v=${mediaReferenceVersion(galleryKey, `listings/${LISTING_UUID}/shop-items/0/photo`)}`,
    );
    expect(detail.menu.file?.url).toBe(
      `https://api.test/files/listings/${LISTING_UUID}/menu?v=${mediaReferenceVersion(menuKey, `listings/${LISTING_UUID}/menu`)}`,
    );
    expect(JSON.stringify(detail)).not.toContain(UPLOADER_UUID);
  });

  it('falls back to the first gallery photo', () => {
    const listing = makeDirectoryListing({
      coverPhoto: null,
      photoGallery: [
        { image: galleryKey, alt: 'Bar', caption: 'Opening night' },
      ],
    });
    const cover = toCoverPhoto(listing, undefined, 'storage-key');
    expect(cover?.image).toBe(toImageUrl(galleryKey));
    expect(cover?.alt).toBe('Bar');
    expect(cover?.caption).toBe('Opening night');
  });

  it('is null with neither', () => {
    expect(
      toCoverPhoto(
        makeDirectoryListing({ coverPhoto: null, photoGallery: [] }),
      ),
    ).toBeNull();
  });

  it('carries the cover crop from the batched map', () => {
    const crop: CropRect = {
      x: 0,
      y: 0.1,
      width: 1,
      height: 0.4,
      aspect: '7:3',
    };
    const listing = makeDirectoryListing({
      coverPhoto: { image: coverKey, alt: 'Front door' },
    });
    expect(toCoverPhoto(listing, new Map([[coverKey, crop]]))?.crop).toEqual(
      crop,
    );
  });
});

describe('cover photo keys', () => {
  it('include the cover in both crop batches', () => {
    const listing = makeDirectoryListing({
      coverPhoto: { image: coverKey, alt: '' },
      photoGallery: [{ image: galleryKey, alt: '', caption: '' }],
    });
    expect(listingPhotoKeys(listing)).toEqual([coverKey, galleryKey]);
    expect(listingCardPhotoKeys(listing)).toEqual([coverKey, galleryKey]);
  });

  it('leave the cover out when the owner has not picked one', () => {
    const listing = makeDirectoryListing({
      coverPhoto: null,
      photoGallery: [{ image: galleryKey, alt: '', caption: '' }],
    });
    expect(listingCardPhotoKeys(listing)).toEqual([galleryKey]);
  });
});

describe('listing attributes on the public directory responses', () => {
  const attributeColumns: Partial<Listing> = {
    cats: ['nightlife'],
    attributes: ['live-music', 'sexual-health-prep', 'terrace'],
    highlights: ['live-music', 'terrace'],
    entryMode: 'walkIn',
    coverPolicy: 'freeBefore',
    coverFreeBefore: '23:00',
    payments: ['card', 'cash'],
    issuesNifInvoices: true,
    inclusionPractices: ['chosen-name', 'safer-space-policy'],
    saferSpacePolicyUrl: 'https://atelierpulso.pt/safer-space',
    langs: ['pt', 'en'],
    langsOther: 'Tetum',
  };

  it('carries the price band, and the deprecated pills hold only that band', () => {
    const card = toDirectoryCard(makeDirectoryListing(attributeColumns));

    expect(card.price).toBe('€€');
    expect(card.pills).toEqual(['€€']);
  });

  it.each([[''], [null]])(
    'serves price %j as an empty band with empty pills',
    (storedPrice) => {
      const listing = makeDirectoryListing({
        price: storedPrice as unknown as string,
      });
      const card = toDirectoryCard(listing);
      const detail = toDirectoryDetail(listing, [], [], 0, new Set());

      expect(card.price).toBe('');
      expect(card.pills).toEqual([]);
      expect(detail.price).toBe('');
      expect(detail.pills).toEqual([]);
    },
  );

  it('carries the filterable facts on the card and leaves the sensitive attributes to the detail page', () => {
    const card = toDirectoryCard(makeDirectoryListing(attributeColumns));

    expect(card).toMatchObject({
      attributes: ['live-music', 'terrace'],
      highlights: ['live-music', 'terrace'],
      entryMode: 'walkIn',
      payments: ['card', 'cash'],
      langs: ['pt', 'en'],
      inclusionPractices: ['chosen-name', 'safer-space-policy'],
      hostsGatherings: false,
      cats: ['nightlife'],
    });
    expect(card).not.toHaveProperty('coverPolicy');
    expect(card).not.toHaveProperty('saferSpacePolicyUrl');
  });

  it('carries every category on the card in stored order, as its own copy', () => {
    const listing = makeDirectoryListing({ cats: ['culture', 'nightlife'] });
    const card = toDirectoryCard(listing);

    expect(card.cat).toBe('culture');
    expect(card.cats).toEqual(['culture', 'nightlife']);
    expect(card.cats).not.toBe(listing.cats);
    expect(toDirectoryDetail(listing, [], [], 0, new Set()).cats).toEqual([
      'culture',
      'nightlife',
    ]);
  });

  it('sets hostsGatherings from the batched lookup the caller passes', () => {
    expect(
      toDirectoryCard(
        makeDirectoryListing(),
        new Map(),
        undefined,
        null,
        false,
        true,
      ).hostsGatherings,
    ).toBe(true);
  });

  it('gives the detail page every attribute and the getting-in facts', () => {
    const detail = toDirectoryDetail(
      makeDirectoryListing(attributeColumns),
      [],
      [],
      0,
      new Set(),
    );

    expect(detail).toMatchObject({
      price: '€€',
      attributes: ['live-music', 'sexual-health-prep', 'terrace'],
      highlights: ['live-music', 'terrace'],
      coverPolicy: 'freeBefore',
      coverFreeBefore: '23:00',
      issuesNifInvoices: true,
      saferSpacePolicyUrl: 'https://atelierpulso.pt/safer-space',
      langs: ['pt', 'en'],
      langsOther: 'Tetum',
    });
    // Deprecated by contract amendment 2: goodFor is always empty and the
    // inherited pills hold only the price band.
    expect(detail.goodFor).toEqual([]);
    expect(detail.pills).toEqual(['€€']);
  });

  it('passes hostsGatherings through to the detail', () => {
    const detail = toDirectoryDetail(
      makeDirectoryListing(),
      [],
      [],
      0,
      new Set(),
      new Map(),
      null,
      null,
      [],
      new Map(),
      null,
      false,
      true,
    );

    expect(detail.hostsGatherings).toBe(true);
  });

  it('reads a row written before the columns existed as nothing said', () => {
    const detail = toDirectoryDetail(
      makeDirectoryListing({ price: null as unknown as string }),
      [],
      [],
      0,
      new Set(),
    );

    expect(detail).toMatchObject({
      attributes: [],
      highlights: [],
      entryMode: null,
      payments: [],
      inclusionPractices: [],
      coverPolicy: null,
      coverFreeBefore: null,
      issuesNifInvoices: null,
      saferSpacePolicyUrl: null,
      langsOther: '',
      hostsGatherings: false,
      price: '',
      pills: [],
      goodFor: [],
    });
  });
});

describe('safe-space detail languages', () => {
  it('names each language in its own words and adds the free text', () => {
    const listing = {
      ...makeListing(),
      langs: ['pt', 'en'],
      langsOther: 'Tetum',
    };

    expect(toSafeSpaceDetail(listing, []).glance).toContainEqual({
      label: 'Languages',
      value: 'Português · English · Tetum',
    });
  });
});
