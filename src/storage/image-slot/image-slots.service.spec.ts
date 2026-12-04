import { HttpException } from '@nestjs/common';
import { PLATFORM_ERROR_CODE } from '../../common/coded-error';
import { UPLOAD_ERROR_CODE } from '../upload-error-codes';
import { IMAGE_SLOT_POLICIES } from './image-slot-policy';
import { ImageSlots } from './image-slots.service';
import { InMemoryImageSlotStore } from './in-memory-image-slot-store';

const REQUESTER_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_MEMBER_ID = '22222222-2222-4222-8222-222222222222';
const OBJECT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SECOND_OBJECT_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const RANDOM_SEGMENT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const UUID_PATTERN =
  '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

const OWN_STORY_COVER = `story-covers/${REQUESTER_ID}/${OBJECT_ID}.jpg`;
const FOREIGN_STORY_COVER = `story-covers/${OTHER_MEMBER_ID}/${OBJECT_ID}.jpg`;
const OWN_WORK_IMAGE = `work/${REQUESTER_ID}/${OBJECT_ID}.jpg`;
const SECOND_OWN_WORK_IMAGE = `work/${REQUESTER_ID}/${SECOND_OBJECT_ID}.jpg`;
const OWN_LISTING_PHOTO = `listing-photos/${REQUESTER_ID}/${OBJECT_ID}.jpg`;
const OWN_MESSAGE_IMAGE = `message-images/${REQUESTER_ID}/${OBJECT_ID}.jpg`;
const MEMBER_AVATAR = `member-avatars/${RANDOM_SEGMENT}/${OBJECT_ID}.jpg`;
const PERSONA_KEY = `persona/${RANDOM_SEGMENT}/${OBJECT_ID}.jpg`;
const VJ_THUMBNAIL = `vj-thumbnails/${RANDOM_SEGMENT}/${OBJECT_ID}.webp`;
const CROP = { x: 0.1, y: 0.2, width: 0.5, height: 0.5, aspect: '1:1' };

const NOT_YOURS_SENTENCE = 'Referenced upload does not belong to you';
const COPIED_WORK_IMAGE = new RegExp(
  `^work/${REQUESTER_ID}/${UUID_PATTERN}\\.jpg$`,
);

/** The HTTP refusal `pending` rejects with; fails the test when it resolves. */
async function refusalOf(pending: Promise<unknown>): Promise<HttpException> {
  try {
    await pending;
  } catch (error) {
    if (error instanceof HttpException) {
      return error;
    }
    throw error;
  }
  throw new Error('Expected the image slot to refuse the value');
}

