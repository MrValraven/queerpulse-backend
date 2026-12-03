import {
  resetImageUrlBaseForTesting,
  setImageUrlBase,
  toImageUrl,
} from '../common/image-url';
import {
  HOMEPAGE_LANDING_SCOPED_KIND_SPEC,
  MEMBER_AVATAR_PREFIX,
  MEMBER_AVATAR_SCOPED_KIND_SPEC,
  PERSONA_SCOPED_KIND_SPEC,
  PUBLIC_COPY_KEY_PATTERN,
  PUBLIC_COPY_PREFIX,
  PUBLIC_COPY_SCOPED_KIND_SPEC,
  STUDIO_AUDIO_KEY_PATTERN,
  STUDIO_LANDING_SCOPED_KIND_SPEC,
  STUDIO_SCENE_SCOPED_KIND_SPEC,
  isHomepageLandingScopedKey,
  isMemberAvatarKey,
  isMemberScopedKey,
  isPersonaScopedKey,
  isPublicCopyKey,
  isStorageKey,
  isStudioAudioKey,
  isStudioDownloadableAudioKey,
  isStudioKeptAudioKey,
  isStudioLandingScopedKey,
  isVjClipKey,
  isVjKey,
  isVjPreviewKey,
  isVjThumbnailKey,
  parseStorageKey,
  storageKeyOwnerId,
  studioAudioContentTypeForKey,
  vjClipContentTypeForKey,
  vjPreviewContentTypeForKey,
} from './storage-key';
import { UPLOAD_KIND_SPECS } from './upload-kinds';

const VALID_AVATAR_KEY =
  'avatars/11111111-2222-3333-4444-555555555555/66666666-7777-8888-9999-000000000000.jpg';
const VALID_GATHERING_KEY =
  'gathering-photos/11111111-2222-3333-4444-555555555555/66666666-7777-8888-9999-000000000000.webp';
const VALID_MESSAGE_DOCUMENT_KEY =
  'message-documents/11111111-2222-3333-4444-555555555555/66666666-7777-8888-9999-000000000000.pdf';

describe('parseStorageKey', () => {
  it('resolves an avatar as member-readable and closed to signed-out visitors', () => {
    const spec = parseStorageKey(VALID_AVATAR_KEY);
    expect(spec).not.toBeNull();
    expect(spec?.prefix).toBe('avatars');
    expect(spec?.requiresSession).toBe(false);
    expect(spec?.signedOutReadable).toBe(false);
  });

  it('resolves gathering photos as session-gated', () => {
    const spec = parseStorageKey(VALID_GATHERING_KEY);
    expect(spec?.prefix).toBe('gathering-photos');
    expect(spec?.requiresSession).toBe(true);
  });

  it('resolves a message-document key (PRD-226) as session-gated', () => {
    const spec = parseStorageKey(VALID_MESSAGE_DOCUMENT_KEY);
    expect(spec?.prefix).toBe('message-documents');
    expect(spec?.requiresSession).toBe(true);
  });

  it('parses a listing-menu PDF key to its kind', () => {
    const key =
      'listing-menus/0b8f7c9e-1d2a-4b3c-9e8f-7a6b5c4d3e2f/5d4c3b2a-1f0e-4d9c-8b7a-6f5e4d3c2b1a.pdf';
    expect(parseStorageKey(key)).toBe(UPLOAD_KIND_SPECS['listing-menu']);
  });

  it.each([
    [
      'an unknown prefix',
      'secrets/11111111-2222-3333-4444-555555555555/66666666-7777-8888-9999-000000000000.jpg',
    ],
    ['a traversal attempt', 'avatars/../../etc/passwd'],
    [
      'a traversal attempt inside a valid prefix',
      'avatars/11111111-2222-3333-4444-555555555555/../../../secret.jpg',
    ],
    [
      'a disallowed extension',
      'avatars/11111111-2222-3333-4444-555555555555/66666666-7777-8888-9999-000000000000.svg',
    ],
    [
      'no extension',
      'avatars/11111111-2222-3333-4444-555555555555/66666666-7777-8888-9999-000000000000',
    ],
    ['a non-uuid segment', 'avatars/user-1/file.jpg'],
    ['a missing segment', 'avatars/66666666-7777-8888-9999-000000000000.jpg'],
    ['an absolute URL', 'https://lh3.googleusercontent.com/a/photo.jpg'],
    ['an empty string', ''],
  ])('rejects %s', (_label, candidate) => {
    expect(parseStorageKey(candidate)).toBeNull();
  });
});

