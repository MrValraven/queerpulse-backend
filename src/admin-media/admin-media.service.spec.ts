import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { getRepositoryToken } from '@nestjs/typeorm';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { AdminMediaService } from './admin-media.service';
import { StorageService } from '../storage/storage.service';
import { MediaReferenceResolver } from '../media-references/media-reference.resolver';
import { MediaReference } from '../media-references/media-reference.types';
import { ModAuditService } from '../moderation/mod-audit.service';
import { Profile } from '../users/entities/profile.entity';
import {
  isPrivateMessageKey,
  PRIVATE_MESSAGE_PREFIXES,
  UPLOAD_KIND_SPECS,
} from '../storage/upload-kinds';
import { encodeBrowseCursor } from './admin-media-browse-cursor';
import { PersonaImageKeysService } from '../storage/persona-image-keys.service';
import { MemberStorageKeysService } from '../storage/member-storage-keys.service';
import {
  MEMBER_AVATAR_PREFIX,
  PERSONA_SCOPED_PREFIX,
} from '../storage/storage-key';

const ownerId = '11111111-1111-1111-1111-111111111111';
const releaseId = '77777777-7777-7777-7777-777777777777';
const actorId = '22222222-2222-2222-2222-222222222222';
const avatarKey = `avatars/${ownerId}/33333333-3333-3333-3333-333333333333.jpg`;
const communityAvatarKey = `community-avatars/${ownerId}/66666666-6666-6666-6666-666666666666.png`;
const messageImageKey = `message-images/${ownerId}/44444444-4444-4444-4444-444444444444.jpg`;
const messageDocumentKey = `message-documents/${ownerId}/55555555-5555-5555-5555-555555555555.pdf`;
const vjClipKey =
  'vj-clips/88888888-8888-4888-8888-888888888888/99999999-9999-4999-8999-999999999999.mp4';
const vjThumbnailKey =
  'vj-thumbnails/88888888-8888-4888-8888-888888888888/99999999-9999-4999-8999-999999999999.webp';
const vjPreviewKey =
  'vj-previews/88888888-8888-4888-8888-888888888888/99999999-9999-4999-8999-999999999999.webm';

const publicPrefixes = [
  ...Object.values(UPLOAD_KIND_SPECS)
    .map((spec) => spec.prefix)
    .filter(
      (prefix) =>
        !PRIVATE_MESSAGE_PREFIXES.has(prefix) &&
        prefix !== UPLOAD_KIND_SPECS.studio_audio.prefix &&
        prefix !== UPLOAD_KIND_SPECS.vj_clip.prefix &&
        prefix !== UPLOAD_KIND_SPECS.vj_thumbnail.prefix &&
        prefix !== UPLOAD_KIND_SPECS.vj_preview.prefix,
    ),
  // T17: unlinked persona images.
  PERSONA_SCOPED_PREFIX,
  // SEC-136: owner-free member avatars.
  MEMBER_AVATAR_PREFIX,
];
const personaKey =
  'persona/77777777-7777-4777-8777-777777777777/88888888-8888-4888-8888-888888888888.jpg';
const memberAvatarKey =
  'member-avatars/12121212-1212-4212-8212-121212121212/34343434-3434-4434-8434-343434343434.jpg';

function storedObject(key: string) {
  return { key, size: 10, lastModified: '2026-01-01T00:00:00.000Z' };
}

