import {
  CommunityPostPhotoKeyHolder,
  CommunityPostPhotoViewer,
  findCommunityPostPhotoKeyState,
  findRowPhotoKeyState,
  isCommunityPostPhotoReadable,
} from './public-media-reference-route';

const STORAGE_KEY =
  'work/11111111-2222-4333-8444-555555555555/66666666-7777-4888-9999-000000000000.jpg';
const VIEWER: CommunityPostPhotoViewer = {
  userId: '99999999-8888-4777-8666-555555555555',
  isActiveMember: true,
};

function holder(
  overrides: Partial<CommunityPostPhotoKeyHolder> = {},
): CommunityPostPhotoKeyHolder {
  return {
    isPostWithdrawn: false,
    communityId: 'cccccccc-1111-4111-8111-cccccccccccc',
    hasCommunityRow: true,
    accessTier: 'public',
    isArchived: false,
    isSpace: false,
    isCommunityTakenDown: false,
    isParentClosed: false,
    viewerOwnRole: null,
    viewerParentRole: null,
    ...overrides,
  };
}

// SEC-124: the community board's read rules, applied to a post photo.
describe('isCommunityPostPhotoReadable', () => {
  it('lets an active member read a photo on a public community', () => {
    expect(isCommunityPostPhotoReadable(holder(), VIEWER)).toBe(true);
  });

  it('refuses a withdrawn post to everyone, members included', () => {
    expect(
      isCommunityPostPhotoReadable(
        holder({ isPostWithdrawn: true, viewerOwnRole: 'owner' }),
        VIEWER,
      ),
    ).toBe(false);
  });

  it('refuses a signed-out caller and an account that is not active', () => {
    expect(isCommunityPostPhotoReadable(holder(), null)).toBe(false);
    expect(
      isCommunityPostPhotoReadable(holder(), {
        ...VIEWER,
        isActiveMember: false,
      }),
    ).toBe(false);
  });

  it('lets any active member read a flat post', () => {
    expect(
      isCommunityPostPhotoReadable(
        holder({ communityId: null, hasCommunityRow: false, accessTier: null }),
        VIEWER,
      ),
    ).toBe(true);
  });

  it.each(['private', 'request', 'invite'])(
    'admits only the roster on a %s community',
    (accessTier) => {
      expect(isCommunityPostPhotoReadable(holder({ accessTier }), VIEWER)).toBe(
        false,
      );
      expect(
        isCommunityPostPhotoReadable(
          holder({ accessTier, viewerOwnRole: 'member' }),
          VIEWER,
        ),
      ).toBe(true);
    },
  );

  it('admits only community staff once the community is taken down', () => {
    expect(
      isCommunityPostPhotoReadable(
        holder({ isCommunityTakenDown: true, viewerOwnRole: 'member' }),
        VIEWER,
      ),
    ).toBe(false);
    for (const staffRole of ['owner', 'co_owner', 'mod']) {
      expect(
        isCommunityPostPhotoReadable(
          holder({ isCommunityTakenDown: true, viewerOwnRole: staffRole }),
          VIEWER,
        ),
      ).toBe(true);
    }
  });

  it('closes an archived community to everyone off the roster', () => {
    expect(
      isCommunityPostPhotoReadable(holder({ isArchived: true }), VIEWER),
    ).toBe(false);
    expect(
      isCommunityPostPhotoReadable(
        holder({ isArchived: true, viewerOwnRole: 'member' }),
        VIEWER,
      ),
    ).toBe(true);
  });

  it('reads a space through the effective role and its parent closure', () => {
    // A space row without a parent row grants nothing.
    expect(
      isCommunityPostPhotoReadable(
        holder({
          isSpace: true,
          accessTier: 'private',
          viewerOwnRole: 'member',
        }),
        VIEWER,
      ),
    ).toBe(false);
    // Parent staff read every space with no space row of their own.
    expect(
      isCommunityPostPhotoReadable(
        holder({
          isSpace: true,
          accessTier: 'private',
          viewerParentRole: 'mod',
        }),
        VIEWER,
      ),
    ).toBe(true);
    // A public space under a closed parent is closed to an outsider.
    expect(
      isCommunityPostPhotoReadable(
        holder({ isSpace: true, isParentClosed: true }),
        VIEWER,
      ),
    ).toBe(false);
  });

  it('refuses a post whose community row is gone', () => {
    expect(
      isCommunityPostPhotoReadable(
        holder({ hasCommunityRow: false, accessTier: null }),
        VIEWER,
      ),
    ).toBe(false);
  });
});