describe('isStorageKey', () => {
  it('is true for a well-formed key', () => {
    expect(isStorageKey(VALID_AVATAR_KEY)).toBe(true);
  });

  it('is false for an external URL', () => {
    expect(isStorageKey('https://lh3.googleusercontent.com/a/photo.jpg')).toBe(
      false,
    );
  });
});

describe('storageKeyOwnerId', () => {
  it('extracts the owner user id from a well-formed key', () => {
    expect(storageKeyOwnerId(VALID_AVATAR_KEY)).toBe(
      '11111111-2222-3333-4444-555555555555',
    );
  });

  it('extracts the owner user id regardless of upload kind', () => {
    expect(storageKeyOwnerId(VALID_GATHERING_KEY)).toBe(
      '11111111-2222-3333-4444-555555555555',
    );
  });

  it.each([
    [
      'an unknown prefix',
      'secrets/11111111-2222-3333-4444-555555555555/66666666-7777-8888-9999-000000000000.jpg',
    ],
    ['a traversal attempt', 'avatars/../../etc/passwd'],
    [
      'a disallowed extension',
      'avatars/11111111-2222-3333-4444-555555555555/66666666-7777-8888-9999-000000000000.svg',
    ],
    ['a non-uuid segment', 'avatars/user-1/file.jpg'],
    ['an absolute URL', 'https://lh3.googleusercontent.com/a/photo.jpg'],
    ['an empty string', ''],
  ])('returns null for %s (a malformed key)', (_label, candidate) => {
    expect(storageKeyOwnerId(candidate)).toBeNull();
  });
});

// T17: an unlinked persona's images live under `persona/<uuid>/<uuid><ext>`,
// where neither segment names anyone.
describe('persona-scoped keys', () => {
  const PERSONA_KEY =
    'persona/0b6f2a4c-1d2e-4f30-9a8b-7c6d5e4f3a2b/5a4b3c2d-1e0f-4a9b-8c7d-6e5f4a3b2c1d.webp';

  it('parses to the member-readable persona-scoped spec', () => {
    expect(parseStorageKey(PERSONA_KEY)).toBe(PERSONA_SCOPED_KIND_SPEC);
    expect(PERSONA_SCOPED_KIND_SPEC.requiresSession).toBe(false);
    expect(PERSONA_SCOPED_KIND_SPEC.signedOutReadable).toBe(false);
    expect(isStorageKey(PERSONA_KEY)).toBe(true);
    expect(isPersonaScopedKey(PERSONA_KEY)).toBe(true);
  });

  it('has no owner segment', () => {
    expect(storageKeyOwnerId(PERSONA_KEY)).toBeNull();
  });

  it('accepts images only', () => {
    expect(isPersonaScopedKey(PERSONA_KEY.replace('.webp', '.pdf'))).toBe(
      false,
    );
  });

  it('is not confused with a user-scoped key', () => {
    expect(isPersonaScopedKey(VALID_AVATAR_KEY)).toBe(false);
    expect(
      isPersonaScopedKey(
        'persona-covers/11111111-2222-3333-4444-555555555555/66666666-7777-8888-9999-000000000000.jpg',
      ),
    ).toBe(false);
  });
});

