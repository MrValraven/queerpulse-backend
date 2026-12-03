import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as Sentry from '@sentry/node';
import { DataSource, Repository } from 'typeorm';
import {
  AccountDeletionProcessorService,
  CINEMA_SUBMISSION_ASSETS_OF_USER_SQL,
  CLEAR_ERASED_MEMBER_AVATAR_LEGACY_KEYS_SQL,
  CLEAR_ERASED_PERSONA_IDENTITY_TAGS_SQL,
  CLEAR_ERASED_STAFF_LANDING_CONSENT_SQL,
  CLEAR_ERASED_STAFF_LANDING_CREATOR_SQL,
  DELETE_ERASED_MEMBER_LANDING_SLOTS_SQL,
} from './account-deletion-processor.service';
import { ContentOwnerErasureService } from './content-owner-erasure.service';
import {
  DeletionRequest,
  DeletionRequestStatus,
} from './entities/deletion-request.entity';
import { CommunityOwnerOrphanService } from '../communities/community-owner-orphan.service';
import { EventPhoto } from '../events/entities/event-photo.entity';
import { forumThreadNotHeldByArchiveSql } from '../forum/forum-community-closure';
import { forumThreadLiveSql } from '../forum/forum-threads.service';
import { MediaReferenceResolver } from '../media-references/media-reference.resolver';
import { NotificationsService } from '../notifications/notifications.service';
import { StorageService } from '../storage/storage.service';
import { StudioAudioUploadsService } from '../storage/studio-audio-uploads.service';
import { MemberStorageKeysService } from '../storage/member-storage-keys.service';
import { MuxService } from '../cinema/mux.service';
import { RESTORE_TRACKS_OF_ERASED_CLAIMANT_SQL } from '../studio/studio-claim-store';
import { BUYER_PURCHASES_ERASURE_SQL } from '../studio/studio-purchases-erasure';
import { KEPT_SOURCE_KEYS_HELD_SQL } from '../studio/studio-kept-tracks';
import { SubprofileMembershipService } from '../subprofiles/subprofile-membership.service';
import { Profile } from '../users/entities/profile.entity';
import { User } from '../users/entities/user.entity';
import { Handle, HandleOwnerKind } from '../handles/entities/handle.entity';
import { releaseHandleWithin } from '../handles/handles.service';
import { Subprofile } from '../subprofiles/entities/subprofile.entity';
import { PersonaStorageKey } from '../storage/entities/persona-storage-key.entity';
import { PublicCopiesService } from '../public-copies/public-copies.service';
import {
  hashSuppressedEmail,
  hmacSuppressedEmail,
} from './entities/email-suppression.entity';

// ENG-729: sweep failures go to Sentry through `reportBackgroundError`.
jest.mock('@sentry/node', () => ({ captureException: jest.fn() }));

// Step 2d releases erased personas' handles through the registry's own
// release. Partial mock: every other export stays real.
jest.mock('../handles/handles.service', () => ({
  ...jest.requireActual<Record<string, unknown>>('../handles/handles.service'),
  releaseHandleWithin: jest.fn(),
}));

/**
 * Step 4 of `eraseAccount`: what a member's erasure does to the objects they
 * uploaded.
 *
 * The bug these tests exist to keep closed: `event_photos.uploader_id` is `ON
 * DELETE SET NULL`, so a gathering photo's ROW survives the erasure with a null
 * uploader. Step 4 used to delete every object under `gathering-photos/<userId>/`
 * regardless, which left the album holding a tile that could never load again.
 * The same split hit every other `SET NULL` content type carrying media (a
 * listing gallery, a housing gallery, a community cover, a group photo).
 *
 * The chosen fix is the one the rest of the codebase already made: an object is
 * deleted only once nothing references it, exactly as `StorageMaintenanceService`,
 * `MyMediaService` and `AdminMediaService` delete. So the assertions here are
 * about WHICH objects go, and about the two directions the check can fail in.
 *
 * The DB half of the erasure (suppression row, moderation pseudonymization, the
 * `users` delete that cascades) is asserted only where step 4 depends on it;
 * the SQL semantics of the cascade belong to Postgres and to the e2e layer.
 */