describe('ImageSlots', () => {
  let store: InMemoryImageSlotStore;
  let imageSlots: ImageSlots;

  beforeEach(() => {
    store = new InMemoryImageSlotStore();
    imageSlots = new ImageSlots(store);
  });

  describe('empty and stored values', () => {
    it('passes an empty value through every policy without copying', async () => {
      const write = imageSlots.begin(REQUESTER_ID);
      await expect(
        write.accept(null, [], IMAGE_SLOT_POLICIES['community-post-photo']),
      ).resolves.toBeNull();
      await expect(
        write.accept('', [], IMAGE_SLOT_POLICIES['listing-review-photo']),
      ).resolves.toBe('');
      await expect(
        write.accept(undefined, [], IMAGE_SLOT_POLICIES['listing-cover']),
      ).resolves.toBeUndefined();
      await expect(
        imageSlots.accept(
          REQUESTER_ID,
          null,
          [],
          IMAGE_SLOT_POLICIES['persona-image'],
        ),
      ).resolves.toBeNull();
      expect(store.copiedKeys).toEqual([]);
    });

    it('keeps a stored value sent back as a bare key or a /files URL', async () => {
      store.seedObject(OWN_STORY_COVER);
      const write = imageSlots.begin(REQUESTER_ID);
      await expect(
        write.accept(
          OWN_STORY_COVER,
          [OWN_STORY_COVER],
          IMAGE_SLOT_POLICIES['community-post-photo'],
        ),
      ).resolves.toBe(OWN_STORY_COVER);
      await expect(
        write.accept(
          `/files/${OWN_STORY_COVER}`,
          [OWN_STORY_COVER],
          IMAGE_SLOT_POLICIES['community-post-photo'],
        ),
      ).resolves.toBe(`/files/${OWN_STORY_COVER}`);
      expect(store.copiedKeys).toEqual([]);
    });
  });

  describe('copy on write', () => {
    it('copies the requester own legacy photo of another kind for a community post, with its crop', async () => {
      store.seedObject(OWN_STORY_COVER, CROP);
      const write = imageSlots.begin(REQUESTER_ID);

      const storedValue = await write.accept(
        OWN_STORY_COVER,
        [],
        IMAGE_SLOT_POLICIES['community-post-photo'],
      );

      expect(storedValue).toMatch(COPIED_WORK_IMAGE);
      expect(store.copiedKeys).toEqual([storedValue]);
      expect(store.cropOf(String(storedValue))).toEqual(CROP);
      expect(store.hasObject(OWN_STORY_COVER)).toBe(true);
    });

    it('keeps the /files form of the value it copies', async () => {
      store.seedObject(OWN_STORY_COVER);
      const write = imageSlots.begin(REQUESTER_ID);

      const storedValue = await write.accept(
        `/files/${OWN_STORY_COVER}`,
        [],
        IMAGE_SLOT_POLICIES['community-post-photo'],
      );

      expect(storedValue).toBe(`/files/${store.copiedKeys[0]}`);
    });

    it('copies a member avatar key the registry gives the requester', async () => {
      store.seedObject(MEMBER_AVATAR);
      store.registerMemberKey(MEMBER_AVATAR, REQUESTER_ID);
      const write = imageSlots.begin(REQUESTER_ID);

      const storedValue = await write.accept(
        MEMBER_AVATAR,
        [],
        IMAGE_SLOT_POLICIES['community-post-photo'],
      );

      expect(storedValue).toMatch(COPIED_WORK_IMAGE);
    });

    it('copies one value sent to two slots of one write once', async () => {
      store.seedObject(OWN_STORY_COVER);
      const write = imageSlots.begin(REQUESTER_ID);

      const galleryValue = await write.accept(
        OWN_STORY_COVER,
        [],
        IMAGE_SLOT_POLICIES['listing-photo'],
      );
      const shopItemValue = await write.accept(
        OWN_STORY_COVER,
        [],
        IMAGE_SLOT_POLICIES['listing-photo'],
      );

      expect(shopItemValue).toBe(galleryValue);
      expect(store.copiedKeys).toHaveLength(1);
    });

    it('answers 404 UPLOAD_NOT_FOUND when the library photo is gone', async () => {
      const refusal = await refusalOf(
        imageSlots
          .begin(REQUESTER_ID)
          .accept(
            OWN_STORY_COVER,
            [],
            IMAGE_SLOT_POLICIES['community-post-photo'],
          ),
      );

      expect(refusal.getStatus()).toBe(404);
      expect(refusal.getResponse()).toEqual({
        code: UPLOAD_ERROR_CODE.UPLOAD_NOT_FOUND,
        message: 'The photo chosen from your library is no longer stored',
      });
    });

    it('answers 503 UPLOAD_COPY_FAILED on a transient copy failure and discards the earlier copies', async () => {
      store.seedObject(OWN_STORY_COVER);
      store.seedObject(OWN_WORK_IMAGE);
      const write = imageSlots.begin(REQUESTER_ID);
      const firstCopy = await write.accept(
        OWN_STORY_COVER,
        [],
        IMAGE_SLOT_POLICIES['listing-photo'],
      );
      store.failNextCopy('transient');

      const refusal = await refusalOf(
        write.accept(OWN_WORK_IMAGE, [], IMAGE_SLOT_POLICIES['listing-cover']),
      );

      expect(refusal.getStatus()).toBe(503);
      expect(refusal.getResponse()).toMatchObject({
        code: UPLOAD_ERROR_CODE.UPLOAD_COPY_FAILED,
      });
      expect(store.deletedKeys).toEqual([firstCopy]);
      expect(store.hasObject(String(firstCopy))).toBe(false);
    });
  });

  describe('ownership', () => {
    it('refuses a foreign legacy key with the plain 403 sentence under member ownership', async () => {
      store.seedObject(FOREIGN_STORY_COVER);

      const refusal = await refusalOf(
        imageSlots
          .begin(REQUESTER_ID)
          .accept(
            FOREIGN_STORY_COVER,
            [],
            IMAGE_SLOT_POLICIES['community-post-photo'],
          ),
      );

      expect(refusal.getStatus()).toBe(403);
      expect(refusal.getResponse()).toMatchObject({
        message: NOT_YOURS_SENTENCE,
      });
      expect(refusal.getResponse()).not.toHaveProperty('code');
      expect(store.copiedKeys).toEqual([]);
    });

    it('refuses a member avatar key another member owns with UPLOAD_NOT_YOURS', async () => {
      store.seedObject(MEMBER_AVATAR);
      store.registerMemberKey(MEMBER_AVATAR, OTHER_MEMBER_ID);

      const refusal = await refusalOf(
        imageSlots
          .begin(REQUESTER_ID)
          .accept(
            MEMBER_AVATAR,
            [],
            IMAGE_SLOT_POLICIES['community-post-photo'],
          ),
      );

      expect(refusal.getStatus()).toBe(403);
      expect(refusal.getResponse()).toEqual({
        code: PLATFORM_ERROR_CODE.UPLOAD_NOT_YOURS,
        message: NOT_YOURS_SENTENCE,
      });
    });

    it('refuses a member avatar key no registry row names', async () => {
      store.seedObject(MEMBER_AVATAR);

      const refusal = await refusalOf(
        imageSlots.accept(
          REQUESTER_ID,
          MEMBER_AVATAR,
          [],
          IMAGE_SLOT_POLICIES['shared-image'],
        ),
      );

      expect(refusal.getStatus()).toBe(403);
      expect(refusal.getResponse()).toMatchObject({
        code: PLATFORM_ERROR_CODE.UPLOAD_NOT_YOURS,
      });
    });

    it('refuses a member avatar key whose owner was erased', async () => {
      store.registerMemberKey(MEMBER_AVATAR, null);

      const refusal = await refusalOf(
        imageSlots.accept(
          REQUESTER_ID,
          MEMBER_AVATAR,
          [],
          IMAGE_SLOT_POLICIES['shared-image'],
        ),
      );

      expect(refusal.getStatus()).toBe(403);
    });

    it('accepts a member avatar key the slot already stores', async () => {
      await expect(
        imageSlots.accept(
          REQUESTER_ID,
          MEMBER_AVATAR,
          [MEMBER_AVATAR],
          IMAGE_SLOT_POLICIES['shared-image'],
        ),
      ).resolves.toBe(MEMBER_AVATAR);
    });

    it('refuses a persona key the slot does not store', async () => {
      const sharedRefusal = await refusalOf(
        imageSlots.accept(
          REQUESTER_ID,
          PERSONA_KEY,
          [],
          IMAGE_SLOT_POLICIES['shared-image'],
        ),
      );
      const personaRefusal = await refusalOf(
        imageSlots.accept(
          REQUESTER_ID,
          PERSONA_KEY,
          [],
          IMAGE_SLOT_POLICIES['persona-image'],
        ),
      );

      for (const refusal of [sharedRefusal, personaRefusal]) {
        expect(refusal.getStatus()).toBe(403);
        expect(refusal.getResponse()).toMatchObject({
          message: NOT_YOURS_SENTENCE,
        });
        expect(refusal.getResponse()).not.toHaveProperty('code');
      }
    });

    it('accepts a persona key from a persona the requester co-owns under persona-image', async () => {
      store.addPersonaMember(PERSONA_KEY, REQUESTER_ID);

      await expect(
        imageSlots.accept(
          REQUESTER_ID,
          PERSONA_KEY,
          [],
          IMAGE_SLOT_POLICIES['persona-image'],
        ),
      ).resolves.toBe(PERSONA_KEY);
    });

    it('passes a VJ key, which names no member, under member ownership', async () => {
      await expect(
        imageSlots.accept(
          REQUESTER_ID,
          VJ_THUMBNAIL,
          [],
          IMAGE_SLOT_POLICIES['shared-image'],
        ),
      ).resolves.toBe(VJ_THUMBNAIL);
    });

    it('runs no ownership call for an unchecked policy', async () => {
      store.seedObject(FOREIGN_STORY_COVER);

      await expect(
        imageSlots
          .begin(REQUESTER_ID)
          .accept(
            FOREIGN_STORY_COVER,
            [],
            IMAGE_SLOT_POLICIES['listing-review-photo'],
          ),
      ).resolves.toBe(FOREIGN_STORY_COVER);
      expect(store.copiedKeys).toEqual([]);
    });
  });

  describe('public photo rule', () => {
    it('refuses a message image key with 400 UPLOAD_NOT_PUBLIC_PHOTO', async () => {
      const refusal = await refusalOf(
        imageSlots.accept(
          REQUESTER_ID,
          OWN_MESSAGE_IMAGE,
          [],
          IMAGE_SLOT_POLICIES['public-photo'],
        ),
      );

      expect(refusal.getStatus()).toBe(400);
      expect(refusal.getResponse()).toMatchObject({
        code: UPLOAD_ERROR_CODE.UPLOAD_NOT_PUBLIC_PHOTO,
      });
    });

    it('refuses an owned member avatar key saved as sent and accepts it where it is copied', async () => {
      store.seedObject(MEMBER_AVATAR);
      store.registerMemberKey(MEMBER_AVATAR, REQUESTER_ID);

      const refusal = await refusalOf(
        imageSlots.accept(
          REQUESTER_ID,
          MEMBER_AVATAR,
          [],
          IMAGE_SLOT_POLICIES['public-photo'],
        ),
      );
      expect(refusal.getStatus()).toBe(400);

      await expect(
        imageSlots
          .begin(REQUESTER_ID)
          .accept(
            MEMBER_AVATAR,
            [],
            IMAGE_SLOT_POLICIES['community-post-photo'],
          ),
      ).resolves.toMatch(COPIED_WORK_IMAGE);
    });
  });

  describe('commit', () => {
    it('discards the copies of a failed save and rethrows the save error unchanged', async () => {
      store.seedObject(OWN_STORY_COVER);
      const write = imageSlots.begin(REQUESTER_ID);
      const copiedValue = await write.accept(
        OWN_STORY_COVER,
        [],
        IMAGE_SLOT_POLICIES['community-post-photo'],
      );
      const saveError = new Error('duplicate review');

      await expect(write.commit(() => Promise.reject(saveError))).rejects.toBe(
        saveError,
      );

      expect(store.deletedKeys).toEqual([copiedValue]);
      expect(store.hasObject(String(copiedValue))).toBe(false);
      expect(store.cropOf(String(copiedValue))).toBeUndefined();
    });

    it('retires a replaced photo of the slot kind that nothing else shows', async () => {
      store.seedObject(OWN_WORK_IMAGE);
      store.seedObject(SECOND_OWN_WORK_IMAGE);
      const write = imageSlots.begin(REQUESTER_ID);
      const storedValue = await write.accept(
        SECOND_OWN_WORK_IMAGE,
        [OWN_WORK_IMAGE],
        IMAGE_SLOT_POLICIES['community-post-photo'],
      );

      await expect(write.commit(() => Promise.resolve('saved'))).resolves.toBe(
        'saved',
      );

      expect(storedValue).toBe(SECOND_OWN_WORK_IMAGE);
      expect(store.deletedKeys).toEqual([OWN_WORK_IMAGE]);
    });

    it('retires a review photo cleared by the edit', async () => {
      store.seedObject(OWN_LISTING_PHOTO);
      const write = imageSlots.begin(REQUESTER_ID);
      await write.accept(
        '',
        [OWN_LISTING_PHOTO],
        IMAGE_SLOT_POLICIES['listing-review-photo'],
      );

      await write.commit(() => Promise.resolve(undefined));

      expect(store.deletedKeys).toEqual([OWN_LISTING_PHOTO]);
    });

    it('keeps a replaced photo another row still shows', async () => {
      store.seedObject(OWN_WORK_IMAGE);
      store.markReferenced(OWN_WORK_IMAGE);
      const write = imageSlots.begin(REQUESTER_ID);
      await write.accept(
        SECOND_OWN_WORK_IMAGE,
        [OWN_WORK_IMAGE],
        IMAGE_SLOT_POLICIES['community-post-photo'],
      );

      await write.commit(() => Promise.resolve(undefined));

      expect(store.deletedKeys).toEqual([]);
    });

    it('keeps a replaced library photo of another kind', async () => {
      store.seedObject(OWN_STORY_COVER);
      const write = imageSlots.begin(REQUESTER_ID);
      await write.accept(
        OWN_WORK_IMAGE,
        [OWN_STORY_COVER],
        IMAGE_SLOT_POLICIES['community-post-photo'],
      );

      await write.commit(() => Promise.resolve(undefined));

      expect(store.deletedKeys).toEqual([]);
      expect(store.hasObject(OWN_STORY_COVER)).toBe(true);
    });

    it('keeps everything when the reference check is degraded', async () => {
      store.seedObject(OWN_WORK_IMAGE);
      store.seedObject(OWN_STORY_COVER);
      store.degradeReferenceCheck();

      const replacingWrite = imageSlots.begin(REQUESTER_ID);
      await replacingWrite.accept(
        SECOND_OWN_WORK_IMAGE,
        [OWN_WORK_IMAGE],
        IMAGE_SLOT_POLICIES['community-post-photo'],
      );
      await replacingWrite.commit(() => Promise.resolve(undefined));

      const failingWrite = imageSlots.begin(REQUESTER_ID);
      const copiedValue = await failingWrite.accept(
        OWN_STORY_COVER,
        [],
        IMAGE_SLOT_POLICIES['community-post-photo'],
      );
      const saveError = new Error('rolled back');
      await expect(
        failingWrite.commit(() => Promise.reject(saveError)),
      ).rejects.toBe(saveError);

      expect(store.deletedKeys).toEqual([]);
      expect(store.hasObject(OWN_WORK_IMAGE)).toBe(true);
      expect(store.hasObject(String(copiedValue))).toBe(true);
    });

    it('retires values a multi-slot diff hands to retireOnCommit', async () => {
      store.seedObject(OWN_LISTING_PHOTO);
      const write = imageSlots.begin(REQUESTER_ID);
      write.retireOnCommit([OWN_LISTING_PHOTO, null], 'listing-photo');

      await write.commit(() => Promise.resolve(undefined));

      expect(store.deletedKeys).toEqual([OWN_LISTING_PHOTO]);
    });

    it('accepts a value while the save runs and discards its copy when the save fails', async () => {
      store.seedObject(OWN_STORY_COVER);
      const write = imageSlots.begin(REQUESTER_ID);
      const saveError = new Error('commit failed');
      let copiedInsideSave: string | null | undefined;

      await expect(
        write.commit(async () => {
          copiedInsideSave = await write.accept(
            OWN_STORY_COVER,
            [],
            IMAGE_SLOT_POLICIES['listing-photo'],
          );
          throw saveError;
        }),
      ).rejects.toBe(saveError);

      expect(store.copiedKeys).toEqual([copiedInsideSave]);
      expect(store.deletedKeys).toEqual([copiedInsideSave]);
    });

    it('retires values registered while the save runs once it commits', async () => {
      store.seedObject(OWN_LISTING_PHOTO);
      const write = imageSlots.begin(REQUESTER_ID);

      await write.commit(() => {
        write.retireOnCommit([OWN_LISTING_PHOTO], 'listing-photo');
        return Promise.resolve(undefined);
      });

      expect(store.deletedKeys).toEqual([OWN_LISTING_PHOTO]);
    });

    it('refuses a second commit while the first save runs', async () => {
      const write = imageSlots.begin(REQUESTER_ID);
      let secondCommit: Promise<unknown> | undefined;

      await write.commit(() => {
        secondCommit = write.commit(() => Promise.resolve(undefined));
        return Promise.resolve(undefined);
      });

      await expect(secondCommit).rejects.toThrow(Error);
    });

    it('throws when accept or commit is called after commit', async () => {
      const write = imageSlots.begin(REQUESTER_ID);
      await write.commit(() => Promise.resolve(undefined));

      await expect(
        write.accept(
          OWN_WORK_IMAGE,
          [],
          IMAGE_SLOT_POLICIES['community-post-photo'],
        ),
      ).rejects.toThrow(Error);
      await expect(
        write.commit(() => Promise.resolve(undefined)),
      ).rejects.toThrow(Error);
    });
  });

  // F10: the profile avatar retire runs on the image slot module.
  describe('profile-avatar', () => {
    const LEGACY_AVATAR = `avatars/${REQUESTER_ID}/${OBJECT_ID}.jpg`;

    it('stores the new avatar as sent and retires the replaced legacy avatar after commit', async () => {
      store.seedObject(LEGACY_AVATAR);
      store.registerMemberKey(MEMBER_AVATAR, REQUESTER_ID);
      const write = imageSlots.begin(REQUESTER_ID);
      const storedValue = await write.accept(
        MEMBER_AVATAR,
        [LEGACY_AVATAR],
        IMAGE_SLOT_POLICIES['profile-avatar'],
      );

      await write.commit(() => Promise.resolve(undefined));

      expect(storedValue).toBe(MEMBER_AVATAR);
      expect(store.copiedKeys).toEqual([]);
      expect(store.deletedKeys).toEqual([LEGACY_AVATAR]);
      expect(store.hasObject(LEGACY_AVATAR)).toBe(false);
    });

    it('retires a cleared member avatar and forgets its registry row and crop', async () => {
      store.seedObject(MEMBER_AVATAR, CROP);
      store.registerMemberKey(MEMBER_AVATAR, REQUESTER_ID);
      const write = imageSlots.begin(REQUESTER_ID);
      await write.accept(
        null,
        [MEMBER_AVATAR],
        IMAGE_SLOT_POLICIES['profile-avatar'],
      );

      await write.commit(() => Promise.resolve(undefined));

      expect(store.deletedKeys).toEqual([MEMBER_AVATAR]);
      expect(store.hasRegistryRow(MEMBER_AVATAR)).toBe(false);
      expect(store.cropOf(MEMBER_AVATAR)).toBeUndefined();
    });

    it('keeps a replaced avatar another row still shows, with its registry row', async () => {
      store.seedObject(MEMBER_AVATAR);
      store.registerMemberKey(MEMBER_AVATAR, REQUESTER_ID);
      store.markReferenced(MEMBER_AVATAR);
      const write = imageSlots.begin(REQUESTER_ID);
      await write.accept(
        null,
        [MEMBER_AVATAR],
        IMAGE_SLOT_POLICIES['profile-avatar'],
      );

      await write.commit(() => Promise.resolve(undefined));

      expect(store.deletedKeys).toEqual([]);
      expect(store.hasRegistryRow(MEMBER_AVATAR)).toBe(true);
    });

    it('keeps the avatar the save resends, in either form', async () => {
      store.seedObject(MEMBER_AVATAR);
      const write = imageSlots.begin(REQUESTER_ID);
      await write.accept(
        `/files/${MEMBER_AVATAR}`,
        [MEMBER_AVATAR],
        IMAGE_SLOT_POLICIES['profile-avatar'],
      );

      await write.commit(() => Promise.resolve(undefined));

      expect(store.deletedKeys).toEqual([]);
    });

    it('retires nothing when the save fails, and rethrows the save error', async () => {
      store.seedObject(LEGACY_AVATAR);
      const write = imageSlots.begin(REQUESTER_ID);
      await write.accept(
        null,
        [LEGACY_AVATAR],
        IMAGE_SLOT_POLICIES['profile-avatar'],
      );
      const saveError = new Error('profile save failed');

      await expect(write.commit(() => Promise.reject(saveError))).rejects.toBe(
        saveError,
      );

      expect(store.deletedKeys).toEqual([]);
      expect(store.hasObject(LEGACY_AVATAR)).toBe(true);
    });
  });

  it('throws when accept is given a policy that copies or retires', async () => {
    await expect(
      imageSlots.accept(
        REQUESTER_ID,
        OWN_WORK_IMAGE,
        [],
        IMAGE_SLOT_POLICIES['community-post-photo'],
      ),
    ).rejects.toThrow(Error);
    await expect(
      imageSlots.accept(
        REQUESTER_ID,
        OWN_WORK_IMAGE,
        [],
        IMAGE_SLOT_POLICIES['listing-photo'],
      ),
    ).rejects.toThrow(Error);
  });
});
