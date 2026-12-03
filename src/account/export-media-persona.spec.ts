import type { Repository } from 'typeorm';
import type { Message } from '../messaging/entities/message.entity';
import type { MemberStorageKeysService } from '../storage/member-storage-keys.service';
import type { PersonaImageKeysService } from '../storage/persona-image-keys.service';
import type { StorageService } from '../storage/storage.service';
import type { StudioAudioUploadsService } from '../storage/studio-audio-uploads.service';
import { MediaExportContributor } from './account-export-contributors';
import {
  PERSONA_EXPORT_FOLDER,
  mediaEntryNameForKey,
  planExportMedia,
  uploadKindForStorageKey,
} from './export-media';

// T17: images a member uploaded to an unlinked persona live under
// `persona/<uuid>/<uuid><ext>`, which names nobody and which no per-member
// prefix listing reaches. They still belong in the member's Art. 20 export.
const USER_ID = '11111111-2222-4333-8444-555555555555';
const PERSONA_KEY =
  'persona/0b6f2a4c-1d2e-4f30-9a8b-7c6d5e4f3a2b/5a4b3c2d-1e0f-4a9b-8c7d-6e5f4a3b2c1d.jpg';
const AVATAR_KEY = `avatars/${USER_ID}/6b5c4d3e-2f1a-4b0c-9d8e-7f6a5b4c3d2e.png`;
// SEC-136: an owner-free member avatar key names nobody either.
const MEMBER_AVATAR_KEY =
  'member-avatars/7c6d5e4f-3a2b-4c1d-8e0f-9a8b7c6d5e4f/8d7e6f5a-4b3c-4d2e-9f1a-0b9c8d7e6f5a.jpg';

/** The owner-free avatar registry, holding none of the member's keys. */
const noMemberAvatars = (): MemberStorageKeysService =>
  ({
    listObjectsOf: jest.fn().mockResolvedValue([]),
  }) as unknown as MemberStorageKeysService;

describe('owner-free member avatars in the media export (SEC-136)', () => {
  it('files a member avatar key under the avatars folder, by its basename', () => {
    expect(mediaEntryNameForKey(MEMBER_AVATAR_KEY)).toBe(
      'avatars/8d7e6f5a-4b3c-4d2e-9f1a-0b9c8d7e6f5a.jpg',
    );
  });

  it('reads a member avatar key as an avatar upload', () => {
    expect(uploadKindForStorageKey(MEMBER_AVATAR_KEY)).toBe('avatar');
  });

  it('keeps reading a legacy avatar key as an avatar upload', () => {
    expect(uploadKindForStorageKey(AVATAR_KEY)).toBe('avatar');
    expect(mediaEntryNameForKey(AVATAR_KEY)).toBe(
      'avatars/6b5c4d3e-2f1a-4b0c-9d8e-7f6a5b4c3d2e.png',
    );
  });

  it('labels a planned member avatar as an avatar with no user id in its name', () => {
    const plan = planExportMedia([
      {
        key: MEMBER_AVATAR_KEY,
        size: 10,
        lastModified: '2026-01-01T00:00:00.000Z',
      },
    ]);

    expect(plan.files).toEqual([
      expect.objectContaining({
        name: 'avatars/8d7e6f5a-4b3c-4d2e-9f1a-0b9c8d7e6f5a.jpg',
        storageKey: MEMBER_AVATAR_KEY,
        uploadKind: 'avatar',
      }),
    ]);
  });
});

describe('persona-scoped images in the media export (T17)', () => {
  it('files a persona-scoped key under its own folder', () => {
    expect(mediaEntryNameForKey(PERSONA_KEY)).toBe(
      `${PERSONA_EXPORT_FOLDER}/5a4b3c2d-1e0f-4a9b-8c7d-6e5f4a3b2c1d.jpg`,
    );
  });

  it('labels a persona-scoped object with the kind its registry row records', () => {
    const plan = planExportMedia([
      {
        key: PERSONA_KEY,
        size: 10,
        lastModified: '2026-01-01T00:00:00.000Z',
        uploadKind: 'persona-cover',
      },
    ]);

    expect(plan.files).toEqual([
      expect.objectContaining({
        storageKey: PERSONA_KEY,
        uploadKind: 'persona-cover',
      }),
    ]);
  });

  it('lists the member-scoped and persona-scoped objects together', async () => {
    const storage = {
      listUserObjects: jest.fn().mockResolvedValue([
        {
          key: AVATAR_KEY,
          size: 5,
          lastModified: '2026-01-01T00:00:00.000Z',
        },
      ]),
    };
    const personaImageKeys = {
      listObjectsUploadedBy: jest.fn().mockResolvedValue([
        {
          key: PERSONA_KEY,
          size: 7,
          lastModified: '2026-02-01T00:00:00.000Z',
          uploadKind: 'avatar',
        },
      ]),
    };
    const studioAudioUploads = {
      listObjectsUploadedBy: jest.fn().mockResolvedValue([]),
    };
    const contributor = new MediaExportContributor(
      storage as unknown as StorageService,
      {} as Repository<Message>,
      personaImageKeys as unknown as PersonaImageKeysService,
      studioAudioUploads as unknown as StudioAudioUploadsService,
      noMemberAvatars(),
    );

    const result = await contributor.buildContribution(USER_ID);

    expect(personaImageKeys.listObjectsUploadedBy).toHaveBeenCalledWith(
      USER_ID,
    );
    expect(result.files.map((file) => file.storageKey)).toEqual([
      AVATAR_KEY,
      PERSONA_KEY,
    ]);
    expect(result.totalBytes).toBe(12);
  });

  it('carries the Studio audio the member uploaded, in a folder of its own', async () => {
    const STUDIO_KEY =
      'studio-audio/0b6f2a4c-1d2e-4f30-9a8b-7c6d5e4f3a2b/9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d.mp3';
    const contributor = new MediaExportContributor(
      {
        listUserObjects: jest.fn().mockResolvedValue([]),
      } as unknown as StorageService,
      {} as Repository<Message>,
      {
        listObjectsUploadedBy: jest.fn().mockResolvedValue([]),
      } as unknown as PersonaImageKeysService,
      {
        listObjectsUploadedBy: jest.fn().mockResolvedValue([
          {
            key: STUDIO_KEY,
            size: 4096,
            lastModified: '2026-10-08T00:00:00.000Z',
            uploadKind: 'studio_audio',
          },
        ]),
      } as unknown as StudioAudioUploadsService,
      noMemberAvatars(),
    );

    const result = await contributor.buildContribution(USER_ID);

    expect(result.files).toEqual([
      expect.objectContaining({
        name: 'studio-audio/9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d.mp3',
        storageKey: STUDIO_KEY,
        uploadKind: 'studio_audio',
      }),
    ]);
  });
});
