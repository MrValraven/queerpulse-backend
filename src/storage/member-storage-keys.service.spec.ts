import { BadRequestException } from '@nestjs/common';
import { In, Repository } from 'typeorm';
import { MemberStorageKey } from './entities/member-storage-key.entity';
import {
  MEMBER_KEY_OWNER_MEMO_LIMIT,
  clearMemberKeyOwners,
  forgetMemberKeyOwners,
  getMemberKeyOwner,
  memberKeyOwnerMemoSize,
  rememberMemberKeyOwners,
  setMemberKeyOwner,
} from './member-storage-key-owners';
import {
  MemberStorageKeysService,
  findMemberKeyOwners,
} from './member-storage-keys.service';
import { StorageService } from './storage.service';

const OWNER_ID = '6a000000-0000-4000-8000-000000000001';
const OTHER_ID = '6a000000-0000-4000-8000-000000000002';
const KEY =
  'member-avatars/11111111-2222-4333-8444-555555555555/66666666-7777-4888-9999-000000000000.jpg';
const SECOND_KEY =
  'member-avatars/11111111-2222-4333-8444-555555555556/66666666-7777-4888-9999-000000000001.png';
const LEGACY_KEY = `avatars/${OWNER_ID}/66666666-7777-4888-9999-000000000002.jpg`;
const PERSONA_KEY =
  'persona/11111111-2222-4333-8444-555555555555/66666666-7777-4888-9999-000000000000.jpg';

