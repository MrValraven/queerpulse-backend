import {
  REALIGN_PAGE_SIZE,
  formatRealignSummary,
  listingSlotValues,
  parseRealignArguments,
  planForumPhotoAdoption,
  replaceListingSlotValues,
  runSlotPhotoRealign,
  type RealignPorts,
  type RealignRow,
} from './slot-photo-realign';

const OWNER_ID = '11111111-1111-4111-8111-111111111111';
const POST_ID = '33333333-3333-4333-8333-333333333333';
const LISTING_ID = '44444444-4444-4444-8444-444444444444';

const STORY_COVER = `story-covers/${OWNER_ID}/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jpg`;
const WORK_IMAGE = `work/${OWNER_ID}/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.jpg`;
const LISTING_PHOTO = `listing-photos/${OWNER_ID}/cccccccc-cccc-4ccc-8ccc-cccccccccccc.jpg`;
const MEMBER_AVATAR =
  'member-avatars/dddddddd-dddd-4ddd-8ddd-dddddddddddd/eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee.png';
const COPY_KEY = `work/${OWNER_ID}/ffffffff-ffff-4fff-8fff-ffffffffffff.jpg`;
const LEGACY_AVATAR = `avatars/${OWNER_ID}/12121212-1212-4121-8121-121212121212.jpg`;
const FORUM_PHOTO = `forum-photos/${OWNER_ID}/34343434-3434-4343-8343-343434343434.jpg`;
const FORUM_COPY_KEY = `forum-photos/${OWNER_ID}/56565656-5656-4565-8565-565656565656.jpg`;
const FORUM_PHOTO_ROW_ID = '77777777-7777-4777-8777-777777777777';

function buildPorts(overrides: Partial<RealignPorts> = {}): RealignPorts & {
  [Name in keyof RealignPorts]: jest.Mock;
} {
  const ports = {
    log: jest.fn(),
    warn: jest.fn(),
    listCommunityPostRows: jest.fn().mockResolvedValue([]),
    listListingRows: jest.fn().mockResolvedValue([]),
    listReviewRows: jest.fn().mockResolvedValue([]),
    listForumPostRows: jest.fn().mockResolvedValue([]),
    listForumPhotoRows: jest.fn().mockResolvedValue([]),
    resolveMemberAvatarOwner: jest.fn().mockResolvedValue(OWNER_ID),
    copyToSlotKind: jest.fn().mockResolvedValue(COPY_KEY),
    swapRowValues: jest.fn(
      (_table: string, _rowId: string, replacements: Map<string, string>) =>
        Promise.resolve(new Set(replacements.keys())),
    ),
    discardCopy: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  };
  return ports as unknown as RealignPorts & {
    [Name in keyof RealignPorts]: jest.Mock;
  };
}

function forumPhotoRow(
  value: string,
  surface: 'forum_post.image' | 'forum_post_photo.storage_key',
  id: string,
): RealignRow {
  return { id, values: [{ surface, slotKind: 'forum-photo', value }] };
}

function postRow(image: string, id = POST_ID): RealignRow {
  return {
    id,
    values: [
      {
        surface: 'community_posts.image',
        slotKind: 'work-image',
        value: image,
      },
    ],
  };
}

