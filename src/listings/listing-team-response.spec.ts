import {
  resetImageUrlBaseForTesting,
  setImageUrlBase,
  toImageUrl,
} from '../common/image-url';
import type { CropRect } from '../media-crops/crop-rect';
import { toBareKey } from '../storage/bare-key';
import {
  SubprofileKind,
  SubprofileLinkVisibility,
} from '../subprofiles/entities/subprofile.entity';
import {
  ListingTeamInitiator,
  ListingTeamMember,
  ListingTeamMemberStatus,
} from './entities/listing-team-member.entity';
import type { Listing } from './entities/listing.entity';
import { toDirectoryCard } from './listing-response';
import {
  LISTING_TEAM_LISTING_COLUMNS,
  ownerNameOf,
  personaAvatarKeys,
  memberAvatarKeys,
  teamStatusOf,
  toListingTeamListing,
  toListingTeamManagerRow,
  toListingTeamMemberManagerRow,
  toListingTeamMemberProfile,
  toListingTeamMemberView,
  toListingTeamPersona,
  toListingTeamPersonaView,
  toListingTeamPersonaRow,
  toListingWorksAt,
  type ListingTeamMemberColumns,
  type ListingTeamPersonaColumns,
} from './listing-team-response';

const AVATAR_KEY =
  'persona/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222.jpg';
const CROP: CropRect = {
  x: 0.1,
  y: 0.2,
  width: 0.5,
  height: 0.5,
  aspect: '1:1',
};

function makePersona(
  overrides: Partial<ListingTeamPersonaColumns> = {},
): ListingTeamPersonaColumns {
  return {
    id: 'persona-1',
    handle: 'ink-ana',
    displayName: 'Ink Ana',
    kind: SubprofileKind.Photographer,
    avatarUrl: AVATAR_KEY,
    linkVisibility: SubprofileLinkVisibility.Unlinked,
    ...overrides,
  };
}

const MEMBER_AVATAR_KEY =
  'avatars/33333333-3333-4333-8333-333333333333/44444444-4444-4444-8444-444444444444.jpg';
const OTHER_MEMBER_AVATAR_KEY =
  'avatars/55555555-5555-4555-8555-555555555555/66666666-6666-4666-8666-666666666666.jpg';

function makeMemberProfile(
  overrides: Partial<ListingTeamMemberColumns> = {},
): ListingTeamMemberColumns {
  return {
    slug: 'ana-silva',
    firstName: 'Ana',
    lastName: 'Silva',
    avatarUrl: MEMBER_AVATAR_KEY,
    photoVisible: true,
    ...overrides,
  };
}

function makeListing(): Listing {
  return {
    id: 'listing-1',
    ref: 'QPL-2026-0001',
    slug: 'casa-t',
    name: 'Casa T',
    ownerId: 'owner-uuid',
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
    accessibilityAnswers: {},
    accessibilityNote: '',
    social: {},
    address: 'R. dos Anjos 1',
    online: false,
    latitude: null,
    longitude: null,
    ownerName: 'Ana Silva',
    ownerRole: '',
    ownerBio: '',
    memberFirst: 'Ana',
    visibility: 'anon',
    linkToProfile: false,
    movedToListingId: null,
    safeSpaceStatus: 'none',
    safeSpaceTier: null,
    safeSpaceVerifier: '',
    safeSpaceReVerifiedAt: null,
    safeSpaceSub: '',
    safeSpacePromises: [],
    safeSpaceVouches: [],
    safeSpaceRemoval: null,
  } as unknown as Listing;
}

function makeMember(
  overrides: Partial<ListingTeamMember> = {},
): ListingTeamMember {
  return {
    id: 'member-1',
    listingId: 'listing-1',
    subprofileId: 'persona-1',
    roleLabel: 'Resident artist',
    status: ListingTeamMemberStatus.Accepted,
    initiatedBy: ListingTeamInitiator.Listing,
    requestedByUserId: 'member-uuid',
    requestedBy: { id: 'member-uuid' },
    answeredAt: new Date('2026-10-19T10:00:00.000Z'),
    position: 2,
    createdAt: new Date('2026-10-18T09:00:00.000Z'),
    updatedAt: new Date('2026-10-19T10:00:00.000Z'),
    ...overrides,
  } as unknown as ListingTeamMember;
}