describe('MemberStorageKeysService', () => {
  let registry: {
    query: jest.Mock;
    insert: jest.Mock;
    find: jest.Mock;
    delete: jest.Mock;
  };
  let storage: {
    presignMemberAvatarUpload: jest.Mock;
    describeObject: jest.Mock;
  };
  let service: MemberStorageKeysService;

  beforeEach(() => {
    clearMemberKeyOwners();
    registry = {
      query: jest.fn().mockResolvedValue([]),
      insert: jest.fn().mockResolvedValue(undefined),
      find: jest.fn().mockResolvedValue([]),
      delete: jest.fn().mockResolvedValue(undefined),
    };
    storage = {
      presignMemberAvatarUpload: jest.fn().mockResolvedValue({
        uploadUrl: 'https://bucket.example/put',
        key: KEY,
        expiresIn: 300,
      }),
      describeObject: jest.fn(),
    };
    service = new MemberStorageKeysService(
      storage as unknown as StorageService,
      registry as unknown as Repository<MemberStorageKey>,
    );
  });

  describe('presignAvatar', () => {
    const presign = () =>
      service.presignAvatar(OWNER_ID, {
        contentType: 'image/jpeg',
        byteSize: 2048,
      });

    it('presigns, registers the key to the caller and remembers the owner', async () => {
      const presigned = await presign();

      expect(presigned.key).toBe(KEY);
      expect(storage.presignMemberAvatarUpload).toHaveBeenCalledWith({
        contentType: 'image/jpeg',
        byteSize: 2048,
      });
      expect(registry.insert).toHaveBeenCalledWith({
        storageKey: KEY,
        userId: OWNER_ID,
        uploadKind: 'avatar',
        legacyKey: null,
      });
      expect(getMemberKeyOwner(KEY)).toBe(OWNER_ID);
    });

    it('writes nothing when the presign is refused', async () => {
      storage.presignMemberAvatarUpload.mockRejectedValue(
        new BadRequestException('File too large for avatar'),
      );

      await expect(presign()).rejects.toBeInstanceOf(BadRequestException);
      expect(registry.insert).not.toHaveBeenCalled();
      expect(getMemberKeyOwner(KEY)).toBeUndefined();
    });

    it('fails, and remembers nothing, when the registry insert fails', async () => {
      registry.insert.mockRejectedValue(new Error('insert failed'));

      await expect(presign()).rejects.toThrow('insert failed');
      expect(getMemberKeyOwner(KEY)).toBeUndefined();
    });
  });

  describe('ownerOf', () => {
    it('reads the registry once on a memo miss, then answers from the memo', async () => {
      registry.query.mockResolvedValue([
        { storage_key: KEY, user_id: OWNER_ID },
      ]);

      await expect(service.ownerOf(KEY)).resolves.toBe(OWNER_ID);
      await expect(service.ownerOf(KEY)).resolves.toBe(OWNER_ID);

      expect(registry.query).toHaveBeenCalledTimes(1);
      expect(registry.query).toHaveBeenCalledWith(
        expect.stringContaining('"member_storage_keys"'),
        [[KEY]],
      );
    });

    it('answers null for an unregistered key and never remembers it', async () => {
      await expect(service.ownerOf(KEY)).resolves.toBeNull();
      await expect(service.ownerOf(KEY)).resolves.toBeNull();

      expect(registry.query).toHaveBeenCalledTimes(2);
      expect(getMemberKeyOwner(KEY)).toBeUndefined();
    });

    it('answers null for a row whose owner was erased', async () => {
      registry.query.mockResolvedValue([{ storage_key: KEY, user_id: null }]);

      await expect(service.ownerOf(KEY)).resolves.toBeNull();
      expect(getMemberKeyOwner(KEY)).toBeNull();
    });

    it('answers null without a query for any other key', async () => {
      await expect(service.ownerOf(LEGACY_KEY)).resolves.toBeNull();
      await expect(service.ownerOf(PERSONA_KEY)).resolves.toBeNull();
      expect(registry.query).not.toHaveBeenCalled();
    });
  });

  describe('resolveOwnerId', () => {
    it('reads a legacy key from its segment, with no query', async () => {
      await expect(service.resolveOwnerId(LEGACY_KEY)).resolves.toBe(OWNER_ID);
      expect(registry.query).not.toHaveBeenCalled();
    });

    it('reads an owner-free key from the registry', async () => {
      registry.query.mockResolvedValue([
        { storage_key: KEY, user_id: OWNER_ID },
      ]);
      await expect(service.resolveOwnerId(KEY)).resolves.toBe(OWNER_ID);
    });

    it('answers null for a key no member owns', async () => {
      await expect(service.resolveOwnerId(PERSONA_KEY)).resolves.toBeNull();
      await expect(
        service.resolveOwnerId('https://example.com/a.jpg'),
      ).resolves.toBeNull();
      expect(registry.query).not.toHaveBeenCalled();
    });
  });

  describe('ownersOf', () => {
    it('maps registered owned keys in one read, leaving out others', async () => {
      registry.query.mockResolvedValue([
        { storage_key: KEY, user_id: OWNER_ID },
        { storage_key: SECOND_KEY, user_id: null },
      ]);

      const owners = await service.ownersOf([
        KEY,
        SECOND_KEY,
        LEGACY_KEY,
        PERSONA_KEY,
      ]);

      expect(owners).toEqual(new Map([[KEY, OWNER_ID]]));
      expect(registry.query).toHaveBeenCalledTimes(1);
      expect(registry.query).toHaveBeenCalledWith(expect.any(String), [
        [KEY, SECOND_KEY],
      ]);
      expect(getMemberKeyOwner(KEY)).toBe(OWNER_ID);
      expect(getMemberKeyOwner(SECOND_KEY)).toBeNull();
    });
  });

  describe('findServingRegistration', () => {
    it("answers the owner and the owner's status from one read", async () => {
      registry.query.mockResolvedValue([
        { user_id: OWNER_ID, owner_status: 'suspended' },
      ]);

      await expect(service.findServingRegistration(KEY)).resolves.toEqual({
        userId: OWNER_ID,
        ownerStatus: 'suspended',
      });
      expect(registry.query).toHaveBeenCalledWith(
        expect.stringContaining('LEFT JOIN "users"'),
        [KEY],
      );
    });

    it('answers null when no row names the key', async () => {
      await expect(service.findServingRegistration(KEY)).resolves.toBeNull();
    });
  });

  describe('listKeysOf and listObjectsOf', () => {
    it('lists the keys registered to a member', async () => {
      registry.find.mockResolvedValue([{ storageKey: KEY }]);

      await expect(service.listKeysOf(OWNER_ID)).resolves.toEqual([KEY]);
      expect(registry.find).toHaveBeenCalledWith({
        where: { userId: OWNER_ID },
        select: { storageKey: true },
      });
    });

    it('describes each registered object, skipping missing ones', async () => {
      registry.find.mockResolvedValue([
        { storageKey: KEY, uploadKind: 'avatar', legacyKey: LEGACY_KEY },
        { storageKey: SECOND_KEY, uploadKind: 'avatar', legacyKey: null },
      ]);
      storage.describeObject.mockImplementation((key: string) =>
        Promise.resolve(
          key === KEY
            ? { key, size: 10, lastModified: '2026-12-02T00:00:00.000Z' }
            : null,
        ),
      );

      await expect(service.listObjectsOf(OWNER_ID)).resolves.toEqual([
        {
          key: KEY,
          size: 10,
          lastModified: '2026-12-02T00:00:00.000Z',
          uploadKind: 'avatar',
          legacyKey: LEGACY_KEY,
        },
      ]);
    });
  });

  describe('forgetDeletedKeys', () => {
    it('drops rows, crops and memo entries of owner-free keys only', async () => {
      setMemberKeyOwner(KEY, OWNER_ID);

      await service.forgetDeletedKeys([KEY, KEY, LEGACY_KEY, PERSONA_KEY]);

      expect(registry.delete).toHaveBeenCalledWith({ storageKey: In([KEY]) });
      expect(registry.query).toHaveBeenCalledWith(
        expect.stringContaining('DELETE FROM "media_crops"'),
        [[KEY]],
      );
      expect(getMemberKeyOwner(KEY)).toBeUndefined();
    });

    it('does nothing when no owner-free key is given', async () => {
      await service.forgetDeletedKeys([LEGACY_KEY]);
      expect(registry.delete).not.toHaveBeenCalled();
      expect(registry.query).not.toHaveBeenCalled();
    });
  });
});

