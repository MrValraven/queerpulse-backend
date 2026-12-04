import {
  CommunityPostPhotoKeyHolder,
  CommunityPostPhotoViewer,
  ForumThreadCommunityAccess,
  findCommunityPostPhotoKeyState,
  findForumPhotoByReference,
  findForumPhotoKeyState,
  findRowPhotoKeyState,
  findRowPhotoState,
  isCommunityPostPhotoReadable,
  isForumThreadCommunityReadable,
} from './public-media-reference-route';
import { forumThreadCommunityOpenSql } from '../forum/forum-community-closure';
import { POST_MODERATION_SUBJECT } from '../content-moderation/moderation-subject';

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

// SEC-158: the thread page's community gate, applied to a forum post photo.
describe('isForumThreadCommunityReadable', () => {
  const access = (
    overrides: Partial<ForumThreadCommunityAccess> = {},
  ): ForumThreadCommunityAccess => ({
    communityId: 'cccccccc-1111-4111-8111-cccccccccccc',
    isThreadCrossPosted: false,
    hasCommunityRow: true,
    isCommunityOpenToViewer: true,
    accessTier: 'invite',
    isSpace: false,
    viewerOwnRole: null,
    viewerParentRole: null,
    ...overrides,
  });

  it('reads a thread posted in no community', () => {
    expect(
      isForumThreadCommunityReadable(
        access({ communityId: null, hasCommunityRow: false, accessTier: null }),
      ),
    ).toBe(true);
  });

  it('reads a public community thread and a cross-posted one off the roster', () => {
    expect(
      isForumThreadCommunityReadable(access({ accessTier: 'public' })),
    ).toBe(true);
    expect(
      isForumThreadCommunityReadable(access({ isThreadCrossPosted: true })),
    ).toBe(true);
  });

  it.each(['private', 'request', 'invite'])(
    'admits only the roster on a %s community',
    (accessTier) => {
      expect(isForumThreadCommunityReadable(access({ accessTier }))).toBe(
        false,
      );
      for (const role of ['member', 'mod', 'co_owner', 'owner']) {
        expect(
          isForumThreadCommunityReadable(
            access({ accessTier, viewerOwnRole: role }),
          ),
        ).toBe(true);
      }
    },
  );

  it('reads a gated space through the effective role', () => {
    // A leftover space row with no parent row grants nothing.
    expect(
      isForumThreadCommunityReadable(
        access({ isSpace: true, viewerOwnRole: 'member' }),
      ),
    ).toBe(false);
    expect(
      isForumThreadCommunityReadable(
        access({
          isSpace: true,
          viewerOwnRole: 'member',
          viewerParentRole: 'member',
        }),
      ),
    ).toBe(true);
    // Parent staff read every space with no space row of their own; a plain
    // parent member does not.
    expect(
      isForumThreadCommunityReadable(
        access({ isSpace: true, viewerParentRole: 'mod' }),
      ),
    ).toBe(true);
    expect(
      isForumThreadCommunityReadable(
        access({ isSpace: true, viewerParentRole: 'member' }),
      ),
    ).toBe(false);
  });

  // SEC-168: the thread page fails closed on a missing community row
  // (ENG-745), so the photo does too, cross-posted or not.
  it('refuses a thread whose community row is gone, as the thread page does', () => {
    expect(
      isForumThreadCommunityReadable(
        access({
          hasCommunityRow: false,
          isCommunityOpenToViewer: false,
          accessTier: null,
        }),
      ),
    ).toBe(false);
    expect(
      isForumThreadCommunityReadable(
        access({
          hasCommunityRow: false,
          isCommunityOpenToViewer: false,
          accessTier: null,
          isThreadCrossPosted: true,
        }),
      ),
    ).toBe(false);
  });

  // SEC-168: an archived or taken-down community, or a space under a closed
  // parent, reads `isCommunityOpenToViewer` false for this viewer; that
  // outranks the public tier, the cross-post and a plain roster seat.
  it('refuses a thread whose community closures shut this viewer out', () => {
    const closed = { isCommunityOpenToViewer: false };
    expect(
      isForumThreadCommunityReadable(
        access({ ...closed, accessTier: 'public' }),
      ),
    ).toBe(false);
    expect(
      isForumThreadCommunityReadable(
        access({ ...closed, isThreadCrossPosted: true }),
      ),
    ).toBe(false);
    expect(
      isForumThreadCommunityReadable(
        access({ ...closed, viewerOwnRole: 'member' }),
      ),
    ).toBe(false);
  });
});

