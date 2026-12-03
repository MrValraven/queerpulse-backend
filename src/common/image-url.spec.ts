import {
  resetImageUrlBaseForTesting,
  setImageUrlBase,
  storageKeyFromAbsoluteFilesUrl,
  toImageUrl,
  toImageUrlByReference,
} from './image-url';

const STORAGE_KEY =
  'avatars/11111111-2222-3333-4444-555555555555/66666666-7777-8888-9999-000000000000.jpg';

describe('toImageUrl', () => {
  beforeEach(() => {
    resetImageUrlBaseForTesting();
    setImageUrlBase('https://api.queerpulse.app');
  });

  afterEach(() => {
    resetImageUrlBaseForTesting();
  });

  it('turns a storage key into an API files URL', () => {
    expect(toImageUrl(STORAGE_KEY)).toBe(
      `https://api.queerpulse.app/files/${STORAGE_KEY}`,
    );
  });

  it('toImageUrl serves a homepage-landing key under /files', () => {
    const homepageLandingKey =
      'homepage-landing/0b6f2a4c-1d2e-4f30-9a8b-7c6d5e4f3a2b/5d1e7c90-2a3b-4c4d-8e5f-6a7b8c9d0e1f.webp';
    expect(toImageUrl(homepageLandingKey)).toBe(
      `https://api.queerpulse.app/files/${homepageLandingKey}`,
    );
  });

  it('passes an external https URL through untouched', () => {
    const googleAvatar = 'https://lh3.googleusercontent.com/a/photo=s96-c';
    expect(toImageUrl(googleAvatar)).toBe(googleAvatar);
  });

  it('passes a seeded Unsplash URL through untouched', () => {
    const unsplash =
      'https://images.unsplash.com/photo-1611178204388-1deef70ec66a?q=80&w=400';
    expect(toImageUrl(unsplash)).toBe(unsplash);
  });

  it('returns null for null', () => {
    expect(toImageUrl(null)).toBeNull();
  });

  it('returns null for undefined', () => {
    expect(toImageUrl(undefined)).toBeNull();
  });

  it('returns null for an empty string', () => {
    expect(toImageUrl('')).toBeNull();
  });

  it('drops a value that is neither a key nor an https URL', () => {
    expect(toImageUrl('javascript:alert(1)')).toBeNull();
    expect(toImageUrl('data:image/svg+xml,<svg/>')).toBeNull();
  });

  it('does not double up slashes when the base URL has a trailing slash', () => {
    setImageUrlBase('https://api.queerpulse.app/');
    expect(toImageUrl(STORAGE_KEY)).toBe(
      `https://api.queerpulse.app/files/${STORAGE_KEY}`,
    );
  });

  it('throws when a key is converted before the base URL is set', () => {
    resetImageUrlBaseForTesting();
    expect(() => toImageUrl(STORAGE_KEY)).toThrow(
      /Service temporarily unavailable/,
    );
  });

  it('still passes external URLs through before the base URL is set', () => {
    resetImageUrlBaseForTesting();
    expect(toImageUrl('https://images.unsplash.com/photo-1')).toBe(
      'https://images.unsplash.com/photo-1',
    );
  });
});