// SEC-136: a new member avatar lives under `member-avatars/<uuid>/<uuid>`,
// where neither segment names anyone; `member_storage_keys` records the
// owner. Legacy `avatars/<userId>/...` keys keep parsing with their owner.
describe('owner-free member avatar keys', () => {
  const MEMBER_AVATAR_KEY =
    'member-avatars/0b6f2a4c-1d2e-4f30-9a8b-7c6d5e4f3a2b/5a4b3c2d-1e0f-4a9b-8c7d-6e5f4a3b2c1d.jpg';

  it('parses to the member-readable member avatar spec with the avatar cap', () => {
    expect(parseStorageKey(MEMBER_AVATAR_KEY)).toBe(
      MEMBER_AVATAR_SCOPED_KIND_SPEC,
    );
    expect(MEMBER_AVATAR_SCOPED_KIND_SPEC.prefix).toBe(MEMBER_AVATAR_PREFIX);
    expect(MEMBER_AVATAR_SCOPED_KIND_SPEC.requiresSession).toBe(false);
    expect(MEMBER_AVATAR_SCOPED_KIND_SPEC.signedOutReadable).toBe(false);
    expect(MEMBER_AVATAR_SCOPED_KIND_SPEC.maxBytes).toBe(
      UPLOAD_KIND_SPECS.avatar.maxBytes,
    );
    expect(isStorageKey(MEMBER_AVATAR_KEY)).toBe(true);
    expect(isMemberAvatarKey(MEMBER_AVATAR_KEY)).toBe(true);
  });

  it('has no owner segment', () => {
    expect(storageKeyOwnerId(MEMBER_AVATAR_KEY)).toBeNull();
  });

  it('still answers the user id of a legacy avatars/<uid>/<uuid>.jpg key', () => {
    expect(storageKeyOwnerId(VALID_AVATAR_KEY)).toBe(
      '11111111-2222-3333-4444-555555555555',
    );
    expect(parseStorageKey(VALID_AVATAR_KEY)).toBe(UPLOAD_KIND_SPECS.avatar);
    expect(isMemberAvatarKey(VALID_AVATAR_KEY)).toBe(false);
  });

  it('accepts images only', () => {
    expect(isMemberAvatarKey(MEMBER_AVATAR_KEY.replace('.jpg', '.pdf'))).toBe(
      false,
    );
    expect(parseStorageKey(MEMBER_AVATAR_KEY.replace('.jpg', '.pdf'))).toBe(
      null,
    );
  });

  it.each([
    ['a traversal attempt', 'member-avatars/../../etc/passwd'],
    ['a non-uuid segment', 'member-avatars/user-1/file.jpg'],
    [
      'an extra segment',
      'member-avatars/0b6f2a4c-1d2e-4f30-9a8b-7c6d5e4f3a2b/0b6f2a4c-1d2e-4f30-9a8b-7c6d5e4f3a2b/5a4b3c2d-1e0f-4a9b-8c7d-6e5f4a3b2c1d.jpg',
    ],
    ['a non-string', 42 as unknown as string],
  ])('refuses %s', (_label, candidate) => {
    expect(isMemberAvatarKey(candidate)).toBe(false);
    expect(parseStorageKey(candidate)).toBeNull();
  });

  it('counts both member key shapes as member-scoped, and nothing else', () => {
    expect(isMemberScopedKey(MEMBER_AVATAR_KEY)).toBe(true);
    expect(isMemberScopedKey(VALID_AVATAR_KEY)).toBe(true);
    expect(isMemberScopedKey(VALID_GATHERING_KEY)).toBe(true);
    expect(
      isMemberScopedKey(
        'persona/0b6f2a4c-1d2e-4f30-9a8b-7c6d5e4f3a2b/5a4b3c2d-1e0f-4a9b-8c7d-6e5f4a3b2c1d.jpg',
      ),
    ).toBe(false);
    expect(
      isMemberScopedKey('https://lh3.googleusercontent.com/a/photo.jpg'),
    ).toBe(false);
  });

  it('is not confused with a persona-scoped key', () => {
    expect(isPersonaScopedKey(MEMBER_AVATAR_KEY)).toBe(false);
  });
});