describe('slot photo realign (SEC-160)', () => {
  describe('parseRealignArguments', () => {
    it('defaults to a dry run of community posts', () => {
      expect(parseRealignArguments([])).toEqual({
        arguments: {
          mode: 'dry-run',
          includesListings: false,
          includesForum: false,
        },
        errorMessage: null,
      });
    });

    it('reads --apply and --listings, with a leading -- accepted', () => {
      expect(parseRealignArguments(['--', '--apply', '--listings'])).toEqual({
        arguments: {
          mode: 'apply',
          includesListings: true,
          includesForum: false,
        },
        errorMessage: null,
      });
    });

    it('reads --forum (SEC-170)', () => {
      expect(parseRealignArguments(['--apply', '--forum'])).toEqual({
        arguments: {
          mode: 'apply',
          includesListings: false,
          includesForum: true,
        },
        errorMessage: null,
      });
    });

    it('refuses an unknown flag', () => {
      expect(parseRealignArguments(['--delete-old']).arguments).toBeNull();
    });
  });

  describe('listing slot values', () => {
    const LISTING_COLUMNS = {
      photo_gallery: [
        { image: STORY_COVER, alt: 'front' },
        { image: LISTING_PHOTO },
      ],
      cover_photo: { image: STORY_COVER, position: { x: 0.5, y: 0.5 } },
      shop_items: [
        { name: 'mug', photo: { image: WORK_IMAGE } },
        { name: 'tee' },
      ],
      menu: {
        sections: [],
        file: {
          url: WORK_IMAGE,
          contentType: 'image/jpeg',
          fileName: 'menu.jpg',
        },
        link: '',
      },
      photos: { wide: STORY_COVER, d1: LISTING_PHOTO, d2: '', vibe: '' },
    };

    it('lists every slot with its copy kind', () => {
      expect(listingSlotValues(LISTING_COLUMNS)).toEqual([
        {
          surface: 'listings.photo_gallery',
          slotKind: 'listing-photo',
          value: STORY_COVER,
        },
        {
          surface: 'listings.photo_gallery',
          slotKind: 'listing-photo',
          value: LISTING_PHOTO,
        },
        {
          surface: 'listings.cover_photo',
          slotKind: 'listing-cover',
          value: STORY_COVER,
        },
        {
          surface: 'listings.shop_items',
          slotKind: 'listing-photo',
          value: WORK_IMAGE,
        },
        {
          surface: 'listings.menu',
          slotKind: 'listing-menu',
          value: WORK_IMAGE,
        },
      ]);
    });

    it('replaces old values at the slot paths and in the legacy mirror alone', () => {
      const replacements = new Map([
        [STORY_COVER, 'listing-photos/new-story.jpg'],
        [WORK_IMAGE, 'listing-photos/new-work.jpg'],
      ]);
      const { changedColumns, replacedValues } = replaceListingSlotValues(
        LISTING_COLUMNS,
        replacements,
      );
      expect(replacedValues).toEqual(new Set([STORY_COVER, WORK_IMAGE]));
      expect(changedColumns.photo_gallery).toEqual([
        { image: 'listing-photos/new-story.jpg', alt: 'front' },
        { image: LISTING_PHOTO },
      ]);
      expect(changedColumns.cover_photo).toEqual({
        image: 'listing-photos/new-story.jpg',
        position: { x: 0.5, y: 0.5 },
      });
      expect(changedColumns.shop_items).toEqual([
        { name: 'mug', photo: { image: 'listing-photos/new-work.jpg' } },
        { name: 'tee' },
      ]);
      expect(changedColumns.menu).toEqual({
        sections: [],
        file: {
          url: 'listing-photos/new-work.jpg',
          contentType: 'image/jpeg',
          fileName: 'menu.jpg',
        },
        link: '',
      });
      expect(changedColumns.photos).toEqual({
        wide: 'listing-photos/new-story.jpg',
        d1: LISTING_PHOTO,
        d2: '',
        vibe: '',
      });
    });

    it('changes no column when no old value is still there', () => {
      const { changedColumns, replacedValues } = replaceListingSlotValues(
        LISTING_COLUMNS,
        new Map([[MEMBER_AVATAR, 'listing-photos/new.png']]),
      );
      expect(changedColumns).toEqual({});
      expect(replacedValues.size).toBe(0);
    });
  });

  describe('planForumPhotoAdoption (SEC-170)', () => {
    it('copies a legacy avatar key under the user id it names, keeping the stored form', () => {
      expect(planForumPhotoAdoption(`/files/${LEGACY_AVATAR}`)).toEqual({
        action: 'copy',
        sourceKey: LEGACY_AVATAR,
        ownerUserId: OWNER_ID,
        valuePrefix: '/files/',
      });
    });

    it('copies an owner-free member avatar key, its owner left to the registry', () => {
      expect(planForumPhotoAdoption(MEMBER_AVATAR)).toEqual({
        action: 'copy',
        sourceKey: MEMBER_AVATAR,
        ownerUserId: null,
        valuePrefix: '',
      });
    });

    it('keeps forum photos, library photos of other kinds, external URLs and empty values', () => {
      for (const value of [
        FORUM_PHOTO,
        STORY_COVER,
        WORK_IMAGE,
        `group-avatars/${OWNER_ID}/12121212-1212-4121-8121-121212121212.jpg`,
        'https://images.example.org/photo.jpg',
        '',
        null,
      ]) {
        expect(planForumPhotoAdoption(value)).toEqual({ action: 'keep' });
      }
    });
  });

  describe('runSlotPhotoRealign', () => {
    it('counts in a dry run and writes nothing', async () => {
      const ports = buildPorts({
        listCommunityPostRows: jest
          .fn()
          .mockResolvedValue([postRow(STORY_COVER), postRow(WORK_IMAGE)]),
      });
      const summary = await runSlotPhotoRealign(ports, {
        mode: 'dry-run',
        includesListings: false,
      });
      expect(summary.rowCount).toBe(2);
      expect(
        summary.valuesToRealignBySurface.get('community_posts.image'),
      ).toBe(1);
      expect(ports.copyToSlotKind).not.toHaveBeenCalled();
      expect(ports.swapRowValues).not.toHaveBeenCalled();
      expect(ports.listListingRows).not.toHaveBeenCalled();
    });

    it('copies under the key owner and swaps the row, guarded on the old value', async () => {
      const ports = buildPorts({
        listCommunityPostRows: jest
          .fn()
          .mockResolvedValue([postRow(`/files/${STORY_COVER}`)]),
      });
      const summary = await runSlotPhotoRealign(ports, {
        mode: 'apply',
        includesListings: false,
      });
      expect(ports.copyToSlotKind).toHaveBeenCalledWith(
        STORY_COVER,
        OWNER_ID,
        'work-image',
      );
      expect(ports.swapRowValues).toHaveBeenCalledWith(
        'community_posts',
        POST_ID,
        new Map([[`/files/${STORY_COVER}`, `/files/${COPY_KEY}`]]),
      );
      expect(summary.realignedBySurface.get('community_posts.image')).toBe(1);
      expect(summary.failureCount).toBe(0);
    });

    it('reads an owner-free avatar owner from the registry and skips an erased one', async () => {
      const ports = buildPorts({
        listCommunityPostRows: jest
          .fn()
          .mockResolvedValue([
            postRow(MEMBER_AVATAR),
            postRow(MEMBER_AVATAR, LISTING_ID),
          ]),
        resolveMemberAvatarOwner: jest
          .fn()
          .mockResolvedValueOnce(OWNER_ID)
          .mockResolvedValueOnce(null),
      });
      const summary = await runSlotPhotoRealign(ports, {
        mode: 'apply',
        includesListings: false,
      });
      expect(ports.copyToSlotKind).toHaveBeenCalledTimes(1);
      expect(summary.ownerlessCount).toBe(1);
    });

    it('counts a missing source and leaves its row alone', async () => {
      const ports = buildPorts({
        listCommunityPostRows: jest
          .fn()
          .mockResolvedValue([postRow(STORY_COVER)]),
        copyToSlotKind: jest.fn().mockResolvedValue(null),
      });
      const summary = await runSlotPhotoRealign(ports, {
        mode: 'apply',
        includesListings: false,
      });
      expect(summary.missingSourceCount).toBe(1);
      expect(ports.swapRowValues).not.toHaveBeenCalled();
    });

    it('discards the copy when the row changed during the run', async () => {
      const ports = buildPorts({
        listCommunityPostRows: jest
          .fn()
          .mockResolvedValue([postRow(STORY_COVER)]),
        swapRowValues: jest.fn().mockResolvedValue(new Set()),
      });
      const summary = await runSlotPhotoRealign(ports, {
        mode: 'apply',
        includesListings: false,
      });
      expect(summary.changedMeanwhileCount).toBe(1);
      expect(ports.discardCopy).toHaveBeenCalledWith(COPY_KEY);
    });

    it('counts a failed copy and keeps going', async () => {
      const ports = buildPorts({
        listCommunityPostRows: jest
          .fn()
          .mockResolvedValue([
            postRow(STORY_COVER),
            postRow(STORY_COVER, LISTING_ID),
          ]),
        copyToSlotKind: jest
          .fn()
          .mockRejectedValueOnce(new Error('socket hang up'))
          .mockResolvedValueOnce(COPY_KEY),
      });
      const summary = await runSlotPhotoRealign(ports, {
        mode: 'apply',
        includesListings: false,
      });
      expect(summary.failureCount).toBe(1);
      expect(summary.realignedBySurface.get('community_posts.image')).toBe(1);
    });

    it('copies a value shared by two listing slots once', async () => {
      const ports = buildPorts({
        listListingRows: jest.fn().mockResolvedValue([
          {
            id: LISTING_ID,
            values: listingSlotValues({
              photo_gallery: [{ image: STORY_COVER }],
              cover_photo: { image: STORY_COVER },
              shop_items: [],
              menu: null,
              photos: null,
            }),
          },
        ]),
      });
      const summary = await runSlotPhotoRealign(ports, {
        mode: 'apply',
        includesListings: true,
      });
      expect(ports.copyToSlotKind).toHaveBeenCalledTimes(1);
      expect(ports.copyToSlotKind).toHaveBeenCalledWith(
        STORY_COVER,
        OWNER_ID,
        'listing-photo',
      );
      expect(summary.realignedBySurface.get('listings.photo_gallery')).toBe(1);
      expect(summary.realignedBySurface.get('listings.cover_photo')).toBe(1);
      expect(ports.listReviewRows).toHaveBeenCalled();
    });

    it('leaves forum rows alone without --forum (SEC-170)', async () => {
      const ports = buildPorts();
      await runSlotPhotoRealign(ports, {
        mode: 'apply',
        includesListings: false,
      });
      expect(ports.listForumPostRows).not.toHaveBeenCalled();
      expect(ports.listForumPhotoRows).not.toHaveBeenCalled();
    });

    it('with --forum gives each avatar-keyed forum photo a forum photo copy under its owner (SEC-170)', async () => {
      const ports = buildPorts({
        listForumPostRows: jest
          .fn()
          .mockResolvedValue([
            forumPhotoRow(LEGACY_AVATAR, 'forum_post.image', POST_ID),
          ]),
        listForumPhotoRows: jest
          .fn()
          .mockResolvedValue([
            forumPhotoRow(
              MEMBER_AVATAR,
              'forum_post_photo.storage_key',
              FORUM_PHOTO_ROW_ID,
            ),
            forumPhotoRow(
              FORUM_PHOTO,
              'forum_post_photo.storage_key',
              LISTING_ID,
            ),
          ]),
        copyToSlotKind: jest.fn().mockResolvedValue(FORUM_COPY_KEY),
      });
      const summary = await runSlotPhotoRealign(ports, {
        mode: 'apply',
        includesListings: false,
        includesForum: true,
      });
      expect(ports.copyToSlotKind).toHaveBeenCalledTimes(2);
      expect(ports.copyToSlotKind).toHaveBeenCalledWith(
        LEGACY_AVATAR,
        OWNER_ID,
        'forum-photo',
      );
      expect(ports.resolveMemberAvatarOwner).toHaveBeenCalledWith(
        MEMBER_AVATAR,
      );
      expect(ports.copyToSlotKind).toHaveBeenCalledWith(
        MEMBER_AVATAR,
        OWNER_ID,
        'forum-photo',
      );
      expect(ports.swapRowValues).toHaveBeenCalledWith(
        'forum_post',
        POST_ID,
        new Map([[LEGACY_AVATAR, FORUM_COPY_KEY]]),
      );
      expect(ports.swapRowValues).toHaveBeenCalledWith(
        'forum_post_photo',
        FORUM_PHOTO_ROW_ID,
        new Map([[MEMBER_AVATAR, FORUM_COPY_KEY]]),
      );
      expect(summary.realignedBySurface.get('forum_post.image')).toBe(1);
      expect(
        summary.realignedBySurface.get('forum_post_photo.storage_key'),
      ).toBe(1);
      expect(summary.failureCount).toBe(0);
    });

    it('with --forum is idempotent: a re-run over realigned rows copies nothing (SEC-170)', async () => {
      const ports = buildPorts({
        listForumPhotoRows: jest
          .fn()
          .mockResolvedValue([
            forumPhotoRow(
              FORUM_COPY_KEY,
              'forum_post_photo.storage_key',
              FORUM_PHOTO_ROW_ID,
            ),
          ]),
      });
      const summary = await runSlotPhotoRealign(ports, {
        mode: 'apply',
        includesListings: false,
        includesForum: true,
      });
      expect(ports.copyToSlotKind).not.toHaveBeenCalled();
      expect(ports.swapRowValues).not.toHaveBeenCalled();
      expect(summary.valuesToRealignBySurface.size).toBe(0);
    });

    it('pages by the last id until a short page', async () => {
      const fullPage = Array.from(
        { length: REALIGN_PAGE_SIZE },
        (_unused, index) =>
          postRow(WORK_IMAGE, `row-${String(index).padStart(4, '0')}`),
      );
      const listCommunityPostRows = jest
        .fn()
        .mockResolvedValueOnce(fullPage)
        .mockResolvedValueOnce([]);
      const ports = buildPorts({ listCommunityPostRows });
      await runSlotPhotoRealign(ports, {
        mode: 'dry-run',
        includesListings: false,
      });
      expect(listCommunityPostRows).toHaveBeenNthCalledWith(
        1,
        null,
        REALIGN_PAGE_SIZE,
      );
      expect(listCommunityPostRows).toHaveBeenNthCalledWith(
        2,
        fullPage[fullPage.length - 1]?.id,
        REALIGN_PAGE_SIZE,
      );
    });

    it('reports counts only', () => {
      const lines = formatRealignSummary(
        { mode: 'apply', includesListings: false },
        {
          rowCount: 1,
          valuesToRealignBySurface: new Map([['community_posts.image', 1]]),
          realignedBySurface: new Map([['community_posts.image', 1]]),
          ownerlessCount: 0,
          missingSourceCount: 0,
          changedMeanwhileCount: 0,
          failureCount: 0,
        },
      );
      expect(lines.join('\n')).not.toContain(OWNER_ID);
      expect(lines).toContain('  community_posts.image: 1 of 1 realigned');
    });

    it('reports forum counts in a forum dry run (SEC-170)', () => {
      const lines = formatRealignSummary(
        { mode: 'dry-run', includesListings: false, includesForum: true },
        {
          rowCount: 2,
          valuesToRealignBySurface: new Map([
            ['forum_post_photo.storage_key', 2],
          ]),
          realignedBySurface: new Map(),
          ownerlessCount: 0,
          missingSourceCount: 0,
          changedMeanwhileCount: 0,
          failureCount: 0,
        },
      );
      expect(lines[0]).toBe(
        'Slot photo realign (dry run, nothing written, with forum photos)',
      );
      expect(lines).toContain('  forum_post_photo.storage_key: 2 to realign');
    });
  });
});