describe('toImageUrlByReference', () => {
  const API_BASE = 'https://api.queerpulse.app';
  const REFERENCE = 'forum-posts/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/photos/0';
  const MEMBER_AVATAR_KEY =
    'member-avatars/dddddddd-dddd-4ddd-8ddd-dddddddddddd/eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee.png';
  const referenceUrlPattern = new RegExp(
    `^${API_BASE}/files/${REFERENCE}\\?v=[0-9a-f]+$`,
  );

  beforeEach(() => {
    resetImageUrlBaseForTesting();
    setImageUrlBase(API_BASE);
  });

  afterEach(() => {
    resetImageUrlBaseForTesting();
  });

  it('renders a key that names its uploader by reference', () => {
    expect(toImageUrlByReference(STORAGE_KEY, REFERENCE)).toMatch(
      referenceUrlPattern,
    );
  });

  it('keeps rendering an owner-free member avatar key raw by default', () => {
    expect(toImageUrlByReference(MEMBER_AVATAR_KEY, REFERENCE)).toBe(
      `${API_BASE}/files/${MEMBER_AVATAR_KEY}`,
    );
  });

  it('renders an avatar key of either shape by reference when asked (SEC-170)', () => {
    const options = { shouldRenderAvatarKeysByReference: true };
    for (const storedValue of [
      MEMBER_AVATAR_KEY,
      `/files/${MEMBER_AVATAR_KEY}`,
      `${API_BASE}/files/${MEMBER_AVATAR_KEY}`,
      STORAGE_KEY,
      `${API_BASE}/files/${STORAGE_KEY}`,
    ]) {
      const url = toImageUrlByReference(storedValue, REFERENCE, options);
      expect(url).toMatch(referenceUrlPattern);
      expect(url).not.toContain('avatars/');
    }
  });

  it('leaves other values alone with the avatar option on (SEC-170)', () => {
    const options = { shouldRenderAvatarKeysByReference: true };
    const external = 'https://images.unsplash.com/photo-1';
    expect(toImageUrlByReference(external, REFERENCE, options)).toBe(external);
    expect(toImageUrlByReference(null, REFERENCE, options)).toBeNull();
    const personaKey =
      'persona/0b6f2a4c-1d2e-4f30-9a8b-7c6d5e4f3a2b/5d1e7c90-2a3b-4c4d-8e5f-6a7b8c9d0e1f.jpg';
    expect(toImageUrlByReference(personaKey, REFERENCE, options)).toBe(
      `${API_BASE}/files/${personaKey}`,
    );
  });

  describe('legacy absolute keys (SEC-173)', () => {
    const OWNER_ID = '11111111-2222-3333-4444-555555555555';

    it('renders an absolute key under this origin by reference', () => {
      const url = toImageUrlByReference(
        `${API_BASE}/files/${STORAGE_KEY}`,
        REFERENCE,
      );
      expect(url).toMatch(referenceUrlPattern);
      expect(url).not.toContain(OWNER_ID);
    });

    it('renders an absolute key under another origin by reference', () => {
      const url = toImageUrlByReference(
        `https://cdn.example.org/files/${STORAGE_KEY}`,
        REFERENCE,
      );
      expect(url).toMatch(referenceUrlPattern);
      expect(url).not.toContain(OWNER_ID);
    });

    it('renders an absolute key under an old API_URL by reference', () => {
      for (const storedValue of [
        `https://queerpulse-backend-production.up.railway.app/files/${STORAGE_KEY}`,
        `http://localhost:3000/files/${STORAGE_KEY}`,
        `https://old.queerpulse.app/api/v1/files/${STORAGE_KEY}`,
      ]) {
        const url = toImageUrlByReference(storedValue, REFERENCE);
        expect(url).toMatch(referenceUrlPattern);
        expect(url).not.toContain(OWNER_ID);
      }
    });

    it('renders an absolute key carrying a query string or fragment by reference', () => {
      for (const storedValue of [
        `https://old.queerpulse.app/files/${STORAGE_KEY}?v=abc123`,
        `https://old.queerpulse.app/files/${STORAGE_KEY}#top`,
        `https://old.queerpulse.app/files/${STORAGE_KEY}?download=1#top`,
      ]) {
        const url = toImageUrlByReference(storedValue, REFERENCE);
        expect(url).toMatch(referenceUrlPattern);
        expect(url).not.toContain(OWNER_ID);
      }
    });

    it('renders an absolute key behind path tricks by reference', () => {
      for (const storedValue of [
        `https://old.queerpulse.app/files/files/${STORAGE_KEY}`,
        `https://old.queerpulse.app/files/../files/${STORAGE_KEY}`,
        `https://old.queerpulse.app/files/${STORAGE_KEY.replace(/\//g, '%2F')}`,
        `https://old.queerpulse.app/files/${STORAGE_KEY.replace(/\//g, '%252F')}`,
        `https://old.queerpulse.app\\files\\${STORAGE_KEY.replace(/\//g, '\\')}`,
        `HTTPS://OLD.QUEERPULSE.APP/FILES/${STORAGE_KEY}`,
      ]) {
        const url = toImageUrlByReference(storedValue, REFERENCE);
        expect(url).toMatch(referenceUrlPattern);
        expect(url).not.toContain(OWNER_ID);
      }
    });

    it('drops an absolute key to null when the row id forms no reference', () => {
      expect(
        toImageUrlByReference(
          `https://old.queerpulse.app/files/${STORAGE_KEY}`,
          null,
        ),
      ).toBeNull();
    });

    it('keeps an external URL with no /files/ path as it is', () => {
      for (const external of [
        'https://lh3.googleusercontent.com/a/photo=s96-c',
        'https://images.unsplash.com/photo-1611178204388-1deef70ec66a?q=80&w=400',
        `https://images.unsplash.com/photo-1?next=/files/${STORAGE_KEY}`,
      ]) {
        expect(toImageUrlByReference(external, REFERENCE)).toBe(external);
      }
    });

    it('keeps an external /files/ URL whose tail is no storage key as it is', () => {
      const external = 'https://cdn.example.org/files/press-kit/photo.jpg';
      expect(toImageUrlByReference(external, REFERENCE)).toBe(external);
    });

    it('keeps an absolute key that names nobody on its stored URL', () => {
      const personaKey =
        'persona/0b6f2a4c-1d2e-4f30-9a8b-7c6d5e4f3a2b/5d1e7c90-2a3b-4c4d-8e5f-6a7b8c9d0e1f.jpg';
      const storedValue = `https://old.queerpulse.app/files/${personaKey}`;
      expect(toImageUrlByReference(storedValue, REFERENCE)).toBe(storedValue);
    });
  });
});

describe('storageKeyFromAbsoluteFilesUrl (SEC-173)', () => {
  it('reads the key out of an absolute /files/ URL under any origin', () => {
    expect(
      storageKeyFromAbsoluteFilesUrl(
        `https://old.queerpulse.app/files/${STORAGE_KEY}?v=1#top`,
      ),
    ).toBe(STORAGE_KEY);
    expect(
      storageKeyFromAbsoluteFilesUrl(
        `http://localhost:3000/files/${STORAGE_KEY}`,
      ),
    ).toBe(STORAGE_KEY);
  });

  it('returns null for every value that is no absolute /files/ key URL', () => {
    for (const value of [
      STORAGE_KEY,
      `/files/${STORAGE_KEY}`,
      `//old.queerpulse.app/files/${STORAGE_KEY}`,
      `https://old.queerpulse.app/${STORAGE_KEY}`,
      `https://old.queerpulse.app/files/${STORAGE_KEY}/extra`,
      'https://old.queerpulse.app/files/avatars/not-a-uuid/photo.jpg',
      'https://old.queerpulse.app/files/%E0%A4%A',
      'https://old.queerpulse.app',
      'javascript:alert(1)',
    ]) {
      expect(storageKeyFromAbsoluteFilesUrl(value)).toBeNull();
    }
  });
});