describe('Studio audio keys', () => {
  const STUDIO_MP3_KEY =
    'studio-audio/11111111-2222-4333-8444-555555555555/66666666-7777-4888-9999-000000000000.mp3';
  const STUDIO_M4A_KEY =
    'studio-audio/11111111-2222-4333-8444-555555555555/66666666-7777-4888-9999-000000000000.m4a';

  it('recognises a minted key and the content type its extension stands for', () => {
    expect(isStudioAudioKey(STUDIO_MP3_KEY)).toBe(true);
    expect(STUDIO_AUDIO_KEY_PATTERN.test(STUDIO_M4A_KEY)).toBe(true);
    expect(studioAudioContentTypeForKey(STUDIO_MP3_KEY)).toBe('audio/mpeg');
    expect(studioAudioContentTypeForKey(STUDIO_M4A_KEY)).toBe('audio/mp4');
  });

  it('keeps Studio audio out of the served key shape, so GET /files never serves it', () => {
    expect(parseStorageKey(STUDIO_MP3_KEY)).toBeNull();
    expect(storageKeyOwnerId(STUDIO_MP3_KEY)).toBeNull();
    expect(
      parseStorageKey(
        'studio-audio/11111111-2222-4333-8444-555555555555/66666666-7777-4888-9999-000000000000.jpg',
      ),
    ).toBeNull();
  });

  it.each([
    'studio-audio/11111111-2222-4333-8444-555555555555/66666666-7777-4888-9999-000000000000.wav',
    'studio-audio/../66666666-7777-4888-9999-000000000000.mp3',
    'avatars/11111111-2222-4333-8444-555555555555/66666666-7777-4888-9999-000000000000.mp3',
  ])('refuses %s', (value) => {
    expect(isStudioAudioKey(value)).toBe(false);
    expect(studioAudioContentTypeForKey(value)).toBeNull();
  });
});

describe('Studio kept audio keys', () => {
  const KEPT_MP3_KEY =
    'studio-kept-audio/66666666-7777-4888-9999-000000000000.mp3';
  const KEPT_M4A_KEY =
    'studio-kept-audio/66666666-7777-4888-9999-000000000000.m4a';

  it('reads a kept copy key as kept audio and keeps the confirm pattern to studio-audio keys', () => {
    expect([
      isStudioKeptAudioKey(KEPT_MP3_KEY),
      isStudioDownloadableAudioKey(KEPT_MP3_KEY),
      isStudioAudioKey(KEPT_MP3_KEY),
      STUDIO_AUDIO_KEY_PATTERN.test(KEPT_MP3_KEY),
      studioAudioContentTypeForKey(KEPT_MP3_KEY),
    ]).toEqual([true, true, false, false, null]);
    expect(isStudioKeptAudioKey(KEPT_M4A_KEY)).toBe(true);
  });

  it('reads a Studio audio key as downloadable and outside kept audio', () => {
    const studioKey =
      'studio-audio/11111111-2222-4333-8444-555555555555/66666666-7777-4888-9999-000000000000.mp3';
    expect([
      isStudioDownloadableAudioKey(studioKey),
      isStudioKeptAudioKey(studioKey),
    ]).toEqual([true, false]);
  });

  it.each([
    'studio-kept-audio/11111111-2222-4333-8444-555555555555/66666666-7777-4888-9999-000000000000.mp3',
    'studio-kept-audio/66666666-7777-4888-9999-000000000000.wav',
    'studio-kept-audio/not-a-uuid.mp3',
    'studio-kept-audio/../66666666-7777-4888-9999-000000000000.mp3',
    'avatars/66666666-7777-4888-9999-000000000000.mp3',
  ])(
    'refuses a kept key with a path segment, another extension or no uuid: %s',
    (value) => {
      expect(isStudioKeptAudioKey(value)).toBe(false);
      expect(isStudioDownloadableAudioKey(value)).toBe(false);
    },
  );

  it('keeps a kept copy away from GET /files/* the way it keeps studio audio away', () => {
    expect(parseStorageKey(KEPT_MP3_KEY)).toBeNull();
    expect(isStorageKey(KEPT_M4A_KEY)).toBe(false);
    expect(storageKeyOwnerId(KEPT_MP3_KEY)).toBeNull();
  });
});

