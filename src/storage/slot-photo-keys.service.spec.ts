import {
  BadRequestException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { MediaCropService } from '../media-crops/media-crops.service';
import type { MemberStorageKeysService } from './member-storage-keys.service';
import { SlotPhotoKeysService } from './slot-photo-keys.service';
import type { StorageMaintenanceService } from './storage-maintenance.service';
import type { StorageService } from './storage.service';
import { UPLOAD_ERROR_CODE } from './upload-error-codes';

const REQUESTER_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_MEMBER_ID = '22222222-2222-4222-8222-222222222222';
const OBJECT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const RANDOM_SEGMENT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const OWN_STORY_COVER = `story-covers/${REQUESTER_ID}/${OBJECT_ID}.jpg`;
const FOREIGN_STORY_COVER = `story-covers/${OTHER_MEMBER_ID}/${OBJECT_ID}.jpg`;
const OWN_WORK_IMAGE = `work/${REQUESTER_ID}/${OBJECT_ID}.jpg`;
const MEMBER_AVATAR = `member-avatars/${RANDOM_SEGMENT}/${OBJECT_ID}.jpg`;
const COPIED_KEY = `work/${REQUESTER_ID}/cccccccc-cccc-4ccc-8ccc-cccccccccccc.jpg`;
const CROP = { x: 0.1, y: 0.1, width: 0.5, height: 0.5 };

describe('SlotPhotoKeysService (SEC-160)', () => {
  let storage: {
    copyObjectToOwnerAsKind: jest.Mock;
    deleteObjectByKey: jest.Mock;
  };
  let memberStorageKeys: { ownerOf: jest.Mock };
  let mediaCrops: { getMany: jest.Mock; upsert: jest.Mock; remove: jest.Mock };
  // ENG-743 / ENG-747: the orphan sweep's reference check. By default every
  // asked key is unreferenced, so a cleanup proceeds unless a test says not.
  let storageMaintenance: { areUnreferenced: jest.Mock };
  let service: SlotPhotoKeysService;

  beforeEach(() => {
    storage = {
      copyObjectToOwnerAsKind: jest.fn().mockResolvedValue(COPIED_KEY),
      deleteObjectByKey: jest.fn().mockResolvedValue(undefined),
    };
    memberStorageKeys = { ownerOf: jest.fn().mockResolvedValue(REQUESTER_ID) };
    mediaCrops = {
      getMany: jest.fn().mockResolvedValue(new Map()),
      upsert: jest.fn().mockResolvedValue(undefined),
      remove: jest.fn().mockResolvedValue(undefined),
    };
    storageMaintenance = {
      areUnreferenced: jest.fn((storageKeys: string[]) =>
        Promise.resolve({
          isDegraded: false,
          unreferencedKeys: new Set(storageKeys),
        }),
      ),
    };
    service = new SlotPhotoKeysService(
      storage as unknown as StorageService,
      memberStorageKeys as unknown as MemberStorageKeysService,
      mediaCrops as unknown as MediaCropService,
      storageMaintenance as unknown as StorageMaintenanceService,
    );
  });

  it('returns an empty value as it is', async () => {
    await expect(
      service.adoptPhotoKeyForSlot(null, 'work-image', REQUESTER_ID),
    ).resolves.toBeNull();
    await expect(
      service.adoptPhotoKeyForSlot('', 'work-image', REQUESTER_ID),
    ).resolves.toBe('');
    expect(storage.copyObjectToOwnerAsKind).not.toHaveBeenCalled();
  });

  it('copies the requester own photo of another kind to the slot kind', async () => {
    await expect(
      service.adoptPhotoKeyForSlot(OWN_STORY_COVER, 'work-image', REQUESTER_ID),
    ).resolves.toBe(COPIED_KEY);
    expect(storage.copyObjectToOwnerAsKind).toHaveBeenCalledWith(
      OWN_STORY_COVER,
      REQUESTER_ID,
      'work-image',
    );
  });

  it('mirrors the /files/ form the value arrived in', async () => {
    await expect(
      service.adoptPhotoKeyForSlot(
        `/files/${OWN_STORY_COVER}`,
        'work-image',
        REQUESTER_ID,
      ),
    ).resolves.toBe(`/files/${COPIED_KEY}`);
  });

  it('keeps a key of the slot kind, a stored value and a foreign key', async () => {
    await expect(
      service.adoptPhotoKeyForSlot(OWN_WORK_IMAGE, 'work-image', REQUESTER_ID),
    ).resolves.toBe(OWN_WORK_IMAGE);
    await expect(
      service.adoptPhotoKeyForSlot(
        OWN_STORY_COVER,
        'work-image',
        REQUESTER_ID,
        [OWN_STORY_COVER],
      ),
    ).resolves.toBe(OWN_STORY_COVER);
    await expect(
      service.adoptPhotoKeyForSlot(
        FOREIGN_STORY_COVER,
        'work-image',
        REQUESTER_ID,
      ),
    ).resolves.toBe(FOREIGN_STORY_COVER);
    expect(storage.copyObjectToOwnerAsKind).not.toHaveBeenCalled();
  });

  it('copies an owner-free member avatar key the registry gives the requester', async () => {
    await expect(
      service.adoptPhotoKeyForSlot(MEMBER_AVATAR, 'work-image', REQUESTER_ID),
    ).resolves.toBe(COPIED_KEY);
    expect(memberStorageKeys.ownerOf).toHaveBeenCalledWith(MEMBER_AVATAR);
    expect(storage.copyObjectToOwnerAsKind).toHaveBeenCalledWith(
      MEMBER_AVATAR,
      REQUESTER_ID,
      'work-image',
    );
  });

  it('keeps a member avatar key the registry gives someone else or nobody', async () => {
    memberStorageKeys.ownerOf.mockResolvedValueOnce(OTHER_MEMBER_ID);
    await expect(
      service.adoptPhotoKeyForSlot(MEMBER_AVATAR, 'work-image', REQUESTER_ID),
    ).resolves.toBe(MEMBER_AVATAR);
    memberStorageKeys.ownerOf.mockResolvedValueOnce(null);
    await expect(
      service.adoptPhotoKeyForSlot(MEMBER_AVATAR, 'work-image', REQUESTER_ID),
    ).resolves.toBe(MEMBER_AVATAR);
    expect(storage.copyObjectToOwnerAsKind).not.toHaveBeenCalled();
  });

  it('copies the source crop to the copy when the source has one', async () => {
    mediaCrops.getMany.mockResolvedValue(new Map([[OWN_STORY_COVER, CROP]]));
    await service.adoptPhotoKeyForSlot(
      OWN_STORY_COVER,
      'work-image',
      REQUESTER_ID,
    );
    expect(mediaCrops.upsert).toHaveBeenCalledWith(
      COPIED_KEY,
      REQUESTER_ID,
      CROP,
    );
  });

  it('writes no crop when the source has none', async () => {
    await service.adoptPhotoKeyForSlot(
      OWN_STORY_COVER,
      'work-image',
      REQUESTER_ID,
    );
    expect(mediaCrops.upsert).not.toHaveBeenCalled();
  });

  it('answers UPLOAD_NOT_FOUND when the source object is gone', async () => {
    storage.copyObjectToOwnerAsKind.mockRejectedValue({ name: 'NoSuchKey' });
    const refusal = service.adoptPhotoKeyForSlot(
      OWN_STORY_COVER,
      'work-image',
      REQUESTER_ID,
    );
    await expect(refusal).rejects.toBeInstanceOf(NotFoundException);
    await expect(refusal).rejects.toMatchObject({
      response: { code: UPLOAD_ERROR_CODE.UPLOAD_NOT_FOUND },
    });
  });

  it('answers UPLOAD_COPY_FAILED for a bucket or network error', async () => {
    storage.copyObjectToOwnerAsKind.mockRejectedValue(
      new Error('socket hang up'),
    );
    const refusal = service.adoptPhotoKeyForSlot(
      OWN_STORY_COVER,
      'work-image',
      REQUESTER_ID,
    );
    await expect(refusal).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(refusal).rejects.toMatchObject({
      response: { code: UPLOAD_ERROR_CODE.UPLOAD_COPY_FAILED },
    });
  });

  it('keeps the 400 of a key the copy refuses by shape', async () => {
    storage.copyObjectToOwnerAsKind.mockRejectedValue(
      new BadRequestException('Invalid storage key'),
    );
    await expect(
      service.adoptPhotoKeyForSlot(OWN_STORY_COVER, 'work-image', REQUESTER_ID),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('copyToSlotKind answers null for a missing source', async () => {
    storage.copyObjectToOwnerAsKind.mockRejectedValue({
      $metadata: { httpStatusCode: 404 },
    });
    await expect(
      service.copyToSlotKind(OWN_STORY_COVER, REQUESTER_ID, 'listing-photo'),
    ).resolves.toBeNull();
  });

  it('copyToForumPhotoKind copies an avatar to a forum photo key with its crop (SEC-170)', async () => {
    const forumPhotoKey = `forum-photos/${REQUESTER_ID}/cccccccc-cccc-4ccc-8ccc-cccccccccccc.jpg`;
    storage.copyObjectToOwnerAsKind.mockResolvedValue(forumPhotoKey);
    mediaCrops.getMany.mockResolvedValue(new Map([[MEMBER_AVATAR, CROP]]));
    await expect(
      service.copyToForumPhotoKind(MEMBER_AVATAR, REQUESTER_ID),
    ).resolves.toBe(forumPhotoKey);
    expect(storage.copyObjectToOwnerAsKind).toHaveBeenCalledWith(
      MEMBER_AVATAR,
      REQUESTER_ID,
      'forum-photo',
    );
    expect(mediaCrops.upsert).toHaveBeenCalledWith(
      forumPhotoKey,
      REQUESTER_ID,
      CROP,
    );
  });

  it('copyToForumPhotoKind answers null for a missing source and 503 for a bucket error', async () => {
    storage.copyObjectToOwnerAsKind.mockRejectedValueOnce({
      $metadata: { httpStatusCode: 404 },
    });
    await expect(
      service.copyToForumPhotoKind(MEMBER_AVATAR, REQUESTER_ID),
    ).resolves.toBeNull();
    storage.copyObjectToOwnerAsKind.mockRejectedValueOnce(
      new Error('socket hang up'),
    );
    await expect(
      service.copyToForumPhotoKind(MEMBER_AVATAR, REQUESTER_ID),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  describe('replacedPhotosSafeToDelete (ENG-743)', () => {
    it('returns the storage keys nothing references any more', async () => {
      await expect(
        service.replacedPhotosSafeToDelete([
          OWN_WORK_IMAGE,
          null,
          'https://images.example.com/photo.jpg',
        ]),
      ).resolves.toEqual([OWN_WORK_IMAGE]);
      expect(storageMaintenance.areUnreferenced).toHaveBeenCalledWith([
        OWN_WORK_IMAGE,
      ]);
    });

    it('keeps a photo another post or forum post still shows', async () => {
      storageMaintenance.areUnreferenced.mockResolvedValue({
        isDegraded: false,
        unreferencedKeys: new Set<string>(),
      });
      await expect(
        service.replacedPhotosSafeToDelete([OWN_WORK_IMAGE]),
      ).resolves.toEqual([]);
    });

    it('keeps every photo when the reference check is degraded', async () => {
      storageMaintenance.areUnreferenced.mockResolvedValue({
        isDegraded: true,
        unreferencedKeys: new Set<string>(),
      });
      await expect(
        service.replacedPhotosSafeToDelete([OWN_WORK_IMAGE]),
      ).resolves.toEqual([]);
    });

    it('keeps every photo when the reference check throws', async () => {
      storageMaintenance.areUnreferenced.mockRejectedValue(
        new Error('connection terminated'),
      );
      await expect(
        service.replacedPhotosSafeToDelete([OWN_WORK_IMAGE]),
      ).resolves.toEqual([]);
    });

    it('skips the check when no value is a storage key', async () => {
      await expect(
        service.replacedPhotosSafeToDelete([null, '', 'plain text']),
      ).resolves.toEqual([]);
      expect(storageMaintenance.areUnreferenced).not.toHaveBeenCalled();
    });
  });

  describe('discardSlotPhotoCopies (ENG-747)', () => {
    it('deletes the copy and its crop row', async () => {
      await service.discardSlotPhotoCopies([`/files/${COPIED_KEY}`]);
      expect(storage.deleteObjectByKey).toHaveBeenCalledWith(COPIED_KEY);
      expect(mediaCrops.remove).toHaveBeenCalledWith(COPIED_KEY);
    });

    it('keeps a copy something references', async () => {
      storageMaintenance.areUnreferenced.mockResolvedValue({
        isDegraded: false,
        unreferencedKeys: new Set<string>(),
      });
      await service.discardSlotPhotoCopies([COPIED_KEY]);
      expect(storage.deleteObjectByKey).not.toHaveBeenCalled();
      expect(mediaCrops.remove).not.toHaveBeenCalled();
    });

    it('never throws when the bucket delete fails', async () => {
      storage.deleteObjectByKey.mockRejectedValue(new Error('socket hang up'));
      await expect(
        service.discardSlotPhotoCopies([COPIED_KEY]),
      ).resolves.toBeUndefined();
    });

    it('does nothing for an empty list', async () => {
      await service.discardSlotPhotoCopies([]);
      expect(storageMaintenance.areUnreferenced).not.toHaveBeenCalled();
      expect(storage.deleteObjectByKey).not.toHaveBeenCalled();
    });
  });
});