async function makeService(
  storageOverrides: Record<string, jest.Mock> = {},
  personaOverrides: Record<string, jest.Mock> = {},
  coverHolders: { kind: string; id: string; label: string }[] = [],
  memberOverrides: Record<string, jest.Mock> = {},
) {
  const storage = {
    listObjects: jest
      .fn()
      .mockResolvedValue({ objects: [], nextContinuationToken: null }),
    listUserObjects: jest.fn().mockResolvedValue([]),
    createPresignedDownload: jest
      .fn()
      .mockImplementation((key: string) =>
        Promise.resolve(`https://bucket.example/${key}?signed`),
      ),
    headObject: jest
      .fn()
      .mockResolvedValue({ contentType: 'image/jpeg', contentLength: 10 }),
    deleteObjectByKey: jest.fn().mockResolvedValue(undefined),
    ...storageOverrides,
  };
  const references = {
    resolve: jest.fn().mockResolvedValue({
      references: new Map<string, MediaReference[]>(),
      degraded: false,
    }),
  };
  const modAudit = { writeAuditLog: jest.fn().mockResolvedValue(undefined) };
  const profiles = { find: jest.fn().mockResolvedValue([]) };
  // T17: no persona-scoped keys unless a test stages some.
  const personaImageKeys = {
    listObjectsUploadedBy: jest.fn().mockResolvedValue([]),
    uploaderIdsFor: jest.fn().mockResolvedValue(new Map<string, string>()),
    forgetDeletedKeys: jest.fn().mockResolvedValue(undefined),
    ...personaOverrides,
  };
  // SEC-136: no owner-free member avatar keys unless a test stages some.
  const memberStorageKeys = {
    listObjectsOf: jest.fn().mockResolvedValue([]),
    ownersOf: jest.fn().mockResolvedValue(new Map<string, string>()),
    forgetDeletedKeys: jest.fn().mockResolvedValue(undefined),
    ...memberOverrides,
  };

  // The live-cover guard reads scenes and releases through one query.
  const dataSource = { query: jest.fn().mockResolvedValue(coverHolders) };

  const moduleRef = await Test.createTestingModule({
    providers: [
      AdminMediaService,
      { provide: StorageService, useValue: storage },
      { provide: MediaReferenceResolver, useValue: references },
      { provide: ModAuditService, useValue: modAudit },
      { provide: getRepositoryToken(Profile), useValue: profiles },
      { provide: PersonaImageKeysService, useValue: personaImageKeys },
      { provide: MemberStorageKeysService, useValue: memberStorageKeys },
      { provide: DataSource, useValue: dataSource },
    ],
  }).compile();

  return {
    service: moduleRef.get(AdminMediaService),
    storage,
    references,
    modAudit,
    profiles,
    personaImageKeys,
    memberStorageKeys,
    dataSource,
  };
}

describe('isPrivateMessageKey', () => {
  it('matches both message attachment prefixes and nothing else', () => {
    expect(isPrivateMessageKey(messageImageKey)).toBe(true);
    expect(isPrivateMessageKey(messageDocumentKey)).toBe(true);
    expect(isPrivateMessageKey(avatarKey)).toBe(false);
  });

  it('matches a leading slash and any letter case in the first segment', () => {
    expect(isPrivateMessageKey(`/${messageImageKey}`)).toBe(true);
    expect(isPrivateMessageKey('Message-Documents/a/b.pdf')).toBe(true);
    expect(isPrivateMessageKey(`/${avatarKey}`)).toBe(false);
  });
});