// Studio landing v2: a Studio page photo lives under
// `studio-landing/<uuid>/<uuid><ext>`, where neither segment names anyone.
describe('landing-scoped keys', () => {
  const UUID = '0b6f2a4c-1d2e-4f30-9a8b-7c6d5e4f3a2b';
  const LANDING_KEY = `studio-landing/${UUID}/${UUID}.jpg`;

  it('parses a landing-scoped key as signed-out readable and names no owner', () => {
    expect(parseStorageKey(LANDING_KEY)).toBe(STUDIO_LANDING_SCOPED_KIND_SPEC);
    expect(STUDIO_LANDING_SCOPED_KIND_SPEC.requiresSession).toBe(false);
    expect(STUDIO_LANDING_SCOPED_KIND_SPEC.signedOutReadable).toBe(true);
    expect(STUDIO_LANDING_SCOPED_KIND_SPEC.maxBytes).toBe(10 * 1024 * 1024);
    expect([
      isStudioLandingScopedKey(LANDING_KEY),
      storageKeyOwnerId(LANDING_KEY),
    ]).toEqual([true, null]);
  });

  it.each([
    'studio-landing/not-a-uuid/x.jpg',
    `studio-landing/${UUID}/${UUID}.pdf`,
    `studio-landing/${UUID}/${UUID}.JPG`,
  ])('refuses %s', (value) => {
    expect(isStudioLandingScopedKey(value)).toBe(false);
  });
});

// Homepage landing: a homepage member photo lives under
// `homepage-landing/<uuid>/<uuid><ext>`, where neither segment names anyone.
describe('homepage-landing-scoped keys', () => {
  const FIRST_UUID = '0b6f2a4c-1d2e-4f30-9a8b-7c6d5e4f3a2b';
  const SECOND_UUID = '5d1e7c90-2a3b-4c4d-8e5f-6a7b8c9d0e1f';
  const HOMEPAGE_LANDING_KEY = `homepage-landing/${FIRST_UUID}/${SECOND_UUID}.jpg`;

  it('parseStorageKey recognises homepage-landing keys', () => {
    expect(parseStorageKey(HOMEPAGE_LANDING_KEY)).toBe(
      HOMEPAGE_LANDING_SCOPED_KIND_SPEC,
    );
    expect(HOMEPAGE_LANDING_SCOPED_KIND_SPEC).toEqual({
      prefix: 'homepage-landing',
      maxBytes: 10 * 1024 * 1024,
      requiresSession: false,
      signedOutReadable: true,
    });
    expect(isStorageKey(HOMEPAGE_LANDING_KEY)).toBe(true);
    expect(isHomepageLandingScopedKey(HOMEPAGE_LANDING_KEY)).toBe(true);
    for (const extension of ['.png', '.webp', '.gif']) {
      expect(
        parseStorageKey(
          `homepage-landing/${FIRST_UUID}/${SECOND_UUID}${extension}`,
        ),
      ).toBe(HOMEPAGE_LANDING_SCOPED_KIND_SPEC);
    }
  });

  it('isHomepageLandingScopedKey rejects a member key, a studio-landing key and a traversal string', () => {
    const rejectedValues = [
      `work-images/${FIRST_UUID}/${SECOND_UUID}.jpg`,
      `avatars/${FIRST_UUID}/${SECOND_UUID}.jpg`,
      `studio-landing/${FIRST_UUID}/${SECOND_UUID}.jpg`,
      `homepage-landing/../${FIRST_UUID}/${SECOND_UUID}.jpg`,
      `homepage-landing/${FIRST_UUID}/../${SECOND_UUID}.jpg`,
      `../homepage-landing/${FIRST_UUID}/${SECOND_UUID}.jpg`,
      'homepage-landing/not-a-uuid/x.jpg',
      `homepage-landing/${FIRST_UUID}/${SECOND_UUID}.pdf`,
      `homepage-landing/${FIRST_UUID}/${SECOND_UUID}.JPG`,
      `homepage-landing/${FIRST_UUID}/${SECOND_UUID}.jpg/extra`,
    ];
    for (const value of rejectedValues) {
      expect(isHomepageLandingScopedKey(value)).toBe(false);
    }
  });

  it('storageKeyOwnerId is null for a homepage-landing key', () => {
    expect(storageKeyOwnerId(HOMEPAGE_LANDING_KEY)).toBeNull();
  });
});

