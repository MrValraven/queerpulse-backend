import {
  resetImageUrlBaseForTesting,
  setImageUrlBase,
} from '../common/image-url';
import type { LandingMemberCopy } from './entities/landing-feature.entity';
import {
  LandingMemberProfileSource,
  resolveMemberPhoto,
  toAdminMemberOverrides,
} from './landing-member-overrides';

// C6 (2026-12-03): pins a featured member's homepage photo and the admin
// overrides as they were served before the photo gate moved into
// `common/member-ref.ts`.
const PROFILE_AVATAR_KEY =
  'avatars/11111111-1111-1111-1111-111111111111/22222222-2222-2222-2222-222222222222.jpg';
const LANDING_PHOTO_KEY =
  'homepage-landing/77777777-7777-4777-8777-777777777777/88888888-8888-4888-8888-888888888888.webp';
// An allowed external host: a foreign host is no image source at all.
const EXTERNAL_AVATAR = 'https://lh3.googleusercontent.com/a/ana.jpg';
const FRAMING = { focusX: 0.6, focusY: 0.4, zoom: 1.5 };

const STAFF_PHOTO_COPY: LandingMemberCopy = {
  quote: 'Found my people here',
  photoKey: LANDING_PHOTO_KEY,
  photoSource: 'staff',
  photoFraming: FRAMING,
  photoFramedKey: LANDING_PHOTO_KEY,
};

const AVATAR_COPY: LandingMemberCopy = {
  quote: 'Found my people here',
  photoKey: LANDING_PHOTO_KEY,
  photoSource: 'avatar',
  photoSourceKey: PROFILE_AVATAR_KEY,
};

const NO_PHOTO_COPY: LandingMemberCopy = { quote: 'Found my people here' };

function featuredProfile(
  overrides: Partial<LandingMemberProfileSource> = {},
): LandingMemberProfileSource {
  return {
    tagline: 'Painter',
    avatarUrl: PROFILE_AVATAR_KEY,
    photoVisible: true,
    ...overrides,
  };
}

const LANDING_PHOTO_URL = `https://api.test/files/${LANDING_PHOTO_KEY}`;
const PROFILE_AVATAR_URL = `https://api.test/files/${PROFILE_AVATAR_KEY}`;

describe('landing member photo gate (C6 pin)', () => {
  beforeEach(() => setImageUrlBase('https://api.test'));
  afterEach(() => resetImageUrlBaseForTesting());

  describe('photo visible', () => {
    it('serves the staff upload with its framing', () => {
      expect(resolveMemberPhoto(STAFF_PHOTO_COPY, featuredProfile())).toEqual({
        avatarUrl: LANDING_PHOTO_URL,
        landingPhotoUrl: LANDING_PHOTO_URL,
        photoFraming: FRAMING,
      });
    });

    it('serves the avatar copy while the profile still stores the value it was copied from', () => {
      expect(resolveMemberPhoto(AVATAR_COPY, featuredProfile())).toEqual({
        avatarUrl: LANDING_PHOTO_URL,
        landingPhotoUrl: LANDING_PHOTO_URL,
        photoFraming: null,
      });
    });

    it('never falls back to the private profile key, and serves an external avatar as it is', () => {
      expect(resolveMemberPhoto(NO_PHOTO_COPY, featuredProfile())).toEqual({
        avatarUrl: null,
        landingPhotoUrl: null,
        photoFraming: null,
      });
      expect(
        resolveMemberPhoto(
          NO_PHOTO_COPY,
          featuredProfile({ avatarUrl: EXTERNAL_AVATAR }),
        ),
      ).toEqual({
        avatarUrl: EXTERNAL_AVATAR,
        landingPhotoUrl: EXTERNAL_AVATAR,
        photoFraming: null,
      });
    });

    it('gives staff the resolved profile avatar beside the landing photo', () => {
      expect(
        toAdminMemberOverrides(STAFF_PHOTO_COPY, featuredProfile(), true),
      ).toEqual(
        expect.objectContaining({
          profileAvatarUrl: PROFILE_AVATAR_URL,
          isProfilePhotoHidden: false,
          landingPhotoUrl: LANDING_PHOTO_URL,
          photoFraming: FRAMING,
        }),
      );
    });
  });

  describe('photo hidden', () => {
    it('serves every photo value as null, the staff upload included', () => {
      expect(
        resolveMemberPhoto(
          STAFF_PHOTO_COPY,
          featuredProfile({ photoVisible: false }),
        ),
      ).toEqual({ avatarUrl: null, landingPhotoUrl: null, photoFraming: null });
    });

    it('gives staff no profile avatar and flags the hidden photo', () => {
      expect(
        toAdminMemberOverrides(
          STAFF_PHOTO_COPY,
          featuredProfile({ photoVisible: false }),
          true,
        ),
      ).toEqual(
        expect.objectContaining({
          profileAvatarUrl: null,
          isProfilePhotoHidden: true,
          landingPhotoUrl: null,
          photoFraming: null,
        }),
      );
    });
  });

  describe('viewer is the owner', () => {
    it('gives the featured member no owner exception: the homepage reads no viewer, so a hidden photo stays hidden', () => {
      expect(
        resolveMemberPhoto(
          AVATAR_COPY,
          featuredProfile({ photoVisible: false }),
        ).avatarUrl,
      ).toBeNull();
    });
  });

  describe('no photo linked', () => {
    it('serves nothing when the slot holds no copy and the profile has no avatar', () => {
      expect(
        resolveMemberPhoto(NO_PHOTO_COPY, featuredProfile({ avatarUrl: null })),
      ).toEqual({ avatarUrl: null, landingPhotoUrl: null, photoFraming: null });
    });

    it('drops an avatar copy once the profile stores another value', () => {
      expect(
        resolveMemberPhoto(
          AVATAR_COPY,
          featuredProfile({ avatarUrl: EXTERNAL_AVATAR }),
        ).avatarUrl,
      ).toBe(EXTERNAL_AVATAR);
    });

    it('withholds the landing copy from staff while the member is not eligible', () => {
      expect(
        toAdminMemberOverrides(AVATAR_COPY, featuredProfile(), false),
      ).toEqual(
        expect.objectContaining({
          profileAvatarUrl: PROFILE_AVATAR_URL,
          landingPhotoUrl: null,
          photoFraming: null,
        }),
      );
    });
  });
});
