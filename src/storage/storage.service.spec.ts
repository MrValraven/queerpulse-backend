import { ConfigService } from '@nestjs/config';
import {
  BadRequestException,
  HttpException,
  InternalServerErrorException,
  PayloadTooLargeException,
} from '@nestjs/common';
import {
  CopyObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { StorageService, studioStreamExpirySeconds } from './storage.service';
import {
  STUDIO_AUDIO_KEY_PATTERN,
  VJ_CLIP_KEY_PATTERN,
  VJ_PREVIEW_KEY_PATTERN,
  VJ_THUMBNAIL_KEY_PATTERN,
  isHomepageLandingScopedKey,
  isMemberAvatarKey,
  isPublicCopyKey,
  isStudioLandingScopedKey,
  isStudioSceneScopedKey,
  storageKeyOwnerId,
} from './storage-key';
import { UPLOAD_KIND_SPECS, UploadKind } from './upload-kinds';

const CONFIG_VALUES: Record<string, string> = {
  'storage.endpoint': 'https://storage.railway.app',
  'storage.region': 'auto',
  'storage.bucket': 'queerpulse-prod',
  'storage.accessKey': 'test-access-key',
  'storage.secretKey': 'test-secret-key',
};

function buildService(
  overrides: Partial<Record<string, string | undefined>> = {},
): StorageService {
  const values = { ...CONFIG_VALUES, ...overrides };
  const configService = {
    get: (key: string) => values[key],
  } as unknown as ConfigService;
  return new StorageService(configService);
}

describe('StorageService', () => {
  // Persona feed import: the server's own write path, used to keep a copy of
  // podcast art instead of hotlinking it.
  describe('putServerObject', () => {
    const OWNER = '11111111-1111-4111-8111-111111111111';
    const PNG = Uint8Array.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0, 0, 0, 0,
    ]);
    let send: jest.SpiedFunction<S3Client['send']>;

    beforeEach(() => {
      send = jest
        .spyOn(S3Client.prototype, 'send')
        .mockResolvedValue({} as never);
    });

    afterEach(() => {
      send.mockRestore();
    });

    it('writes the bytes under a fresh key of the kind, owned by the user', async () => {
      const key = await buildService().putServerObject(
        'work-image',
        OWNER,
        PNG,
        'image/png',
      );
      expect(key).toMatch(new RegExp(`^work/${OWNER}/[0-9a-f-]{36}\\.png$`));
      const [command] = send.mock.calls[0] as unknown as [PutObjectCommand];
      expect(command).toBeInstanceOf(PutObjectCommand);
      expect(command.input).toEqual(
        expect.objectContaining({
          Bucket: 'queerpulse-prod',
          Key: key,
          ContentType: 'image/png',
          ContentLength: PNG.byteLength,
          Body: PNG,
        }),
      );
    });

    it('refuses bytes whose magic does not match the declared type', async () => {
      await expect(
        buildService().putServerObject('work-image', OWNER, PNG, 'image/jpeg'),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(send).not.toHaveBeenCalled();
    });

    it('refuses a type the kind does not accept, and an over-cap body', async () => {
      await expect(
        buildService().putServerObject(
          'work-image',
          OWNER,
          new TextEncoder().encode('%PDF-1.7'),
          'application/pdf',
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
      const tooBig = new Uint8Array(
        UPLOAD_KIND_SPECS['work-image'].maxBytes + 1,
      );
      tooBig.set(PNG);
      await expect(
        buildService().putServerObject(
          'work-image',
          OWNER,
          tooBig,
          'image/png',
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(send).not.toHaveBeenCalled();
    });
  });

  describe('createPresignedUpload', () => {
    it('returns the key it was given, not a public URL', async () => {
      const service = buildService();
      const result = await service.createPresignedUpload(
        'avatars/user-1/abc.jpg',
        'image/jpeg',
      );
      expect(result.key).toBe('avatars/user-1/abc.jpg');
      expect(result).not.toHaveProperty('publicUrl');
      expect(result.expiresIn).toBe(300);
    });

    it('signs against the configured Railway endpoint in virtual-hosted style', async () => {
      const service = buildService();
      const result = await service.createPresignedUpload(
        'avatars/user-1/abc.jpg',
        'image/jpeg',
      );
      // Virtual-hosted style puts the bucket in the subdomain, NOT the path.
      expect(result.uploadUrl).toContain(
        'https://queerpulse-prod.storage.railway.app/',
      );
      expect(result.uploadUrl).not.toContain('/queerpulse-prod/avatars');
      expect(result.uploadUrl).toContain('X-Amz-Signature');
    });

    it('never produces an amazonaws.com URL', async () => {
      const service = buildService();
      const result = await service.createPresignedUpload(
        'work/user-1/abc.png',
        'image/png',
      );
      expect(result.uploadUrl).not.toContain('amazonaws.com');
    });

    it('binds the byte count by signing content-length when a size is given', async () => {
      const service = buildService();
      const result = await service.createPresignedUpload(
        'avatars/user-1/abc.jpg',
        'image/jpeg',
        1234,
      );
      // A signed `content-length` header means a client that PUTs more (or
      // fewer) bytes than declared fails the signature — storage enforces the
      // cap, not just the up-front client-declared `byteSize` check.
      const signedHeaders = new URL(result.uploadUrl).searchParams.get(
        'X-Amz-SignedHeaders',
      );
      expect(signedHeaders).toContain('content-length');
    });

    it('omits the content-length binding when no size is given (defensive path — every current route always sends one)', async () => {
      const service = buildService();
      const result = await service.createPresignedUpload(
        'avatars/user-1/abc.jpg',
        'image/jpeg',
      );
      const signedHeaders = new URL(result.uploadUrl).searchParams.get(
        'X-Amz-SignedHeaders',
      );
      expect(signedHeaders).not.toContain('content-length');
    });

    it('raises when the bucket is not configured', async () => {
      const service = buildService({ 'storage.bucket': undefined });
      await expect(
        service.createPresignedUpload('avatars/user-1/abc.jpg', 'image/jpeg'),
      ).rejects.toThrow(InternalServerErrorException);
    });
  });

  // Upload policy relocated here from UploadsController: content-type whitelist,
  // per-kind byte cap, and the `${prefix}/${userId}/${uuid}${ext}` key layout.
  // These assert the SAME behaviours the controller spec used to.
  describe('presignImageUpload', () => {
    // SEC-136: `avatar` is presigned by `presignMemberAvatarUpload` under an
    // owner-free key, so it is absent here (see the refusal below).
    const prefixCases: Array<[UploadKind, string]> = [
      ['work-image', 'work'],
      ['story-cover', 'story-covers'],
      ['gathering-photo', 'gathering-photos'],
      ['group-avatar', 'group-avatars'],
      ['listing-photo', 'listing-photos'],
    ];

    it.each(prefixCases)(
      'namespaces kind "%s" under "%s" as ${prefix}/${userId}/${uuid}${ext}',
      async (kind, prefix) => {
        const service = buildService();
        const result = await service.presignImageUpload({
          kind,
          userId: 'user-1',
          contentType: 'image/png',
          byteSize: 1024,
        });
        // <prefix>/<userId>/<uuid>.png — user-scoped, unguessable, correct ext.
        expect(result.key).toMatch(
          new RegExp(`^${prefix}/user-1/[0-9a-f]{8}-[0-9a-f-]{27}\\.png$`),
        );
      },
    );

    it('derives the object-key extension from the content type (jpeg → .jpg)', async () => {
      const service = buildService();
      const result = await service.presignImageUpload({
        kind: 'work-image',
        userId: 'user-1',
        contentType: 'image/jpeg',
      });
      expect(result.key).toMatch(
        /^work\/user-1\/[0-9a-f]{8}-[0-9a-f-]{27}\.jpg$/,
      );
    });

    it('refuses kind avatar, which only the owner-free presign mints', async () => {
      const service = buildService();
      await expect(
        service.presignImageUpload({
          kind: 'avatar',
          userId: 'user-1',
          contentType: 'image/png',
          byteSize: 1024,
        }),
      ).rejects.toThrow(
        new BadRequestException(
          'Member avatars are presigned by presignMemberAvatarUpload',
        ),
      );
    });

    it('returns the storage key rather than a public URL', async () => {
      const service = buildService();
      const result = await service.presignImageUpload({
        kind: 'work-image',
        userId: 'user-1',
        contentType: 'image/jpeg',
        byteSize: 1024,
      });
      expect(result.key).toMatch(/^work\/user-1\//);
      expect(result).not.toHaveProperty('publicUrl');
      expect(result.expiresIn).toBe(300);
    });

    it('rejects a disallowed content type with a 400 before signing', async () => {
      const service = buildService();
      await expect(
        service.presignImageUpload({
          kind: 'work-image',
          userId: 'user-1',
          contentType: 'application/pdf',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects an unknown upload kind with a 400 (defensive; the DTO normally gates this)', async () => {
      const service = buildService();
      await expect(
        service.presignImageUpload({
          kind: 'banner' as UploadKind,
          userId: 'user-1',
          contentType: 'image/png',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it.each(Object.keys(UPLOAD_KIND_SPECS) as UploadKind[])(
      'rejects an over-cap byteSize for kind "%s" with a 400',
      async (kind) => {
        const service = buildService();
        const cap = UPLOAD_KIND_SPECS[kind].maxBytes;
        await expect(
          service.presignImageUpload({
            kind,
            userId: 'user-1',
            contentType: 'image/png',
            byteSize: cap + 1,
          }),
        ).rejects.toBeInstanceOf(BadRequestException);
      },
    );

    it('accepts a byteSize exactly at the per-kind cap', async () => {
      const service = buildService();
      const cap = UPLOAD_KIND_SPECS['work-image'].maxBytes;
      const result = await service.presignImageUpload({
        kind: 'work-image',
        userId: 'user-1',
        contentType: 'image/png',
        byteSize: cap,
      });
      expect(result.key).toMatch(/^work\/user-1\//);
      expect(result.expiresIn).toBe(300);
    });

    it('pins the declared byteSize by signing content-length', async () => {
      const service = buildService();
      const result = await service.presignImageUpload({
        kind: 'work-image',
        userId: 'user-1',
        contentType: 'image/png',
        byteSize: 4096,
      });
      const signedHeaders = new URL(result.uploadUrl).searchParams.get(
        'X-Amz-SignedHeaders',
      );
      expect(signedHeaders).toContain('content-length');
    });

    it('omits the content-length binding when no size is given (defensive path — every current route always sends one)', async () => {
      const service = buildService();
      const result = await service.presignImageUpload({
        kind: 'work-image',
        userId: 'user-1',
        contentType: 'image/png',
      });
      const signedHeaders = new URL(result.uploadUrl).searchParams.get(
        'X-Amz-SignedHeaders',
      );
      expect(signedHeaders).not.toContain('content-length');
    });
  });

  // SEC-136: a member avatar is minted under `member-avatars/<uuid>/<uuid>`,
  // which names nobody, with the `avatar` kind's policy.
  describe('presignMemberAvatarUpload', () => {
    it('mints an owner-free key from the content type', async () => {
      const result = await buildService().presignMemberAvatarUpload({
        contentType: 'image/jpeg',
        byteSize: 1024,
      });
      expect(isMemberAvatarKey(result.key)).toBe(true);
      expect(result.key).toMatch(
        /^member-avatars\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.jpg$/,
      );
      expect(storageKeyOwnerId(result.key)).toBeNull();
      expect(result.expiresIn).toBe(300);
    });

    it('mints a fresh key every time', async () => {
      const service = buildService();
      const first = await service.presignMemberAvatarUpload({
        contentType: 'image/png',
        byteSize: 1024,
      });
      const second = await service.presignMemberAvatarUpload({
        contentType: 'image/png',
        byteSize: 1024,
      });
      expect(first.key).not.toBe(second.key);
    });

    it('pins the declared byteSize by signing content-length', async () => {
      const result = await buildService().presignMemberAvatarUpload({
        contentType: 'image/png',
        byteSize: 4096,
      });
      const signedHeaders = new URL(result.uploadUrl).searchParams.get(
        'X-Amz-SignedHeaders',
      );
      expect(signedHeaders).toContain('content-length');
    });

    it('accepts a byteSize exactly at the avatar cap', async () => {
      const result = await buildService().presignMemberAvatarUpload({
        contentType: 'image/webp',
        byteSize: UPLOAD_KIND_SPECS.avatar.maxBytes,
      });
      expect(isMemberAvatarKey(result.key)).toBe(true);
    });

    it('rejects an over-cap byteSize with a 400', async () => {
      await expect(
        buildService().presignMemberAvatarUpload({
          contentType: 'image/png',
          byteSize: UPLOAD_KIND_SPECS.avatar.maxBytes + 1,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects a content type that is no image with a 400', async () => {
      await expect(
        buildService().presignMemberAvatarUpload({
          contentType: 'application/pdf',
          byteSize: 1024,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('member avatar copies (SEC-136)', () => {
    const LEGACY_AVATAR_KEY =
      'avatars/11111111-2222-4333-8444-555555555555/66666666-7777-4888-9999-000000000000.jpg';
    const MEMBER_AVATAR_KEY =
      'member-avatars/0b6f2a4c-1d2e-4f30-9a8b-7c6d5e4f3a2b/5a4b3c2d-1e0f-4a9b-8c7d-6e5f4a3b2c1d.png';
    let send: jest.SpiedFunction<S3Client['send']>;

    beforeEach(() => {
      send = jest
        .spyOn(S3Client.prototype, 'send')
        .mockResolvedValue({} as never);
    });

    afterEach(() => {
      send.mockRestore();
    });

    it('copies a legacy avatar to a fresh owner-free key, keeping its metadata', async () => {
      const key =
        await buildService().copyObjectToMemberAvatarScope(LEGACY_AVATAR_KEY);
      expect(isMemberAvatarKey(key)).toBe(true);
      expect(key.endsWith('.jpg')).toBe(true);
      const [command] = send.mock.calls[0] as unknown as [CopyObjectCommand];
      expect(command).toBeInstanceOf(CopyObjectCommand);
      // No MetadataDirective: CopyObject copies the stored Content-Type.
      expect(command.input).toEqual({
        Bucket: 'queerpulse-prod',
        CopySource: `queerpulse-prod/${LEGACY_AVATAR_KEY}`,
        Key: key,
      });
    });

    it.each([
      ['an owner-free member avatar key', MEMBER_AVATAR_KEY],
      [
        'a work image',
        'work/11111111-2222-4333-8444-555555555555/66666666-7777-4888-9999-000000000000.jpg',
      ],
      ['a malformed key', 'avatars/not-a-key.jpg'],
    ])('refuses to re-key %s', async (_label, sourceKey) => {
      await expect(
        buildService().copyObjectToMemberAvatarScope(sourceKey),
      ).rejects.toThrow(new BadRequestException('Invalid storage key'));
      expect(send).not.toHaveBeenCalled();
    });

    it('refuses to copy an owner-free member avatar key to an owner', async () => {
      await expect(
        buildService().copyObjectToOwner(
          MEMBER_AVATAR_KEY,
          '11111111-2222-4333-8444-555555555555',
        ),
      ).rejects.toThrow(new BadRequestException('Invalid storage key'));
      expect(send).not.toHaveBeenCalled();
    });

    it('copies an owner-free member avatar key to a scene-scoped key', async () => {
      const key =
        await buildService().copyObjectToStudioSceneScope(MEMBER_AVATAR_KEY);
      expect(isStudioSceneScopedKey(key)).toBe(true);
      expect(key.endsWith('.png')).toBe(true);
    });

    it('still copies a legacy member key to a scene-scoped key', async () => {
      const key =
        await buildService().copyObjectToStudioSceneScope(LEGACY_AVATAR_KEY);
      expect(isStudioSceneScopedKey(key)).toBe(true);
    });
  });

  // SEC-160: a photo slot stores a copy of its own kind of a library photo.
  describe('copyObjectToOwnerAsKind', () => {
    const OWNER_ID = '11111111-2222-4333-8444-555555555555';
    const STORY_COVER_KEY = `story-covers/${OWNER_ID}/66666666-7777-4888-9999-000000000000.png`;
    const MEMBER_AVATAR_KEY =
      'member-avatars/0b6f2a4c-1d2e-4f30-9a8b-7c6d5e4f3a2b/5a4b3c2d-1e0f-4a9b-8c7d-6e5f4a3b2c1d.webp';
    let send: jest.SpiedFunction<S3Client['send']>;

    beforeEach(() => {
      send = jest
        .spyOn(S3Client.prototype, 'send')
        .mockResolvedValue({} as never);
    });

    afterEach(() => {
      send.mockRestore();
    });

    it('copies a member photo to a fresh key of the target kind under the owner', async () => {
      const key = await buildService().copyObjectToOwnerAsKind(
        STORY_COVER_KEY,
        OWNER_ID,
        'work-image',
      );
      expect(key).toMatch(new RegExp(`^work/${OWNER_ID}/[0-9a-f-]{36}\\.png$`));
      const [command] = send.mock.calls[0] as unknown as [CopyObjectCommand];
      expect(command.input).toEqual({
        Bucket: 'queerpulse-prod',
        CopySource: `queerpulse-prod/${STORY_COVER_KEY}`,
        Key: key,
      });
    });

    it('copies an owner-free member avatar key under the owner given', async () => {
      const key = await buildService().copyObjectToOwnerAsKind(
        MEMBER_AVATAR_KEY,
        OWNER_ID,
        'listing-photo',
      );
      expect(key).toMatch(
        new RegExp(`^listing-photos/${OWNER_ID}/[0-9a-f-]{36}\\.webp$`),
      );
      expect(storageKeyOwnerId(key)).toBe(OWNER_ID);
    });

    it.each<[string, string, UploadKind]>([
      [
        'a session-gated source',
        `gathering-photos/${OWNER_ID}/66666666-7777-4888-9999-000000000000.jpg`,
        'work-image',
      ],
      [
        'a persona-scoped source',
        'persona/0b6f2a4c-1d2e-4f30-9a8b-7c6d5e4f3a2b/5a4b3c2d-1e0f-4a9b-8c7d-6e5f4a3b2c1d.jpg',
        'work-image',
      ],
      [
        'a document source',
        `listing-menus/${OWNER_ID}/66666666-7777-4888-9999-000000000000.pdf`,
        'work-image',
      ],
      ['the avatar target', STORY_COVER_KEY, 'avatar'],
      ['a session-gated target', STORY_COVER_KEY, 'message-image'],
      ['a malformed key', 'story-covers/not-a-key.png', 'work-image'],
    ])('refuses %s', async (_label, sourceKey, targetKind) => {
      await expect(
        buildService().copyObjectToOwnerAsKind(sourceKey, OWNER_ID, targetKind),
      ).rejects.toThrow(new BadRequestException('Invalid storage key'));
      expect(send).not.toHaveBeenCalled();
    });
  });

  // PRD-226: `message-document` is validated against the DOCUMENT whitelist,
  // not the image one — the opposite of every other kind above.
  describe('presignImageUpload — message-document (PRD-226)', () => {
    it('accepts a PDF and namespaces the key under message-documents/', async () => {
      const service = buildService();
      const result = await service.presignImageUpload({
        kind: 'message-document',
        userId: 'user-1',
        contentType: 'application/pdf',
        byteSize: 1024,
      });
      expect(result.key).toMatch(
        /^message-documents\/user-1\/[0-9a-f]{8}-[0-9a-f-]{27}\.pdf$/,
      );
    });

    it.each([
      'text/plain',
      'text/csv',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ])('accepts %s', async (contentType) => {
      const service = buildService();
      const result = await service.presignImageUpload({
        kind: 'message-document',
        userId: 'user-1',
        contentType,
        byteSize: 1024,
      });
      expect(result.key).toMatch(/^message-documents\/user-1\//);
    });

    it('rejects an IMAGE content type for a document kind (the tables do not cross over)', async () => {
      const service = buildService();
      await expect(
        service.presignImageUpload({
          kind: 'message-document',
          userId: 'user-1',
          contentType: 'image/png',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects a DOCUMENT content type for an image kind (the tables do not cross over)', async () => {
      const service = buildService();
      await expect(
        service.presignImageUpload({
          kind: 'work-image',
          userId: 'user-1',
          contentType: 'application/pdf',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects an over-cap byteSize (20 MB) with a 400', async () => {
      const service = buildService();
      const cap = UPLOAD_KIND_SPECS['message-document'].maxBytes;
      await expect(
        service.presignImageUpload({
          kind: 'message-document',
          userId: 'user-1',
          contentType: 'application/pdf',
          byteSize: cap + 1,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('presignImageUpload - listing-menu (mixed image/document)', () => {
    it('accepts a PDF for the listing-menu kind under listing-menus/', async () => {
      const service = buildService();
      const result = await service.presignImageUpload({
        kind: 'listing-menu',
        userId: 'user-1',
        contentType: 'application/pdf',
        byteSize: 1024,
      });
      expect(result.key).toMatch(
        /^listing-menus\/user-1\/[0-9a-f]{8}-[0-9a-f-]{27}\.pdf$/,
      );
    });

    it('accepts an image for the listing-menu kind', async () => {
      const service = buildService();
      const result = await service.presignImageUpload({
        kind: 'listing-menu',
        userId: 'user-1',
        contentType: 'image/webp',
        byteSize: 1024,
      });
      expect(result.key).toMatch(/^listing-menus\/user-1\/.+\.webp$/);
    });

    it('rejects a spreadsheet for the listing-menu kind', async () => {
      const service = buildService();
      await expect(
        service.presignImageUpload({
          kind: 'listing-menu',
          userId: 'user-1',
          contentType: 'text/csv',
          byteSize: 1024,
        }),
      ).rejects.toThrow('Unsupported content type');
    });

    it('rejects a listing-menu file over 10 MB', async () => {
      const service = buildService();
      await expect(
        service.presignImageUpload({
          kind: 'listing-menu',
          userId: 'user-1',
          contentType: 'application/pdf',
          byteSize: 10 * 1024 * 1024 + 1,
        }),
      ).rejects.toThrow('File too large');
    });

    it('still refuses a PDF for an image-only kind', async () => {
      const service = buildService();
      await expect(
        service.presignImageUpload({
          kind: 'listing-photo',
          userId: 'user-1',
          contentType: 'application/pdf',
          byteSize: 1024,
        }),
      ).rejects.toThrow('Unsupported content type');
    });
  });

  describe('createPresignedDownload', () => {
    it('signs a GET for the given key with the standard expiry', async () => {
      const service = buildService();
      const downloadUrl = await service.createPresignedDownload(
        'gathering-photos/user-1/abc.webp',
      );
      expect(downloadUrl).toContain(
        'https://queerpulse-prod.storage.railway.app/',
      );
      expect(downloadUrl).toContain('gathering-photos/user-1/abc.webp');
      expect(downloadUrl).toContain('X-Amz-Expires=300');
    });

    it('raises when credentials are not configured', async () => {
      const service = buildService({ 'storage.secretKey': undefined });
      await expect(
        service.createPresignedDownload('avatars/user-1/abc.jpg'),
      ).rejects.toThrow(InternalServerErrorException);
    });
  });

  describe('Studio audio', () => {
    const STUDIO_KEY =
      'studio-audio/11111111-2222-4333-8444-555555555555/66666666-7777-4888-9999-000000000000.mp3';

    it('mints a key with two random segments and the extension of its type', async () => {
      const service = buildService();
      const mp3 = await service.presignStudioAudioUpload({
        contentType: 'audio/mpeg',
        byteSize: 1024,
      });
      const m4a = await service.presignStudioAudioUpload({
        contentType: 'audio/mp4',
        byteSize: 1024,
      });
      expect(mp3.key).toMatch(STUDIO_AUDIO_KEY_PATTERN);
      expect(mp3.key.endsWith('.mp3')).toBe(true);
      expect(m4a.key.endsWith('.m4a')).toBe(true);
      expect(mp3.key).not.toContain('user-1');
    });

    it('accepts a file exactly at 50 MB and answers one byte more with a 413', async () => {
      const service = buildService();
      await expect(
        service.presignStudioAudioUpload({
          contentType: 'audio/mpeg',
          byteSize: UPLOAD_KIND_SPECS.studio_audio.maxBytes,
        }),
      ).resolves.toEqual(expect.objectContaining({ expiresIn: 300 }));
      await expect(
        service.presignStudioAudioUpload({
          contentType: 'audio/mpeg',
          byteSize: UPLOAD_KIND_SPECS.studio_audio.maxBytes + 1,
        }),
      ).rejects.toBeInstanceOf(PayloadTooLargeException);
    });

    // Studio artist kinds: the caller passes the podcast cap.
    it('takes a file up to the cap the caller passes and answers one byte more with a 413', async () => {
      const service = buildService();
      await expect(
        service.presignStudioAudioUpload({
          contentType: 'audio/mp4',
          byteSize: 262144000,
          maxBytes: 262144000,
        }),
      ).resolves.toEqual(expect.objectContaining({ expiresIn: 300 }));
      await expect(
        service.presignStudioAudioUpload({
          contentType: 'audio/mp4',
          byteSize: 262144001,
          maxBytes: 262144000,
        }),
      ).rejects.toBeInstanceOf(PayloadTooLargeException);
    });

    it('refuses an image type for a track', async () => {
      await expect(
        buildService().presignStudioAudioUpload({
          contentType: 'image/png',
          byteSize: 1024,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('keeps Studio audio away from the user-scoped presign', async () => {
      await expect(
        buildService().presignImageUpload({
          kind: 'studio_audio',
          userId: 'user-1',
          contentType: 'audio/mpeg',
          byteSize: 1024,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('signs a stream URL that expires in 900 seconds when the duration is unknown', async () => {
      const startedAt = Date.now();
      const stream = await buildService().createPresignedAudioStream(
        STUDIO_KEY,
        'audio/mpeg',
        null,
      );
      const signedUrl = new URL(stream.url);
      expect(signedUrl.searchParams.get('X-Amz-Expires')).toBe('900');
      expect(signedUrl.searchParams.get('response-content-type')).toBe(
        'audio/mpeg',
      );
      expect(new Date(stream.expiresAt).getTime()).toBeGreaterThanOrEqual(
        startedAt + 900_000,
      );
    });

    it('signs a stream URL that expires in 900 seconds when called with two arguments', async () => {
      const stream = await buildService().createPresignedAudioStream(
        STUDIO_KEY,
        'audio/mpeg',
      );
      const signedUrl = new URL(stream.url);
      expect(signedUrl.searchParams.get('X-Amz-Expires')).toBe('900');
      expect(signedUrl.searchParams.get('response-cache-control')).toBe(
        'private, max-age=900',
      );
    });

    it('signs an hour-long mix for its length plus ten minutes, cache lifetime included', async () => {
      const startedAt = Date.now();
      const stream = await buildService().createPresignedAudioStream(
        STUDIO_KEY,
        'audio/mp4',
        3600,
      );
      const signedUrl = new URL(stream.url);
      expect(signedUrl.searchParams.get('X-Amz-Expires')).toBe('4200');
      expect(signedUrl.searchParams.get('response-cache-control')).toBe(
        'private, max-age=4200',
      );
      const expiresAtMilliseconds = new Date(stream.expiresAt).getTime();
      expect(expiresAtMilliseconds).toBeGreaterThanOrEqual(
        startedAt + 4_200_000,
      );
      expect(expiresAtMilliseconds).toBeLessThanOrEqual(Date.now() + 4_200_000);
    });

    it('signs a 900-second attachment download named after the artist and the track, with the stored extension', async () => {
      const download = await buildService().createPresignedAudioDownload(
        STUDIO_KEY,
        'audio/mpeg',
        'Night Shift - Opening',
      );
      const signedUrl = new URL(download.url);
      expect(signedUrl.searchParams.get('X-Amz-Expires')).toBe('900');
      expect(signedUrl.searchParams.get('response-content-type')).toBe(
        'audio/mpeg',
      );
      expect(signedUrl.searchParams.get('response-cache-control')).toBe(
        'private, no-store',
      );
      expect(signedUrl.searchParams.get('response-content-disposition')).toBe(
        `attachment; filename="Night Shift - Opening.mp3"; filename*=UTF-8''Night%20Shift%20-%20Opening.mp3`,
      );
      expect(download.fileName).toBe('Night Shift - Opening.mp3');
    });

    it('strips slashes, quotes and control characters from the name', async () => {
      const download = await buildService().createPresignedAudioDownload(
        STUDIO_KEY,
        'audio/mpeg',
        'A/B "C"\n - D',
      );
      expect(download.fileName).toBe('A_B _C_ - D.mp3');
    });

    it('refuses a key outside Studio audio', async () => {
      await expect(
        buildService().createPresignedAudioDownload(
          'avatars/11111111-2222-4333-8444-555555555555/66666666-7777-4888-9999-000000000000.jpg',
          'audio/mpeg',
          'Night Shift - Opening',
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('signs a kept copy for download', async () => {
      const download = await buildService().createPresignedAudioDownload(
        'studio-kept-audio/66666666-7777-4888-9999-000000000000.mp3',
        'audio/mpeg',
        'A - B',
      );
      expect(download.fileName).toBe('A - B.mp3');
      expect(new URL(download.url).pathname).toContain('studio-kept-audio');
    });

    describe('copyStudioAudioForKeeping', () => {
      let send: jest.SpiedFunction<S3Client['send']>;

      beforeEach(() => {
        send = jest
          .spyOn(S3Client.prototype, 'send')
          .mockResolvedValue({} as never);
      });

      afterEach(() => {
        send.mockRestore();
      });

      it('copies a Studio audio object to a fresh kept key with the content type extension', async () => {
        const keptKey = await buildService().copyStudioAudioForKeeping(
          STUDIO_KEY,
          'audio/mp4',
        );
        expect(keptKey).toMatch(/^studio-kept-audio\/[0-9a-f-]{36}\.m4a$/);
        const [command] = send.mock.calls[0] as unknown as [CopyObjectCommand];
        expect(command).toBeInstanceOf(CopyObjectCommand);
        expect(command.input).toEqual({
          Bucket: 'queerpulse-prod',
          CopySource: `queerpulse-prod/${STUDIO_KEY}`,
          Key: keptKey,
        });
      });

      it('refuses to copy a key outside Studio audio or an unknown content type', async () => {
        await expect(
          buildService().copyStudioAudioForKeeping(
            'avatars/11111111-2222-4333-8444-555555555555/66666666-7777-4888-9999-000000000000.jpg',
            'audio/mpeg',
          ),
        ).rejects.toBeInstanceOf(BadRequestException);
        await expect(
          buildService().copyStudioAudioForKeeping(STUDIO_KEY, 'audio/wav'),
        ).rejects.toBeInstanceOf(BadRequestException);
        await expect(
          buildService().copyStudioAudioForKeeping(
            'studio-kept-audio/66666666-7777-4888-9999-000000000000.mp3',
            'audio/mpeg',
          ),
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(send).not.toHaveBeenCalled();
      });
    });

    it('refuses to sign a stream for a key outside the Studio shape', async () => {
      await expect(
        buildService().createPresignedAudioStream(
          'avatars/user-1/abc.jpg',
          'audio/mpeg',
          200,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    // Open item A: `POST /uploads/confirm` reads a Studio audio key's leading
    // bytes against the type its extension stands for.
    describe('inspectStoredObject', () => {
      let send: jest.SpiedFunction<S3Client['send']>;
      const M4A_KEY = STUDIO_KEY.replace('.mp3', '.m4a');
      const MP3_ID3 = Uint8Array.from([
        0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x0f, 0x76, 0, 0, 0, 0,
        0, 0,
      ]);
      const M4A_FTYP = Uint8Array.from([
        0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20,
        0x00, 0x00, 0x02, 0x00,
      ]);
      const HTML_BYTES = Uint8Array.from(
        Array.from('<!DOCTYPE html><', (letter) => letter.charCodeAt(0)),
      );

      function answerWith(prefixBytes: Uint8Array): void {
        send = jest.spyOn(S3Client.prototype, 'send').mockResolvedValue({
          Body: { transformToByteArray: () => Promise.resolve(prefixBytes) },
        } as never);
      }

      afterEach(() => {
        send.mockRestore();
      });

      it('passes an MP3 and an M4A, reading the first sixty-four bytes', async () => {
        answerWith(MP3_ID3);
        await expect(
          buildService().inspectStoredObject(STUDIO_KEY),
        ).resolves.toBe('valid');
        const [command] = send.mock.calls[0] as unknown as [GetObjectCommand];
        expect(command.input).toEqual({
          Bucket: 'queerpulse-prod',
          Key: STUDIO_KEY,
          Range: 'bytes=0-63',
        });
        send.mockRestore();
        answerWith(M4A_FTYP);
        await expect(buildService().inspectStoredObject(M4A_KEY)).resolves.toBe(
          'valid',
        );
      });

      it('finds an MP3 frame header behind padding in the bytes read', async () => {
        answerWith(
          Uint8Array.from([
            ...new Array<number>(30).fill(0),
            0xff,
            0xfb,
            0x90,
            0x64,
            ...new Array<number>(30).fill(0),
          ]),
        );
        await expect(
          buildService().inspectStoredObject(STUDIO_KEY),
        ).resolves.toBe('valid');
      });

      it('keeps the sixteen byte read for a VJ clip', async () => {
        answerWith(
          Uint8Array.from([
            0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f,
            0x6d, 0x00, 0x00, 0x02, 0x00,
          ]),
        );
        await expect(
          buildService().inspectStoredObject(
            'vj-clips/11111111-2222-4333-8444-555555555555/66666666-7777-4888-9999-000000000000.mp4',
          ),
        ).resolves.toBe('valid');
        const [command] = send.mock.calls[0] as unknown as [GetObjectCommand];
        expect(command.input).toEqual(
          expect.objectContaining({ Range: 'bytes=0-15' }),
        );
      });

      it('names bytes of another type stored under an audio key a mismatch', async () => {
        answerWith(HTML_BYTES);
        await expect(
          buildService().inspectStoredObject(STUDIO_KEY),
        ).resolves.toBe('mismatch');
        send.mockRestore();
        answerWith(MP3_ID3);
        await expect(buildService().inspectStoredObject(M4A_KEY)).resolves.toBe(
          'mismatch',
        );
      });

      it('answers missing when nothing was stored under the key', async () => {
        send = jest.spyOn(S3Client.prototype, 'send').mockRejectedValue(
          Object.assign(new Error('NoSuchKey'), {
            name: 'NoSuchKey',
          }) as never,
        );
        await expect(
          buildService().inspectStoredObject(STUDIO_KEY),
        ).resolves.toBe('missing');
      });

      it('names a kept-copy key, which confirm never reads, a mismatch without a read', async () => {
        send = jest.spyOn(S3Client.prototype, 'send');
        await expect(
          buildService().inspectStoredObject(
            'studio-kept-audio/66666666-7777-4888-9999-000000000000.mp3',
          ),
        ).resolves.toBe('mismatch');
        expect(send).not.toHaveBeenCalled();
      });
    });
  });

  // SEC-128: the verdict carries the identity of the bytes it judged, read
  // off the same ranged GET, so the serve route can tell whether the object
  // may still be overwritten by a replayed presigned PUT.
  describe('validateImageMagicBytesWithMetadata', () => {
    const PNG_KEY =
      'avatars/11111111-2222-4333-8444-555555555555/66666666-7777-4888-9999-000000000000.png';
    const PNG_BYTES = Uint8Array.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0, 0, 0, 0,
    ]);
    const HTML_BYTES = Uint8Array.from(
      Array.from('<!DOCTYPE html><', (letter) => letter.charCodeAt(0)),
    );
    const LAST_MODIFIED = new Date('2026-12-01T10:00:00Z');
    let send: jest.SpiedFunction<S3Client['send']>;

    function answerWith(prefixBytes: Uint8Array): void {
      send = jest.spyOn(S3Client.prototype, 'send').mockResolvedValue({
        Body: { transformToByteArray: () => Promise.resolve(prefixBytes) },
        LastModified: LAST_MODIFIED,
        ETag: '"abc123"',
      } as never);
    }

    afterEach(() => {
      send.mockRestore();
    });

    it('returns the verdict with the LastModified and ETag of the bytes read', async () => {
      answerWith(PNG_BYTES);
      await expect(
        buildService().validateImageMagicBytesWithMetadata(PNG_KEY),
      ).resolves.toEqual({
        verdict: 'valid',
        lastModified: LAST_MODIFIED,
        eTag: '"abc123"',
      });
      expect(send).toHaveBeenCalledTimes(1);
    });

    it('keeps the metadata on a mismatch, and the plain verdict unchanged', async () => {
      answerWith(HTML_BYTES);
      await expect(
        buildService().validateImageMagicBytesWithMetadata(PNG_KEY),
      ).resolves.toEqual({
        verdict: 'mismatch',
        lastModified: LAST_MODIFIED,
        eTag: '"abc123"',
      });
      await expect(
        buildService().validateImageMagicBytes(PNG_KEY),
      ).resolves.toBe('mismatch');
    });

    it('answers indeterminate with no metadata when nothing is stored', async () => {
      send = jest.spyOn(S3Client.prototype, 'send').mockRejectedValue(
        Object.assign(new Error('NoSuchKey'), {
          name: 'NoSuchKey',
        }) as never,
      );
      await expect(
        buildService().validateImageMagicBytesWithMetadata(PNG_KEY),
      ).resolves.toEqual({
        verdict: 'indeterminate',
        lastModified: null,
        eTag: null,
      });
    });
  });

  describe('copyObjectToStudioLandingScope', () => {
    // A `work-image` upload lands under its kind's `work` prefix.
    const STAFF_UPLOAD_KEY =
      'work/11111111-2222-4333-8444-555555555555/66666666-7777-4888-9999-000000000000.jpg';
    let send: jest.SpiedFunction<S3Client['send']>;

    beforeEach(() => {
      send = jest
        .spyOn(S3Client.prototype, 'send')
        .mockResolvedValue({} as never);
    });

    afterEach(() => {
      send.mockRestore();
    });

    it('copies a staff upload under a fresh landing-scoped key', async () => {
      const key =
        await buildService().copyObjectToStudioLandingScope(STAFF_UPLOAD_KEY);
      expect(isStudioLandingScopedKey(key)).toBe(true);
      expect(key.endsWith('.jpg')).toBe(true);
      const [command] = send.mock.calls[0] as unknown as [CopyObjectCommand];
      expect(command).toBeInstanceOf(CopyObjectCommand);
      expect(command.input).toEqual({
        Bucket: 'queerpulse-prod',
        CopySource: `queerpulse-prod/${STAFF_UPLOAD_KEY}`,
        Key: key,
      });
    });

    it('refuses to copy a key that names nobody', async () => {
      await expect(
        buildService().copyObjectToStudioLandingScope(
          'persona/66666666-7777-4888-9999-000000000000/66666666-7777-4888-9999-000000000001.jpg',
        ),
      ).rejects.toThrow(new BadRequestException('Invalid storage key'));
      expect(send).not.toHaveBeenCalled();
    });

    // F7 neighbour: a landing key is signed-out readable, so a session-gated
    // source never reaches it.
    it.each([
      [
        'a DM image',
        'message-images/11111111-2222-4333-8444-555555555555/66666666-7777-4888-9999-000000000000.jpg',
      ],
      [
        'an event photo',
        'gathering-photos/11111111-2222-4333-8444-555555555555/66666666-7777-4888-9999-000000000000.jpg',
      ],
    ])('refuses %s', async (_label, sessionGatedKey) => {
      await expect(
        buildService().copyObjectToStudioLandingScope(sessionGatedKey),
      ).rejects.toThrow(new BadRequestException('Invalid storage key'));
      expect(send).not.toHaveBeenCalled();
    });
  });

  describe('copyObjectToHomepageLandingScope', () => {
    // A `work-image` upload lands under its kind's `work` prefix.
    const STAFF_UPLOAD_KEY =
      'work/11111111-2222-4333-8444-555555555555/66666666-7777-4888-9999-000000000000.jpg';
    let send: jest.SpiedFunction<S3Client['send']>;

    beforeEach(() => {
      send = jest
        .spyOn(S3Client.prototype, 'send')
        .mockResolvedValue({} as never);
    });

    afterEach(() => {
      send.mockRestore();
    });

    it('copyObjectToHomepageLandingScope copies to homepage-landing/<uuid>/<uuid><ext> and rejects every scoped copy', async () => {
      const key =
        await buildService().copyObjectToHomepageLandingScope(STAFF_UPLOAD_KEY);
      expect(isHomepageLandingScopedKey(key)).toBe(true);
      expect(key).toMatch(
        /^homepage-landing\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.jpg$/,
      );
      expect(key).not.toContain('11111111-2222-4333-8444-555555555555');
      const [command] = send.mock.calls[0] as unknown as [CopyObjectCommand];
      expect(command).toBeInstanceOf(CopyObjectCommand);
      expect(command.input).toEqual({
        Bucket: 'queerpulse-prod',
        CopySource: `queerpulse-prod/${STAFF_UPLOAD_KEY}`,
        Key: key,
      });

      send.mockClear();
      const refusedKeys = [
        'studio-landing/66666666-7777-4888-9999-000000000000/66666666-7777-4888-9999-000000000001.jpg',
        'homepage-landing/66666666-7777-4888-9999-000000000000/66666666-7777-4888-9999-000000000001.jpg',
        'public-copies/66666666-7777-4888-9999-000000000000/66666666-7777-4888-9999-000000000001.jpg',
        'studio-scene/66666666-7777-4888-9999-000000000000/66666666-7777-4888-9999-000000000001.jpg',
        'listing-menus/11111111-2222-4333-8444-555555555555/66666666-7777-4888-9999-000000000000.pdf',
        'avatars/not-a-key.jpg',
      ];
      for (const refusedKey of refusedKeys) {
        await expect(
          buildService().copyObjectToHomepageLandingScope(refusedKey),
        ).rejects.toThrow(new BadRequestException('Invalid storage key'));
      }
      expect(send).not.toHaveBeenCalled();
    });

    it('copies an owner-free member avatar and a persona-scoped image for a featured member', async () => {
      const ownerFreeSources = [
        'member-avatars/66666666-7777-4888-9999-000000000000/66666666-7777-4888-9999-000000000001.png',
        'persona/66666666-7777-4888-9999-000000000000/66666666-7777-4888-9999-000000000001.webp',
      ];
      for (const sourceKey of ownerFreeSources) {
        send.mockClear();
        const key =
          await buildService().copyObjectToHomepageLandingScope(sourceKey);
        expect(isHomepageLandingScopedKey(key)).toBe(true);
        expect(key.slice(key.lastIndexOf('.'))).toBe(
          sourceKey.slice(sourceKey.lastIndexOf('.')),
        );
        const [command] = send.mock.calls[0] as unknown as [CopyObjectCommand];
        expect(command.input).toEqual({
          Bucket: 'queerpulse-prod',
          CopySource: `queerpulse-prod/${sourceKey}`,
          Key: key,
        });
      }
    });

    it('refuses a session-gated source so its bytes never reach a public prefix', async () => {
      const sessionGatedKeys = [
        'message-images/11111111-2222-4333-8444-555555555555/66666666-7777-4888-9999-000000000000.jpg',
        'gathering-photos/11111111-2222-4333-8444-555555555555/66666666-7777-4888-9999-000000000000.jpg',
      ];
      for (const sessionGatedKey of sessionGatedKeys) {
        await expect(
          buildService().copyObjectToHomepageLandingScope(sessionGatedKey),
        ).rejects.toThrow(new BadRequestException('Invalid storage key'));
      }
      expect(send).not.toHaveBeenCalled();
    });

    it('surfaces a missing source as a missing-object error', async () => {
      send.mockRejectedValue(
        Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' }) as never,
      );
      const error: unknown = await buildService()
        .copyObjectToHomepageLandingScope(STAFF_UPLOAD_KEY)
        .then(
          () => undefined,
          (rejection: unknown) => rejection,
        );
      expect(StorageService.isMissingObjectError(error)).toBe(true);
    });
  });

  // Members-only images: a signed-out surface shows a copy of a members-only
  // image under `public-copies/<uuid>/<uuid><ext>`.
  describe('copyObjectToPublicCopyScope', () => {
    const MEMBER_UPLOAD_KEY =
      'work/11111111-2222-4333-8444-555555555555/66666666-7777-4888-9999-000000000000.jpg';
    const PUBLIC_COPY_KEY =
      'public-copies/66666666-7777-4888-9999-000000000000/66666666-7777-4888-9999-000000000001.jpg';
    let send: jest.SpiedFunction<S3Client['send']>;

    beforeEach(() => {
      send = jest
        .spyOn(S3Client.prototype, 'send')
        .mockResolvedValue({} as never);
    });

    afterEach(() => {
      send.mockRestore();
    });

    it('copies a member upload to public-copies/<uuid>/<uuid><ext> that names nobody', async () => {
      const key =
        await buildService().copyObjectToPublicCopyScope(MEMBER_UPLOAD_KEY);
      expect(isPublicCopyKey(key)).toBe(true);
      expect(key).toMatch(/^public-copies\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.jpg$/);
      expect(key).not.toContain('11111111-2222-4333-8444-555555555555');
      const [command] = send.mock.calls[0] as unknown as [CopyObjectCommand];
      expect(command).toBeInstanceOf(CopyObjectCommand);
      expect(command.input).toEqual({
        Bucket: 'queerpulse-prod',
        CopySource: `queerpulse-prod/${MEMBER_UPLOAD_KEY}`,
        Key: key,
      });
    });

    it.each([
      [
        'an owner-free member avatar',
        'member-avatars/66666666-7777-4888-9999-000000000000/66666666-7777-4888-9999-000000000001.png',
      ],
      [
        'a persona-scoped image',
        'persona/66666666-7777-4888-9999-000000000000/66666666-7777-4888-9999-000000000001.webp',
      ],
      [
        'a community cover',
        'community-covers/11111111-2222-4333-8444-555555555555/66666666-7777-4888-9999-000000000000.jpg',
      ],
      [
        'a scene-scoped cover',
        'studio-scene/66666666-7777-4888-9999-000000000000/66666666-7777-4888-9999-000000000001.jpg',
      ],
    ])('copies %s', async (_label, sourceKey) => {
      const key = await buildService().copyObjectToPublicCopyScope(sourceKey);
      expect(isPublicCopyKey(key)).toBe(true);
      expect(key.slice(key.lastIndexOf('.'))).toBe(
        sourceKey.slice(sourceKey.lastIndexOf('.')),
      );
    });

    it.each([
      [
        'a DM image',
        'message-images/11111111-2222-4333-8444-555555555555/66666666-7777-4888-9999-000000000000.jpg',
      ],
      [
        'an event photo',
        'gathering-photos/11111111-2222-4333-8444-555555555555/66666666-7777-4888-9999-000000000000.jpg',
      ],
      [
        'a VJ thumbnail',
        'vj-thumbnails/11111111-2222-4333-8444-555555555555/66666666-7777-4888-9999-000000000000.webp',
      ],
      ['a public copy', PUBLIC_COPY_KEY],
      [
        'a homepage landing copy',
        'homepage-landing/66666666-7777-4888-9999-000000000000/66666666-7777-4888-9999-000000000001.jpg',
      ],
      [
        'a Studio landing copy',
        'studio-landing/66666666-7777-4888-9999-000000000000/66666666-7777-4888-9999-000000000001.jpg',
      ],
      [
        'a listing menu PDF',
        'listing-menus/11111111-2222-4333-8444-555555555555/66666666-7777-4888-9999-000000000000.pdf',
      ],
      ['a malformed key', 'work/not-a-key.jpg'],
      ['an external URL', 'https://lh3.googleusercontent.com/a/photo.jpg'],
    ])('refuses %s', async (_label, sourceKey) => {
      await expect(
        buildService().copyObjectToPublicCopyScope(sourceKey),
      ).rejects.toThrow(new BadRequestException('Invalid storage key'));
      expect(send).not.toHaveBeenCalled();
    });

    it('refuses to copy a public copy key to an owner or a persona scope', async () => {
      await expect(
        buildService().copyObjectToOwner(
          PUBLIC_COPY_KEY,
          '11111111-2222-4333-8444-555555555555',
        ),
      ).rejects.toThrow(new BadRequestException('Invalid storage key'));
      await expect(
        buildService().copyObjectToPersonaScope(PUBLIC_COPY_KEY),
      ).rejects.toThrow(new BadRequestException('Invalid storage key'));
      await expect(
        buildService().copyObjectToPersonaScope(PUBLIC_COPY_KEY, {
          allowsPersonaScopedSource: true,
        }),
      ).rejects.toThrow(new BadRequestException('Invalid storage key'));
      expect(send).not.toHaveBeenCalled();
    });

    it('surfaces a missing source as a missing-object error', async () => {
      send.mockRejectedValue(
        Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' }) as never,
      );
      const error: unknown = await buildService()
        .copyObjectToPublicCopyScope(MEMBER_UPLOAD_KEY)
        .then(
          () => undefined,
          (rejection: unknown) => rejection,
        );
      expect(StorageService.isMissingObjectError(error)).toBe(true);
    });
  });

  describe('VJ uploads', () => {
    const VJ_CLIP_KEY =
      'vj-clips/11111111-2222-4333-8444-555555555555/66666666-7777-4888-9999-000000000000.mp4';
    const VJ_THUMBNAIL_KEY =
      'vj-thumbnails/11111111-2222-4333-8444-555555555555/66666666-7777-4888-9999-000000000000.webp';

    // The refusal a VJ presign throws, read as status plus body.
    async function vjRefusalOf(
      pending: Promise<unknown>,
    ): Promise<{ status: number; body: Record<string, unknown> }> {
      const error: unknown = await pending.then(
        () => undefined,
        (rejection: unknown) => rejection,
      );
      expect(error).toBeInstanceOf(HttpException);
      const httpError = error as HttpException;
      return {
        status: httpError.getStatus(),
        body: httpError.getResponse() as Record<string, unknown>,
      };
    }

    it('mints VJ keys with two random segments', async () => {
      const service = buildService();
      const createPresignedUpload = jest.spyOn(
        service,
        'createPresignedUpload',
      );
      const firstClip = await service.presignVjUpload({
        kind: 'vj_clip',
        contentType: 'video/webm',
        byteSize: 10,
      });
      const secondClip = await service.presignVjUpload({
        kind: 'vj_clip',
        contentType: 'video/webm',
        byteSize: 10,
      });
      expect(firstClip.key).toMatch(VJ_CLIP_KEY_PATTERN);
      expect(firstClip.key.endsWith('.webm')).toBe(true);
      // The method takes no user id, so the middle segment is minted fresh
      // on every call and names nobody.
      const [, firstMiddleSegment] = firstClip.key.split('/');
      const [, secondMiddleSegment] = secondClip.key.split('/');
      expect(firstMiddleSegment).not.toBe(secondMiddleSegment);
      expect(firstClip.key).not.toContain('user-1');
      expect(createPresignedUpload).toHaveBeenCalledWith(
        firstClip.key,
        'video/webm',
        10,
      );
      expect(
        new URL(firstClip.uploadUrl).searchParams.get('X-Amz-SignedHeaders'),
      ).toContain('content-length');
      expect(firstClip.expiresIn).toBe(300);

      const thumbnail = await service.presignVjUpload({
        kind: 'vj_thumbnail',
        contentType: 'image/webp',
        byteSize: 2048,
      });
      expect(thumbnail.key).toMatch(VJ_THUMBNAIL_KEY_PATTERN);
    });

    it('answers the VJ codes for a wrong type or an oversize file', async () => {
      const service = buildService();
      const pngAsClip = await vjRefusalOf(
        service.presignVjUpload({
          kind: 'vj_clip',
          contentType: 'image/png',
          byteSize: 10,
        }),
      );
      expect(pngAsClip.status).toBe(400);
      expect(pngAsClip.body).toEqual(
        expect.objectContaining({
          code: 'VJ_UPLOAD_TYPE_UNSUPPORTED',
          kind: 'vj_clip',
        }),
      );

      const videoAsThumbnail = await vjRefusalOf(
        service.presignVjUpload({
          kind: 'vj_thumbnail',
          contentType: 'video/mp4',
          byteSize: 10,
        }),
      );
      expect(videoAsThumbnail.status).toBe(400);
      expect(videoAsThumbnail.body).toEqual(
        expect.objectContaining({
          code: 'VJ_UPLOAD_TYPE_UNSUPPORTED',
          kind: 'vj_thumbnail',
        }),
      );

      const oversizeClip = await vjRefusalOf(
        service.presignVjUpload({
          kind: 'vj_clip',
          contentType: 'video/mp4',
          byteSize: 104857601,
        }),
      );
      expect(oversizeClip.status).toBe(413);
      expect(oversizeClip.body).toEqual(
        expect.objectContaining({
          code: 'VJ_UPLOAD_TOO_LARGE',
          kind: 'vj_clip',
          maxBytes: 104857600,
        }),
      );

      const oversizeThumbnail = await vjRefusalOf(
        service.presignVjUpload({
          kind: 'vj_thumbnail',
          contentType: 'image/webp',
          byteSize: 262145,
        }),
      );
      expect(oversizeThumbnail.status).toBe(413);
      expect(oversizeThumbnail.body).toEqual(
        expect.objectContaining({
          code: 'VJ_UPLOAD_TOO_LARGE',
          kind: 'vj_thumbnail',
          maxBytes: 262144,
        }),
      );

      await expect(
        service.presignVjUpload({
          kind: 'vj_clip',
          contentType: 'video/mp4',
          byteSize: 104857600,
        }),
      ).resolves.toEqual(expect.objectContaining({ expiresIn: 300 }));
    });

    it('refuses VJ kinds on the image presign', async () => {
      await expect(
        buildService().presignImageUpload({
          kind: 'vj_clip',
          userId: 'user-1',
          contentType: 'video/mp4',
          byteSize: 1024,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        buildService().presignImageUpload({
          kind: 'vj_thumbnail',
          userId: 'user-1',
          contentType: 'image/webp',
          byteSize: 1024,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('mints preview keys with two random segments', async () => {
      const service = buildService();
      const createPresignedUpload = jest.spyOn(
        service,
        'createPresignedUpload',
      );
      const webmPreview = await service.presignVjUpload({
        kind: 'vj_preview',
        contentType: 'video/webm',
        byteSize: 4096,
      });
      const mp4Preview = await service.presignVjUpload({
        kind: 'vj_preview',
        contentType: 'video/mp4',
        byteSize: 4096,
      });
      expect(webmPreview.key).toMatch(VJ_PREVIEW_KEY_PATTERN);
      expect(webmPreview.key.startsWith('vj-previews/')).toBe(true);
      expect(webmPreview.key.endsWith('.webm')).toBe(true);
      expect(mp4Preview.key).toMatch(VJ_PREVIEW_KEY_PATTERN);
      expect(mp4Preview.key.endsWith('.mp4')).toBe(true);
      // Both segments are minted fresh on every call, so a preview key names
      // nobody.
      const [, webmMiddleSegment, webmLastSegment] = webmPreview.key.split('/');
      const [, mp4MiddleSegment, mp4LastSegment] = mp4Preview.key.split('/');
      expect(webmMiddleSegment).not.toBe(mp4MiddleSegment);
      expect(webmLastSegment).not.toBe(mp4LastSegment);
      expect(createPresignedUpload).toHaveBeenCalledWith(
        webmPreview.key,
        'video/webm',
        4096,
      );
      expect(webmPreview.expiresIn).toBe(300);
    });

    it('answers the VJ codes for a preview of the wrong type or size', async () => {
      const service = buildService();
      const gifPreview = await vjRefusalOf(
        service.presignVjUpload({
          kind: 'vj_preview',
          contentType: 'image/gif',
          byteSize: 10,
        }),
      );
      expect(gifPreview.status).toBe(400);
      expect(gifPreview.body).toEqual(
        expect.objectContaining({
          code: 'VJ_UPLOAD_TYPE_UNSUPPORTED',
          kind: 'vj_preview',
        }),
      );

      const oversizePreview = await vjRefusalOf(
        service.presignVjUpload({
          kind: 'vj_preview',
          contentType: 'video/webm',
          byteSize: 524289,
        }),
      );
      expect(oversizePreview.status).toBe(413);
      expect(oversizePreview.body).toEqual(
        expect.objectContaining({
          code: 'VJ_UPLOAD_TOO_LARGE',
          kind: 'vj_preview',
          maxBytes: 524288,
        }),
      );

      await expect(
        service.presignVjUpload({
          kind: 'vj_preview',
          contentType: 'video/mp4',
          byteSize: 524288,
        }),
      ).resolves.toEqual(expect.objectContaining({ expiresIn: 300 }));
    });

    it('refuses vj_preview on the image presign', async () => {
      await expect(
        buildService().presignImageUpload({
          kind: 'vj_preview',
          userId: 'user-1',
          contentType: 'video/webm',
          byteSize: 1024,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('leaves preview keys out of a user object sweep', async () => {
      const userId = '99999999-8888-4777-8666-555555555555';
      const service = buildService();
      const previewKey = (
        await service.presignVjUpload({
          kind: 'vj_preview',
          contentType: 'video/webm',
          byteSize: 4096,
        })
      ).key;
      const send = jest
        .spyOn(S3Client.prototype, 'send')
        .mockResolvedValue({ Contents: [], IsTruncated: false } as never);
      try {
        await expect(service.deleteUserObjects(userId)).resolves.toBe(0);
        const listedPrefixes = send.mock.calls
          .map(([command]) => command as unknown)
          .filter(
            (command): command is ListObjectsV2Command =>
              command instanceof ListObjectsV2Command,
          )
          .map((command) => command.input.Prefix);
        // The sweep lists the preview prefix under the member's id, and no
        // preview key ever sits there: its middle segment is a fresh uuid.
        expect(listedPrefixes).toContain(`vj-previews/${userId}/`);
        expect(previewKey.startsWith(`vj-previews/${userId}/`)).toBe(false);
        expect(previewKey).not.toContain(userId);
        // Only list calls went out; nothing was deleted.
        expect(
          send.mock.calls.every(
            ([command]) => command instanceof ListObjectsV2Command,
          ),
        ).toBe(true);
      } finally {
        send.mockRestore();
      }
    });

    it('signs a 900 second clip GET with the stored type', async () => {
      const startedAt = Date.now();
      const download = await buildService().createPresignedVjClipDownload(
        VJ_CLIP_KEY,
        'video/mp4',
      );
      const signedUrl = new URL(download.url);
      expect(signedUrl.pathname.endsWith(VJ_CLIP_KEY)).toBe(true);
      expect(signedUrl.searchParams.get('X-Amz-Expires')).toBe('900');
      expect(signedUrl.searchParams.get('response-content-type')).toBe(
        'video/mp4',
      );
      expect(signedUrl.searchParams.get('response-content-disposition')).toBe(
        'inline',
      );
      expect(signedUrl.searchParams.get('response-cache-control')).toBe(
        'private, max-age=900',
      );
      const expiresAtMilliseconds = new Date(download.expiresAt).getTime();
      expect(expiresAtMilliseconds).toBeGreaterThanOrEqual(startedAt + 900_000);
      expect(expiresAtMilliseconds).toBeLessThanOrEqual(Date.now() + 900_000);

      await expect(
        buildService().createPresignedVjClipDownload(
          VJ_THUMBNAIL_KEY,
          'video/mp4',
        ),
      ).rejects.toThrow(new BadRequestException('Invalid storage key'));
    });

    describe('readObjectPrefixBytes', () => {
      let send: jest.SpiedFunction<S3Client['send']>;

      afterEach(() => {
        send.mockRestore();
      });

      it('reads the first sixteen bytes of an object', async () => {
        const prefixBytes = Uint8Array.from([
          0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x71, 0x74, 0x20, 0x20, 0, 0,
          0, 0,
        ]);
        send = jest.spyOn(S3Client.prototype, 'send').mockResolvedValue({
          Body: { transformToByteArray: () => Promise.resolve(prefixBytes) },
        } as never);
        await expect(
          buildService().readObjectPrefixBytes(VJ_CLIP_KEY),
        ).resolves.toEqual(prefixBytes);
        const [command] = send.mock.calls[0] as unknown as [GetObjectCommand];
        expect(command).toBeInstanceOf(GetObjectCommand);
        expect(command.input).toEqual({
          Bucket: 'queerpulse-prod',
          Key: VJ_CLIP_KEY,
          Range: 'bytes=0-15',
        });

        const missingObjectError = Object.assign(new Error('NoSuchKey'), {
          name: 'NoSuchKey',
        });
        send.mockRejectedValueOnce(missingObjectError as never);
        await expect(
          buildService().readObjectPrefixBytes(VJ_CLIP_KEY),
        ).rejects.toBe(missingObjectError);
      });
    });
  });

  describe('studioStreamExpirySeconds', () => {
    it.each([
      [null, 900],
      [Number.NaN, 900],
      [0, 900],
      [120, 900],
      [300, 900],
      [301, 901],
      [3600, 4200],
      [20999, 21599],
      [21000, 21600],
      [86400, 21600],
    ])(
      'gives a %p second track a %i second link',
      (durationSeconds, expected) => {
        expect(studioStreamExpirySeconds(durationSeconds)).toBe(expected);
      },
    );
  });
});