// Members-only images: a copy for a signed-out surface lives under
// `public-copies/<uuid>/<uuid><ext>`, where neither segment names anyone.
describe('public copy keys', () => {
  const FIRST_UUID = '0b6f2a4c-1d2e-4f30-9a8b-7c6d5e4f3a2b';
  const SECOND_UUID = '5d1e7c90-2a3b-4c4d-8e5f-6a7b8c9d0e1f';
  const PUBLIC_COPY_KEY = `public-copies/${FIRST_UUID}/${SECOND_UUID}.jpg`;

  it('parseStorageKey resolves a public copy key to the signed-out readable spec', () => {
    expect(parseStorageKey(PUBLIC_COPY_KEY)).toBe(PUBLIC_COPY_SCOPED_KIND_SPEC);
    expect(PUBLIC_COPY_PREFIX).toBe('public-copies');
    expect(PUBLIC_COPY_SCOPED_KIND_SPEC).toEqual({
      prefix: 'public-copies',
      maxBytes: 10 * 1024 * 1024,
      requiresSession: false,
      signedOutReadable: true,
    });
    expect(isStorageKey(PUBLIC_COPY_KEY)).toBe(true);
    expect(isPublicCopyKey(PUBLIC_COPY_KEY)).toBe(true);
    expect(PUBLIC_COPY_KEY_PATTERN.test(PUBLIC_COPY_KEY)).toBe(true);
    for (const extension of ['.png', '.webp', '.gif']) {
      expect(
        parseStorageKey(
          `public-copies/${FIRST_UUID}/${SECOND_UUID}${extension}`,
        ),
      ).toBe(PUBLIC_COPY_SCOPED_KIND_SPEC);
    }
  });

  it('isPublicCopyKey rejects other scoped keys, member keys and malformed strings', () => {
    const rejectedValues = [
      `avatars/${FIRST_UUID}/${SECOND_UUID}.jpg`,
      `member-avatars/${FIRST_UUID}/${SECOND_UUID}.jpg`,
      `persona/${FIRST_UUID}/${SECOND_UUID}.jpg`,
      `homepage-landing/${FIRST_UUID}/${SECOND_UUID}.jpg`,
      `studio-landing/${FIRST_UUID}/${SECOND_UUID}.jpg`,
      `public-copies/../${FIRST_UUID}/${SECOND_UUID}.jpg`,
      `../public-copies/${FIRST_UUID}/${SECOND_UUID}.jpg`,
      'public-copies/not-a-uuid/x.jpg',
      `public-copies/${FIRST_UUID}/${SECOND_UUID}.pdf`,
      `public-copies/${FIRST_UUID}/${SECOND_UUID}.JPG`,
      `public-copies/${FIRST_UUID}/${SECOND_UUID}.jpg/extra`,
      `public-copies/${SECOND_UUID}.jpg`,
      42 as unknown as string,
    ];
    for (const value of rejectedValues) {
      expect(isPublicCopyKey(value)).toBe(false);
    }
    expect(
      parseStorageKey(`public-copies/${FIRST_UUID}/${SECOND_UUID}.pdf`),
    ).toBeNull();
  });

  it('storageKeyOwnerId is null for a public copy key', () => {
    expect(storageKeyOwnerId(PUBLIC_COPY_KEY)).toBeNull();
    expect(isMemberScopedKey(PUBLIC_COPY_KEY)).toBe(false);
  });
});

// Members-only images: every uploaded kind is closed to signed-out visitors,
// and only the scoped copies whose keys name nobody open to them.
describe('signedOutReadable', () => {
  it('is false for every uploaded kind', () => {
    for (const spec of Object.values(UPLOAD_KIND_SPECS)) {
      expect(spec.signedOutReadable).toBe(false);
    }
  });

  it('is false for the persona, member avatar and scene scoped specs', () => {
    expect([
      PERSONA_SCOPED_KIND_SPEC.signedOutReadable,
      MEMBER_AVATAR_SCOPED_KIND_SPEC.signedOutReadable,
      STUDIO_SCENE_SCOPED_KIND_SPEC.signedOutReadable,
    ]).toEqual([false, false, false]);
  });

  it('is true for the homepage landing, Studio landing and public copy specs', () => {
    expect([
      HOMEPAGE_LANDING_SCOPED_KIND_SPEC.signedOutReadable,
      STUDIO_LANDING_SCOPED_KIND_SPEC.signedOutReadable,
      PUBLIC_COPY_SCOPED_KIND_SPEC.signedOutReadable,
    ]).toEqual([true, true, true]);
  });
});

