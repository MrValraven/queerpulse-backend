import { Repository } from 'typeorm';
import { Message } from '../messaging/entities/message.entity';
import type { MemberStorageKeysService } from '../storage/member-storage-keys.service';
import type { PersonaImageKeysService } from '../storage/persona-image-keys.service';
import type { StorageService } from '../storage/storage.service';
import type { StudioAudioUploadsService } from '../storage/studio-audio-uploads.service';
import { MediaExportContributor } from './account-export-contributors';

// SEC-136: a new avatar lives under an owner-free key
// (`member-avatars/<uuid>/<uuid><ext>`) that no per-member prefix listing
// reaches; the `member_storage_keys` registry records whose it is.
describe('MediaExportContributor owner-free member avatars', () => {
  const USER_ID = '11111111-2222-4333-8444-555555555555';
  const LEGACY_AVATAR_KEY = `avatars/${USER_ID}/6b5c4d3e-2f1a-4b0c-9d8e-7f6a5b4c3d2e.png`;
  const COPIED_LEGACY_AVATAR_KEY = `avatars/${USER_ID}/7c6d5e4f-3a2b-4c1d-9e0f-1a2b3c4d5e6f.jpg`;
  const MEMBER_AVATAR_KEY =
    'member-avatars/7c6d5e4f-3a2b-4c1d-8e0f-9a8b7c6d5e4f/8d7e6f5a-4b3c-4d2e-9f1a-0b9c8d7e6f5a.jpg';

  const buildContributor = (
    legacyObjects: Array<{ key: string; size: number; lastModified: string }>,
    memberAvatarObjects: Array<{
      key: string;
      size: number;
      lastModified: string;
      uploadKind: 'avatar';
      legacyKey: string | null;
    }>,
  ) => {
    const memberStorageKeys = {
      listObjectsOf: jest.fn().mockResolvedValue(memberAvatarObjects),
    };
    const contributor = new MediaExportContributor(
      {
        listUserObjects: jest.fn().mockResolvedValue(legacyObjects),
      } as unknown as StorageService,
      {} as Repository<Message>,
      {
        listObjectsUploadedBy: jest.fn().mockResolvedValue([]),
      } as unknown as PersonaImageKeysService,
      {
        listObjectsUploadedBy: jest.fn().mockResolvedValue([]),
      } as unknown as StudioAudioUploadsService,
      memberStorageKeys as unknown as MemberStorageKeysService,
    );
    return { contributor, memberStorageKeys };
  };

  it('includes the registered member avatars beside the legacy listing, as avatars', async () => {
    const { contributor, memberStorageKeys } = buildContributor(
      [
        {
          key: LEGACY_AVATAR_KEY,
          size: 5,
          lastModified: '2026-01-01T00:00:00.000Z',
        },
      ],
      [
        {
          key: MEMBER_AVATAR_KEY,
          size: 7,
          lastModified: '2026-02-01T00:00:00.000Z',
          uploadKind: 'avatar',
          legacyKey: null,
        },
      ],
    );

    const result = await contributor.buildContribution(USER_ID);

    expect(memberStorageKeys.listObjectsOf).toHaveBeenCalledWith(USER_ID);
    expect(result.files.map((file) => file.storageKey)).toEqual([
      LEGACY_AVATAR_KEY,
      MEMBER_AVATAR_KEY,
    ]);
    expect(result.files[1]).toEqual(
      expect.objectContaining({
        name: 'avatars/8d7e6f5a-4b3c-4d2e-9f1a-0b9c8d7e6f5a.jpg',
        uploadKind: 'avatar',
        sizeBytes: 7,
      }),
    );
    expect(result.files[1]).not.toHaveProperty('legacyKey');
    expect(result.totalBytes).toBe(12);
  });

  it('drops a legacy object the re-key CLI already copied, so the photo is exported once', async () => {
    const { contributor } = buildContributor(
      [
        {
          key: LEGACY_AVATAR_KEY,
          size: 5,
          lastModified: '2026-01-01T00:00:00.000Z',
        },
        {
          key: COPIED_LEGACY_AVATAR_KEY,
          size: 7,
          lastModified: '2026-01-02T00:00:00.000Z',
        },
      ],
      [
        {
          key: MEMBER_AVATAR_KEY,
          size: 7,
          lastModified: '2026-02-01T00:00:00.000Z',
          uploadKind: 'avatar',
          legacyKey: COPIED_LEGACY_AVATAR_KEY,
        },
      ],
    );

    const result = await contributor.buildContribution(USER_ID);

    expect(result.files.map((file) => file.storageKey)).toEqual([
      LEGACY_AVATAR_KEY,
      MEMBER_AVATAR_KEY,
    ]);
    expect(result.objectCount).toBe(2);
    expect(result.totalBytes).toBe(12);
  });
});