describe('AdminMediaService.list', () => {
  it('drops private message objects at the chokepoint and signs only what it returns', async () => {
    const { service, storage, references } = await makeService({
      listObjects: jest.fn().mockImplementation(({ prefix }) =>
        Promise.resolve({
          objects:
            prefix === 'avatars/'
              ? [
                  storedObject(avatarKey),
                  storedObject(messageDocumentKey),
                  storedObject(messageImageKey),
                ]
              : [],
          nextContinuationToken: null,
        }),
      ),
    });

    const response = await service.list({});

    expect(response.objects.map((object) => object.key)).toEqual([avatarKey]);
    expect(storage.createPresignedDownload).toHaveBeenCalledTimes(1);
    expect(storage.createPresignedDownload).toHaveBeenCalledWith(avatarKey);
    expect(references.resolve).toHaveBeenCalledWith([avatarKey]);
  });

  it('never requests a private message prefix from storage during the "All" browse', async () => {
    const { service, storage } = await makeService();

    const response = await service.list({});

    const requestedPrefixes = storage.listObjects.mock.calls.map(
      ([params]) => (params as { prefix: string }).prefix,
    );
    expect(requestedPrefixes).toEqual(
      [...publicPrefixes].sort().map((prefix) => `${prefix}/`),
    );
    for (const requestedPrefix of requestedPrefixes) {
      expect(isPrivateMessageKey(requestedPrefix)).toBe(false);
    }
    expect(response.objects).toEqual([]);
    expect(response.nextContinuationToken).toBeNull();
  });

  it('fills an "All" page across a prefix boundary and resumes from the cursor', async () => {
    const listObjects = jest.fn().mockImplementation(({ prefix }) => {
      if (prefix === 'avatars/') {
        return Promise.resolve({
          objects: [storedObject(avatarKey)],
          nextContinuationToken: null,
        });
      }
      if (prefix === 'community-avatars/') {
        return Promise.resolve({
          objects: [storedObject(communityAvatarKey)],
          nextContinuationToken: 'community-avatars-next',
        });
      }
      return Promise.resolve({ objects: [], nextContinuationToken: null });
    });
    const { service } = await makeService({ listObjects });

    const firstPage = await service.list({ limit: 2 });

    expect(firstPage.objects.map((object) => object.key)).toEqual([
      avatarKey,
      communityAvatarKey,
    ]);
    // The walk visits every browsable prefix in lexical order, so the empty
    // ones that sort between the two (the cinema prefixes today) are asked
    // for the one row still missing and come back empty.
    const browseOrder = [...new Set(publicPrefixes)].sort();
    const walkedPrefixes = browseOrder.slice(
      browseOrder.indexOf('avatars'),
      browseOrder.indexOf('community-avatars') + 1,
    );
    expect(walkedPrefixes[0]).toBe('avatars');
    expect(walkedPrefixes.at(-1)).toBe('community-avatars');
    expect(listObjects.mock.calls).toEqual(
      walkedPrefixes.map((prefix, walkIndex) => [
        {
          prefix: `${prefix}/`,
          continuationToken: undefined,
          maxKeys: walkIndex === 0 ? 2 : 1,
        },
      ]),
    );
    expect(firstPage.nextContinuationToken).toBe(
      encodeBrowseCursor({
        prefix: 'community-avatars',
        token: 'community-avatars-next',
      }),
    );

    listObjects.mockClear();
    await service.list({
      limit: 2,
      continuationToken: firstPage.nextContinuationToken ?? undefined,
    });

    expect(listObjects).toHaveBeenNthCalledWith(1, {
      prefix: 'community-avatars/',
      continuationToken: 'community-avatars-next',
      maxKeys: 2,
    });
  });

  it.each([
    [
      'a cursor naming a private prefix',
      encodeBrowseCursor({ prefix: 'message-images', token: null }),
    ],
    [
      'a cursor naming an unknown prefix',
      encodeBrowseCursor({ prefix: 'secrets', token: null }),
    ],
    ['a cursor that is not base64url', 'not a cursor!'],
    [
      'a cursor that is not JSON',
      Buffer.from('avatars', 'utf8').toString('base64url'),
    ],
    [
      'a cursor missing its token field',
      Buffer.from(JSON.stringify({ prefix: 'avatars' }), 'utf8').toString(
        'base64url',
      ),
    ],
    [
      'a cursor with an extra field',
      Buffer.from(
        JSON.stringify({ prefix: 'avatars', token: null, extra: 1 }),
        'utf8',
      ).toString('base64url'),
    ],
  ])(
    'rejects %s with a 400 before touching storage',
    async (_label, cursor) => {
      const { service, storage } = await makeService();

      await expect(
        service.list({ continuationToken: cursor }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(storage.listObjects).not.toHaveBeenCalled();
    },
  );

  it('drops private message objects from the per-uploader view', async () => {
    const { service, storage } = await makeService({
      listUserObjects: jest
        .fn()
        .mockResolvedValue([
          storedObject(messageImageKey),
          storedObject(avatarKey),
          storedObject(messageDocumentKey),
        ]),
    });

    const response = await service.list({ uploaderId: ownerId });

    expect(response.objects.map((object) => object.key)).toEqual([avatarKey]);
    expect(storage.createPresignedDownload).not.toHaveBeenCalledWith(
      messageImageKey,
    );
    expect(storage.createPresignedDownload).not.toHaveBeenCalledWith(
      messageDocumentKey,
    );
  });

  // T17: a persona-scoped key names no uploader, so the uploader view adds
  // the registry's rows and the uploader column reads the registry.
  it('adds the persona-scoped images the registry records to the per-uploader view, named by the registry', async () => {
    const { service, profiles, personaImageKeys } = await makeService(
      {
        listUserObjects: jest.fn().mockResolvedValue([storedObject(avatarKey)]),
      },
      {
        listObjectsUploadedBy: jest
          .fn()
          .mockResolvedValue([
            { ...storedObject(personaKey), uploadKind: 'avatar' },
          ]),
        uploaderIdsFor: jest
          .fn()
          .mockResolvedValue(new Map([[personaKey, ownerId]])),
      },
    );
    profiles.find.mockResolvedValue([
      { userId: ownerId, firstName: 'Robin', lastName: 'Vale', slug: 'robin' },
    ]);

    const response = await service.list({ uploaderId: ownerId });

    expect(personaImageKeys.listObjectsUploadedBy).toHaveBeenCalledWith(
      ownerId,
    );
    const personaRow = response.objects.find(
      (object) => object.key === personaKey,
    );
    expect(personaRow?.uploaderId).toBe(ownerId);
    expect(personaRow?.uploader?.handle).toBe('robin');
    expect(response.objects.map((object) => object.key).sort()).toEqual(
      [avatarKey, personaKey].sort(),
    );
  });

  // SEC-136: an owner-free member avatar key names no owner, so the uploader
  // view adds the registry's rows and the uploader column reads the registry.
  it('adds the owner-free avatars the registry records to the per-uploader view, named by the registry', async () => {
    const { service, profiles, memberStorageKeys } = await makeService(
      {
        listUserObjects: jest.fn().mockResolvedValue([storedObject(avatarKey)]),
      },
      {},
      [],
      {
        listObjectsOf: jest.fn().mockResolvedValue([
          {
            ...storedObject(memberAvatarKey),
            uploadKind: 'avatar',
            legacyKey: null,
          },
        ]),
        ownersOf: jest
          .fn()
          .mockResolvedValue(new Map([[memberAvatarKey, ownerId]])),
      },
    );
    profiles.find.mockResolvedValue([
      { userId: ownerId, firstName: 'Robin', lastName: 'Vale', slug: 'robin' },
    ]);

    const response = await service.list({ uploaderId: ownerId });

    expect(memberStorageKeys.listObjectsOf).toHaveBeenCalledWith(ownerId);
    const memberAvatarRow = response.objects.find(
      (object) => object.key === memberAvatarKey,
    );
    expect(memberAvatarRow?.uploaderId).toBe(ownerId);
    expect(memberAvatarRow?.uploader?.handle).toBe('robin');
    expect(memberAvatarRow?.kind).toBe(MEMBER_AVATAR_PREFIX);
    expect(response.objects.map((object) => object.key).sort()).toEqual(
      [avatarKey, memberAvatarKey].sort(),
    );
  });

  it('browses the owner-free member avatar prefix as a kind', async () => {
    const { service, storage } = await makeService();

    await service.list({ prefix: MEMBER_AVATAR_PREFIX });

    expect(storage.listObjects).toHaveBeenCalledWith(
      expect.objectContaining({ prefix: `${MEMBER_AVATAR_PREFIX}/` }),
    );
  });

  it.each([
    'message-images',
    'message-documents',
    'studio-audio',
    'vj-clips',
    'vj-thumbnails',
    'vj-previews',
  ])('rejects the %s prefix filter as an unknown kind', async (prefix) => {
    const { service, storage } = await makeService();

    await expect(service.list({ prefix })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(storage.listObjects).not.toHaveBeenCalled();
  });
});

describe('AdminMediaService.head', () => {
  it.each([messageImageKey, messageDocumentKey])(
    '404s a private message key without touching the bucket (%s)',
    async (key) => {
      const { service, storage } = await makeService();

      await expect(service.head(key)).rejects.toBeInstanceOf(NotFoundException);
      expect(storage.headObject).not.toHaveBeenCalled();
      expect(storage.createPresignedDownload).not.toHaveBeenCalled();
    },
  );

  it.each([vjClipKey, vjThumbnailKey, vjPreviewKey])(
    '404s a VJ key without touching the bucket (%s)',
    async (key) => {
      const { service, storage } = await makeService();

      await expect(service.head(key)).rejects.toBeInstanceOf(NotFoundException);
      expect(storage.headObject).not.toHaveBeenCalled();
      expect(storage.createPresignedDownload).not.toHaveBeenCalled();
    },
  );

  it('still inspects a browsable key', async () => {
    const { service } = await makeService();

    await expect(service.head(avatarKey)).resolves.toEqual({
      key: avatarKey,
      contentType: 'image/jpeg',
      contentLength: 10,
    });
  });
});

describe('AdminMediaService.delete', () => {
  // VJ media is managed at admin/vj. A console delete would orphan the clip
  // row, and its reference report would carry the clip title into a log line.
  it.each([
    [vjClipKey, false],
    [vjClipKey, true],
    [vjThumbnailKey, false],
    [vjThumbnailKey, true],
    [vjPreviewKey, false],
    [vjPreviewKey, true],
  ])(
    '404s a VJ key without touching the bucket (%s, forced %p)',
    async (key, force) => {
      const { service, storage, modAudit, references } = await makeService();

      await expect(service.delete(key, actorId, force)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(storage.deleteObjectByKey).not.toHaveBeenCalled();
      expect(references.resolve).not.toHaveBeenCalled();
      expect(modAudit.writeAuditLog).not.toHaveBeenCalled();
    },
  );

  // T17: a persona-scoped key is served only while its registry row exists,
  // so the row (and any crop) goes with the object.
  it.each([
    ['an unforced', false],
    ['a forced', true],
  ])(
    'forgets a persona-scoped key after %s delete of its object',
    async (_label, force) => {
      const { service, storage, personaImageKeys } = await makeService();

      await service.delete(personaKey, actorId, force);

      expect(storage.deleteObjectByKey).toHaveBeenCalledWith(personaKey);
      expect(personaImageKeys.forgetDeletedKeys).toHaveBeenCalledWith([
        personaKey,
      ]);
      expect(
        storage.deleteObjectByKey.mock.invocationCallOrder[0]!,
      ).toBeLessThan(
        personaImageKeys.forgetDeletedKeys.mock.invocationCallOrder[0]!,
      );
    },
  );

  // SEC-136: an owner-free member avatar key is served only while its
  // registry row exists, so the row (and any crop) goes with the object.
  it.each([
    ['an unforced', false],
    ['a forced', true],
  ])(
    'forgets an owner-free member avatar key after %s delete of its object',
    async (_label, force) => {
      const { service, storage, memberStorageKeys } = await makeService();

      await service.delete(memberAvatarKey, actorId, force);

      expect(storage.deleteObjectByKey).toHaveBeenCalledWith(memberAvatarKey);
      expect(memberStorageKeys.forgetDeletedKeys).toHaveBeenCalledWith([
        memberAvatarKey,
      ]);
      expect(
        storage.deleteObjectByKey.mock.invocationCallOrder[0]!,
      ).toBeLessThan(
        memberStorageKeys.forgetDeletedKeys.mock.invocationCallOrder[0]!,
      );
    },
  );

  it('writes a media_force_delete audit row naming the actor before a forced delete', async () => {
    const { service, storage, modAudit } = await makeService();

    await service.delete(avatarKey, actorId, true);

    expect(modAudit.writeAuditLog).toHaveBeenCalledWith(
      null,
      actorId,
      'media_force_delete',
      undefined,
      avatarKey,
    );
    expect(storage.deleteObjectByKey).toHaveBeenCalledWith(avatarKey);
    expect(modAudit.writeAuditLog.mock.invocationCallOrder[0]!).toBeLessThan(
      storage.deleteObjectByKey.mock.invocationCallOrder[0]!,
    );
  });

  it('keeps the object when the audit row cannot be written', async () => {
    const { service, storage, modAudit } = await makeService();
    modAudit.writeAuditLog.mockRejectedValueOnce(new Error('db down'));

    await expect(service.delete(avatarKey, actorId, true)).rejects.toThrow(
      'db down',
    );
    expect(storage.deleteObjectByKey).not.toHaveBeenCalled();
  });

  it('writes no audit row for an unforced delete of an unreferenced object', async () => {
    const { service, storage, modAudit } = await makeService();

    await service.delete(avatarKey, actorId, false);

    expect(storage.deleteObjectByKey).toHaveBeenCalledWith(avatarKey);
    expect(modAudit.writeAuditLog).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    '404s a private message key (force=%s) and deletes nothing',
    async (force) => {
      const { service, storage, modAudit, references } = await makeService();

      await expect(
        service.delete(messageImageKey, actorId, force),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(references.resolve).not.toHaveBeenCalled();
      expect(modAudit.writeAuditLog).not.toHaveBeenCalled();
      expect(storage.deleteObjectByKey).not.toHaveBeenCalled();
    },
  );

  describe('a key that a live scene or release names as its cover', () => {
    const sceneCoverKey =
      'studio-scene/f1000000-0000-4000-8000-000000000001/f1000000-0000-4000-8000-000000000002.jpg';
    const holders = [
      {
        kind: 'studio-scene',
        id: 'e9000000-0000-4000-8000-000000000011',
        label: 'Lisbon ballroom',
      },
    ];

    it('refuses an unforced delete with the media_live_cover reason and deletes nothing', async () => {
      const { service, storage, modAudit, personaImageKeys } =
        await makeService({}, {}, holders);

      const error = await service
        .delete(sceneCoverKey, actorId, false)
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(ConflictException);
      expect((error as ConflictException).getResponse()).toMatchObject({
        code: 'media_live_cover',
        coverHolders: [
          {
            kind: 'studio-scene',
            entityId: holders[0]!.id,
            label: 'Lisbon ballroom',
          },
        ],
      });
      expect(storage.deleteObjectByKey).not.toHaveBeenCalled();
      expect(personaImageKeys.forgetDeletedKeys).not.toHaveBeenCalled();
      expect(modAudit.writeAuditLog).not.toHaveBeenCalled();
    });

    it('lets a forced delete through and records the live cover holders in the audit row', async () => {
      const { service, storage, modAudit, personaImageKeys } =
        await makeService({}, {}, holders);

      await service.delete(sceneCoverKey, actorId, true);

      expect(modAudit.writeAuditLog).toHaveBeenCalledWith(
        null,
        actorId,
        'media_force_delete',
        undefined,
        `${sceneCoverKey} (media_live_cover) live cover of studio-scene ${holders[0]!.id} "Lisbon ballroom"`,
      );
      expect(storage.deleteObjectByKey).toHaveBeenCalledWith(sceneCoverKey);
      expect(personaImageKeys.forgetDeletedKeys).toHaveBeenCalledWith([
        sceneCoverKey,
      ]);
      expect(modAudit.writeAuditLog.mock.invocationCallOrder[0]!).toBeLessThan(
        storage.deleteObjectByKey.mock.invocationCallOrder[0]!,
      );
    });

    it('names a Studio release cover the same way', async () => {
      const { service, storage } = await makeService({}, {}, [
        { kind: 'studio-release', id: releaseId, label: 'Night songs' },
      ]);
      await expect(
        service.delete(personaKey, actorId, false),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ code: 'media_live_cover' }),
      });
      expect(storage.deleteObjectByKey).not.toHaveBeenCalled();
    });

    it('names a landing photo as a live cover by its slot', async () => {
      const { service, storage } = await makeService({}, {}, [
        {
          kind: 'studio-landing-photo',
          id: 'hero',
          label: 'Studio page hero photo',
        },
      ]);
      const error = await service
        .delete(personaKey, actorId, false)
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(ConflictException);
      expect((error as ConflictException).getResponse()).toMatchObject({
        code: 'media_live_cover',
        message:
          'This image is the cover of a live scene, release, Studio page photo or homepage member photo. Re-send with force=true to delete anyway.',
        coverHolders: [
          {
            kind: 'studio-landing-photo',
            entityId: 'hero',
            label: 'Studio page hero photo',
          },
        ],
      });
      expect(storage.deleteObjectByKey).not.toHaveBeenCalled();
    });

    it('refuses an unforced delete of a live homepage landing photo with media_live_cover', async () => {
      const homepageLandingKey =
        'homepage-landing/f1000000-0000-4000-8000-000000000003/f1000000-0000-4000-8000-000000000004.jpg';
      const landingFeatureId = 'e9000000-0000-4000-8000-000000000021';
      const { service, storage, modAudit, dataSource } = await makeService(
        {},
        {},
        [
          {
            kind: 'homepage-landing-photo',
            id: landingFeatureId,
            label: 'Homepage member photo',
          },
        ],
      );

      const error = await service
        .delete(homepageLandingKey, actorId, false)
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(ConflictException);
      expect((error as ConflictException).getResponse()).toMatchObject({
        code: 'media_live_cover',
        coverHolders: [
          {
            kind: 'homepage-landing-photo',
            entityId: landingFeatureId,
            label: 'Homepage member photo',
          },
        ],
      });
      const [sql, parameters] = dataSource.query.mock.calls[0] as [
        string,
        string[],
      ];
      expect(sql).toContain(
        `SELECT 'homepage-landing-photo' AS "kind", "id"::text AS "id"`,
      );
      expect(sql).toContain(
        `FROM "landing_feature" WHERE "section" = 'member' AND "copy"->>'photoKey' = $1`,
      );
      expect(parameters).toEqual([homepageLandingKey]);
      expect(storage.deleteObjectByKey).not.toHaveBeenCalled();
      expect(modAudit.writeAuditLog).not.toHaveBeenCalled();
    });

    it('looks the key up in the scenes, releases and landing photos tables', async () => {
      const { service, dataSource } = await makeService();
      await service.delete(avatarKey, actorId, false);
      const [sql, parameters] = dataSource.query.mock.calls[0] as [
        string,
        string[],
      ];
      expect(sql).toContain('"studio_scenes"');
      expect(sql).toContain('"studio_releases"');
      expect(sql).toContain('"studio_landing_photos"');
      expect(parameters).toEqual([avatarKey]);
    });

    it('lets an unreferenced key through to the normal reference check and delete', async () => {
      const { service, storage } = await makeService();
      await service.delete(avatarKey, actorId, false);
      expect(storage.deleteObjectByKey).toHaveBeenCalledWith(avatarKey);
    });

    it('does not look anything up for a private message key', async () => {
      const { service, dataSource } = await makeService();
      await expect(
        service.delete(messageImageKey, actorId, true),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(dataSource.query).not.toHaveBeenCalled();
    });
  });
});
