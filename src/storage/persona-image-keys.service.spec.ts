import type { EntityManager, Repository } from 'typeorm';
import { SubprofileLinkVisibility } from '../subprofiles/entities/subprofile.entity';
import { PersonaStorageKey } from './entities/persona-storage-key.entity';
import { PersonaImageKeysService } from './persona-image-keys.service';
import { storageKeyOwnerId } from './storage-key';
import { StorageService } from './storage.service';

const PERSONA_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER_PERSONA_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OWNER_ID = '11111111-2222-4333-8444-555555555555';
const CO_OWNER_ID = '22222222-3333-4444-8555-666666666666';
const FILE_A = '66666666-7777-4888-9999-000000000001';
const FILE_B = '66666666-7777-4888-9999-000000000002';
const FILE_C = '66666666-7777-4888-9999-000000000003';
const FILE_D = '66666666-7777-4888-9999-000000000004';

const AVATAR_KEY = `avatars/${OWNER_ID}/${FILE_A}.jpg`;
const COVER_KEY = `persona-covers/${CO_OWNER_ID}/${FILE_B}.png`;
const ITEM_KEY = `work/${OWNER_ID}/${FILE_C}.webp`;
const FEED_ART_KEY = `work/${OWNER_ID}/${FILE_D}.png`;
/** A persona-scoped key registered to PERSONA_ID. */
const OWN_PERSONA_KEY = `persona/${FILE_A}/${FILE_B}.jpg`;
/** A persona-scoped key registered to OTHER_PERSONA_ID. */
const OTHER_PERSONA_KEY = `persona/${FILE_C}/${FILE_D}.png`;

/** SEC-136: an owner-free member avatar key, registered to OWNER_ID. */
const MEMBER_AVATAR_KEY = `member-avatars/${FILE_B}/${FILE_C}.jpg`;

/** The key `copyObjectToPersonaScope` mints on its `index`-th call. */
function mintedKey(index: number): string {
  return `persona/${FILE_D}/00000000-0000-4000-8000-${String(index).padStart(12, '0')}.jpg`;
}

const registryRow = (
  storageKey: string,
  subprofileId: string,
  uploadedById: string | null,
): Partial<PersonaStorageKey> => ({
  storageKey,
  subprofileId,
  uploadedById,
  uploadKind: 'avatar',
});