// SEC-168: the closures ride along in the lookup as one SQL column, the
// forum's own predicate with the viewer swapped for its `$n` placeholder.
describe('forum photo lookups carry the community closures', () => {
  it.each([
    ['findForumPhotoByReference', '$3'],
    ['findForumPhotoKeyState', '$2'],
  ])(
    '%s selects the shared closure for the viewer bound as %s',
    async (lookup, viewerParameter) => {
      const query = jest.fn().mockResolvedValue([]);
      if (lookup === 'findForumPhotoByReference') {
        await findForumPhotoByReference({ query }, 'post-1', 0, VIEWER.userId);
      } else {
        await findForumPhotoKeyState(
          { query },
          STORAGE_KEY,
          false,
          VIEWER.userId,
        );
      }
      const [sql] = query.mock.calls[0] as [string, unknown[]];
      const expectedClosure = forumThreadCommunityOpenSql('t', 'closureViewer')
        .split(':closureViewer')
        .join(`${viewerParameter}::uuid`);
      expect(sql).toContain(`${expectedClosure} AS "isCommunityOpenToViewer"`);
      expect(sql).not.toMatch(/:\w+ViewerId/);
      // Archive, takedown and missing row, each inside the one EXISTS.
      expect(sql).toContain('"closure_c"."archived_at" IS NULL');
      expect(sql).toContain('FROM "content_moderation" "closure_cm"');
      expect(sql).toMatch(
        /EXISTS \(\s*SELECT 1 FROM "communities" "closure_c"\s*WHERE "closure_c"\."id" = t\."community_id"/,
      );
    },
  );

  it('reads a closed community as unreadable, for a member and on a cross-post', async () => {
    const closedRow = {
      storageKey: STORAGE_KEY,
      postAuthorId: 'author-1',
      postAuthorStatus: 'active',
      isThreadAnonymous: false,
      threadAuthorId: 'author-1',
      isWithdrawn: false,
      threadCommunityId: 'cccccccc-1111-4111-8111-cccccccccccc',
      isThreadCrossPosted: true,
      hasCommunityRow: true,
      isCommunityOpenToViewer: false,
      communityAccessTier: 'public',
      isCommunitySpace: false,
      viewerOwnRole: 'member',
      viewerParentRole: null,
    };
    const query = jest.fn().mockResolvedValue([closedRow]);
    await expect(
      findForumPhotoByReference({ query }, 'post-1', 0, VIEWER.userId),
    ).resolves.toMatchObject({ isCommunityReadableByViewer: false });
    await expect(
      findForumPhotoKeyState({ query }, STORAGE_KEY, false, VIEWER.userId),
    ).resolves.toMatchObject({ isCommunityReadableByViewer: false });
  });

  it('reads a NULL closure column as closed', async () => {
    const query = jest.fn().mockResolvedValue([
      {
        isThreadAnonymous: false,
        isWithdrawn: false,
        threadCommunityId: 'cccccccc-1111-4111-8111-cccccccccccc',
        isThreadCrossPosted: false,
        hasCommunityRow: true,
        isCommunityOpenToViewer: null,
        communityAccessTier: 'public',
        isCommunitySpace: false,
        viewerOwnRole: null,
        viewerParentRole: null,
      },
    ]);
    await expect(
      findForumPhotoKeyState({ query }, STORAGE_KEY, false, VIEWER.userId),
    ).resolves.toMatchObject({ isCommunityReadableByViewer: false });
  });
});

// F38n: the post takedown inside the withdrawn columns is the post
// moderation subject's own SQL, so its subject types and hide or removal rule
// come from one place.
describe('post photo lookups read the takedown through the post subject', () => {
  it.each([
    ['findForumPhotoByReference', 'photo_moderation'],
    ['findForumPhotoKeyState', 'photo_moderation'],
    ['findCommunityPostPhotoKeyState', 'post_moderation'],
  ])(
    '%s withdraws a post hidden or removed as post or reply',
    async (lookup, innerAlias) => {
      const query = jest.fn().mockResolvedValue([]);
      if (lookup === 'findForumPhotoByReference') {
        await findForumPhotoByReference({ query }, 'post-1', 0, VIEWER.userId);
      } else if (lookup === 'findForumPhotoKeyState') {
        await findForumPhotoKeyState(
          { query },
          STORAGE_KEY,
          false,
          VIEWER.userId,
        );
      } else {
        await findCommunityPostPhotoKeyState({ query }, STORAGE_KEY, VIEWER);
      }
      const [sql] = query.mock.calls[0] as [string, unknown[]];
      expect(sql).toContain(
        POST_MODERATION_SUBJECT.takenDownSql('p', { innerAlias }),
      );
      expect(sql).toContain(
        `"${innerAlias}"."subject_type" IN ('post', 'reply')`,
      );
      expect(sql).toContain(`"${innerAlias}"."subject_id" = "p"."id"::text`);
      expect(sql).toContain(
        `("${innerAlias}"."hidden_at" IS NOT NULL OR "${innerAlias}"."removed_at" IS NOT NULL)`,
      );
    },
  );
});

describe('findForumPhotoByReference', () => {
  const POST_ID = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
  const forumRow = (overrides: Record<string, unknown> = {}) => ({
    storageKey: STORAGE_KEY,
    postAuthorId: 'author-1',
    postAuthorStatus: 'active',
    isThreadAnonymous: false,
    threadAuthorId: 'author-1',
    isWithdrawn: false,
    threadCommunityId: 'cccccccc-1111-4111-8111-cccccccccccc',
    isThreadCrossPosted: false,
    hasCommunityRow: true,
    isCommunityOpenToViewer: true,
    communityAccessTier: 'invite',
    isCommunitySpace: false,
    viewerOwnRole: null,
    viewerParentRole: null,
    ...overrides,
  });

  it('asks with the viewer and joins the thread community', async () => {
    const query = jest.fn().mockResolvedValue([forumRow()]);
    const state = await findForumPhotoByReference(
      { query },
      POST_ID,
      0,
      VIEWER.userId,
    );
    expect(state?.isCommunityReadableByViewer).toBe(false);
    const [sql, parameters] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain(
      'LEFT JOIN "communities" "community" ON "community"."id" = t."community_id"',
    );
    expect(parameters).toEqual([POST_ID, 0, VIEWER.userId]);
  });

  it('opens a gated thread to a member and leaves a flat thread readable', async () => {
    const query = jest
      .fn()
      .mockResolvedValueOnce([forumRow({ viewerOwnRole: 'member' })])
      .mockResolvedValueOnce([
        forumRow({ threadCommunityId: null, hasCommunityRow: false }),
      ]);
    await expect(
      findForumPhotoByReference({ query }, POST_ID, 0, VIEWER.userId),
    ).resolves.toMatchObject({ isCommunityReadableByViewer: true });
    await expect(
      findForumPhotoByReference({ query }, POST_ID, 0),
    ).resolves.toMatchObject({ isCommunityReadableByViewer: true });
    expect(query).toHaveBeenLastCalledWith(expect.any(String), [
      POST_ID,
      0,
      null,
    ]);
  });
});

describe('findForumPhotoKeyState', () => {
  const keyRow = (overrides: Record<string, unknown> = {}) => ({
    isThreadAnonymous: false,
    isWithdrawn: false,
    threadCommunityId: 'cccccccc-1111-4111-8111-cccccccccccc',
    isThreadCrossPosted: false,
    hasCommunityRow: true,
    isCommunityOpenToViewer: true,
    communityAccessTier: 'private',
    isCommunitySpace: false,
    viewerOwnRole: null,
    viewerParentRole: null,
    ...overrides,
  });

  it('refuses a gated thread to a signed-out caller', async () => {
    const query = jest.fn().mockResolvedValue([keyRow()]);
    await expect(
      findForumPhotoKeyState({ query }, STORAGE_KEY, false),
    ).resolves.toEqual({
      isThreadAnonymous: false,
      isWithdrawn: false,
      isCommunityReadableByViewer: false,
    });
    expect(query).toHaveBeenCalledWith(expect.any(String), [STORAGE_KEY, null]);
  });

  it('opens a gated thread to a member, through the legacy column read too', async () => {
    const query = jest
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([keyRow({ viewerOwnRole: 'member' })]);
    await expect(
      findForumPhotoKeyState({ query }, STORAGE_KEY, true, VIEWER.userId),
    ).resolves.toMatchObject({ isCommunityReadableByViewer: true });
    const [legacySql, legacyParameters] = query.mock.calls[1] as [
      string,
      unknown[],
    ];
    expect(legacySql).toContain('WHERE p."image" = $1');
    expect(legacyParameters).toEqual([STORAGE_KEY, VIEWER.userId]);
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

describe('a listing photo of a paused listing (R3-07)', () => {
  const LISTING_ID = 'dddddddd-1111-4111-8111-dddddddddddd';
  const PAUSED_FACT = '"listing"."is_hidden_by_owner" = false';

  it('withdraws a listing gallery photo when the owner paused the listing', async () => {
    const query = jest
      .fn()
      .mockResolvedValue([{ value: STORAGE_KEY, isWithdrawn: true }]);

    const state = await findRowPhotoState(
      { query },
      { kind: 'listing-gallery-photo', listingId: LISTING_ID, photoIndex: 0 },
    );

    expect(state).toEqual({ value: STORAGE_KEY, isWithdrawn: true });
    const [sql] = query.mock.calls[0] as [string];
    // The withdrawn verdict is the complement of the `publicMedia` row, which
    // now carries the owner's pause beside `live` and the takedown.
    expect(sql).toContain('(NOT (');
    expect(sql).toContain(PAUSED_FACT);
  });

  it.each([
    ['cover photo', { kind: 'listing-cover-photo', listingId: LISTING_ID }],
    [
      'shop item photo',
      { kind: 'listing-shop-item-photo', listingId: LISTING_ID, itemIndex: 0 },
    ],
    ['menu file', { kind: 'listing-menu-file', listingId: LISTING_ID }],
  ] as const)(
    'asks the pause fact for the listing %s too',
    async (_label, reference) => {
      const query = jest.fn().mockResolvedValue([]);

      await findRowPhotoState({ query }, reference);

      const [sql] = query.mock.calls[0] as [string];
      expect(sql).toContain(PAUSED_FACT);
    },
  );

  it('asks the pause fact for a review photo of a paused listing', async () => {
    const query = jest.fn().mockResolvedValue([]);

    await findRowPhotoState(
      { query },
      {
        kind: 'listing-review-photo',
        reviewId: 'eeeeeeee-1111-4111-8111-eeeeeeeeeeee',
      },
    );

    const [sql] = query.mock.calls[0] as [string];
    expect(sql).toContain(PAUSED_FACT);
  });

  it('asks the pause fact when a raw key held by a listing slot is served', async () => {
    const query = jest.fn().mockResolvedValue([]);

    await findRowPhotoKeyState({ query }, STORAGE_KEY, VIEWER.userId, {
      includesListings: true,
    });

    const [sql] = query.mock.calls[0] as [string];
    expect(sql).toContain(PAUSED_FACT);
  });
});