describe('listing team response mappers', () => {
  beforeAll(() => {
    setImageUrlBase('https://api.test');
  });

  afterAll(() => {
    resetImageUrlBaseForTesting();
  });

  it('carries the avatar like the public view and omits the crop key when none was saved', () => {
    const crops = new Map<string, CropRect>([[toBareKey(AVATAR_KEY), CROP]]);
    const withCrop = toListingTeamPersona(makePersona(), crops, null);
    expect(withCrop?.avatarCrop).toEqual(CROP);

    const withoutCrop = toListingTeamPersona(makePersona(), new Map(), null);
    expect(withoutCrop).not.toBeNull();
    expect('avatarCrop' in (withoutCrop as object)).toBe(false);
  });

  it('refuses a persona with no handle', () => {
    expect(
      toListingTeamPersona(makePersona({ handle: null }), new Map(), null),
    ).toBeNull();
  });

  it('carries the owner name for a linked persona and null for an unlinked one even when a name is passed', () => {
    const linked = toListingTeamPersona(
      makePersona({ linkVisibility: SubprofileLinkVisibility.Linked }),
      new Map(),
      'Ana Silva',
    );
    expect(linked?.ownerName).toBe('Ana Silva');

    const unlinked = toListingTeamPersona(
      makePersona({ linkVisibility: SubprofileLinkVisibility.Unlinked }),
      new Map(),
      'Ana Silva',
    );
    expect(unlinked).not.toBeNull();
    expect(unlinked?.ownerName).toBeNull();
    expect(JSON.stringify(unlinked)).not.toContain('Ana Silva');

    const linkedWithoutName = toListingTeamPersona(
      makePersona({ linkVisibility: SubprofileLinkVisibility.Linked }),
      new Map(),
      null,
    );
    expect(linkedWithoutName?.ownerName).toBeNull();
  });

  it('composes the owner name like the persona directory and turns blank parts into null', () => {
    expect(ownerNameOf('Ana', 'Silva')).toBe('Ana Silva');
    expect(ownerNameOf('Ana', '')).toBe('Ana');
    expect(ownerNameOf(' ', ' ')).toBeNull();
    expect(ownerNameOf(null, null)).toBeNull();
  });

  it('builds the listing summary from the directory card', () => {
    const listing = makeListing();
    const card = toDirectoryCard(listing, new Map());
    const summary = toListingTeamListing(listing, new Map());
    expect(summary.id).toBe(listing.id);
    expect(summary.slug).toBe(card.slug);
    expect(summary.name).toBe(card.name);
    expect(summary.cat).toBe(card.cat);
    expect(summary.coverPhoto).toEqual(card.coverPhoto);
    expect(summary.tint).toBe(card.tint);
    expect(summary.av).toBe(card.av);
  });

  it('addresses the listing summary cover by the opaque reference (C2)', () => {
    // A persona's public page and the team pickers show this card, so the
    // uploader id in a member storage key must stay off it.
    const uploaderId = '11111111-1111-4111-8111-111111111111';
    const listingId = '44444444-4444-4444-8444-444444444444';
    const coverKey = `listing-photos/${uploaderId}/55555555-5555-4555-8555-555555555555.jpg`;
    const galleryKey = `listing-photos/${uploaderId}/66666666-6666-4666-8666-666666666666.jpg`;
    const withCover: Listing = {
      ...makeListing(),
      id: listingId,
      coverPhoto: { image: coverKey, alt: 'Front door' },
    };
    const galleryOnly: Listing = {
      ...makeListing(),
      id: listingId,
      coverPhoto: null,
      photoGallery: [{ image: galleryKey, alt: 'Bar', caption: '' }],
    };

    const coverSummary = toListingTeamListing(withCover, new Map());
    const gallerySummary = toListingTeamListing(galleryOnly, new Map());

    expect(coverSummary.coverPhoto?.image).toMatch(
      new RegExp(`^https://api\\.test/files/listings/${listingId}/cover\\?v=`),
    );
    expect(gallerySummary.coverPhoto?.image).toMatch(
      new RegExp(
        `^https://api\\.test/files/listings/${listingId}/photos/0\\?v=`,
      ),
    );
    expect(JSON.stringify([coverSummary, gallerySummary])).not.toContain(
      uploaderId,
    );
  });

  it('drops the cover of a listing the public cannot see', () => {
    const listing: Listing = {
      ...makeListing(),
      photoGallery: [
        { image: 'https://images.example.com/bar.jpg', alt: '', caption: '' },
      ],
    };
    expect(toListingTeamListing(listing, new Map(), false).coverPhoto).toBe(
      null,
    );
    expect(toListingTeamListing(listing, new Map()).coverPhoto?.image).toBe(
      'https://images.example.com/bar.jpg',
    );
  });

  it('selects exactly the columns the listing summary reads', () => {
    expect(Object.keys(LISTING_TEAM_LISTING_COLUMNS).sort()).toEqual([
      'cats',
      'coverPhoto',
      'id',
      'name',
      'photoGallery',
      'slug',
    ]);
  });

  it('gives a pending row a null position and an accepted row its position', () => {
    const persona = toListingTeamPersona(makePersona(), new Map(), null);
    const pending = toListingTeamManagerRow(
      makeMember({
        status: ListingTeamMemberStatus.Pending,
        answeredAt: null,
        position: 4,
      }),
      persona,
    );
    expect(pending.position).toBeNull();
    expect(pending.status).toBe('pending');
    expect(pending.answeredAt).toBeNull();
    expect(pending.createdAt).toBe('2026-10-18T09:00:00.000Z');

    const accepted = toListingTeamManagerRow(makeMember(), persona);
    expect(accepted.kind).toBe('persona');
    expect(accepted.position).toBe(2);
    expect(accepted.status).toBe('accepted');
    expect(accepted.answeredAt).toBe('2026-10-19T10:00:00.000Z');
  });

  it('keeps every user id off every shape it builds and the member name off an unlinked persona', () => {
    const listing = makeListing();
    const member = makeMember();
    const persona = toListingTeamPersona(makePersona(), new Map(), 'Ana Silva');
    const summary = toListingTeamListing(listing, new Map());
    const shapes = [
      persona,
      summary,
      toListingTeamManagerRow(member, persona),
      toListingTeamPersonaRow(member, summary, true),
      toListingWorksAt(summary, member.roleLabel),
      { persona, teamStatus: teamStatusOf(member.status) },
      { listing: summary, teamStatus: teamStatusOf(member.status) },
      { kind: 'persona', persona, roleLabel: member.roleLabel },
    ];
    const forbidden = [
      'member-uuid',
      'owner-uuid',
      'Ana Silva',
      'userId',
      'ownerId',
      'requestedBy',
      'memberFirst',
      'memberAvatarUrl',
      'ownerSlug',
    ];
    for (const shape of shapes) {
      const serialized = JSON.stringify(shape);
      for (const term of forbidden) {
        expect(serialized).not.toContain(term);
      }
    }
  });

  it('shapes a member with the photo gate honoured and the crop omitted when none was saved', () => {
    const crops = new Map<string, CropRect>([
      [toBareKey(MEMBER_AVATAR_KEY), CROP],
    ]);
    const shown = toListingTeamMemberProfile(makeMemberProfile(), crops);
    expect(shown.slug).toBe('ana-silva');
    expect(shown.name).toBe('Ana Silva');
    expect(shown.avatarUrl).toBe(toImageUrl(MEMBER_AVATAR_KEY));
    expect(shown.avatarCrop).toEqual(CROP);

    const uncropped = toListingTeamMemberProfile(
      makeMemberProfile(),
      new Map(),
    );
    expect(uncropped.avatarUrl).not.toBeNull();
    expect('avatarCrop' in uncropped).toBe(false);

    const hidden = toListingTeamMemberProfile(
      makeMemberProfile({ photoVisible: false }),
      crops,
    );
    expect(hidden.avatarUrl).toBeNull();
    expect('avatarCrop' in hidden).toBe(false);
    expect(JSON.stringify(hidden)).not.toContain(MEMBER_AVATAR_KEY);

    const noPhoto = toListingTeamMemberProfile(
      makeMemberProfile({ avatarUrl: null }),
      crops,
    );
    expect(noPhoto.avatarUrl).toBeNull();
  });

  it('trims the member name and tolerates a blank last name', () => {
    expect(
      toListingTeamMemberProfile(makeMemberProfile({ lastName: '' }), new Map())
        .name,
    ).toBe('Ana');
  });

  it('builds a member manager row with a member and no persona, and keeps the user id off it', () => {
    const profile = toListingTeamMemberProfile(makeMemberProfile(), new Map());
    const row = toListingTeamMemberManagerRow(
      makeMember({
        subprofileId: null,
        userId: 'invited-user-uuid',
        user: { id: 'invited-user-uuid' },
      } as Partial<ListingTeamMember>),
      profile,
    );
    expect(row.kind).toBe('member');
    expect(row.member).toEqual(profile);
    expect('persona' in row).toBe(false);
    const serialized = JSON.stringify(row);
    for (const term of ['invited-user-uuid', 'userId', 'requestedBy']) {
      expect(serialized).not.toContain(term);
    }

    const withheld = toListingTeamMemberManagerRow(makeMember(), null);
    expect(withheld.kind).toBe('member');
    expect(withheld.member).toBeNull();
    expect('persona' in withheld).toBe(false);
  });

  it('never gives a persona row a member field', () => {
    const row = toListingTeamManagerRow(makeMember(), null);
    expect(row.kind).toBe('persona');
    expect('member' in row).toBe(false);
  });

  it('tags entries of the team shown to members with their kind and keeps persona and member fields apart', () => {
    const persona = toListingTeamPersona(makePersona(), new Map(), null);
    const profile = toListingTeamMemberProfile(makeMemberProfile(), new Map());
    const personaEntry = toListingTeamPersonaView(
      persona as NonNullable<typeof persona>,
      'Resident artist',
    );
    expect(personaEntry).toEqual({
      kind: 'persona',
      persona,
      roleLabel: 'Resident artist',
    });
    expect('member' in personaEntry).toBe(false);
    const memberEntry = toListingTeamMemberView(profile, null);
    expect(memberEntry).toEqual({
      kind: 'member',
      member: profile,
      roleLabel: null,
    });
    expect('persona' in memberEntry).toBe(false);
  });

  it('lists avatar keys only for members whose photo is shown', () => {
    expect(
      memberAvatarKeys([
        makeMemberProfile(),
        makeMemberProfile({
          avatarUrl: OTHER_MEMBER_AVATAR_KEY,
          photoVisible: false,
        }),
        makeMemberProfile({ avatarUrl: null }),
      ]),
    ).toEqual([MEMBER_AVATAR_KEY]);
  });

  it('maps ended statuses to no team status', () => {
    expect(teamStatusOf(ListingTeamMemberStatus.Declined)).toBeNull();
    expect(teamStatusOf(ListingTeamMemberStatus.Cancelled)).toBeNull();
    expect(teamStatusOf(ListingTeamMemberStatus.Removed)).toBeNull();
    expect(teamStatusOf(ListingTeamMemberStatus.Left)).toBeNull();
    expect(teamStatusOf(null)).toBeNull();
    expect(teamStatusOf(ListingTeamMemberStatus.Pending)).toBe('pending');
    expect(teamStatusOf(ListingTeamMemberStatus.Accepted)).toBe('accepted');
  });

  it('lists the avatar keys of personas that have one', () => {
    expect(
      personaAvatarKeys([
        makePersona(),
        makePersona({ id: 'persona-2', avatarUrl: null }),
      ]),
    ).toEqual([AVATAR_KEY]);
  });
});
