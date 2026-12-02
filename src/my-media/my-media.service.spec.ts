import { Test } from '@nestjs/testing';
import {
  ConflictException,
  ForbiddenException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { MyMediaService } from './my-media.service';
import { StorageService } from '../storage/storage.service';
import { MediaReferenceResolver } from '../media-references/media-reference.resolver';
import { MediaReference } from '../media-references/media-reference.types';
import { MediaCropService } from '../media-crops/media-crops.service';
import { PersonaImageKeysService } from '../storage/persona-image-keys.service';
import { MemberStorageKeysService } from '../storage/member-storage-keys.service';
import { storageKeyOwnerId } from '../storage/storage-key';

/** No upload in these suites has a saved crop. */
const noCrops = {
  provide: MediaCropService,
  useValue: { getMany: jest.fn().mockResolvedValue(new Map()) },
};

/** T17: the persona-scoped registry. No persona images unless a test stages
 *  some. */
let personaImageKeys: {
  listObjectsUploadedBy: jest.Mock;
  findRegistration: jest.Mock;
  unregister: jest.Mock;
};
const personaKeysProvider = () => ({
  provide: PersonaImageKeysService,
  useValue: personaImageKeys,
});

/** SEC-136: the owner-free member avatar registry. No owner-free avatars
 *  unless a test stages some; a legacy key resolves to its middle segment,
 *  like the real `resolveOwnerId`. */
let memberStorageKeys: {
  listObjectsOf: jest.Mock;
  resolveOwnerId: jest.Mock;
  forgetDeletedKeys: jest.Mock;
};
const memberKeysProvider = () => ({
  provide: MemberStorageKeysService,
  useValue: memberStorageKeys,
});

beforeEach(() => {
  personaImageKeys = {
    listObjectsUploadedBy: jest.fn().mockResolvedValue([]),
    findRegistration: jest.fn().mockResolvedValue(null),
    unregister: jest.fn().mockResolvedValue(undefined),
  };
  memberStorageKeys = {
    listObjectsOf: jest.fn().mockResolvedValue([]),
    resolveOwnerId: jest
      .fn()
      .mockImplementation((key: string) =>
        Promise.resolve(storageKeyOwnerId(key)),
      ),
    forgetDeletedKeys: jest.fn().mockResolvedValue(undefined),
  };
});

const PERSONA_KEY =
  'persona/77777777-7777-4777-8777-777777777777/88888888-8888-4888-8888-888888888888.jpg';

describe('MyMediaService.listMine', () => {
  const userId = '11111111-1111-1111-1111-111111111111';

  function makeService(
    listObjects: jest.Mock,
    resolveReferences: jest.Mock = jest.fn().mockResolvedValue({
      references: new Map<string, MediaReference[]>(),
      degraded: false,
    }),
  ) {
    return Test.createTestingModule({
      providers: [
        MyMediaService,
        { provide: StorageService, useValue: { listObjects } },
        {
          provide: MediaReferenceResolver,
          useValue: { resolve: resolveReferences },
        },
        noCrops,
        personaKeysProvider(),
        memberKeysProvider(),
      ],
    }).compile();
  }

  it('lists every upload kind under the caller-scoped prefix and sorts newest-first', async () => {
    const listObjects = jest.fn().mockImplementation(({ prefix }) => {
      if (prefix === `avatars/${userId}/`) {
        return Promise.resolve({
          objects: [
            {
              key: `avatars/${userId}/a.jpg`,
              size: 10,
              lastModified: '2026-01-01T00:00:00.000Z',
            },
          ],
          nextContinuationToken: null,
        });
      }
      if (prefix === `listing-photos/${userId}/`) {
        return Promise.resolve({
          objects: [
            {
              key: `listing-photos/${userId}/b.jpg`,
              size: 20,
              lastModified: '2026-02-01T00:00:00.000Z',
            },
          ],
          nextContinuationToken: null,
        });
      }
      return Promise.resolve({ objects: [], nextContinuationToken: null });
    });
    const moduleRef = await makeService(listObjects);
    const service = moduleRef.get(MyMediaService);

    const { items, degraded } = await service.listMine(userId);

    expect(items.map((item) => item.key)).toEqual([
      `listing-photos/${userId}/b.jpg`,
      `avatars/${userId}/a.jpg`,
    ]);
    expect(items[0]!.fileUrl).toBe(`/files/listing-photos/${userId}/b.jpg`);
    expect(items[0]!.references).toEqual([]);
    expect(degraded).toBe(false);
  });

  it('surfaces the resolver degraded flag so callers can suppress safe-to-delete', async () => {
    const listObjects = jest.fn().mockImplementation(({ prefix }) => {
      if (prefix === `avatars/${userId}/`) {
        return Promise.resolve({
          objects: [
            {
              key: `avatars/${userId}/a.jpg`,
              size: 10,
              lastModified: '2026-01-01T00:00:00.000Z',
            },
          ],
          nextContinuationToken: null,
        });
      }
      return Promise.resolve({ objects: [], nextContinuationToken: null });
    });
    const resolveReferences = jest.fn().mockResolvedValue({
      references: new Map<string, MediaReference[]>(),
      degraded: true,
    });
    const moduleRef = await makeService(listObjects, resolveReferences);
    const service = moduleRef.get(MyMediaService);

    const { items, degraded } = await service.listMine(userId);

    expect(degraded).toBe(true);
    // The item still lists no references — degraded means that "empty" is
    // unverified, not confirmed-orphan.
    expect(items[0]!.references).toEqual([]);
  });

  it('attaches every resolved reference to its matching item', async () => {
    const listObjects = jest.fn().mockImplementation(({ prefix }) => {
      if (prefix === `avatars/${userId}/`) {
        return Promise.resolve({
          objects: [
            {
              key: `avatars/${userId}/a.jpg`,
              size: 10,
              lastModified: '2026-01-01T00:00:00.000Z',
            },
          ],
          nextContinuationToken: null,
        });
      }
      return Promise.resolve({ objects: [], nextContinuationToken: null });
    });
    const reference: MediaReference = {
      type: 'profile-photo',
      entityId: userId,
      label: 'Jamie Doe',
      slug: 'jamie-doe',
    };
    const resolveReferences = jest.fn().mockResolvedValue({
      references: new Map<string, MediaReference[]>([
        [`avatars/${userId}/a.jpg`, [reference]],
      ]),
      degraded: false,
    });
    const moduleRef = await makeService(listObjects, resolveReferences);
    const service = moduleRef.get(MyMediaService);

    const { items } = await service.listMine(userId);

    expect(resolveReferences).toHaveBeenCalledWith([`avatars/${userId}/a.jpg`]);
    expect(items[0]!.references).toEqual([reference]);
  });

  it('follows the S3 continuation token within a kind', async () => {
    const pages = [
      {
        objects: [
          {
            key: `avatars/${userId}/p1.jpg`,
            size: 1,
            lastModified: '2026-01-02T00:00:00.000Z',
          },
        ],
        nextContinuationToken: 'TOKEN',
      },
      {
        objects: [
          {
            key: `avatars/${userId}/p2.jpg`,
            size: 1,
            lastModified: '2026-01-01T00:00:00.000Z',
          },
        ],
        nextContinuationToken: null,
      },
    ];
    const listObjects = jest
      .fn()
      .mockImplementation(({ prefix, continuationToken }) => {
        if (prefix !== `avatars/${userId}/`)
          return Promise.resolve({ objects: [], nextContinuationToken: null });
        return Promise.resolve(
          continuationToken === 'TOKEN' ? pages[1] : pages[0],
        );
      });
    const moduleRef = await makeService(listObjects);
    const service = moduleRef.get(MyMediaService);

    const { items } = await service.listMine(userId);

    expect(items.map((item) => item.key)).toEqual([
      `avatars/${userId}/p1.jpg`,
      `avatars/${userId}/p2.jpg`,
    ]);
  });
});

describe('MyMediaService.deleteMine', () => {
  const userId = '11111111-1111-1111-1111-111111111111';
  const otherId = '22222222-2222-2222-2222-222222222222';
  const FILE = '66666666-7777-8888-9999-000000000000';
  const ownKey = `avatars/${userId}/${FILE}.jpg`;
  const foreignKey = `avatars/${otherId}/${FILE}.jpg`;

  const unreferenced = () =>
    jest.fn().mockResolvedValue({
      references: new Map<string, MediaReference[]>(),
      degraded: false,
    });

  function makeService(
    deleteObjectByReference: jest.Mock,
    resolveReferences: jest.Mock = unreferenced(),
  ) {
    return Test.createTestingModule({
      providers: [
        MyMediaService,
        {
          provide: StorageService,
          useValue: { listObjects: jest.fn(), deleteObjectByReference },
        },
        {
          provide: MediaReferenceResolver,
          useValue: { resolve: resolveReferences },
        },
        noCrops,
        personaKeysProvider(),
        memberKeysProvider(),
      ],
    }).compile();
  }

  it('deletes an object the caller owns that nothing references', async () => {
    const deleteObjectByReference = jest.fn().mockResolvedValue(true);
    const service = (await makeService(deleteObjectByReference)).get(
      MyMediaService,
    );
    await service.deleteMine(userId, ownKey);
    expect(deleteObjectByReference).toHaveBeenCalledWith(ownKey);
  });

  it('refuses a key owned by someone else', async () => {
    const deleteObjectByReference = jest.fn();
    const service = (await makeService(deleteObjectByReference)).get(
      MyMediaService,
    );
    await expect(service.deleteMine(userId, foreignKey)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(deleteObjectByReference).not.toHaveBeenCalled();
  });

  it('refuses a malformed key', async () => {
    const deleteObjectByReference = jest.fn();
    const service = (await makeService(deleteObjectByReference)).get(
      MyMediaService,
    );
    await expect(
      service.deleteMine(userId, '../../etc/passwd'),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(deleteObjectByReference).not.toHaveBeenCalled();
  });

  it('refuses to delete an object that is still referenced, and names where', async () => {
    const deleteObjectByReference = jest.fn();
    const reference: MediaReference = {
      type: 'community-cover',
      entityId: '33333333-3333-3333-3333-333333333333',
      label: 'Trans Joy Lisbon',
      slug: 'trans-joy-lisbon',
    };
    const resolveReferences = jest.fn().mockResolvedValue({
      references: new Map<string, MediaReference[]>([[ownKey, [reference]]]),
      degraded: false,
    });
    const service = (
      await makeService(deleteObjectByReference, resolveReferences)
    ).get(MyMediaService);

    await expect(service.deleteMine(userId, ownKey)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(deleteObjectByReference).not.toHaveBeenCalled();
  });

  it('refuses to delete when reference checking is degraded', async () => {
    // "No references" is not authoritative while a source query is failing, and
    // a bucket delete cannot be undone — so this fails closed.
    const deleteObjectByReference = jest.fn();
    const resolveReferences = jest.fn().mockResolvedValue({
      references: new Map<string, MediaReference[]>(),
      degraded: true,
    });
    const service = (
      await makeService(deleteObjectByReference, resolveReferences)
    ).get(MyMediaService);

    await expect(service.deleteMine(userId, ownKey)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(deleteObjectByReference).not.toHaveBeenCalled();
  });

  it('never resolves references for a key the caller does not own', async () => {
    const deleteObjectByReference = jest.fn();
    const resolveReferences = unreferenced();
    const service = (
      await makeService(deleteObjectByReference, resolveReferences)
    ).get(MyMediaService);

    await expect(service.deleteMine(userId, foreignKey)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(resolveReferences).not.toHaveBeenCalled();
  });
});

// T17: images the caller uploaded to an unlinked persona live under keys
// that name nobody; the registry records them as the caller's.
describe('MyMediaService persona-scoped uploads', () => {
  const userId = '11111111-1111-1111-1111-111111111111';
  const otherId = '22222222-2222-2222-2222-222222222222';

  function makeService(
    deleteObjectByReference: jest.Mock = jest.fn().mockResolvedValue(true),
    resolveReferences: jest.Mock = jest.fn().mockResolvedValue({
      references: new Map<string, MediaReference[]>(),
      degraded: false,
    }),
  ) {
    return Test.createTestingModule({
      providers: [
        MyMediaService,
        {
          provide: StorageService,
          useValue: {
            listObjects: jest
              .fn()
              .mockResolvedValue({ objects: [], nextContinuationToken: null }),
            deleteObjectByReference,
          },
        },
        {
          provide: MediaReferenceResolver,
          useValue: { resolve: resolveReferences },
        },
        noCrops,
        personaKeysProvider(),
        memberKeysProvider(),
      ],
    }).compile();
  }

  it('lists them with the kind the registry records', async () => {
    personaImageKeys.listObjectsUploadedBy.mockResolvedValue([
      {
        key: PERSONA_KEY,
        size: 7,
        lastModified: '2026-02-01T00:00:00.000Z',
        uploadKind: 'persona-cover',
      },
    ]);
    const service = (await makeService()).get(MyMediaService);

    const response = await service.listMine(userId);

    expect(personaImageKeys.listObjectsUploadedBy).toHaveBeenCalledWith(userId);
    expect(response.items).toEqual([
      expect.objectContaining({
        key: PERSONA_KEY,
        kind: 'persona-cover',
        fileUrl: `/files/${PERSONA_KEY}`,
      }),
    ]);
  });

  it('deletes one the caller uploaded that nothing shows, with its registry row', async () => {
    personaImageKeys.findRegistration.mockResolvedValue({
      storageKey: PERSONA_KEY,
      uploadedById: userId,
    });
    const deleteObjectByReference = jest.fn().mockResolvedValue(true);
    const service = (await makeService(deleteObjectByReference)).get(
      MyMediaService,
    );

    await service.deleteMine(userId, PERSONA_KEY);

    expect(deleteObjectByReference).toHaveBeenCalledWith(PERSONA_KEY);
    expect(personaImageKeys.unregister).toHaveBeenCalledWith([PERSONA_KEY]);
  });

  it('refuses one somebody else uploaded', async () => {
    personaImageKeys.findRegistration.mockResolvedValue({
      storageKey: PERSONA_KEY,
      uploadedById: otherId,
    });
    const deleteObjectByReference = jest.fn();
    const service = (await makeService(deleteObjectByReference)).get(
      MyMediaService,
    );

    await expect(
      service.deleteMine(userId, PERSONA_KEY),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(deleteObjectByReference).not.toHaveBeenCalled();
  });

  it('keeps one a persona still shows', async () => {
    personaImageKeys.findRegistration.mockResolvedValue({
      storageKey: PERSONA_KEY,
      uploadedById: userId,
    });
    const deleteObjectByReference = jest.fn();
    const service = (
      await makeService(
        deleteObjectByReference,
        jest.fn().mockResolvedValue({
          references: new Map<string, MediaReference[]>([
            [
              PERSONA_KEY,
              [
                {
                  type: 'persona-cover',
                  entityId: 'persona-1',
                  label: 'Nightform',
                  slug: 'nightform',
                },
              ],
            ],
          ]),
          degraded: false,
        }),
      )
    ).get(MyMediaService);

    await expect(
      service.deleteMine(userId, PERSONA_KEY),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(deleteObjectByReference).not.toHaveBeenCalled();
    expect(personaImageKeys.unregister).not.toHaveBeenCalled();
  });
});

// SEC-136: a new avatar lives under an owner-free key; the
// `member_storage_keys` registry records it as the caller's.
describe('MyMediaService owner-free member avatars', () => {
  const userId = '11111111-1111-1111-1111-111111111111';
  const otherId = '22222222-2222-2222-2222-222222222222';
  const MEMBER_AVATAR_KEY =
    'member-avatars/33333333-3333-4333-8333-333333333333/44444444-4444-4444-8444-444444444444.jpg';
  const LEGACY_KEY = `avatars/${userId}/55555555-5555-4555-8555-555555555555.jpg`;

  function makeService(
    deleteObjectByReference: jest.Mock = jest.fn().mockResolvedValue(true),
    listObjects: jest.Mock = jest
      .fn()
      .mockResolvedValue({ objects: [], nextContinuationToken: null }),
  ) {
    return Test.createTestingModule({
      providers: [
        MyMediaService,
        {
          provide: StorageService,
          useValue: { listObjects, deleteObjectByReference },
        },
        {
          provide: MediaReferenceResolver,
          useValue: {
            resolve: jest.fn().mockResolvedValue({
              references: new Map<string, MediaReference[]>(),
              degraded: false,
            }),
          },
        },
        noCrops,
        personaKeysProvider(),
        memberKeysProvider(),
      ],
    }).compile();
  }

  it('lists them as avatars and leaves out the legacy object they were copied from', async () => {
    memberStorageKeys.listObjectsOf.mockResolvedValue([
      {
        key: MEMBER_AVATAR_KEY,
        size: 9,
        lastModified: '2026-03-01T00:00:00.000Z',
        uploadKind: 'avatar',
        legacyKey: LEGACY_KEY,
      },
    ]);
    const listObjects = jest.fn().mockImplementation(({ prefix }) =>
      Promise.resolve({
        objects:
          prefix === `avatars/${userId}/`
            ? [
                {
                  key: LEGACY_KEY,
                  size: 9,
                  lastModified: '2026-01-01T00:00:00.000Z',
                },
              ]
            : [],
        nextContinuationToken: null,
      }),
    );
    const service = (await makeService(undefined, listObjects)).get(
      MyMediaService,
    );

    const response = await service.listMine(userId);

    expect(memberStorageKeys.listObjectsOf).toHaveBeenCalledWith(userId);
    expect(response.items).toEqual([
      expect.objectContaining({
        key: MEMBER_AVATAR_KEY,
        kind: 'avatar',
        fileUrl: `/files/${MEMBER_AVATAR_KEY}`,
      }),
    ]);
  });

  it('deletes one the caller owns, then forgets its registry row', async () => {
    memberStorageKeys.resolveOwnerId.mockResolvedValue(userId);
    const deleteObjectByReference = jest.fn().mockResolvedValue(true);
    const service = (await makeService(deleteObjectByReference)).get(
      MyMediaService,
    );

    await service.deleteMine(userId, MEMBER_AVATAR_KEY);

    expect(memberStorageKeys.resolveOwnerId).toHaveBeenCalledWith(
      MEMBER_AVATAR_KEY,
    );
    expect(deleteObjectByReference).toHaveBeenCalledWith(MEMBER_AVATAR_KEY);
    expect(memberStorageKeys.forgetDeletedKeys).toHaveBeenCalledWith([
      MEMBER_AVATAR_KEY,
    ]);
  });

  it('refuses one the registry records as somebody else', async () => {
    memberStorageKeys.resolveOwnerId.mockResolvedValue(otherId);
    const deleteObjectByReference = jest.fn();
    const service = (await makeService(deleteObjectByReference)).get(
      MyMediaService,
    );

    await expect(
      service.deleteMine(userId, MEMBER_AVATAR_KEY),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(deleteObjectByReference).not.toHaveBeenCalled();
    expect(memberStorageKeys.forgetDeletedKeys).not.toHaveBeenCalled();
  });

  it('refuses one no registry row names', async () => {
    memberStorageKeys.resolveOwnerId.mockResolvedValue(null);
    const deleteObjectByReference = jest.fn();
    const service = (await makeService(deleteObjectByReference)).get(
      MyMediaService,
    );

    await expect(
      service.deleteMine(userId, MEMBER_AVATAR_KEY),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(deleteObjectByReference).not.toHaveBeenCalled();
  });
});