describe('findCommunityPostPhotoKeyState', () => {
  it('is null when no community post holds the key', async () => {
    const query = jest.fn().mockResolvedValue([]);
    await expect(
      findCommunityPostPhotoKeyState({ query }, STORAGE_KEY, VIEWER),
    ).resolves.toBeNull();
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('WHERE p."image" = $1 AND p."image" IS NOT NULL'),
      [STORAGE_KEY, VIEWER.userId],
    );
  });

  it('refuses when any of several holders refuses, and names a withdrawn one', async () => {
    const query = jest
      .fn()
      .mockResolvedValue([holder(), holder({ isPostWithdrawn: true })]);
    await expect(
      findCommunityPostPhotoKeyState({ query }, STORAGE_KEY, VIEWER),
    ).resolves.toEqual({ isWithdrawn: true, isReadableByViewer: false });
  });

  it('reads an unexpected NULL condition as the refusing answer', async () => {
    const query = jest
      .fn()
      .mockResolvedValue([{ ...holder(), isPostWithdrawn: null }]);
    await expect(
      findCommunityPostPhotoKeyState({ query }, STORAGE_KEY, VIEWER),
    ).resolves.toEqual({ isWithdrawn: true, isReadableByViewer: false });
  });

  it('asks with no viewer for a signed-out caller', async () => {
    const query = jest.fn().mockResolvedValue([holder()]);
    await expect(
      findCommunityPostPhotoKeyState({ query }, STORAGE_KEY, null),
    ).resolves.toEqual({ isWithdrawn: false, isReadableByViewer: false });
    expect(query).toHaveBeenCalledWith(expect.any(String), [STORAGE_KEY, null]);
  });
});

// SEC-125: the holders of a raw row-photo key, reduced to one verdict.
describe('findRowPhotoKeyState', () => {
  it('is null when no row holds the key', async () => {
    const query = jest.fn().mockResolvedValue([]);
    await expect(
      findRowPhotoKeyState({ query }, STORAGE_KEY, null, {
        includesListings: false,
      }),
    ).resolves.toBeNull();
  });

  it('withdraws the key when any holder is withdrawn', async () => {
    const query = jest
      .fn()
      .mockResolvedValue([{ isWithdrawn: false }, { isWithdrawn: true }]);
    await expect(
      findRowPhotoKeyState({ query }, STORAGE_KEY, VIEWER.userId, {
        includesListings: true,
      }),
    ).resolves.toEqual({ isWithdrawn: true });
  });

  it('reads an unexpected NULL verdict as withdrawn', async () => {
    const query = jest.fn().mockResolvedValue([{ isWithdrawn: null }]);
    await expect(
      findRowPhotoKeyState({ query }, STORAGE_KEY, null, {
        includesListings: false,
      }),
    ).resolves.toEqual({ isWithdrawn: true });
  });

  it('reads events and communities alone, without the viewer, for other kinds', async () => {
    const query = jest.fn().mockResolvedValue([]);
    await findRowPhotoKeyState({ query }, STORAGE_KEY, VIEWER.userId, {
      includesListings: false,
    });
    const [sql, parameters] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('FROM "events" "event"');
    expect(sql).toContain('FROM "communities" "community"');
    expect(sql).not.toContain('"listings"');
    expect(parameters).toEqual([STORAGE_KEY]);
  });

  it('adds the listing slots, review photos and the editor exemption for the listing kinds', async () => {
    const query = jest.fn().mockResolvedValue([]);
    await findRowPhotoKeyState({ query }, STORAGE_KEY, VIEWER.userId, {
      includesListings: true,
    });
    const [sql, parameters] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('FROM "listings" "listing"');
    expect(sql).toContain('FROM "listing_reviews" "review"');
    expect(sql).toContain('"listing_co_managers"');
    expect(parameters).toEqual([STORAGE_KEY, VIEWER.userId]);
  });
});