describe('PersonaImageKeysService (T17)', () => {
  let storage: {
    copyObjectToPersonaScope: jest.Mock;
    describeObject: jest.Mock;
    deleteObjectByKey: jest.Mock;
  };
  let registry: {
    findOne: jest.Mock;
    find: jest.Mock;
    query: jest.Mock;
    delete: jest.Mock;
  };
  let manager: { insert: jest.Mock; query: jest.Mock; find: jest.Mock };
  let service: PersonaImageKeysService;

  beforeEach(() => {
    let copies = 0;
    storage = {
      copyObjectToPersonaScope: jest.fn(() => {
        copies += 1;
        return Promise.resolve(mintedKey(copies));
      }),
      describeObject: jest.fn(),
      deleteObjectByKey: jest.fn().mockResolvedValue(undefined),
    };
    registry = {
      findOne: jest.fn().mockResolvedValue(null),
      find: jest.fn().mockResolvedValue([]),
      query: jest.fn().mockResolvedValue([]),
      delete: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    manager = {
      insert: jest.fn().mockResolvedValue(undefined),
      query: jest.fn().mockResolvedValue([]),
      // The registry read for persona-scoped values.
      find: jest
        .fn()
        .mockResolvedValue([
          registryRow(OWN_PERSONA_KEY, PERSONA_ID, CO_OWNER_ID),
          registryRow(OTHER_PERSONA_KEY, OTHER_PERSONA_ID, OWNER_ID),
        ]),
    };
    service = new PersonaImageKeysService(
      storage as unknown as StorageService,
      registry as unknown as Repository<PersonaStorageKey>,
    );
  });

  const asManager = () => manager as unknown as EntityManager;

  describe('rehomeKeys', () => {
    it('copies each member-scoped key once to a key with no user id, registered with its uploader and kind', async () => {
      const rehomed = await service.rehomeKeys(asManager(), PERSONA_ID, [
        AVATAR_KEY,
        `/files/${COVER_KEY}`,
        AVATAR_KEY,
      ]);

      expect(storage.copyObjectToPersonaScope).toHaveBeenCalledTimes(2);
      expect(storage.copyObjectToPersonaScope).toHaveBeenCalledWith(
        AVATAR_KEY,
        { allowsPersonaScopedSource: false },
      );
      for (const freshKey of rehomed.values()) {
        expect(freshKey).toMatch(/^persona\//);
        expect(freshKey).not.toContain(OWNER_ID);
        expect(freshKey).not.toContain(CO_OWNER_ID);
        expect(storageKeyOwnerId(freshKey ?? '')).toBeNull();
      }
      expect(manager.insert).toHaveBeenCalledWith(PersonaStorageKey, {
        storageKey: mintedKey(1),
        subprofileId: PERSONA_ID,
        uploadedById: OWNER_ID,
        uploadKind: 'avatar',
      });
      expect(manager.insert).toHaveBeenCalledWith(PersonaStorageKey, {
        storageKey: mintedKey(2),
        subprofileId: PERSONA_ID,
        uploadedById: CO_OWNER_ID,
        uploadKind: 'persona-cover',
      });
    });

    it('carries a saved crop over to the new key', async () => {
      await service.rehomeKeys(asManager(), PERSONA_ID, [ITEM_KEY]);

      expect(manager.query).toHaveBeenCalledWith(
        expect.stringContaining('INSERT INTO "media_crops"'),
        [mintedKey(1), ITEM_KEY],
      );
    });

    it("keeps this persona's own persona-scoped key, external URLs and empty values", async () => {
      const rehomed = await service.rehomeKeys(asManager(), PERSONA_ID, [
        OWN_PERSONA_KEY,
        'https://images.example/photo.jpg',
        null,
        undefined,
        '',
      ]);

      expect(rehomed.size).toBe(0);
      expect(storage.copyObjectToPersonaScope).not.toHaveBeenCalled();
      expect(manager.insert).not.toHaveBeenCalled();
    });

    // Copying your own unlinked persona: the copy never shares a key with
    // the persona it came from.
    it("copies another persona's key to a fresh one, keeping that key's uploader and kind", async () => {
      const rehomed = await service.rehomeKeys(asManager(), PERSONA_ID, [
        OTHER_PERSONA_KEY,
      ]);

      expect(storage.copyObjectToPersonaScope).toHaveBeenCalledWith(
        OTHER_PERSONA_KEY,
        { allowsPersonaScopedSource: true },
      );
      expect(rehomed.get(OTHER_PERSONA_KEY)).toBe(mintedKey(1));
      expect(rehomed.get(OTHER_PERSONA_KEY)).not.toBe(OTHER_PERSONA_KEY);
      expect(manager.insert).toHaveBeenCalledWith(PersonaStorageKey, {
        storageKey: mintedKey(1),
        subprofileId: PERSONA_ID,
        uploadedById: OWNER_ID,
        uploadKind: 'avatar',
      });
    });

    it("copy-all gives this persona's own key a fresh one too, except the kept values", async () => {
      const rehomed = await service.rehomeKeys(
        asManager(),
        PERSONA_ID,
        [OWN_PERSONA_KEY, OTHER_PERSONA_KEY],
        { personaScopedMode: 'copy-all', keepValues: [OTHER_PERSONA_KEY] },
      );

      expect([...rehomed.keys()]).toEqual([OWN_PERSONA_KEY]);
      expect(rehomed.get(OWN_PERSONA_KEY)).not.toBe(OWN_PERSONA_KEY);
      expect(manager.insert).toHaveBeenCalledWith(PersonaStorageKey, {
        storageKey: mintedKey(1),
        subprofileId: PERSONA_ID,
        uploadedById: CO_OWNER_ID,
        uploadKind: 'avatar',
      });
    });

    it('leaves member-scoped keys alone when asked to (a linked persona)', async () => {
      const rehomed = await service.rehomeKeys(
        asManager(),
        PERSONA_ID,
        [AVATAR_KEY, OTHER_PERSONA_KEY],
        { shouldCopyMemberScoped: false },
      );

      expect([...rehomed.keys()]).toEqual([OTHER_PERSONA_KEY]);
    });

    describe('owner-free member avatar keys (SEC-136)', () => {
      it('copies one to a persona-scoped key, registered to its registry owner as an avatar', async () => {
        manager.query.mockImplementation((sql: string) =>
          Promise.resolve(
            sql.includes('"member_storage_keys"')
              ? [{ storage_key: MEMBER_AVATAR_KEY, user_id: OWNER_ID }]
              : [],
          ),
        );

        const rehomed = await service.rehomeKeys(asManager(), PERSONA_ID, [
          MEMBER_AVATAR_KEY,
          `/files/${MEMBER_AVATAR_KEY}`,
        ]);

        expect(storage.copyObjectToPersonaScope).toHaveBeenCalledWith(
          MEMBER_AVATAR_KEY,
          { allowsPersonaScopedSource: false },
        );
        expect(rehomed.get(MEMBER_AVATAR_KEY)).toMatch(/^persona\//);
        expect(rehomed.get(`/files/${MEMBER_AVATAR_KEY}`)).toMatch(
          /^persona\//,
        );
        expect(manager.insert).toHaveBeenCalledWith(PersonaStorageKey, {
          storageKey: mintedKey(1),
          subprofileId: PERSONA_ID,
          uploadedById: OWNER_ID,
          uploadKind: 'avatar',
        });
        // The owners come from ONE registry read through the transaction.
        const registryReads = (
          manager.query.mock.calls as [string, unknown[]][]
        ).filter(([sql]) => sql.includes('"member_storage_keys"'));
        expect(registryReads).toHaveLength(1);
        expect(registryReads[0]?.[1]).toEqual([[MEMBER_AVATAR_KEY]]);
      });

      it('registers a copy of an unregistered one with no uploader', async () => {
        await service.rehomeKeys(asManager(), PERSONA_ID, [MEMBER_AVATAR_KEY]);

        expect(manager.insert).toHaveBeenCalledWith(PersonaStorageKey, {
          storageKey: mintedKey(1),
          subprofileId: PERSONA_ID,
          uploadedById: null,
          uploadKind: 'avatar',
        });
      });

      it('leaves one alone on a linked persona and reads no owner', async () => {
        const rehomed = await service.rehomeKeys(
          asManager(),
          PERSONA_ID,
          [MEMBER_AVATAR_KEY],
          { shouldCopyMemberScoped: false },
        );

        expect(rehomed.size).toBe(0);
        expect(manager.query).not.toHaveBeenCalled();
      });

      it('counts as a storage key for a persona write, so an unlinked persona copies it', async () => {
        manager.query.mockImplementation((sql: string) =>
          Promise.resolve(
            sql.includes('"link_visibility"')
              ? [{ link_visibility: SubprofileLinkVisibility.Unlinked }]
              : [{ storage_key: MEMBER_AVATAR_KEY, user_id: OWNER_ID }],
          ),
        );

        const rehomed = await service.rehomeForPersonaWrite(
          asManager(),
          PERSONA_ID,
          [MEMBER_AVATAR_KEY],
        );

        expect(rehomed.get(MEMBER_AVATAR_KEY)).toBe(mintedKey(1));
      });
    });

    it('clears a reference whose object is gone, so the user id goes with it', async () => {
      storage.copyObjectToPersonaScope.mockRejectedValueOnce(
        Object.assign(new Error('missing'), { name: 'NoSuchKey' }),
      );

      const rehomed = await service.rehomeKeys(asManager(), PERSONA_ID, [
        AVATAR_KEY,
      ]);

      expect(rehomed.get(AVATAR_KEY)).toBeNull();
      expect(manager.insert).not.toHaveBeenCalled();
    });

    // F7: a persona-scoped key is read by every signed-in active member, so
    // a session-gated source is never copied into it.
    it.each([
      ['a DM image', `message-images/${OWNER_ID}/${FILE_A}.jpg`],
      ['an event photo', `gathering-photos/${OWNER_ID}/${FILE_B}.jpg`],
    ])(
      'drops %s without copying it, so the write still saves',
      async (_label, sessionGatedKey) => {
        const rehomed = await service.rehomeKeys(asManager(), PERSONA_ID, [
          sessionGatedKey,
        ]);

        expect(rehomed.get(sessionGatedKey)).toBeNull();
        expect(storage.copyObjectToPersonaScope).not.toHaveBeenCalled();
        expect(manager.insert).not.toHaveBeenCalled();
      },
    );

    it('fails on any other bucket error, so the write is retried', async () => {
      storage.copyObjectToPersonaScope.mockRejectedValueOnce(
        new Error('network down'),
      );

      await expect(
        service.rehomeKeys(asManager(), PERSONA_ID, [AVATAR_KEY]),
      ).rejects.toThrow('network down');
    });
  });

  describe('rehomeForPersonaWrite', () => {
    it('re-homes member uploads for an unlinked persona, read through the transaction', async () => {
      manager.query.mockResolvedValueOnce([
        { link_visibility: SubprofileLinkVisibility.Unlinked },
      ]);

      const rehomed = await service.rehomeForPersonaWrite(
        asManager(),
        PERSONA_ID,
        [ITEM_KEY],
      );

      expect(manager.query).toHaveBeenNthCalledWith(
        1,
        expect.stringContaining('"link_visibility"'),
        [PERSONA_ID],
      );
      expect(rehomed.get(ITEM_KEY)).toBe(mintedKey(1));
    });

    it("keeps member uploads on a linked persona, and still copies another persona's key", async () => {
      manager.query.mockResolvedValueOnce([
        { link_visibility: SubprofileLinkVisibility.Linked },
      ]);

      const rehomed = await service.rehomeForPersonaWrite(
        asManager(),
        PERSONA_ID,
        [ITEM_KEY, OTHER_PERSONA_KEY],
      );

      expect([...rehomed.keys()]).toEqual([OTHER_PERSONA_KEY]);
    });

    it('skips the read when no value is a storage key', async () => {
      await service.rehomeForPersonaWrite(asManager(), PERSONA_ID, [
        'https://images.example/photo.jpg',
        null,
      ]);

      expect(manager.query).not.toHaveBeenCalled();
    });
  });

  describe('rehomeUnlinkedPersona', () => {
    const stageReferences = () => {
      manager.query.mockImplementation((sql: string) => {
        if (sql.includes('FROM "subprofile_items"')) {
          return Promise.resolve([{ image_url: ITEM_KEY }]);
        }
        if (sql.includes('FROM "subprofile_feeds"')) {
          return Promise.resolve([{ image_key: FEED_ART_KEY }]);
        }
        return Promise.resolve([]);
      });
    };

    it('re-homes the avatar, cover, item images and feed art, and rewrites every reference', async () => {
      stageReferences();
      const persona = {
        id: PERSONA_ID,
        avatarUrl: AVATAR_KEY,
        coverUrl: COVER_KEY,
      };

      const rehomed = await service.rehomeUnlinkedPersona(
        asManager(),
        persona,
        'unlink',
      );

      expect(rehomed.size).toBe(4);
      expect(persona.avatarUrl).toBe(rehomed.get(AVATAR_KEY));
      expect(persona.coverUrl).toBe(rehomed.get(COVER_KEY));
      expect(persona.avatarUrl).not.toContain(OWNER_ID);
      expect(persona.coverUrl).not.toContain(CO_OWNER_ID);

      const statements = manager.query.mock.calls.map(
        ([sql, parameters]: [string, unknown[]]) => ({ sql, parameters }),
      );
      expect(statements).toContainEqual({
        sql: expect.stringContaining('UPDATE "subprofiles"') as unknown,
        parameters: [PERSONA_ID, persona.avatarUrl, persona.coverUrl],
      });
      expect(statements).toContainEqual({
        sql: expect.stringContaining('UPDATE "subprofile_items"') as unknown,
        parameters: [PERSONA_ID, ITEM_KEY, rehomed.get(ITEM_KEY)],
      });
      expect(statements).toContainEqual({
        sql: expect.stringContaining('UPDATE "subprofile_feeds"') as unknown,
        parameters: [PERSONA_ID, FEED_ART_KEY, rehomed.get(FEED_ART_KEY)],
      });
      // Revisions are re-homed lazily, on restore.
      expect(
        statements.some(({ sql }) =>
          sql.includes('UPDATE "subprofile_item_revisions"'),
        ),
      ).toBe(false);
    });

    describe('nested item images', () => {
      const BEFORE_KEY = `work/${OWNER_ID}/${FILE_A}.jpg`;
      const SESSION_ONE_KEY = `work/${OWNER_ID}/${FILE_B}.jpg`;
      const SESSION_TWO_KEY = `work/${OWNER_ID}/${FILE_C}.jpg`;
      const COVER_UP_ROW_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
      const IN_PROGRESS_ROW_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

      const stageNestedRows = (rows: { id: string; structured: unknown }[]) => {
        manager.query.mockImplementation((sql: string) =>
          Promise.resolve(
            sql.includes('SELECT "id", "structured" FROM "subprofile_items"')
              ? rows
              : [],
          ),
        );
      };

      it('moves a cover-up before photo and every session photo to fresh keys on unlink', async () => {
        stageNestedRows([
          {
            id: COVER_UP_ROW_ID,
            structured: {
              coverUp: { type: 'cover_up', beforeImageUrl: BEFORE_KEY },
            },
          },
          {
            id: IN_PROGRESS_ROW_ID,
            structured: {
              sessions: [
                { imageUrl: SESSION_ONE_KEY },
                { imageUrl: SESSION_TWO_KEY },
              ],
            },
          },
        ]);
        const persona = { id: PERSONA_ID, avatarUrl: null, coverUrl: null };

        const rehomed = await service.rehomeUnlinkedPersona(
          asManager(),
          persona,
          'unlink',
        );

        expect(rehomed.has(BEFORE_KEY)).toBe(true);
        expect(rehomed.has(SESSION_ONE_KEY)).toBe(true);
        expect(rehomed.has(SESSION_TWO_KEY)).toBe(true);
        const rewrittenCoverUp = {
          coverUp: {
            type: 'cover_up',
            beforeImageUrl: rehomed.get(BEFORE_KEY),
          },
        };
        const rewrittenInProgress = {
          sessions: [
            { imageUrl: rehomed.get(SESSION_ONE_KEY) },
            { imageUrl: rehomed.get(SESSION_TWO_KEY) },
          ],
        };
        expect(manager.query).toHaveBeenCalledWith(
          expect.stringContaining('SET "structured" = $2::jsonb') as unknown,
          [COVER_UP_ROW_ID, JSON.stringify(rewrittenCoverUp)],
        );
        expect(manager.query).toHaveBeenCalledWith(
          expect.stringContaining('SET "structured" = $2::jsonb') as unknown,
          [IN_PROGRESS_ROW_ID, JSON.stringify(rewrittenInProgress)],
        );
        expect(JSON.stringify(rewrittenCoverUp)).not.toContain(OWNER_ID);
        expect(JSON.stringify(rewrittenInProgress)).not.toContain(OWNER_ID);
      });

      it('leaves structured alone when no nested ref moved', async () => {
        stageNestedRows([
          {
            id: IN_PROGRESS_ROW_ID,
            structured: {
              sessions: [
                { imageUrl: 'https://images.example/session.jpg' },
                { imageUrl: OWN_PERSONA_KEY },
              ],
            },
          },
        ]);
        const persona = {
          id: PERSONA_ID,
          avatarUrl: AVATAR_KEY,
          coverUrl: null,
        };

        // Backfill keeps the persona's own key; the avatar still moves, so
        // the rewrite pass runs and skips the unchanged structured row.
        const rehomed = await service.rehomeUnlinkedPersona(
          asManager(),
          persona,
          'backfill',
        );

        expect(rehomed.has(AVATAR_KEY)).toBe(true);
        expect(rehomed.has(OWN_PERSONA_KEY)).toBe(false);
        const structuredWrites = manager.query.mock.calls.filter(
          ([sql]: [string]) => sql.includes('SET "structured"'),
        );
        expect(structuredWrites).toEqual([]);
      });
    });

    // Linked, then unlinked, then linked and unlinked again: the second
    // unlink must not carry a key the persona showed while linked.
    it('gives a key the persona already holds a fresh one on unlink', async () => {
      const persona = {
        id: PERSONA_ID,
        avatarUrl: OWN_PERSONA_KEY,
        coverUrl: null,
      };

      await service.rehomeUnlinkedPersona(asManager(), persona, 'unlink');

      expect(persona.avatarUrl).toBe(mintedKey(1));
      expect(persona.avatarUrl).not.toBe(OWN_PERSONA_KEY);
      expect(storage.copyObjectToPersonaScope).toHaveBeenCalledWith(
        OWN_PERSONA_KEY,
        { allowsPersonaScopedSource: true },
      );
      // The uploader the source row recorded stays on the new row.
      expect(manager.insert).toHaveBeenCalledWith(PersonaStorageKey, {
        storageKey: mintedKey(1),
        subprofileId: PERSONA_ID,
        uploadedById: CO_OWNER_ID,
        uploadKind: 'avatar',
      });
    });

    it('backfill writes nothing when every image is already the persona own key', async () => {
      const persona = {
        id: PERSONA_ID,
        avatarUrl: OWN_PERSONA_KEY,
        coverUrl: null,
      };

      await service.rehomeUnlinkedPersona(asManager(), persona, 'backfill');

      expect(persona.avatarUrl).toBe(OWN_PERSONA_KEY);
      expect(storage.copyObjectToPersonaScope).not.toHaveBeenCalled();
      const writes = manager.query.mock.calls.filter(([sql]: [string]) =>
        sql.trimStart().startsWith('UPDATE'),
      );
      expect(writes).toEqual([]);
    });

    it('moves every Studio release cover to a fresh key on unlink', async () => {
      manager.query.mockImplementation((sql: string) =>
        Promise.resolve(
          sql.includes('FROM "studio_releases"')
            ? [{ cover_key: OWN_PERSONA_KEY }]
            : [],
        ),
      );
      const persona = { id: PERSONA_ID, avatarUrl: null, coverUrl: null };

      const rehomed = await service.rehomeUnlinkedPersona(
        asManager(),
        persona,
        'unlink',
      );

      expect(rehomed.get(OWN_PERSONA_KEY)).toBe(mintedKey(1));
      const statements = manager.query.mock.calls.map(
        ([sql, parameters]: [string, unknown[]]) => ({ sql, parameters }),
      );
      expect(statements).toContainEqual({
        sql: expect.stringContaining('UPDATE "studio_releases"') as unknown,
        parameters: [PERSONA_ID, OWN_PERSONA_KEY, mintedKey(1)],
      });
    });

    it('moves every persona post photo to a fresh key on unlink', async () => {
      manager.query.mockImplementation((sql: string) =>
        Promise.resolve(
          sql.includes('FROM "subprofile_posts"')
            ? [{ image_key: OWN_PERSONA_KEY }]
            : [],
        ),
      );
      const persona = { id: PERSONA_ID, avatarUrl: null, coverUrl: null };

      const rehomed = await service.rehomeUnlinkedPersona(
        asManager(),
        persona,
        'unlink',
      );

      expect(rehomed.get(OWN_PERSONA_KEY)).toBe(mintedKey(1));
      const statements = manager.query.mock.calls.map(
        ([sql, parameters]: [string, unknown[]]) => ({ sql, parameters }),
      );
      expect(statements).toContainEqual({
        sql: expect.stringContaining('UPDATE "subprofile_posts"') as unknown,
        parameters: [PERSONA_ID, OWN_PERSONA_KEY, mintedKey(1)],
      });
    });
  });

  describe('serving and membership reads', () => {
    it('reads the registry row and the uploader status in one joined query', async () => {
      registry.query.mockResolvedValueOnce([
        { uploaded_by_id: OWNER_ID, uploader_status: 'suspended' },
      ]);

      await expect(
        service.findServingRegistration(OWN_PERSONA_KEY),
      ).resolves.toEqual({
        uploadedById: OWNER_ID,
        uploaderStatus: 'suspended',
      });
      expect(registry.query).toHaveBeenCalledTimes(1);
      expect(registry.query).toHaveBeenCalledWith(
        expect.stringContaining('LEFT JOIN "users"'),
        [OWN_PERSONA_KEY],
      );
    });

    it('answers membership from the registry joined to the persona members', async () => {
      registry.query.mockResolvedValueOnce([{ '?column?': 1 }]);

      await expect(
        service.isMemberOfKeyPersona(OWN_PERSONA_KEY, CO_OWNER_ID),
      ).resolves.toBe(true);
      expect(registry.query).toHaveBeenCalledWith(
        expect.stringContaining('JOIN "subprofile_members"'),
        [OWN_PERSONA_KEY, CO_OWNER_ID],
      );
    });

    it('refuses a caller who is not a member', async () => {
      await expect(
        service.isMemberOfKeyPersona(OWN_PERSONA_KEY, CO_OWNER_ID),
      ).resolves.toBe(false);
    });
  });

  describe('listObjectsUploadedBy', () => {
    it('lists the registered keys that still exist, with size, date and kind', async () => {
      registry.find.mockResolvedValue([
        { storageKey: OWN_PERSONA_KEY, uploadKind: 'avatar' },
        { storageKey: OTHER_PERSONA_KEY, uploadKind: 'work-image' },
      ]);
      storage.describeObject.mockImplementation((key: string) =>
        Promise.resolve(
          key === OWN_PERSONA_KEY
            ? { key, size: 9, lastModified: '2026-01-01T00:00:00.000Z' }
            : null,
        ),
      );

      await expect(service.listObjectsUploadedBy(OWNER_ID)).resolves.toEqual([
        {
          key: OWN_PERSONA_KEY,
          size: 9,
          lastModified: '2026-01-01T00:00:00.000Z',
          uploadKind: 'avatar',
        },
      ]);
    });
  });

  describe('forgetDeletedKeys', () => {
    it('drops the registry rows and crops of persona-scoped keys only', async () => {
      await service.forgetDeletedKeys([OWN_PERSONA_KEY, AVATAR_KEY]);

      expect(registry.delete).toHaveBeenCalledTimes(1);
      expect(registry.query).toHaveBeenCalledWith(
        expect.stringContaining('DELETE FROM "media_crops"'),
        [[OWN_PERSONA_KEY]],
      );
    });

    it('does nothing for a member-scoped key', async () => {
      await service.forgetDeletedKeys([AVATAR_KEY]);

      expect(registry.delete).not.toHaveBeenCalled();
      expect(registry.query).not.toHaveBeenCalled();
    });
  });

  describe('listKeysOf', () => {
    const STUDIO_AUDIO_KEY =
      'studio-audio/11111111-2222-4333-8444-555555555555/66666666-7777-4888-9999-000000000000.mp3';

    it('lists the persona images and the Studio audio of a persona being deleted', async () => {
      manager.find.mockResolvedValue([{ storageKey: OWN_PERSONA_KEY }]);
      manager.query.mockResolvedValue([{ storage_key: STUDIO_AUDIO_KEY }]);

      expect(await service.listKeysOf(asManager(), PERSONA_ID)).toEqual([
        OWN_PERSONA_KEY,
        STUDIO_AUDIO_KEY,
      ]);
      expect(manager.query).toHaveBeenCalledWith(
        expect.stringContaining('FROM "studio_audio_uploads"'),
        [PERSONA_ID],
      );
    });

    it('lists the persona post photos too, each key once', async () => {
      const POST_IMAGE_KEY =
        'persona/c0000000-0000-4000-8000-000000000011/c0000000-0000-4000-8000-000000000012.jpg';
      manager.find.mockResolvedValue([{ storageKey: OWN_PERSONA_KEY }]);
      manager.query.mockImplementation((sql: string) =>
        Promise.resolve(
          sql.includes('FROM "subprofile_posts"')
            ? [
                { storage_key: POST_IMAGE_KEY },
                { storage_key: OWN_PERSONA_KEY },
              ]
            : [{ storage_key: STUDIO_AUDIO_KEY }],
        ),
      );

      expect(await service.listKeysOf(asManager(), PERSONA_ID)).toEqual([
        OWN_PERSONA_KEY,
        STUDIO_AUDIO_KEY,
        POST_IMAGE_KEY,
      ]);
      expect(manager.query).toHaveBeenCalledWith(
        expect.stringContaining('FROM "subprofile_posts"'),
        [PERSONA_ID],
      );
    });
  });
});