describe('AccountDeletionProcessorService storage erasure', () => {
  const USER_ID = 'erased-member-id';
  const REQUEST_ID = 'deletion-request-id';

  // A gathering photo this member uploaded. Its `event_photos` row OUTLIVES the
  // erasure (SET NULL), so the object has to outlive it too.
  const GATHERING_PHOTO_KEY = `gathering-photos/${USER_ID}/album-tile.jpg`;
  // The member's own avatar. Its `profiles` row cascades away with the user, so
  // nothing references this once the transaction commits and it must go: this
  // is the leak the whole step exists to close.
  const AVATAR_KEY = `avatars/${USER_ID}/portrait.jpg`;
  // Presigned, never persisted to any column. Referenced by nothing from the
  // moment it was written, and still has to go.
  const ABANDONED_KEY = `work/${USER_ID}/never-saved.jpg`;

  let deletionRequests: {
    find: jest.Mock;
    update: jest.Mock;
  };
  let storage: {
    listUserObjects: jest.Mock;
    deleteObjectByKey: jest.Mock;
    deleteUserObjects: jest.Mock;
  };
  let manager: {
    createQueryBuilder: jest.Mock;
    query: jest.Mock;
    delete: jest.Mock;
    find: jest.Mock;
  };
  let dataSource: {
    transaction: jest.Mock;
    getRepository: jest.Mock;
    query: jest.Mock;
  };
  let communityOwnerOrphan: { handleOwnerErasure: jest.Mock };
  let contentOwnerErasure: { eraseFor: jest.Mock };
  let notifications: { create: jest.Mock; createForRecipients: jest.Mock };
  let subprofileMembership: { handOverCreatedPersonasFor: jest.Mock };
  let studioAudioUploads: { deleteObjectsAndForget: jest.Mock };
  /** SEC-136: the owner-free member avatar registry. No keys by default. */
  let memberStorageKeys: {
    listKeysOf: jest.Mock;
    forgetDeletedKeys: jest.Mock;
  };
  /** Members-only images: the public copies of the member's own images. No
   *  keys by default. */
  let publicCopies: { keysOfUser: jest.Mock };
  let muxService: {
    deleteAsset: jest.Mock;
    cancelDirectUpload: jest.Mock;
    getUpload: jest.Mock;
  };
  // Backs `suppressionPepper`. No pepper by default (the legacy key path).
  let config: { get: jest.Mock };
  // The suppression insert's `values(...)`, so SEC-14 can read the key.
  let suppressionValues: jest.Mock;
  let service: AccountDeletionProcessorService;

  /** Entities whose repository throws, to force a degraded resolution. */
  let failingEntities: Set<unknown>;
  /** Rows the stubbed `event_photos` repository reports as still referencing. */
  let eventPhotoRows: Array<{ id: string; storageKey: string }>;
  /** T17: the persona-scoped keys the registry says this member uploaded. */
  let personaRegistryRows: Array<{ storageKey: string }>;
  /** T17: persona rows the stubbed `subprofiles` repository reports as still
   *  showing an image (a persona handed over to a co-owner). */
  let personaRows: Array<Record<string, unknown>>;
  /** T17: the registry repository's delete, per erased persona key. */
  let personaRegistryDelete: jest.Mock;

  const dueRequest = (): DeletionRequest =>
    ({
      id: REQUEST_ID,
      userId: USER_ID,
      status: DeletionRequestStatus.Grace,
      scheduledFor: new Date(Date.now() - 1000),
      finalWarningSentAt: null,
    }) as DeletionRequest;

  const deletedKeys = (): string[] =>
    (storage.deleteObjectByKey.mock.calls as Array<[string]>).map(
      ([key]) => key,
    );

  /** Jest's global call counter for a mock's first invocation, so two mocks can
   *  be ordered against each other. `-1` when the mock was never called, which
   *  fails the comparison loudly rather than passing on `undefined`. */
  const firstCallOrder = (mock: jest.Mock): number =>
    mock.mock.invocationCallOrder[0] ?? -1;

  beforeEach(() => {
    failingEntities = new Set();
    eventPhotoRows = [{ id: 'photo-1', storageKey: GATHERING_PHOTO_KEY }];
    personaRegistryRows = [];
    personaRows = [];
    personaRegistryDelete = jest.fn().mockResolvedValue({ affected: 1 });

    // One chainable stub covering both query builders the transaction uses: the
    // `addSelect('user.email')` read and the suppression `insert().orIgnore()`.
    const queryBuilder: Record<string, unknown> = {};
    suppressionValues = jest.fn().mockReturnValue(queryBuilder);
    Object.assign(queryBuilder, {
      addSelect: jest.fn().mockReturnValue(queryBuilder),
      where: jest.fn().mockReturnValue(queryBuilder),
      getOne: jest
        .fn()
        .mockResolvedValue({ id: USER_ID, email: 'member@example.test' }),
      insert: jest.fn().mockReturnValue(queryBuilder),
      into: jest.fn().mockReturnValue(queryBuilder),
      values: suppressionValues,
      orIgnore: jest.fn().mockReturnValue(queryBuilder),
      execute: jest.fn().mockResolvedValue(undefined),
    });

    manager = {
      createQueryBuilder: jest.fn().mockReturnValue(queryBuilder),
      // `[]` is what `manager.query` returns for a statement that matches no
      // rows, and step 2b reads its results as arrays.
      query: jest.fn().mockResolvedValue([]),
      delete: jest.fn().mockResolvedValue({ affected: 1 }),
      // Step 2d's persona and handle reads. None by default.
      find: jest.fn().mockResolvedValue([]),
    };
    (releaseHandleWithin as jest.Mock).mockReset().mockResolvedValue(undefined);

    // The `MediaReferenceResolver` step 4 uses is constructed below from this
    // same DataSource stub, so the stub is also what decides which keys come
    // back referenced. It is the real resolver rather than a mock deliberately:
    // the thing under test is whether a surviving row keeps its object, and a
    // stubbed "yes it is referenced" would assert nothing about that.
    // Every source either `find()`s a plain column or query-builds a jsonb one
    // (the persona-item nested-photo source narrows its columns with
    // `select`); only the `event_photos` source is given a matching row.
    dataSource = {
      transaction: jest.fn(
        async (run: (entityManager: unknown) => Promise<unknown>) =>
          run(manager),
      ),
      getRepository: jest.fn((entity: unknown) => {
        if (failingEntities.has(entity)) {
          throw new Error('reference source unavailable');
        }
        const arrayQueryBuilder: Record<string, unknown> = {};
        Object.assign(arrayQueryBuilder, {
          select: jest.fn().mockReturnValue(arrayQueryBuilder),
          where: jest.fn().mockReturnValue(arrayQueryBuilder),
          andWhere: jest.fn().mockReturnValue(arrayQueryBuilder),
          getMany: jest.fn().mockResolvedValue([]),
        });
        return {
          metadata: { tableName: 'stub_table' },
          find: jest
            .fn()
            .mockResolvedValue(
              entity === EventPhoto
                ? eventPhotoRows
                : entity === PersonaStorageKey
                  ? personaRegistryRows
                  : entity === Subprofile
                    ? personaRows
                    : [],
            ),
          delete: personaRegistryDelete,
          createQueryBuilder: jest.fn().mockReturnValue(arrayQueryBuilder),
        };
      }),
      // The Pulse Live question source reads raw SQL; no quiz holds these keys.
      query: jest.fn().mockResolvedValue([]),
    };

    storage = {
      listUserObjects: jest.fn().mockResolvedValue([
        { key: GATHERING_PHOTO_KEY, size: 1, lastModified: null },
        { key: AVATAR_KEY, size: 1, lastModified: null },
        { key: ABANDONED_KEY, size: 1, lastModified: null },
      ]),
      deleteObjectByKey: jest.fn().mockResolvedValue(undefined),
      deleteUserObjects: jest.fn().mockResolvedValue(0),
    };

    deletionRequests = {
      // First call is the erasure sweep, second is the final-warning sweep.
      find: jest
        .fn()
        .mockResolvedValueOnce([dueRequest()])
        .mockResolvedValue([]),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };

    communityOwnerOrphan = { handleOwnerErasure: jest.fn() };
    contentOwnerErasure = { eraseFor: jest.fn() };
    notifications = { create: jest.fn(), createForRecipients: jest.fn() };
    subprofileMembership = {
      handOverCreatedPersonasFor: jest.fn().mockResolvedValue(undefined),
    };
    studioAudioUploads = {
      deleteObjectsAndForget: jest.fn().mockResolvedValue(undefined),
    };
    memberStorageKeys = {
      listKeysOf: jest.fn().mockResolvedValue([]),
      forgetDeletedKeys: jest.fn().mockResolvedValue(undefined),
    };
    publicCopies = { keysOfUser: jest.fn().mockResolvedValue([]) };
    muxService = {
      deleteAsset: jest.fn().mockResolvedValue(undefined),
      cancelDirectUpload: jest.fn().mockResolvedValue(undefined),
      getUpload: jest
        .fn()
        .mockResolvedValue({ status: 'waiting', assetId: null }),
    };
    config = { get: jest.fn().mockReturnValue(undefined) };

    service = new AccountDeletionProcessorService(
      deletionRequests as unknown as Repository<DeletionRequest>,
      dataSource as unknown as DataSource,
      storage as unknown as StorageService,
      communityOwnerOrphan as unknown as CommunityOwnerOrphanService,
      contentOwnerErasure as unknown as ContentOwnerErasureService,
      notifications as unknown as NotificationsService,
      new MediaReferenceResolver(dataSource as unknown as DataSource),
      subprofileMembership as unknown as SubprofileMembershipService,
      studioAudioUploads as unknown as StudioAudioUploadsService,
      config as unknown as ConfigService,
      muxService as unknown as MuxService,
      memberStorageKeys as unknown as MemberStorageKeysService,
      publicCopies as unknown as PublicCopiesService,
    );
    // No real waiting between Mux release attempts in specs.
    service.muxReleaseBackoffMs = [0, 0];
  });

  describe('email suppression key (SEC-14)', () => {
    it('writes the suppression row under the peppered HMAC key when a pepper is configured', async () => {
      config.get.mockImplementation((key: string) =>
        key === 'banEvasion.pepper' ? 'test-pepper' : undefined,
      );

      await service.processDueDeletions();

      const pepperedKey = hmacSuppressedEmail(
        'member@example.test',
        'test-pepper',
      );
      expect(pepperedKey).not.toBeNull();
      expect(suppressionValues).toHaveBeenCalledWith({
        emailHash: pepperedKey,
        reason: 'account_deleted',
      });
      expect(suppressionValues).not.toHaveBeenCalledWith(
        expect.objectContaining({
          emailHash: hashSuppressedEmail('member@example.test'),
        }),
      );
    });

    it('keeps writing a row under the legacy key when no pepper is configured', async () => {
      await service.processDueDeletions();

      expect(suppressionValues).toHaveBeenCalledWith({
        emailHash: hashSuppressedEmail('member@example.test'),
        reason: 'account_deleted',
      });
    });
  });

  describe('what survives the erasure', () => {
    it('keeps the gathering photo whose album row outlives the member, and deletes the objects nothing points at', async () => {
      // THE central assertion. `event_photos.uploader_id` is SET NULL, so the
      // tile stays in the album with no uploader; deleting the object under it
      // would leave a permanently broken tile in someone else's record of their
      // own event. The avatar and the abandoned upload are referenced by
      // nothing once the user row is gone, so they go.
      await service.processDueDeletions();

      expect(deletedKeys()).toEqual([AVATAR_KEY, ABANDONED_KEY]);
      expect(deletedKeys()).not.toContain(GATHERING_PHOTO_KEY);
    });

    it('never falls back to the blanket per-prefix sweep', async () => {
      // `StorageService.deleteUserObjects` removes everything under
      // `<kind>/<userId>/` with no reference check at all. Calling it is the
      // bug: it is what deleted the gathering photo out from under its row.
      await service.processDueDeletions();

      expect(storage.deleteUserObjects).not.toHaveBeenCalled();
    });

    it('deletes the gathering photo once its album row is gone too', async () => {
      // The mirror case, so the retention is not simply "gathering photos are
      // immortal": if the gathering itself was deleted (the `event_id` FK is
      // CASCADE), nothing references the object and it is erased like any other.
      eventPhotoRows = [];

      await service.processDueDeletions();

      expect(deletedKeys()).toContain(GATHERING_PHOTO_KEY);
    });
  });

  // T17: an unlinked persona's images live under `persona/<uuid>/<uuid><ext>`,
  // which the per-prefix listing cannot find; the registry names their
  // uploader until the user row goes.
  describe('persona-scoped images the member uploaded', () => {
    const SEGMENT = '0b6f2a4c-1d2e-4f30-9a8b-7c6d5e4f3a2b';
    const UNUSED_PERSONA_KEY = `persona/${SEGMENT}/5a4b3c2d-1e0f-4a9b-8c7d-6e5f4a3b2c1d.jpg`;
    const SHOWN_PERSONA_KEY = `persona/${SEGMENT}/6b5c4d3e-2f1a-4b0c-9d8e-7f6a5b4c3d2e.png`;

    beforeEach(() => {
      personaRegistryRows = [
        { storageKey: UNUSED_PERSONA_KEY },
        { storageKey: SHOWN_PERSONA_KEY },
      ];
    });

    it('reads them before the transaction, while the uploader column still names the member', async () => {
      await service.processDueDeletions();

      const registryRead = (dataSource.getRepository.mock.calls as unknown[][])
        .map(([entity], index) => ({ entity, index }))
        .find(({ entity }) => entity === PersonaStorageKey);
      expect(registryRead).toBeDefined();
      const readOrder =
        dataSource.getRepository.mock.invocationCallOrder[
          registryRead?.index ?? -1
        ] ?? -1;
      expect(readOrder).toBeLessThan(firstCallOrder(dataSource.transaction));
    });

    it('erases the ones nothing shows, with their registry rows, and keeps one a handed-over persona still shows', async () => {
      personaRows = [
        {
          id: 'persona-1',
          avatarUrl: SHOWN_PERSONA_KEY,
          displayName: 'Nightform',
          handle: 'nightform',
        },
      ];

      await service.processDueDeletions();

      expect(deletedKeys()).toContain(UNUSED_PERSONA_KEY);
      expect(deletedKeys()).not.toContain(SHOWN_PERSONA_KEY);
      expect(personaRegistryDelete).toHaveBeenCalledWith({
        storageKey: UNUSED_PERSONA_KEY,
      });
      expect(personaRegistryDelete).not.toHaveBeenCalledWith({
        storageKey: SHOWN_PERSONA_KEY,
      });
    });

    it('deletes none of them when the reference check degraded', async () => {
      failingEntities.add(Profile);

      await service.processDueDeletions();

      expect(deletedKeys()).not.toContain(UNUSED_PERSONA_KEY);
      expect(personaRegistryDelete).not.toHaveBeenCalled();
    });
  });

  // SEC-136: a new avatar lives under `member-avatars/<uuid>/<uuid><ext>`,
  // which names nobody, so the per-prefix listing cannot find it; the
  // `member_storage_keys` registry names its owner until the user row goes.
  // Avatars still under the legacy `avatars/<userId>/...` prefix are found by
  // the listing, as before.
  describe('owner-free member avatars the member uploaded', () => {
    const UNUSED_MEMBER_AVATAR_KEY =
      'member-avatars/7c6d5e4f-3a2b-4c1d-8e0f-9a8b7c6d5e4f/8d7e6f5a-4b3c-4d2e-9f1a-0b9c8d7e6f5a.jpg';
    const SHOWN_MEMBER_AVATAR_KEY =
      'member-avatars/9e8f7a6b-5c4d-4e3f-a0b1-c2d3e4f5a6b7/0f9a8b7c-6d5e-4f4a-b1c2-d3e4f5a6b7c8.webp';

    beforeEach(() => {
      memberStorageKeys.listKeysOf.mockResolvedValue([
        UNUSED_MEMBER_AVATAR_KEY,
        SHOWN_MEMBER_AVATAR_KEY,
      ]);
    });

    it('reads them before the transaction, while the registry still names the member', async () => {
      await service.processDueDeletions();

      expect(memberStorageKeys.listKeysOf).toHaveBeenCalledWith(USER_ID);
      expect(firstCallOrder(memberStorageKeys.listKeysOf)).toBeLessThan(
        firstCallOrder(dataSource.transaction),
      );
    });

    it('clears the legacy key on their rows inside the transaction, before the user row goes', async () => {
      await service.processDueDeletions();

      const clearCall = (
        manager.query.mock.calls as Array<[string, unknown[]]>
      ).findIndex(
        ([sql]) => sql === CLEAR_ERASED_MEMBER_AVATAR_LEGACY_KEYS_SQL,
      );
      expect(clearCall).toBeGreaterThanOrEqual(0);
      expect(
        (manager.query.mock.calls as Array<[string, unknown[]]>)[
          clearCall
        ]?.[1],
      ).toEqual([USER_ID]);
      expect(CLEAR_ERASED_MEMBER_AVATAR_LEGACY_KEYS_SQL).toContain(
        '"legacy_key" = NULL',
      );
      expect(CLEAR_ERASED_MEMBER_AVATAR_LEGACY_KEYS_SQL).toContain(
        '"user_id" = $1',
      );
      const clearOrder =
        manager.query.mock.invocationCallOrder[clearCall] ?? -1;
      expect(clearOrder).toBeLessThan(firstCallOrder(manager.delete));
    });

    it('erases the ones nothing shows and forgets their registry rows, and keeps one a surviving row still shows with its row', async () => {
      personaRows = [
        {
          id: 'persona-1',
          avatarUrl: SHOWN_MEMBER_AVATAR_KEY,
          displayName: 'Nightform',
          handle: 'nightform',
        },
      ];

      await service.processDueDeletions();

      expect(deletedKeys()).toContain(UNUSED_MEMBER_AVATAR_KEY);
      expect(deletedKeys()).not.toContain(SHOWN_MEMBER_AVATAR_KEY);
      expect(memberStorageKeys.forgetDeletedKeys).toHaveBeenCalledWith([
        UNUSED_MEMBER_AVATAR_KEY,
      ]);
      const forgottenKeys = (
        memberStorageKeys.forgetDeletedKeys.mock.calls as Array<[string[]]>
      ).flatMap(([keys]) => keys);
      expect(forgottenKeys).not.toContain(SHOWN_MEMBER_AVATAR_KEY);
    });

    it('still finds the legacy avatar through the per-prefix listing', async () => {
      await service.processDueDeletions();

      expect(storage.listUserObjects).toHaveBeenCalledWith(USER_ID);
      expect(deletedKeys()).toContain(AVATAR_KEY);
      expect(deletedKeys()).toContain(UNUSED_MEMBER_AVATAR_KEY);
      const forgottenKeys = (
        memberStorageKeys.forgetDeletedKeys.mock.calls as Array<[string[]]>
      ).flatMap(([keys]) => keys);
      expect(forgottenKeys).not.toContain(AVATAR_KEY);
    });

    it('deletes and forgets none of them when the reference check degraded', async () => {
      failingEntities.add(Profile);

      await service.processDueDeletions();

      expect(deletedKeys()).not.toContain(UNUSED_MEMBER_AVATAR_KEY);
      expect(memberStorageKeys.forgetDeletedKeys).not.toHaveBeenCalled();
    });
  });

  // Studio audio keys (`studio-audio/<uuid>/<uuid>.<ext>`) name nobody, and
  // step 3 cascades away the rows that tie them to the member, so step 2f
  // reads them inside the transaction and step 4b deletes them after commit.
  describe('Studio audio the member uploaded', () => {
    const STUDIO_AUDIO_SQL_MARKER = 'FROM "studio_audio_uploads" "upload"';
    const SOLE_PERSONA_AUDIO_KEY =
      'studio-audio/1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f/2d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f6a.mp3';
    const UNCONFIRMED_AUDIO_KEY =
      'studio-audio/3e4f5a6b-7c8d-4e9f-0a1b-2c3d4e5f6a7b/4f5a6b7c-8d9e-4f0a-1b2c-3d4e5f6a7b8c.flac';

    const studioAudioQueryIndex = (): number =>
      (manager.query.mock.calls as Array<[string, unknown[]]>).findIndex(
        ([sql]) => sql.includes(STUDIO_AUDIO_SQL_MARKER),
      );

    it('reads the keys after the persona hand-over and deletes them after the transaction commits', async () => {
      manager.query.mockImplementation((sql: string) =>
        Promise.resolve(
          sql.includes(STUDIO_AUDIO_SQL_MARKER)
            ? [
                { storage_key: SOLE_PERSONA_AUDIO_KEY },
                { storage_key: UNCONFIRMED_AUDIO_KEY },
              ]
            : [],
        ),
      );
      const commit = jest.fn();
      dataSource.transaction.mockImplementation(
        async (run: (entityManager: unknown) => Promise<unknown>) => {
          const result = await run(manager);
          commit();
          return result;
        },
      );

      await service.processDueDeletions();

      const queryIndex = studioAudioQueryIndex();
      expect(queryIndex).toBeGreaterThanOrEqual(0);
      const [studioSql, studioParams] = (
        manager.query.mock.calls as Array<[string, unknown[]]>
      )[queryIndex]!;
      expect(studioSql).toContain('"persona"."user_id" = $1');
      expect(studioSql).toContain('"upload"."uploaded_by_id" = $1');
      expect(studioSql).toContain(
        '"track"."audio_key" = "upload"."storage_key"',
      );
      expect(studioParams).toEqual([USER_ID]);

      // Read after step 0c, so `persona.user_id` names only the personas the
      // cascade removes, and before the user delete nulls `uploaded_by_id`.
      const queryOrder = manager.query.mock.invocationCallOrder[queryIndex]!;
      expect(
        firstCallOrder(subprofileMembership.handOverCreatedPersonasFor),
      ).toBeLessThan(queryOrder);
      expect(queryOrder).toBeLessThan(firstCallOrder(manager.delete));

      // Deleted after commit: object deletion cannot roll back.
      expect(studioAudioUploads.deleteObjectsAndForget).toHaveBeenCalledTimes(
        1,
      );
      expect(studioAudioUploads.deleteObjectsAndForget).toHaveBeenCalledWith([
        SOLE_PERSONA_AUDIO_KEY,
        UNCONFIRMED_AUDIO_KEY,
      ]);
      expect(firstCallOrder(commit)).toBeLessThan(
        firstCallOrder(studioAudioUploads.deleteObjectsAndForget),
      );
      // Kept out of the media reference gate, which has no Studio audio
      // source and would misjudge a key a track still holds.
      expect(deletedKeys()).not.toContain(SOLE_PERSONA_AUDIO_KEY);
      expect(deletedKeys()).not.toContain(UNCONFIRMED_AUDIO_KEY);
    });

    it('keeps the Studio audio a pending kept copy still reads', async () => {
      manager.query.mockImplementation((sql: string) =>
        Promise.resolve(
          sql.includes(STUDIO_AUDIO_SQL_MARKER)
            ? [
                { storage_key: SOLE_PERSONA_AUDIO_KEY },
                { storage_key: UNCONFIRMED_AUDIO_KEY },
              ]
            : [],
        ),
      );
      dataSource.query.mockImplementation((sql: string) =>
        Promise.resolve(
          sql === KEPT_SOURCE_KEYS_HELD_SQL
            ? [{ source_audio_key: SOLE_PERSONA_AUDIO_KEY }]
            : [],
        ),
      );

      await service.processDueDeletions();

      expect(
        dataSource.query.mock.calls.filter(
          ([sql]) => sql === KEPT_SOURCE_KEYS_HELD_SQL,
        ),
      ).toEqual([
        [
          KEPT_SOURCE_KEYS_HELD_SQL,
          [[SOLE_PERSONA_AUDIO_KEY, UNCONFIRMED_AUDIO_KEY]],
        ],
      ]);
      expect(studioAudioUploads.deleteObjectsAndForget.mock.calls).toEqual([
        [[UNCONFIRMED_AUDIO_KEY]],
      ]);
    });

    it('deletes no Studio audio when the member has none', async () => {
      await service.processDueDeletions();

      expect(studioAudioQueryIndex()).toBeGreaterThanOrEqual(0);
      expect(studioAudioUploads.deleteObjectsAndForget).not.toHaveBeenCalled();
    });
  });

  // Step 2l and 4d: a member's submission film files live on Mux, outside the
  // database, so the cascade of `cinema_submissions` alone would strand them.
  describe('Cinema submission film files', () => {
    const ASSET_ID = 'mux-asset-live';
    const REPLACED_ASSET_ID = 'mux-asset-replaced';
    const OTHER_ASSET_ID = 'mux-asset-other-film';
    const UPLOAD_ID = 'mux-upload-waiting';

    const submissionRows = [
      {
        mux_asset_id: ASSET_ID,
        replaced_mux_asset_id: REPLACED_ASSET_ID,
        mux_upload_id: null,
      },
      {
        mux_asset_id: OTHER_ASSET_ID,
        replaced_mux_asset_id: null,
        mux_upload_id: null,
      },
      {
        mux_asset_id: null,
        replaced_mux_asset_id: null,
        mux_upload_id: UPLOAD_ID,
      },
    ];

    const stubSubmissionRows = (
      rows: Array<Record<string, string | null>>,
    ): void => {
      manager.query.mockImplementation((sql: string) =>
        Promise.resolve(
          sql === CINEMA_SUBMISSION_ASSETS_OF_USER_SQL ? rows : [],
        ),
      );
    };

    const deletedAssetIds = (): string[] =>
      (muxService.deleteAsset.mock.calls as Array<[string]>).map(
        ([assetId]) => assetId,
      );

    it("reads the erased member's submission asset and upload ids inside the transaction, before the cascade", async () => {
      stubSubmissionRows(submissionRows);

      await service.processDueDeletions();

      const queryCalls = manager.query.mock.calls as Array<[string, unknown[]]>;
      const readIndex = queryCalls.findIndex(
        ([sql]) => sql === CINEMA_SUBMISSION_ASSETS_OF_USER_SQL,
      );
      expect(readIndex).toBeGreaterThanOrEqual(0);
      expect(queryCalls[readIndex]![1]).toEqual([USER_ID]);
      expect(CINEMA_SUBMISSION_ASSETS_OF_USER_SQL).toContain(
        'FROM "cinema_submissions"',
      );
      expect(CINEMA_SUBMISSION_ASSETS_OF_USER_SQL).toContain(
        '"submitter_user_id" = $1',
      );
      expect(CINEMA_SUBMISSION_ASSETS_OF_USER_SQL).toContain(
        '"mux_asset_id" IS NOT NULL',
      );
      expect(CINEMA_SUBMISSION_ASSETS_OF_USER_SQL).toContain(
        '"replaced_mux_asset_id" IS NOT NULL',
      );
      expect(CINEMA_SUBMISSION_ASSETS_OF_USER_SQL).toContain(
        '"mux_upload_id" IS NOT NULL',
      );
      // The user row (and with it the submissions) is deleted afterwards.
      expect(manager.query.mock.invocationCallOrder[readIndex]).toBeLessThan(
        firstCallOrder(manager.delete),
      );
    });

    it('deletes each submission asset on Mux after commit and cancels the pending upload', async () => {
      stubSubmissionRows(submissionRows);
      const commit = jest.fn();
      dataSource.transaction.mockImplementation(
        async (run: (entityManager: unknown) => Promise<unknown>) => {
          const result = await run(manager);
          commit();
          return result;
        },
      );

      await service.processDueDeletions();

      expect(deletedAssetIds().sort()).toEqual(
        [ASSET_ID, REPLACED_ASSET_ID, OTHER_ASSET_ID].sort(),
      );
      expect(muxService.deleteAsset).toHaveBeenCalledTimes(3);
      expect(muxService.cancelDirectUpload).toHaveBeenCalledTimes(1);
      expect(muxService.cancelDirectUpload).toHaveBeenCalledWith(UPLOAD_ID);
      for (const deleteCallOrder of muxService.deleteAsset.mock
        .invocationCallOrder) {
        expect(firstCallOrder(commit)).toBeLessThan(deleteCallOrder);
      }
      expect(firstCallOrder(commit)).toBeLessThan(
        firstCallOrder(muxService.cancelDirectUpload),
      );
    });

    it('finishes the erasure when a Mux deletion fails, logging the cause code and never the Mux id or error text', async () => {
      stubSubmissionRows(submissionRows);
      const failure = Object.assign(
        new Error('https://storage.mux.example/upload?token=secret'),
        { status: 503 },
      );
      muxService.deleteAsset.mockImplementation((assetId: string) =>
        assetId === ASSET_ID ? Promise.reject(failure) : Promise.resolve(),
      );
      const errorSpy = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);

      try {
        await service.processDueDeletions();

        // The other assets and the pending upload are still released.
        expect(deletedAssetIds()).toEqual(
          expect.arrayContaining([REPLACED_ASSET_ID, OTHER_ASSET_ID]),
        );
        expect(muxService.cancelDirectUpload).toHaveBeenCalledWith(UPLOAD_ID);
        expect(deletionRequests.update).toHaveBeenCalledWith(
          { id: REQUEST_ID },
          expect.objectContaining({ status: DeletionRequestStatus.Erased }),
        );
        const warnings = (errorSpy.mock.calls as Array<[string]>).map(
          ([message]) => message,
        );
        const muxWarnings = warnings.filter((message) =>
          message.includes('cinema_mux_unavailable'),
        );
        expect(muxWarnings).toHaveLength(1);
        expect(muxWarnings[0]).toContain('Error status 503');
        for (const message of warnings) {
          expect(message).not.toContain(ASSET_ID);
          expect(message).not.toContain('storage.mux.example');
          expect(message).not.toContain('secret');
        }
      } finally {
        errorSpy.mockRestore();
      }
    });

    it('deletes an asset Mux created from a pending upload after the cancel', async () => {
      stubSubmissionRows(submissionRows);
      muxService.getUpload.mockResolvedValue({
        status: 'asset_created',
        assetId: 'late',
      });

      await service.processDueDeletions();

      expect(muxService.cancelDirectUpload).toHaveBeenCalledWith(UPLOAD_ID);
      expect(muxService.getUpload).toHaveBeenCalledWith(UPLOAD_ID);
      expect(muxService.deleteAsset).toHaveBeenCalledWith('late');
      expect(firstCallOrder(muxService.cancelDirectUpload)).toBeLessThan(
        firstCallOrder(muxService.getUpload),
      );
    });

    it('does not delete an upload asset twice when step 2l already collected it', async () => {
      stubSubmissionRows(submissionRows);
      muxService.getUpload.mockResolvedValue({
        status: 'asset_created',
        assetId: ASSET_ID,
      });

      await service.processDueDeletions();

      expect(
        deletedAssetIds().filter((assetId) => assetId === ASSET_ID),
      ).toHaveLength(1);
    });

    it('finishes the erasure when reading the upload back fails', async () => {
      stubSubmissionRows(submissionRows);
      muxService.getUpload.mockRejectedValue(
        Object.assign(new Error('mux unreachable'), { status: 503 }),
      );
      const errorSpy = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);

      try {
        await service.processDueDeletions();

        expect(deletionRequests.update).toHaveBeenCalledWith(
          { id: REQUEST_ID },
          expect.objectContaining({ status: DeletionRequestStatus.Erased }),
        );
        const messages = (errorSpy.mock.calls as Array<[string]>).map(
          ([message]) => message,
        );
        expect(
          messages.some((message) =>
            message.includes('cinema_mux_unavailable'),
          ),
        ).toBe(true);
        for (const message of messages) {
          expect(message).not.toContain(UPLOAD_ID);
          expect(message).not.toContain('mux unreachable');
        }
      } finally {
        errorSpy.mockRestore();
      }
    });

    it('treats an upload Mux no longer knows as having created nothing', async () => {
      stubSubmissionRows(submissionRows);
      muxService.getUpload.mockRejectedValue(
        Object.assign(new Error('gone'), { status: 404 }),
      );

      await service.processDueDeletions();

      expect(muxService.deleteAsset).toHaveBeenCalledTimes(3);
      expect(deletionRequests.update).toHaveBeenCalledWith(
        { id: REQUEST_ID },
        expect.objectContaining({ status: DeletionRequestStatus.Erased }),
      );
    });

    it('retries a transient Mux deletion failure and deletes the asset once it succeeds', async () => {
      stubSubmissionRows([
        {
          mux_asset_id: ASSET_ID,
          replaced_mux_asset_id: null,
          mux_upload_id: null,
        },
      ]);
      muxService.deleteAsset
        .mockRejectedValueOnce(
          Object.assign(new Error('mux busy'), { status: 503 }),
        )
        .mockResolvedValue(undefined);
      const errorSpy = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);

      try {
        await service.processDueDeletions();

        // One failed attempt, one that landed: the asset is released.
        expect(muxService.deleteAsset).toHaveBeenCalledTimes(2);
        const messages = (errorSpy.mock.calls as Array<[string]>).map(
          ([message]) => message,
        );
        expect(
          messages.some((message) =>
            message.includes('cinema_mux_unavailable'),
          ),
        ).toBe(false);
      } finally {
        errorSpy.mockRestore();
      }
    });

    it('tries a persistently failing Mux deletion three times, then logs one error with no Mux id or error text', async () => {
      stubSubmissionRows([
        {
          mux_asset_id: ASSET_ID,
          replaced_mux_asset_id: null,
          mux_upload_id: null,
        },
      ]);
      muxService.deleteAsset.mockRejectedValue(
        Object.assign(new Error('https://storage.mux.example/?token=secret'), {
          status: 503,
        }),
      );
      const errorSpy = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);

      try {
        await service.processDueDeletions();

        expect(muxService.deleteAsset).toHaveBeenCalledTimes(3);
        const muxErrors = (errorSpy.mock.calls as Array<[string]>)
          .map(([message]) => message)
          .filter((message) => message.includes('cinema_mux_unavailable'));
        expect(muxErrors).toHaveLength(1);
        expect(muxErrors[0]).toContain('Error status 503');
        expect(muxErrors[0]).not.toContain(ASSET_ID);
        expect(muxErrors[0]).not.toContain('storage.mux.example');
        expect(muxErrors[0]).not.toContain('secret');
        expect(deletionRequests.update).toHaveBeenCalledWith(
          { id: REQUEST_ID },
          expect.objectContaining({ status: DeletionRequestStatus.Erased }),
        );
      } finally {
        errorSpy.mockRestore();
      }
    });

    it('counts a Mux 404 as done without retrying or logging an error', async () => {
      stubSubmissionRows([
        {
          mux_asset_id: ASSET_ID,
          replaced_mux_asset_id: null,
          mux_upload_id: UPLOAD_ID,
        },
      ]);
      muxService.deleteAsset.mockRejectedValue(
        Object.assign(new Error('gone'), { status: 404 }),
      );
      muxService.cancelDirectUpload.mockRejectedValue(
        Object.assign(new Error('gone'), { status: 404 }),
      );
      const errorSpy = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);

      try {
        await service.processDueDeletions();

        expect(muxService.deleteAsset).toHaveBeenCalledTimes(1);
        expect(muxService.cancelDirectUpload).toHaveBeenCalledTimes(1);
        const messages = (errorSpy.mock.calls as Array<[string]>).map(
          ([message]) => message,
        );
        expect(
          messages.some((message) =>
            message.includes('cinema_mux_unavailable'),
          ),
        ).toBe(false);
      } finally {
        errorSpy.mockRestore();
      }
    });

    it('does not retry a Mux 4xx other than 404 or 429', async () => {
      stubSubmissionRows([
        {
          mux_asset_id: ASSET_ID,
          replaced_mux_asset_id: null,
          mux_upload_id: null,
        },
      ]);
      muxService.deleteAsset.mockRejectedValue(
        Object.assign(new Error('forbidden'), { status: 403 }),
      );
      const errorSpy = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);

      try {
        await service.processDueDeletions();

        expect(muxService.deleteAsset).toHaveBeenCalledTimes(1);
        const muxErrors = (errorSpy.mock.calls as Array<[string]>)
          .map(([message]) => message)
          .filter((message) => message.includes('cinema_mux_unavailable'));
        expect(muxErrors).toHaveLength(1);
        expect(muxErrors[0]).toContain('Error status 403');
      } finally {
        errorSpy.mockRestore();
      }
    });

    it('skips Mux entirely when the member has no submission assets', async () => {
      stubSubmissionRows([]);

      await service.processDueDeletions();

      expect(muxService.deleteAsset).not.toHaveBeenCalled();
      expect(muxService.cancelDirectUpload).not.toHaveBeenCalled();
      expect(deletionRequests.update).toHaveBeenCalledWith(
        { id: REQUEST_ID },
        expect.objectContaining({ status: DeletionRequestStatus.Erased }),
      );
    });
  });

  // Step 2j and 4c: `landing_feature` has no FK to `users`, so the member's
  // homepage slot and the homepage photo staff uploaded of them go here.
  describe('homepage member slots', () => {
    const HOMEPAGE_PHOTO_KEY =
      'homepage-landing/5a6b7c8d-9e0f-4a1b-8c2d-3e4f5a6b7c8d/6b7c8d9e-0f1a-4b2c-9d3e-4f5a6b7c8d9e.webp';

    it("erasure removes the member's homepage landing slot and deletes its photo copy after commit", async () => {
      manager.query.mockImplementation((sql: string) =>
        Promise.resolve(
          sql === DELETE_ERASED_MEMBER_LANDING_SLOTS_SQL
            ? // TypeORM's Postgres runner shape for a DELETE ... RETURNING.
              [
                [
                  { photo_key: HOMEPAGE_PHOTO_KEY },
                  { photo_key: null },
                  { photo_key: AVATAR_KEY },
                ],
                3,
              ]
            : [],
        ),
      );
      const commit = jest.fn();
      dataSource.transaction.mockImplementation(
        async (run: (entityManager: unknown) => Promise<unknown>) => {
          const result = await run(manager);
          commit();
          return result;
        },
      );

      await service.processDueDeletions();

      const queryCalls = manager.query.mock.calls as Array<[string, unknown[]]>;
      const slotIndex = queryCalls.findIndex(
        ([sql]) => sql === DELETE_ERASED_MEMBER_LANDING_SLOTS_SQL,
      );
      expect(slotIndex).toBeGreaterThanOrEqual(0);
      expect(queryCalls[slotIndex]![1]).toEqual([USER_ID]);
      expect(DELETE_ERASED_MEMBER_LANDING_SLOTS_SQL).toContain(
        `"section" = 'member' AND "target_id" = $1`,
      );
      // Inside the transaction, before the user row goes.
      expect(manager.query.mock.invocationCallOrder[slotIndex]).toBeLessThan(
        firstCallOrder(manager.delete),
      );

      // Only the homepage-landing copy is deleted by this step, after commit.
      const photoDeleteIndex = deletedKeys().indexOf(HOMEPAGE_PHOTO_KEY);
      expect(photoDeleteIndex).toBeGreaterThanOrEqual(0);
      expect(
        deletedKeys().filter((key) => key === HOMEPAGE_PHOTO_KEY),
      ).toHaveLength(1);
      expect(firstCallOrder(commit)).toBeLessThan(
        storage.deleteObjectByKey.mock.invocationCallOrder[photoDeleteIndex]!,
      );
    });

    it('keeps the erasure committed when the homepage photo copy fails to delete', async () => {
      manager.query.mockImplementation((sql: string) =>
        Promise.resolve(
          sql === DELETE_ERASED_MEMBER_LANDING_SLOTS_SQL
            ? [[{ photo_key: HOMEPAGE_PHOTO_KEY }], 1]
            : [],
        ),
      );
      storage.deleteObjectByKey.mockImplementation((key: string) =>
        key === HOMEPAGE_PHOTO_KEY
          ? Promise.reject(new Error('bucket unavailable'))
          : Promise.resolve(undefined),
      );

      await service.processDueDeletions();

      expect(deletedKeys()).toContain(HOMEPAGE_PHOTO_KEY);
      expect(deletionRequests.update).toHaveBeenCalledWith(
        { id: REQUEST_ID },
        expect.objectContaining({ status: DeletionRequestStatus.Erased }),
      );
    });

    it('still deletes the homepage photo copy when the Studio audio step fails', async () => {
      manager.query.mockImplementation((sql: string) =>
        Promise.resolve(
          sql === DELETE_ERASED_MEMBER_LANDING_SLOTS_SQL
            ? [[{ photo_key: HOMEPAGE_PHOTO_KEY }], 1]
            : sql.includes('FROM "studio_audio_uploads" "upload"')
              ? [
                  {
                    storage_key:
                      'studio-audio/1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f/2d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f6a.mp3',
                  },
                ]
              : [],
        ),
      );
      studioAudioUploads.deleteObjectsAndForget.mockRejectedValue(
        new Error('bucket unavailable'),
      );

      await service.processDueDeletions();

      expect(studioAudioUploads.deleteObjectsAndForget).toHaveBeenCalled();
      expect(deletedKeys()).toContain(HOMEPAGE_PHOTO_KEY);
      expect(deletionRequests.update).toHaveBeenCalledWith(
        { id: REQUEST_ID },
        expect.objectContaining({ status: DeletionRequestStatus.Erased }),
      );
    });

    it("removes the erased member as the staff consenter of other members' homepage photos, before the user row goes", async () => {
      await service.processDueDeletions();

      const queryCalls = manager.query.mock.calls as Array<[string, unknown[]]>;
      const consentIndex = queryCalls.findIndex(
        ([sql]) => sql === CLEAR_ERASED_STAFF_LANDING_CONSENT_SQL,
      );
      expect(consentIndex).toBeGreaterThanOrEqual(0);
      expect(queryCalls[consentIndex]![1]).toEqual([USER_ID]);
      expect(CLEAR_ERASED_STAFF_LANDING_CONSENT_SQL).toContain(
        `SET "copy" = "copy" - 'photoConsentedBy'`,
      );
      expect(CLEAR_ERASED_STAFF_LANDING_CONSENT_SQL).toContain(
        `WHERE "copy"->>'photoConsentedBy' = $1`,
      );
      expect(manager.query.mock.invocationCallOrder[consentIndex]).toBeLessThan(
        firstCallOrder(manager.delete),
      );
    });

    it('clears the erased member as the staff creator of homepage slots, before the user row goes (ENG-716)', async () => {
      await service.processDueDeletions();

      const queryCalls = manager.query.mock.calls as Array<[string, unknown[]]>;
      const creatorIndex = queryCalls.findIndex(
        ([sql]) => sql === CLEAR_ERASED_STAFF_LANDING_CREATOR_SQL,
      );
      expect(creatorIndex).toBeGreaterThanOrEqual(0);
      expect(queryCalls[creatorIndex]![1]).toEqual([USER_ID]);
      expect(CLEAR_ERASED_STAFF_LANDING_CREATOR_SQL).toContain(
        `SET "created_by" = NULL`,
      );
      expect(CLEAR_ERASED_STAFF_LANDING_CREATOR_SQL).toContain(
        `WHERE "created_by" = $1`,
      );
      expect(manager.query.mock.invocationCallOrder[creatorIndex]).toBeLessThan(
        firstCallOrder(manager.delete),
      );
    });
  });

  // Members-only images: the public copies of the member's own images name
  // nobody, so step 4's per-prefix listing cannot find them, and their
  // registry rows cascade with the user row.
  describe('public copies of the member images', () => {
    const PROFILE_AVATAR_COPY_KEY =
      'public-copies/1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d/2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e.webp';
    const WORK_COPY_KEY =
      'public-copies/3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f/4d5e6f7a-8b9c-4d0e-9f1a-2b3c4d5e6f7a.jpg';

    beforeEach(() => {
      publicCopies.keysOfUser.mockResolvedValue([
        PROFILE_AVATAR_COPY_KEY,
        WORK_COPY_KEY,
      ]);
    });

    it('reads their keys before the transaction, while the rows still name the member', async () => {
      await service.processDueDeletions();

      expect(publicCopies.keysOfUser).toHaveBeenCalledWith(USER_ID);
      expect(firstCallOrder(publicCopies.keysOfUser)).toBeLessThan(
        firstCallOrder(dataSource.transaction),
      );
    });

    it('deletes every copy object after commit', async () => {
      const commit = jest.fn();
      dataSource.transaction.mockImplementation(
        async (run: (entityManager: unknown) => Promise<unknown>) => {
          const result = await run(manager);
          commit();
          return result;
        },
      );

      await service.processDueDeletions();

      for (const copyKey of [PROFILE_AVATAR_COPY_KEY, WORK_COPY_KEY]) {
        const deleteIndex = deletedKeys().indexOf(copyKey);
        expect(deleteIndex).toBeGreaterThanOrEqual(0);
        expect(firstCallOrder(commit)).toBeLessThan(
          storage.deleteObjectByKey.mock.invocationCallOrder[deleteIndex]!,
        );
      }
    });

    it('keeps the erasure committed when a copy fails to delete, and still deletes the next one', async () => {
      storage.deleteObjectByKey.mockImplementation((key: string) =>
        key === PROFILE_AVATAR_COPY_KEY
          ? Promise.reject(new Error('bucket unavailable'))
          : Promise.resolve(undefined),
      );

      await service.processDueDeletions();

      expect(deletedKeys()).toContain(WORK_COPY_KEY);
      expect(deletionRequests.update).toHaveBeenCalledWith(
        { id: REQUEST_ID },
        expect.objectContaining({ status: DeletionRequestStatus.Erased }),
      );
    });

    it('deletes nothing when the key read fails, and the request stays parked', async () => {
      publicCopies.keysOfUser.mockRejectedValue(new Error('db down'));

      await service.processDueDeletions();

      expect(dataSource.transaction).not.toHaveBeenCalled();
      expect(storage.deleteObjectByKey).not.toHaveBeenCalled();
      expect(deletionRequests.update).not.toHaveBeenCalledWith(
        { id: REQUEST_ID },
        expect.objectContaining({ status: DeletionRequestStatus.Erased }),
      );
    });
  });

  describe('sweep failures reach Sentry (ENG-729)', () => {
    let errorSpy: jest.SpyInstance;

    beforeEach(() => {
      (Sentry.captureException as jest.Mock).mockClear();
      errorSpy = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
    });

    afterEach(() => {
      errorSpy.mockRestore();
    });

    it('reports a failed erasure sweep with its job tag and still logs it', async () => {
      const failure = new Error('database unavailable');
      deletionRequests.find.mockReset();
      deletionRequests.find
        .mockRejectedValueOnce(failure)
        .mockResolvedValue([]);

      await service.processDueDeletions();

      expect(Sentry.captureException).toHaveBeenCalledWith(failure, {
        tags: { background_job: 'account-erasure-sweep' },
      });
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('account-erasure-sweep failed'),
      );
    });

    it('reports a failed warning sweep with its own job tag', async () => {
      const failure = new Error('database unavailable');
      deletionRequests.find.mockReset();
      deletionRequests.find
        .mockResolvedValueOnce([])
        .mockRejectedValueOnce(failure);

      await service.processDueDeletions();

      expect(Sentry.captureException).toHaveBeenCalledWith(failure, {
        tags: { background_job: 'account-deletion-warning-sweep' },
      });
    });

    it('reports one account whose erasure failed and logs its request id', async () => {
      const failure = new Error('sweep failed');
      manager.query.mockImplementation((sql: string) =>
        sql.includes('DELETE FROM "forum_thread"')
          ? Promise.reject(failure)
          : Promise.resolve([]),
      );

      await service.processDueDeletions();

      expect(Sentry.captureException).toHaveBeenCalledWith(failure, {
        tags: { background_job: 'account-erasure' },
      });
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining(`deletion request ${REQUEST_ID}`),
      );
    });
  });

  describe('when the reference check cannot be trusted', () => {
    it('deletes nothing in a batch whose reference resolution degraded', async () => {
      // `degraded` means a source query threw and its answers are missing, so
      // "no references" is not authoritative. Every other delete path in the
      // codebase refuses on degraded (`StorageMaintenanceService`,
      // `MyMediaService`, `AdminMediaService`) and so does this one: keeping an
      // object too long is recoverable, deleting a live one is permanent.
      failingEntities.add(Profile);

      await service.processDueDeletions();

      expect(storage.deleteObjectByKey).not.toHaveBeenCalled();
    });

    it('still stamps the request erased when the storage sweep fails outright', async () => {
      // The DB erasure has already committed by then, and it is the
      // legally-binding half. A storage failure must never park the row back in
      // `processing` and re-run the erasure.
      storage.listUserObjects.mockRejectedValue(
        new Error('bucket unreachable'),
      );

      await service.processDueDeletions();

      expect(deletionRequests.update).toHaveBeenCalledWith(
        { id: REQUEST_ID },
        expect.objectContaining({ status: DeletionRequestStatus.Erased }),
      );
    });

    it('carries on erasing after one object fails to delete', async () => {
      // One unhappy key must not leave the rest of a member's uploads behind.
      storage.deleteObjectByKey.mockRejectedValueOnce(new Error('no such key'));

      await service.processDueDeletions();

      expect(deletedKeys()).toEqual([AVATAR_KEY, ABANDONED_KEY]);
    });
  });

  describe('ordering', () => {
    it('resolves owned communities and dependent content before deleting the user row', async () => {
      // Both services find their work by `owner_id`/`host_id = :userId`, and the
      // SET NULL FKs blank those columns the moment the user row goes.
      await service.processDueDeletions();

      expect(communityOwnerOrphan.handleOwnerErasure).toHaveBeenCalledWith(
        USER_ID,
      );
      expect(contentOwnerErasure.eraseFor).toHaveBeenCalledWith(USER_ID);
      const deleteOrder = firstCallOrder(manager.delete);
      expect(
        firstCallOrder(communityOwnerOrphan.handleOwnerErasure),
      ).toBeLessThan(deleteOrder);
      expect(firstCallOrder(contentOwnerErasure.eraseFor)).toBeLessThan(
        deleteOrder,
      );
      expect(manager.delete).toHaveBeenCalledWith(User, { id: USER_ID });
    });

    it('hands over the shared personas the member created before deleting the user row', async () => {
      // `subprofiles.user_id` is ON DELETE CASCADE, so once the user row goes
      // every persona they created goes with it, co-owners and all. The
      // handover has to run first, and after the content steps it follows.
      await service.processDueDeletions();

      expect(
        subprofileMembership.handOverCreatedPersonasFor,
      ).toHaveBeenCalledWith(USER_ID);
      const handOverOrder = firstCallOrder(
        subprofileMembership.handOverCreatedPersonasFor,
      );
      expect(firstCallOrder(contentOwnerErasure.eraseFor)).toBeLessThan(
        handOverOrder,
      );
      expect(handOverOrder).toBeLessThan(firstCallOrder(manager.delete));
      // Outside the erasure transaction: the handover commits per persona and
      // emits after each commit, so it must have finished before the
      // transaction opens.
      expect(handOverOrder).toBeLessThan(
        firstCallOrder(dataSource.transaction),
      );
    });

    // Studio safety and moderation: a track the member's claims alone held
    // comes back before the cascade removes those claims.
    it("restores the tracks the member's claims alone held, before the user delete", async () => {
      await service.processDueDeletions();

      const queryCalls = manager.query.mock.calls as Array<[string, unknown[]]>;
      const restoreIndex = queryCalls.findIndex(
        ([sql]) => sql === RESTORE_TRACKS_OF_ERASED_CLAIMANT_SQL,
      );
      expect(restoreIndex).toBeGreaterThanOrEqual(0);
      expect(queryCalls[restoreIndex]![1]).toEqual([USER_ID]);
      expect(manager.query.mock.invocationCallOrder[restoreIndex]).toBeLessThan(
        firstCallOrder(manager.delete),
      );
    });

    // Studio purchases (contract 4.6): the payer name and the wall choice go
    // and a pending claim is cancelled before the key nulls the buyer.
    it('forgets the purchase details inside the erasure transaction, before the user row goes', async () => {
      await service.processDueDeletions();

      const queryCalls = manager.query.mock.calls as Array<[string, unknown[]]>;
      const erasureIndex = queryCalls.findIndex(
        ([sql]) => sql === BUYER_PURCHASES_ERASURE_SQL,
      );
      expect(erasureIndex).toBeGreaterThanOrEqual(0);
      expect(queryCalls[erasureIndex]![1]).toEqual([USER_ID]);
      expect(manager.query.mock.invocationCallOrder[erasureIndex]).toBeLessThan(
        firstCallOrder(manager.delete),
      );
    });

    // Cinema v1: a credit on a persona that goes with the account would be left
    // as a plain name still carrying a self-declared identity, so the tags are
    // emptied inside the transaction first.
    it('clears identity tags on credits of personas that go with the account, before the user row', async () => {
      await service.processDueDeletions();

      const queryCalls = manager.query.mock.calls as Array<[string, unknown[]]>;
      const clearIndex = queryCalls.findIndex(
        ([sql]) => sql === CLEAR_ERASED_PERSONA_IDENTITY_TAGS_SQL,
      );
      expect(clearIndex).toBeGreaterThanOrEqual(0);
      expect(queryCalls[clearIndex]![1]).toEqual([USER_ID]);
      expect(manager.query.mock.invocationCallOrder[clearIndex]).toBeLessThan(
        firstCallOrder(manager.delete),
      );
    });

    it('limits the identity tag clearing to personas the erased member still creates', () => {
      expect(CLEAR_ERASED_PERSONA_IDENTITY_TAGS_SQL).toContain(
        `SELECT "id" FROM "subprofiles" WHERE "user_id" = $1`,
      );
      expect(CLEAR_ERASED_PERSONA_IDENTITY_TAGS_SQL).toContain(
        `"identity_tags" = '{}'`,
      );
    });

    // ENG-449: a sole-owned persona cascades away with the user row, so its
    // registry handle is released (no forwarding) inside the erasure
    // transaction first, and the name stays reserved for the cooldown.
    it("releases the erased member's persona handles without forwarding before deleting the user row", async () => {
      manager.find.mockImplementation((entity: unknown) =>
        Promise.resolve(
          entity === Subprofile
            ? [{ id: 'persona-1' }]
            : entity === Handle
              ? [{ name: 'after-dark', subprofileId: 'persona-1' }]
              : [],
        ),
      );

      await service.processDueDeletions();

      // N5: the persona row is locked FIRST, matching the lock order every
      // other persona writer uses (persona row, then handles): see
      // `subprofile-membership.service.ts`'s `pessimistic_write` reads.
      expect(manager.find).toHaveBeenCalledWith(Subprofile, {
        where: { userId: USER_ID },
        select: { id: true },
        lock: { mode: 'pessimistic_write' },
      });
      expect(manager.find).toHaveBeenCalledWith(
        Handle,
        expect.objectContaining({
          where: expect.objectContaining({
            ownerKind: HandleOwnerKind.Subprofile,
          }) as unknown,
        }),
      );
      const findCalls = manager.find.mock.calls as unknown[][];
      const subprofileFindOrder =
        manager.find.mock.invocationCallOrder[
          findCalls.findIndex((call) => call[0] === Subprofile)
        ] ?? -1;
      const handleFindOrder =
        manager.find.mock.invocationCallOrder[
          findCalls.findIndex((call) => call[0] === Handle)
        ] ?? -1;
      expect(subprofileFindOrder).toBeLessThan(handleFindOrder);
      expect(releaseHandleWithin).toHaveBeenCalledWith(
        manager,
        'after-dark',
        { kind: 'subprofile', subprofileId: 'persona-1' },
        { isForwarding: false },
      );
      expect(firstCallOrder(releaseHandleWithin as jest.Mock)).toBeLessThan(
        firstCallOrder(manager.delete),
      );
    });

    it('releases nothing when the member created no persona', async () => {
      await service.processDueDeletions();

      expect(releaseHandleWithin).not.toHaveBeenCalled();
      expect(manager.find).not.toHaveBeenCalledWith(Handle, expect.anything());
      expect(manager.delete).toHaveBeenCalled();
    });

    it('stops before deleting anything when the persona handover fails', async () => {
      // A failed handover must never fall through to the cascade, which would
      // delete the shared personas it was meant to save. The request stays
      // parked in `processing` for a human to retry.
      subprofileMembership.handOverCreatedPersonasFor.mockRejectedValue(
        new Error('handover failed'),
      );

      await service.processDueDeletions();

      expect(dataSource.transaction).not.toHaveBeenCalled();
      expect(manager.delete).not.toHaveBeenCalled();
      expect(storage.listUserObjects).not.toHaveBeenCalled();
      expect(storage.deleteObjectByKey).not.toHaveBeenCalled();
      expect(deletionRequests.update).not.toHaveBeenCalledWith(
        { id: REQUEST_ID },
        expect.objectContaining({ status: DeletionRequestStatus.Erased }),
      );
    });

    // M2: step 0b's forum thread deletion runs isolated and only logs a
    // failure, so the processor sweeps inside the transaction, after the user
    // delete has blanked `author_id`, for anything that would otherwise
    // publish later under the placeholder byline.
    it("sweeps the erased member's unpublished and withdrawn forum threads after the user delete, scoped to authorless rows", async () => {
      const WITHDRAWN_THREAD_ID = 'withdrawn-thread-id';
      manager.query.mockImplementation((sql: string) =>
        Promise.resolve(
          sql.includes('SELECT "t"."id" FROM "forum_thread"')
            ? [{ id: WITHDRAWN_THREAD_ID }]
            : [],
        ),
      );

      await service.processDueDeletions();

      const queryCalls = manager.query.mock.calls as Array<[string, unknown[]]>;
      const captureIndex = queryCalls.findIndex(([sql]) =>
        sql.includes('SELECT "t"."id" FROM "forum_thread"'),
      );
      const sweepIndex = queryCalls.findIndex(([sql]) =>
        sql.includes('DELETE FROM "forum_thread"'),
      );
      expect(captureIndex).toBeGreaterThanOrEqual(0);
      expect(sweepIndex).toBeGreaterThanOrEqual(0);

      // The withdrawn ids are read while `author_id` still names the member.
      const [captureSql, captureParams] = queryCalls[captureIndex]!;
      expect(captureSql).toContain('"t"."author_id" = $1');
      expect(captureSql).toContain('"t"."deleted_at" IS NOT NULL');
      expect(captureParams).toEqual([USER_ID]);
      expect(manager.query.mock.invocationCallOrder[captureIndex]).toBeLessThan(
        firstCallOrder(manager.delete),
      );

      // The sweep runs after the user delete and can only reach authorless
      // threads: unpublished ones, or this member's own withdrawn ones.
      const [sweepSql, sweepParams] = queryCalls[sweepIndex]!;
      expect(firstCallOrder(manager.delete)).toBeLessThan(
        manager.query.mock.invocationCallOrder[sweepIndex]!,
      );
      expect(sweepSql).toContain('"t"."author_id" IS NULL');
      expect(sweepSql).toContain(`NOT (${forumThreadLiveSql('"t"')})`);
      expect(sweepSql).toMatch(
        /"t"\."deleted_at" IS NOT NULL\s*AND "t"\."id" = ANY\(\$1::uuid\[\]\)/,
      );
      expect(sweepParams).toEqual([[WITHDRAWN_THREAD_ID]]);
    });

    it('sweeps an authorless thread its community archive holds (ENG-765)', async () => {
      await service.processDueDeletions();

      const sweep = (
        manager.query.mock.calls as Array<[string, unknown[]]>
      ).find(([sql]) => sql.includes('DELETE FROM "forum_thread"'));
      if (!sweep) throw new Error('expected the forum thread sweep');
      // The hold sits inside the negated gate, so a held thread counts as
      // not yet visible and is deleted with the scheduled ones.
      expect(sweep[0]).toContain(`NOT (${forumThreadLiveSql('"t"')})`);
      expect(sweep[0]).toContain(forumThreadNotHeldByArchiveSql('"t"'));
    });

    // Funding & Grants: step 0b's removal of a surviving fundraiser's donate
    // link runs isolated, so the transaction repeats it while `author_id`
    // still names the member, before the user delete blanks it.
    it("deletes the member's fundraiser funding rows inside the transaction, before the user delete", async () => {
      await service.processDueDeletions();

      const queryCalls = manager.query.mock.calls as Array<[string, unknown[]]>;
      const fundingIndex = queryCalls.findIndex(([sql]) =>
        sql.includes('DELETE FROM "forum_thread_funding"'),
      );
      expect(fundingIndex).toBeGreaterThanOrEqual(0);

      const [fundingSql, fundingParams] = queryCalls[fundingIndex]!;
      expect(fundingSql).toContain('USING "forum_thread" AS "t"');
      expect(fundingSql).toContain('"funding"."thread_id" = "t"."id"');
      expect(fundingSql).toContain('"t"."author_id" = $1');
      expect(fundingSql).toContain(`"t"."kind" = 'ask'`);
      expect(fundingParams).toEqual([USER_ID]);
      expect(manager.query.mock.invocationCallOrder[fundingIndex]).toBeLessThan(
        firstCallOrder(manager.delete),
      );
    });

    it('leaves the request parked when the fundraiser funding deletion fails', async () => {
      manager.query.mockImplementation((sql: string) =>
        sql.includes('DELETE FROM "forum_thread_funding"')
          ? Promise.reject(new Error('funding delete failed'))
          : Promise.resolve([]),
      );

      await service.processDueDeletions();

      expect(manager.delete).not.toHaveBeenCalledWith(User, { id: USER_ID });
      expect(deletionRequests.update).not.toHaveBeenCalledWith(
        { id: REQUEST_ID },
        expect.objectContaining({ status: DeletionRequestStatus.Erased }),
      );
    });

    it('leaves the request parked when the forum thread sweep fails', async () => {
      manager.query.mockImplementation((sql: string) =>
        sql.includes('DELETE FROM "forum_thread"')
          ? Promise.reject(new Error('sweep failed'))
          : Promise.resolve([]),
      );

      await service.processDueDeletions();

      // The erasure reached the sweep: the user delete ran, then the sweep
      // failed after it and rolled the transaction back.
      expect(manager.delete).toHaveBeenCalledWith(User, { id: USER_ID });
      const sweepCallIndex = (
        manager.query.mock.calls as Array<[string, unknown[]]>
      ).findIndex(([sql]) => sql.includes('DELETE FROM "forum_thread"'));
      expect(sweepCallIndex).toBeGreaterThanOrEqual(0);
      expect(firstCallOrder(manager.delete)).toBeLessThan(
        manager.query.mock.invocationCallOrder[sweepCallIndex]!,
      );

      expect(deletionRequests.update).not.toHaveBeenCalledWith(
        { id: REQUEST_ID },
        expect.objectContaining({ status: DeletionRequestStatus.Erased }),
      );
      expect(storage.listUserObjects).not.toHaveBeenCalled();
    });

    // ENG-499: the member's DSAR rows survive the user delete as a statutory
    // record, so their own free text is wiped first, keyed on the member id.
    it("wipes the member's DSAR free text before deleting the user row", async () => {
      await service.processDueDeletions();

      const queryCalls = manager.query.mock.calls as Array<[string, unknown[]]>;
      const scrubIndex = queryCalls.findIndex(([sql]) =>
        sql.includes('UPDATE "dsar_request"'),
      );
      expect(scrubIndex).toBeGreaterThanOrEqual(0);

      const [scrubSql, scrubParams] = queryCalls[scrubIndex]!;
      expect(scrubSql).toContain(`"details" = ''`);
      expect(scrubSql).toContain('"context" = NULL');
      expect(scrubSql).toContain('WHERE "user_id" = $1');
      expect(scrubSql).not.toContain('DELETE');
      expect(scrubParams).toEqual([USER_ID]);
      expect(manager.query.mock.invocationCallOrder[scrubIndex]).toBeLessThan(
        firstCallOrder(manager.delete),
      );
    });

    it('checks references only after the user row deletion has committed', async () => {
      // Asked inside the transaction, the resolver would still see the rows the
      // cascade is about to remove and would keep their objects forever. The
      // check therefore runs against committed post-cascade state, which is also
      // why the fix adds no DB write and nothing here can half-apply.
      await service.processDueDeletions();

      expect(firstCallOrder(manager.delete)).toBeLessThan(
        firstCallOrder(storage.listUserObjects),
      );
    });
  });
});