// VJ: clips and thumbnails live under `vj-clips/<uuid>/<uuid><ext>` and
// `vj-thumbnails/<uuid>/<uuid>.webp`, where neither segment names anyone.
describe('VJ keys', () => {
  const FIRST_UUID = '0b6f2a4c-1d2e-4f30-9a8b-7c6d5e4f3a2b';
  const SECOND_UUID = '5d1e7c90-2a3b-4c4d-8e5f-6a7b8c9d0e1f';
  const clipKeyWithExtension = (extension: string) =>
    `vj-clips/${FIRST_UUID}/${SECOND_UUID}${extension}`;
  const THUMBNAIL_KEY = `vj-thumbnails/${FIRST_UUID}/${SECOND_UUID}.webp`;

  it('parses clip and thumbnail keys to their kinds', () => {
    for (const extension of ['.mp4', '.webm', '.gif']) {
      const key = clipKeyWithExtension(extension);
      expect(parseStorageKey(key)).toBe(UPLOAD_KIND_SPECS.vj_clip);
      expect(isStorageKey(key)).toBe(true);
    }
    expect(parseStorageKey(THUMBNAIL_KEY)).toBe(UPLOAD_KIND_SPECS.vj_thumbnail);
    expect(isStorageKey(THUMBNAIL_KEY)).toBe(true);
  });

  it('refuses odd VJ shapes', () => {
    const oddKeys = [
      clipKeyWithExtension('.mov'),
      clipKeyWithExtension('.MP4'),
      clipKeyWithExtension('.webp'),
      `vj-thumbnails/${FIRST_UUID}/${SECOND_UUID}.jpg`,
      `vj-clips/${FIRST_UUID}.mp4`,
      'vj-clips/../x.mp4',
      `vj-clips/not-a-uuid/${SECOND_UUID}.mp4`,
      `vj-clips/${FIRST_UUID}/zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz.mp4`,
    ];
    for (const key of oddKeys) {
      expect(parseStorageKey(key)).toBeNull();
      expect(isVjKey(key)).toBe(false);
    }
  });

  it('keeps VJ keys out of the owner pattern', () => {
    expect(storageKeyOwnerId(clipKeyWithExtension('.mp4'))).toBeNull();
    expect(storageKeyOwnerId(THUMBNAIL_KEY)).toBeNull();
  });

  it('reads the content type from a clip key', () => {
    expect(vjClipContentTypeForKey(clipKeyWithExtension('.mp4'))).toBe(
      'video/mp4',
    );
    expect(vjClipContentTypeForKey(clipKeyWithExtension('.webm'))).toBe(
      'video/webm',
    );
    expect(vjClipContentTypeForKey(clipKeyWithExtension('.gif'))).toBe(
      'image/gif',
    );
    expect(vjClipContentTypeForKey(THUMBNAIL_KEY)).toBeNull();
    expect(vjClipContentTypeForKey(clipKeyWithExtension('.mov'))).toBeNull();
  });

  it('tells clip and thumbnail keys apart', () => {
    const clipKey = clipKeyWithExtension('.mp4');
    expect([
      isVjClipKey(clipKey),
      isVjThumbnailKey(clipKey),
      isVjKey(clipKey),
    ]).toEqual([true, false, true]);
    expect([
      isVjClipKey(THUMBNAIL_KEY),
      isVjThumbnailKey(THUMBNAIL_KEY),
      isVjKey(THUMBNAIL_KEY),
    ]).toEqual([false, true, true]);
    expect([
      isVjClipKey(VALID_AVATAR_KEY),
      isVjThumbnailKey(VALID_AVATAR_KEY),
      isVjKey(VALID_AVATAR_KEY),
    ]).toEqual([false, false, false]);
  });
});