describe('findMemberKeyOwners', () => {
  it('runs no query when no owner-free key is given', async () => {
    const querySource = { query: jest.fn() };
    await expect(
      findMemberKeyOwners(querySource, [LEGACY_KEY, PERSONA_KEY]),
    ).resolves.toEqual(new Map());
    expect(querySource.query).not.toHaveBeenCalled();
  });

  it('resolves every distinct owner-free key in one read and touches no memo', async () => {
    clearMemberKeyOwners();
    const querySource = {
      query: jest.fn().mockResolvedValue([
        { storage_key: KEY, user_id: OWNER_ID },
        { storage_key: SECOND_KEY, user_id: null },
      ]),
    };

    const owners = await findMemberKeyOwners(querySource, [
      KEY,
      KEY,
      SECOND_KEY,
      LEGACY_KEY,
    ]);

    expect(owners).toEqual(
      new Map<string, string | null>([
        [KEY, OWNER_ID],
        [SECOND_KEY, null],
      ]),
    );
    expect(querySource.query).toHaveBeenCalledTimes(1);
    expect(querySource.query).toHaveBeenCalledWith(expect.any(String), [
      [KEY, SECOND_KEY],
    ]);
    expect(memberKeyOwnerMemoSize()).toBe(0);
  });
});

describe('member key owner memo', () => {
  beforeEach(() => {
    clearMemberKeyOwners();
  });

  it('remembers, overwrites and forgets owners', () => {
    setMemberKeyOwner(KEY, OWNER_ID);
    rememberMemberKeyOwners(new Map([[SECOND_KEY, null]]));

    expect(getMemberKeyOwner(KEY)).toBe(OWNER_ID);
    expect(getMemberKeyOwner(SECOND_KEY)).toBeNull();

    setMemberKeyOwner(KEY, OTHER_ID);
    expect(getMemberKeyOwner(KEY)).toBe(OTHER_ID);

    forgetMemberKeyOwners([KEY]);
    expect(getMemberKeyOwner(KEY)).toBeUndefined();
  });

  it('evicts the oldest entry at the cap and keeps the newest', () => {
    for (let index = 0; index < MEMBER_KEY_OWNER_MEMO_LIMIT; index += 1) {
      setMemberKeyOwner(`key-${index}`, OWNER_ID);
    }
    expect(memberKeyOwnerMemoSize()).toBe(MEMBER_KEY_OWNER_MEMO_LIMIT);

    setMemberKeyOwner(KEY, OTHER_ID);

    expect(memberKeyOwnerMemoSize()).toBe(MEMBER_KEY_OWNER_MEMO_LIMIT);
    expect(getMemberKeyOwner('key-0')).toBeUndefined();
    expect(getMemberKeyOwner('key-1')).toBe(OWNER_ID);
    expect(getMemberKeyOwner(KEY)).toBe(OTHER_ID);
  });

  it('never throws on values that are no keys', () => {
    expect(() => {
      setMemberKeyOwner(undefined as unknown as string, OWNER_ID);
      setMemberKeyOwner(KEY, 42 as unknown as string);
      rememberMemberKeyOwners(null as unknown as Map<string, string>);
      forgetMemberKeyOwners(null as unknown as string[]);
      getMemberKeyOwner(null as unknown as string);
    }).not.toThrow();
    expect(memberKeyOwnerMemoSize()).toBe(0);
  });
});