// VJ v2: a clip's animated preview lives under
// `vj-previews/<uuid>/<uuid>.webm|.mp4`, where neither segment names anyone.
describe('VJ preview keys', () => {
  const FIRST_UUID = '0b6f2a4c-1d2e-4f30-9a8b-7c6d5e4f3a2b';
  const SECOND_UUID = '5d1e7c90-2a3b-4c4d-8e5f-6a7b8c9d0e1f';
  const previewKeyWithExtension = (extension: string) =>
    `vj-previews/${FIRST_UUID}/${SECOND_UUID}${extension}`;
  const WEBM_PREVIEW_KEY = previewKeyWithExtension('.webm');
  const MP4_PREVIEW_KEY = previewKeyWithExtension('.mp4');

  afterEach(() => {
    resetImageUrlBaseForTesting();
  });

  it('parses preview keys to the vj_preview kind', () => {
    setImageUrlBase('https://api.example.test');
    for (const key of [WEBM_PREVIEW_KEY, MP4_PREVIEW_KEY]) {
      expect(parseStorageKey(key)).toBe(UPLOAD_KIND_SPECS.vj_preview);
      expect(isStorageKey(key)).toBe(true);
      expect(toImageUrl(key)).toBe(`https://api.example.test/files/${key}`);
    }
    expect(UPLOAD_KIND_SPECS.vj_preview).toEqual({
      prefix: 'vj-previews',
      maxBytes: 524288,
      requiresSession: true,
      signedOutReadable: false,
    });
  });

  it('refuses odd preview shapes', () => {
    const oddKeys = [
      previewKeyWithExtension('.gif'),
      previewKeyWithExtension('.WEBM'),
      previewKeyWithExtension('.webp'),
      previewKeyWithExtension(''),
      `vj-previews/${FIRST_UUID}.webm`,
      'vj-previews/../x.webm',
      `vj-previews/not-a-uuid/${SECOND_UUID}.webm`,
    ];
    for (const key of oddKeys) {
      expect(parseStorageKey(key)).toBeNull();
      expect(isVjPreviewKey(key)).toBe(false);
      expect(isVjKey(key)).toBe(false);
    }
    const clipKeyWithPreviewExtension = `vj-clips/${FIRST_UUID}/${SECOND_UUID}.webm`;
    expect(parseStorageKey(clipKeyWithPreviewExtension)).toBe(
      UPLOAD_KIND_SPECS.vj_clip,
    );
    expect(isVjPreviewKey(clipKeyWithPreviewExtension)).toBe(false);
  });

  it('keeps preview keys out of the owner pattern', () => {
    expect(storageKeyOwnerId(WEBM_PREVIEW_KEY)).toBeNull();
    expect(storageKeyOwnerId(MP4_PREVIEW_KEY)).toBeNull();
  });

  it('reads the content type from a preview key', () => {
    expect(vjPreviewContentTypeForKey(WEBM_PREVIEW_KEY)).toBe('video/webm');
    expect(vjPreviewContentTypeForKey(MP4_PREVIEW_KEY)).toBe('video/mp4');
    expect(
      vjPreviewContentTypeForKey(previewKeyWithExtension('.gif')),
    ).toBeNull();
    expect(
      vjPreviewContentTypeForKey(`vj-clips/${FIRST_UUID}/${SECOND_UUID}.webm`),
    ).toBeNull();
  });

  it('counts previews as VJ keys', () => {
    expect([
      isVjClipKey(WEBM_PREVIEW_KEY),
      isVjThumbnailKey(WEBM_PREVIEW_KEY),
      isVjPreviewKey(WEBM_PREVIEW_KEY),
      isVjKey(WEBM_PREVIEW_KEY),
    ]).toEqual([false, false, true, true]);
    expect(isVjKey(MP4_PREVIEW_KEY)).toBe(true);
    expect(isVjPreviewKey(VALID_AVATAR_KEY)).toBe(false);
  });
});
