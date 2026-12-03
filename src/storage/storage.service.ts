import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
  PayloadTooLargeException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  CINEMA_CAPTION_UPLOAD_TYPES,
  CINEMA_POSTER_UPLOAD_TYPES,
  DOCUMENT_UPLOAD_TYPES,
  IMAGE_UPLOAD_TYPES,
  LISTING_MENU_UPLOAD_TYPES,
  STUDIO_AUDIO_UPLOAD_TYPES,
  VJ_CLIP_UPLOAD_TYPES,
  VJ_PREVIEW_UPLOAD_TYPES,
  VJ_THUMBNAIL_UPLOAD_TYPES,
} from './upload-content-types';
import { UPLOAD_KIND_SPECS, UploadKind } from './upload-kinds';
import {
  HOMEPAGE_LANDING_SCOPED_PREFIX,
  MEMBER_AVATAR_PREFIX,
  PERSONA_SCOPED_PREFIX,
  PUBLIC_COPY_PREFIX,
  STUDIO_LANDING_SCOPED_PREFIX,
  STUDIO_SCENE_SCOPED_PREFIX,
  isPersonaScopedExtension,
  isPersonaScopedKey,
  isHomepageLandingScopedKey,
  isMemberAvatarKey,
  isMemberScopedKey,
  isPublicCopyKey,
  isStorageKey,
  STUDIO_KEPT_AUDIO_PREFIX,
  isStudioAudioKey,
  isStudioDownloadableAudioKey,
  isStudioLandingScopedKey,
  isStudioSceneScopedKey,
  isVjClipKey,
  parseStorageKey,
  storageKeyOwnerId,
  studioAudioContentTypeForKey,
} from './storage-key';
import { STUDIO_PURCHASE_LIMITS } from '../studio/studio-purchase-rules';
import { VJ_LIMITS, VjClipMimeType } from '../vj/vj.contract';
import { vjError } from '../vj/vj.constants';
import {
  attachmentContentDisposition,
  sanitizeDownloadFileName,
} from './document-download-headers';
import {
  AUDIO_MAGIC_BYTE_PREFIX_LENGTH,
  JPEG_METADATA_PREFIX_LENGTH,
  MAGIC_BYTE_PREFIX_LENGTH,
  attachmentContentDispositionForStorageKey,
  contentDispositionForStorageKey,
  contentTypeForStorageKey,
  jpegCarriesGpsLocation,
  magicBytesMatchContentType,
} from './served-object';

/**
 * What a read of a stored object's leading bytes found (SEC-43):
 *  - `'valid'`             the signature matches the declared type and a JPEG
 *                          carries no GPS block;
 *  - `'mismatch'`          the signature does not match, or the extension is
 *                          no served type;
 *  - `'location_metadata'` a JPEG whose EXIF still carries a GPS block;
 *  - `'missing'`           nothing is stored under the key;
 *  - `'indeterminate'`     the read failed for another reason (a storage or
 *                          network error), so trying again may succeed.
 */
export type StoredObjectVerdict =
  'valid' | 'mismatch' | 'location_metadata' | 'missing' | 'indeterminate';

/**
 * SEC-128: a verdict together with the identity of the bytes it was reached
 * on, read off the same ranged GET. `lastModified` and `eTag` are `null`
 * when no object answered or the bucket sent no such header.
 */
export interface StoredObjectInspection {
  verdict: StoredObjectVerdict;
  lastModified: Date | null;
  eTag: string | null;
}

/** SEC-128: {@link StorageService.validateImageMagicBytes}'s verdict with
 *  the object metadata of {@link StoredObjectInspection}. */
export interface ImageMagicByteValidation {
  verdict: 'valid' | 'mismatch' | 'indeterminate';
  lastModified: Date | null;
  eTag: string | null;
}

export const PRESIGN_EXPIRY_SECONDS = 300; // 5 minutes

// Studio listening: a track's stream URL lives for the track's length plus
// ten minutes, at least 15 minutes and at most six hours, so a cast device or
// a preloaded player deck can finish a long mix on the link it was handed. A
// URL already handed out keeps working until then even if the listener's
// grant is revoked; every new stream request re-checks the grant.
export const STUDIO_STREAM_MIN_EXPIRY_SECONDS = 900;
export const STUDIO_STREAM_EXPIRY_MARGIN_SECONDS = 600;
export const STUDIO_STREAM_MAX_EXPIRY_SECONDS = 21600;

/** `min(max(900, durationSeconds + 600), 21600)`, and 900 for a track with
 *  no duration (QUEERPULSE-STUDIO-LISTENING-CONTRACT-2026-10-13.md A.2). */
export function studioStreamExpirySeconds(
  durationSeconds: number | null,
): number {
  if (durationSeconds === null || !Number.isFinite(durationSeconds)) {
    return STUDIO_STREAM_MIN_EXPIRY_SECONDS;
  }
  return Math.min(
    Math.max(
      STUDIO_STREAM_MIN_EXPIRY_SECONDS,
      Math.ceil(durationSeconds) + STUDIO_STREAM_EXPIRY_MARGIN_SECONDS,
    ),
    STUDIO_STREAM_MAX_EXPIRY_SECONDS,
  );
}

// Orphan cleanup is UNSOLVED and deliberately out of scope. A presigned upload
// can be abandoned (a user gets the URL and never uploads, or uploads then
// discards the draft), leaving objects no DB row references. Railway Buckets
// have no lifecycle rules, so this cannot be pushed onto the bucket the way an
// S3 deployment would. The cost is storage only, never correctness. The fix,
// when it is worth building, is a scheduled sweep that lists bucket keys and
// deletes those not referenced by any image column.

export interface PresignedUpload {
  /** Short-lived presigned URL to `PUT` the raw bytes to (direct-to-storage). */
  uploadUrl: string;
  /** The storage key the caller persists once the PUT succeeds. */
  key: string;
  /** Seconds until `uploadUrl` expires. */
  expiresIn: number;
}

/** One object as returned by an admin bucket listing (metadata only). */
export interface StoredObject {
  /** Full storage key, e.g. `avatars/<userId>/<uuid>.jpg`. */
  key: string;
  /** Object size in bytes (0 when the listing omits it). */
  size: number;
  /** ISO timestamp of the object's last modification, or null when absent. */
  lastModified: string | null;
}

@Injectable()
export class StorageService {
  private readonly logger = new Logger(StorageService.name);
  private client: S3Client | null = null;
  // Signs browser-facing URLs only; see `presigningClient`.
  private publicPresigningClient: S3Client | null = null;

  constructor(private readonly config: ConfigService) {}

  // Kinds whose bytes are a DOCUMENT rather than an image — currently only
  // `message-document` (PRD-226). Kept as a tiny lookup rather than a naming
  // convention so a future document kind is one line here, not a guess based
  // on its prefix string. Used by `contentTypeTableFor` to route content types.
  private static readonly DOCUMENT_KINDS: ReadonlySet<UploadKind> = new Set([
    'message-document',
  ]);

  // The content types a kind accepts. `listing-menu` is the one kind that
  // mixes both tables; every other kind is images or documents.
  private static contentTypeTableFor(
    kind: UploadKind,
  ): Readonly<Record<string, { extension: string }>> {
    if (kind === 'vj_clip') return VJ_CLIP_UPLOAD_TYPES;
    if (kind === 'vj_thumbnail') return VJ_THUMBNAIL_UPLOAD_TYPES;
    if (kind === 'vj_preview') return VJ_PREVIEW_UPLOAD_TYPES;
    if (kind === 'studio_audio') return STUDIO_AUDIO_UPLOAD_TYPES;
    if (kind === 'listing-menu') return LISTING_MENU_UPLOAD_TYPES;
    if (kind === 'cinema-poster') return CINEMA_POSTER_UPLOAD_TYPES;
    if (kind === 'cinema-captions') return CINEMA_CAPTION_UPLOAD_TYPES;
    return StorageService.DOCUMENT_KINDS.has(kind)
      ? DOCUMENT_UPLOAD_TYPES
      : IMAGE_UPLOAD_TYPES;
  }

  // Upload policy lives here (not in `UploadsController`): resolve the kind's
  // storage-key prefix + byte cap, validate the requested content type against
  // the image OR document whitelist (whichever `kind` calls for — see
  // `DOCUMENT_KINDS`), reject an over-cap declared `byteSize` before any
  // signature is minted, then build a user-scoped unguessable object key and
  // presign the PUT. The controller passes already-authenticated params through
  // (the caller's `userId` + the validated DTO fields) and owns none of this.
  //
  // Named `presignImageUpload` for history — it predates document uploads —
  // and kept unrenamed for the same reason `GifAttachment` on a `Message`
  // stayed named after its history: renaming here would touch every call site
  // and spec file in `src/storage/` for a purely cosmetic diff.
  //
  // `byteSize` is typed optional here defensively — every current caller
  // (avatar, work-image, and the unified `/presign` route) requires it at the
  // DTO layer (`PresignUploadDto`, `PresignRequestDto`) and always passes it,
  // so this early over-cap reject and `createPresignedUpload`'s `ContentLength`
  // pinning both run for every route.
  async presignImageUpload(params: {
    kind: UploadKind;
    userId: string;
    contentType: string;
    byteSize?: number;
  }): Promise<PresignedUpload> {
    const { kind, userId, contentType, byteSize } = params;
    // A track's key carries no user id and needs a persona, so it has its
    // own presign (`presignStudioAudioUpload`, reached through
    // `StudioAudioUploadsService`).
    if (kind === 'studio_audio') {
      throw new BadRequestException('Studio audio is presigned for a persona');
    }
    // SEC-136: a member avatar is minted under an owner-free key and
    // registered to its uploader, so it has its own presign
    // (`presignMemberAvatarUpload`, reached through
    // `MemberStorageKeysService.presignAvatar`). Minting
    // `avatars/<userId>/...` here would publish the uploader's id again.
    if (kind === 'avatar') {
      throw new BadRequestException(
        'Member avatars are presigned by presignMemberAvatarUpload',
      );
    }
    // VJ media is platform artwork under keys that name nobody, so it has its
    // own admin-only presign.
    if (
      kind === 'vj_clip' ||
      kind === 'vj_thumbnail' ||
      kind === 'vj_preview'
    ) {
      throw new BadRequestException(
        'VJ uploads are presigned by presignVjUpload',
      );
    }
    const contentTypeTable = StorageService.contentTypeTableFor(kind);
    const typeSpec = contentTypeTable[contentType];
    if (!typeSpec) {
      throw new BadRequestException(`Unsupported content type: ${contentType}`);
    }
    const kindSpec = UPLOAD_KIND_SPECS[kind];
    if (!kindSpec) {
      throw new BadRequestException(`Unsupported upload kind: ${kind}`);
    }
    if (byteSize !== undefined && byteSize > kindSpec.maxBytes) {
      throw new BadRequestException(
        `File too large for ${kind}: max ${kindSpec.maxBytes} bytes`,
      );
    }
    const key = `${kindSpec.prefix}/${userId}/${randomUUID()}${typeSpec.extension}`;
    // Pass the declared size through so the presigned PUT pins `ContentLength`:
    // storage then enforces the cap itself (the client can't PUT more bytes than
    // it declared), rather than trusting the client-declared `byteSize` alone.
    return this.createPresignedUpload(key, contentType, byteSize);
  }

  // Presigned PUT: the caller `PUT`s the raw bytes straight to `uploadUrl`
  // with no cookies/CSRF — the signature alone authorizes writing this one
  // key, and the pinned `ContentType` means a client can't silently swap it
  // after the signature is minted.
  //
  // A presigned PUT cannot carry a content-length-*range* condition the way a
  // POST policy can, but signing an exact `ContentLength` DOES bind the upload
  // to that byte count: it becomes a signed header, so a client that streams
  // more (or fewer) bytes than declared fails the signature. `UploadsController`
  // still rejects an over-cap `byteSize` up front (a large declared size never
  // gets a signature at all); pinning `ContentLength` here closes the gap where
  // a client declared a small `byteSize` to pass that check, then PUT a much
  // larger body — previously the client-declared size was the *only* limit.
  // `contentLength` is typed optional defensively; every route's DTO requires
  // a `byteSize`, so in practice this is always pinned.
  async createPresignedUpload(
    key: string,
    contentType: string,
    contentLength?: number,
  ): Promise<PresignedUpload> {
    const command = new PutObjectCommand({
      Bucket: this.requireConfig('storage.bucket'),
      Key: key,
      ContentType: contentType,
      ...(contentLength !== undefined ? { ContentLength: contentLength } : {}),
    });
    const uploadUrl = await getSignedUrl(this.presigningClient(), command, {
      expiresIn: PRESIGN_EXPIRY_SECONDS,
    });
    return { uploadUrl, key, expiresIn: PRESIGN_EXPIRY_SECONDS };
  }

  // Presigned GET: Railway Buckets are private with no public URL, so this is
  // the only way to hand bytes to a browser. `FilesController` authorizes the
  // request first, then redirects here — the bytes come straight from the
  // bucket and never pass through this service.
  //
  // `ResponseContentType` / `ResponseContentDisposition` are signed INTO the
  // presigned GET (S3 response-header overrides), so the bucket returns them on
  // the object regardless of what content type was stored at PUT time (security
  // review L12). Forcing the content type to the single image type the key's
  // extension implies neutralises content-type-confusion / sniffing: even if a
  // modified client PUT bytes under a mismatched stored type, the served
  // response is always the correct `image/*` with an `inline` disposition and a
  // server-minted filename. `X-Content-Type-Options: nosniff` cannot be signed
  // into a presigned GET (S3 exposes no such override), so the controller sets
  // it as best-effort on its 302; the authoritative protection is this forced
  // `ResponseContentType` plus the magic-byte check in `validateImageMagicBytes`.
  //
  // PRD-369: `FilesController` streams a `message-document` itself and never
  // redirects here for one, but other callers (the admin media console's
  // `presignedUrl`) still mint a GET for any key. For that kind the signed
  // disposition is `attachment` (see `contentDispositionForStorageKey`), so a
  // document from another member never renders inline in the bucket's origin.
  //
  // `asAttachment` signs an `attachment` disposition instead, for a member
  // explicitly saving an image (`FilesController`'s `?download=1`).
  async createPresignedDownload(
    key: string,
    options: { asAttachment?: boolean } = {},
  ): Promise<string> {
    const contentType = contentTypeForStorageKey(key);
    const command = new GetObjectCommand({
      Bucket: this.requireConfig('storage.bucket'),
      Key: key,
      ...(contentType ? { ResponseContentType: contentType } : {}),
      ResponseContentDisposition: options.asAttachment
        ? attachmentContentDispositionForStorageKey(key)
        : contentDispositionForStorageKey(key),
    });
    return getSignedUrl(this.presigningClient(), command, {
      expiresIn: PRESIGN_EXPIRY_SECONDS,
    });
  }

  /**
   * Cinema v1: a presigned GET for one caption file, valid for
   * `expiresInSeconds` (the caller passes `CINEMA_LIMITS.captionUrlTtlSeconds`,
   * one hour). Mux fetches the file from this URL when a caption track is
   * attached, so the signed `ResponseContentType` is always `text/vtt`
   * whatever content type the PUT stored. Nothing serves a caption through
   * `GET /files/*`.
   */
  async createPresignedCaptionDownload(
    key: string,
    expiresInSeconds: number,
  ): Promise<string> {
    const command = new GetObjectCommand({
      Bucket: this.requireConfig('storage.bucket'),
      Key: key,
      ResponseContentType: 'text/vtt',
      ResponseContentDisposition: 'inline',
    });
    return getSignedUrl(this.presigningClient(), command, {
      expiresIn: expiresInSeconds,
    });
  }

  /**
   * SEC-136: presign a member avatar upload under the owner-free
   * `member-avatars/<uuid>/<uuid><ext>` (see `MEMBER_AVATAR_PREFIX`), both
   * segments random, so the published avatar URL names nobody.
   * `MemberStorageKeysService.presignAvatar` calls this and then records the
   * uploader in `member_storage_keys`. The policy is the `avatar` kind's:
   * image content types only, its byte cap (an over-cap size is the same
   * 400 the legacy avatar presign answered), and the declared size pinned
   * as `ContentLength`.
   */
  async presignMemberAvatarUpload(params: {
    contentType: string;
    byteSize: number;
  }): Promise<PresignedUpload> {
    const typeSpec = IMAGE_UPLOAD_TYPES[params.contentType];
    if (!typeSpec) {
      throw new BadRequestException(
        `Unsupported content type: ${params.contentType}`,
      );
    }
    const kindSpec = UPLOAD_KIND_SPECS.avatar;
    if (params.byteSize > kindSpec.maxBytes) {
      throw new BadRequestException(
        `File too large for avatar: max ${kindSpec.maxBytes} bytes`,
      );
    }
    const key = `${MEMBER_AVATAR_PREFIX}/${randomUUID()}/${randomUUID()}${typeSpec.extension}`;
    return this.createPresignedUpload(key, params.contentType, params.byteSize);
  }

  /**
   * Studio v1: presign a track upload under `studio-audio/<uuid>/<uuid><ext>`,
   * both segments random, so the key names neither the member nor the
   * persona. `StudioAudioUploadsService` authorizes the caller first and
   * records the persona the key belongs to. An over-cap size is a 413, the
   * status the Studio contract names; other kinds keep their 400.
   */
  async presignStudioAudioUpload(params: {
    contentType: string;
    byteSize: number;
    /** Studio artist kinds: the persona kind's cap
     *  (`studioAudioMaxBytesForKind`); the `studio_audio` kind cap when
     *  left out. */
    maxBytes?: number;
  }): Promise<PresignedUpload> {
    const typeSpec = STUDIO_AUDIO_UPLOAD_TYPES[params.contentType];
    if (!typeSpec) {
      throw new BadRequestException(
        `Unsupported content type: ${params.contentType}`,
      );
    }
    const kindSpec = UPLOAD_KIND_SPECS.studio_audio;
    const maxBytes = params.maxBytes ?? kindSpec.maxBytes;
    if (params.byteSize > maxBytes) {
      throw new PayloadTooLargeException(
        `File too large for studio_audio: max ${maxBytes} bytes`,
      );
    }
    const key = `${kindSpec.prefix}/${randomUUID()}/${randomUUID()}${typeSpec.extension}`;
    return this.createPresignedUpload(key, params.contentType, params.byteSize);
  }

  /**
   * Studio: a presigned GET for one track, valid for
   * `studioStreamExpirySeconds(durationSeconds)`; an absent or null duration
   * gives 900 seconds. The stored content type is
   * signed in, so the bucket always answers `audio/mpeg` or `audio/mp4`. The
   * player loads the URL with `crossOrigin="anonymous"` for Web Audio, so the
   * bucket's CORS rule (`scripts/set-bucket-cors.mjs`, a deploy step) allows
   * the app origins and exposes the range headers. `expiresAt` is read before
   * signing, so it never runs past the URL's real expiry, and the cache
   * lifetime matches the link's.
   */
  async createPresignedAudioStream(
    key: string,
    contentType: string,
    durationSeconds?: number | null,
  ): Promise<{ url: string; expiresAt: string }> {
    if (!isStudioAudioKey(key)) {
      throw new BadRequestException('Invalid storage key');
    }
    const expirySeconds = studioStreamExpirySeconds(durationSeconds ?? null);
    const expiresAt = new Date(Date.now() + expirySeconds * 1000).toISOString();
    const command = new GetObjectCommand({
      Bucket: this.requireConfig('storage.bucket'),
      Key: key,
      ResponseContentType: contentType,
      ResponseContentDisposition: 'inline',
      ResponseCacheControl: `private, max-age=${expirySeconds}`,
    });
    const url = await getSignedUrl(this.presigningClient(), command, {
      expiresIn: expirySeconds,
    });
    return { url, expiresAt };
  }

  /**
   * VJ (contract 3.2, v2 4.1): presign a clip, thumbnail or animated preview
   * upload under `<prefix>/<uuid>/<uuid><ext>`, both segments random, so the
   * key names no member and account erasure never reaches the shared
   * library. The caller has already checked VJ access (the Admin role or the
   * `vj_operator` staff grant). A content type
   * outside the kind's table answers `VJ_UPLOAD_TYPE_UNSUPPORTED` and an
   * over-cap size `VJ_UPLOAD_TOO_LARGE`, in that order.
   */
  async presignVjUpload(params: {
    kind: 'vj_clip' | 'vj_thumbnail' | 'vj_preview';
    contentType: string;
    byteSize: number;
  }): Promise<PresignedUpload> {
    const { kind, contentType, byteSize } = params;
    const typeSpec = StorageService.contentTypeTableFor(kind)[contentType];
    if (!typeSpec) {
      throw vjError('VJ_UPLOAD_TYPE_UNSUPPORTED', { kind });
    }
    const kindSpec = UPLOAD_KIND_SPECS[kind];
    if (byteSize > kindSpec.maxBytes) {
      throw vjError('VJ_UPLOAD_TOO_LARGE', {
        kind,
        maxBytes: kindSpec.maxBytes,
      });
    }
    const key = `${kindSpec.prefix}/${randomUUID()}/${randomUUID()}${typeSpec.extension}`;
    return this.createPresignedUpload(key, contentType, byteSize);
  }

  /**
   * VJ (contract 3.5): a presigned GET for one VJ clip, valid
   * `VJ_LIMITS.mediaUrlTtlSeconds`, the projector screen's preload source.
   * The stored type is signed in with an inline disposition. `expiresAt` is
   * read before signing, so it never runs past the URL's real expiry. The
   * screen fetches the URL uncredentialed, which the bucket's wildcard CORS
   * rule allows.
   */
  async createPresignedVjClipDownload(
    key: string,
    mimeType: VjClipMimeType,
  ): Promise<{ url: string; expiresAt: string }> {
    if (!isVjClipKey(key)) {
      throw new BadRequestException('Invalid storage key');
    }
    const expirySeconds = VJ_LIMITS.mediaUrlTtlSeconds;
    const expiresAt = new Date(Date.now() + expirySeconds * 1000).toISOString();
    const command = new GetObjectCommand({
      Bucket: this.requireConfig('storage.bucket'),
      Key: key,
      ResponseContentType: mimeType,
      ResponseContentDisposition: 'inline',
      ResponseCacheControl: `private, max-age=${expirySeconds}`,
    });
    const url = await getSignedUrl(this.presigningClient(), command, {
      expiresIn: expirySeconds,
    });
    return { url, expiresAt };
  }

  /**
   * Studio purchases (contract 3.7): a presigned GET that saves one bought
   * track as a file. `displayName` is "{artist} - {track}"; the signed
   * disposition is an attachment named by `sanitizeDownloadFileName`, which
   * strips slashes, quotes and control characters and appends the key's own
   * `.mp3` or `.m4a`. The link lives
   * `STUDIO_PURCHASE_LIMITS.downloadUrlExpirySeconds` and is never cached.
   * `expiresAt` is read before signing. The URL is the buyer's own download
   * and nothing counts it.
   */
  async createPresignedAudioDownload(
    key: string,
    contentType: string,
    displayName: string,
  ): Promise<{ url: string; expiresAt: string; fileName: string }> {
    if (!isStudioDownloadableAudioKey(key)) {
      throw new BadRequestException('Invalid storage key');
    }
    const fileName = sanitizeDownloadFileName(displayName, key);
    const expirySeconds = STUDIO_PURCHASE_LIMITS.downloadUrlExpirySeconds;
    const expiresAt = new Date(Date.now() + expirySeconds * 1000).toISOString();
    const command = new GetObjectCommand({
      Bucket: this.requireConfig('storage.bucket'),
      Key: key,
      ResponseContentType: contentType,
      ResponseContentDisposition: attachmentContentDisposition(fileName),
      ResponseCacheControl: 'private, no-store',
    });
    const url = await getSignedUrl(this.presigningClient(), command, {
      expiresIn: expirySeconds,
    });
    return { url, expiresAt, fileName };
  }

  /**
   * Studio purchases (contract 4.7 "The copy"): copies one Studio audio object
   * inside the bucket to a fresh KEPT key (`studio-kept-audio/<uuid><ext>`)
   * and returns it. The extension comes from the content type. The kept key
   * is random and shares nothing with the source, so a buyer's download URL
   * never matches the re-keyed track's stream URL. The source object stays in
   * place. Throws when the source object is missing (`NoSuchKey`), which
   * `isMissingObjectError` recognises.
   */
  async copyStudioAudioForKeeping(
    sourceKey: string,
    contentType: string,
  ): Promise<string> {
    const typeSpec = STUDIO_AUDIO_UPLOAD_TYPES[contentType];
    if (!isStudioAudioKey(sourceKey) || !typeSpec) {
      throw new BadRequestException('Invalid storage key');
    }
    const key = `${STUDIO_KEPT_AUDIO_PREFIX}/${randomUUID()}${typeSpec.extension}`;
    const bucket = this.requireConfig('storage.bucket');
    // A Studio audio key holds only lowercase prefixes, hex, dashes and a
    // dot, so `CopySource` needs no URL encoding.
    await this.storageClient().send(
      new CopyObjectCommand({
        Bucket: bucket,
        CopySource: `${bucket}/${sourceKey}`,
        Key: key,
      }),
    );
    return key;
  }

  /**
   * Write bytes the SERVER produced (not a member's presigned PUT) under a
   * fresh key of `kind` owned by `ownerUserId`, and return the key. Persona
   * feed import uses it to keep its own copy of podcast art instead of
   * hotlinking a third-party host.
   *
   * The same policy a presigned upload gets is enforced here, since there is
   * no DTO in front of this: the content type must be one the kind accepts
   * (its extension comes from the same table), the bytes must fit the kind's
   * cap, and an image's magic bytes must match the declared type, so a key's
   * extension can never lie about what `GET /files/*` will serve.
   */
  async putServerObject(
    kind: UploadKind,
    ownerUserId: string,
    bytes: Uint8Array,
    contentType: string,
  ): Promise<string> {
    const typeSpec = StorageService.contentTypeTableFor(kind)[contentType];
    if (!typeSpec) {
      throw new BadRequestException(`Unsupported content type: ${contentType}`);
    }
    const kindSpec = UPLOAD_KIND_SPECS[kind];
    if (!kindSpec) {
      throw new BadRequestException(`Unsupported upload kind: ${kind}`);
    }
    if (bytes.byteLength === 0 || bytes.byteLength > kindSpec.maxBytes) {
      throw new BadRequestException(
        `File too large for ${kind}: max ${kindSpec.maxBytes} bytes`,
      );
    }
    if (
      contentType.startsWith('image/') &&
      !magicBytesMatchContentType(
        bytes.subarray(0, MAGIC_BYTE_PREFIX_LENGTH),
        contentType,
      )
    ) {
      throw new BadRequestException('File content does not match its type');
    }
    const key = `${kindSpec.prefix}/${ownerUserId}/${randomUUID()}${typeSpec.extension}`;
    await this.storageClient().send(
      new PutObjectCommand({
        Bucket: this.requireConfig('storage.bucket'),
        Key: key,
        Body: bytes,
        ContentType: contentType,
        ContentLength: bytes.byteLength,
      }),
    );
    return key;
  }

  /**
   * Final fix F1 (C1): copies one stored object to a fresh key of the same
   * kind and extension owned by `ownerUserId`, inside the bucket, and returns
   * the new key. A member who forwards, as themselves, a photo or document a
   * business sent them gets their own copy, so the forwarded message's key
   * names the forwarder alone. The bytes stay inside the bucket.
   */
  async copyObjectToOwner(
    sourceKey: string,
    ownerUserId: string,
  ): Promise<string> {
    const kindSpec = parseStorageKey(sourceKey);
    // A persona-scoped key names no owner, and minting `persona/<userId>/…`
    // from it would put a member's id under the one prefix that must never
    // carry one.
    // A scene-scoped key names no owner either (Studio discovery), nor does a
    // landing-scoped key (Studio page photos), nor a homepage-landing-scoped
    // key (homepage images), nor a public copy key (members-only images),
    // nor (SEC-136) an owner-free member avatar key, whose copy would land
    // under `member-avatars/<userId>/…`.
    if (
      !kindSpec ||
      isPersonaScopedKey(sourceKey) ||
      isMemberAvatarKey(sourceKey) ||
      isStudioSceneScopedKey(sourceKey) ||
      isStudioLandingScopedKey(sourceKey) ||
      isHomepageLandingScopedKey(sourceKey) ||
      isPublicCopyKey(sourceKey)
    ) {
      throw new BadRequestException('Invalid storage key');
    }
    const extension = sourceKey.slice(sourceKey.lastIndexOf('.'));
    const key = `${kindSpec.prefix}/${ownerUserId}/${randomUUID()}${extension}`;
    const bucket = this.requireConfig('storage.bucket');
    // A parsed key holds only lowercase prefixes, hex, dashes and a dot, so
    // `CopySource` needs no URL encoding.
    await this.storageClient().send(
      new CopyObjectCommand({
        Bucket: bucket,
        CopySource: `${bucket}/${sourceKey}`,
        Key: key,
      }),
    );
    return key;
  }

  /**
   * SEC-160: copies one member image upload to a fresh key of ANOTHER kind,
   * `targetKind`, owned by `ownerUserId`, inside the bucket, and returns the
   * new key. A photo slot (a community post, a listing slot) that is saved
   * with one of the member's own photos of another kind (an avatar or a
   * story cover reused from Your photos) stores this copy, so the raw key
   * route serves it under the slot's own rules (`SlotPhotoKeysService`).
   * The source is left in place: it still belongs to the member's library.
   *
   * The source is a legacy member key (`<prefix>/<userId>/<uuid><ext>`) or
   * an owner-free member avatar key (`member-avatars/<uuid>/<uuid><ext>`).
   * Refused with `Invalid storage key`: any other key (persona, scene,
   * landing, VJ, Studio audio), a session-gated source (a DM image, an event
   * photo), whose bytes must never land under a public prefix, an extension
   * the target kind does not accept, and the targets this copy must never
   * mint (`avatar`, whose new keys are owner-free, and every session-gated
   * kind). The extension is kept, so the copy's served content type is the
   * source's. Throws when the source object is missing (`NoSuchKey`), which
   * `isMissingObjectError` recognises.
   */
  async copyObjectToOwnerAsKind(
    sourceKey: string,
    ownerUserId: string,
    targetKind: UploadKind,
  ): Promise<string> {
    const sourceKindSpec = parseStorageKey(sourceKey);
    const targetKindSpec = UPLOAD_KIND_SPECS[targetKind];
    const extension = sourceKey.slice(sourceKey.lastIndexOf('.'));
    const isAcceptedExtension = Object.values(
      StorageService.contentTypeTableFor(targetKind),
    ).some((typeSpec) => typeSpec.extension === extension);
    if (
      !sourceKindSpec ||
      sourceKindSpec.requiresSession ||
      !isMemberScopedKey(sourceKey) ||
      !isPersonaScopedExtension(extension) ||
      !targetKindSpec ||
      targetKindSpec.requiresSession ||
      targetKind === 'avatar' ||
      !isAcceptedExtension
    ) {
      throw new BadRequestException('Invalid storage key');
    }
    const key = `${targetKindSpec.prefix}/${ownerUserId}/${randomUUID()}${extension}`;
    const bucket = this.requireConfig('storage.bucket');
    // A parsed key holds only lowercase prefixes, hex, dashes and a dot, so
    // `CopySource` needs no URL encoding.
    await this.storageClient().send(
      new CopyObjectCommand({
        Bucket: bucket,
        CopySource: `${bucket}/${sourceKey}`,
        Key: key,
      }),
    );
    return key;
  }

  /**
   * T17: copies a member's own upload to a fresh PERSONA-SCOPED key
   * (`persona/<uuid>/<uuid><ext>`, see `PERSONA_SCOPED_PREFIX`) inside the
   * bucket and returns the new key. An unlinked persona's images live under
   * that prefix so no published URL carries the uploader's user id. The
   * source object is left in place: the caller decides what still points at
   * it. Only an image key may be copied, since a persona holds images only.
   * Throws when the source object is missing (`NoSuchKey`), which
   * `isMissingObjectError` recognises.
   *
   * A persona-scoped SOURCE is accepted only with
   * `allowsPersonaScopedSource`: the unlink gives every image a fresh key,
   * including ones the persona showed while it was linked, and a persona
   * copied from another persona never shares a key with it. Everywhere else
   * a persona-scoped key is already where it belongs. A public copy key is
   * refused: it is a server-made copy for a signed-out surface, owned by the
   * `public_copies` registry, and never a persona's source image.
   */
  async copyObjectToPersonaScope(
    sourceKey: string,
    options: { allowsPersonaScopedSource?: boolean } = {},
  ): Promise<string> {
    const extension = sourceKey.slice(sourceKey.lastIndexOf('.'));
    if (
      !parseStorageKey(sourceKey) ||
      isPublicCopyKey(sourceKey) ||
      (isPersonaScopedKey(sourceKey) && !options.allowsPersonaScopedSource) ||
      !isPersonaScopedExtension(extension)
    ) {
      throw new BadRequestException('Invalid storage key');
    }
    const key = StorageService.mintPersonaScopedKey(extension);
    const bucket = this.requireConfig('storage.bucket');
    // A parsed key holds only lowercase prefixes, hex, dashes and a dot, so
    // `CopySource` needs no URL encoding.
    await this.storageClient().send(
      new CopyObjectCommand({
        Bucket: bucket,
        CopySource: `${bucket}/${sourceKey}`,
        Key: key,
      }),
    );
    return key;
  }

  /**
   * Studio discovery: copies a member-scoped image upload (a staff member's
   * `work-image` scene cover) to a fresh SCENE-SCOPED key
   * (`studio-scene/<uuid>/<uuid><ext>`, see `STUDIO_SCENE_SCOPED_PREFIX`)
   * inside the bucket and returns the new key, so the public scene page
   * never publishes the uploader's user id. The source object is left in
   * place for the orphan sweep. Throws when the source object is missing
   * (`NoSuchKey`), which `isMissingObjectError` recognises. SEC-136: an
   * owner-free member avatar key is a member's upload as well, so it is
   * accepted too (`isMemberScopedKey`).
   */
  async copyObjectToStudioSceneScope(sourceKey: string): Promise<string> {
    const extension = sourceKey.slice(sourceKey.lastIndexOf('.'));
    if (!isMemberScopedKey(sourceKey) || !isPersonaScopedExtension(extension)) {
      throw new BadRequestException('Invalid storage key');
    }
    const key = `${STUDIO_SCENE_SCOPED_PREFIX}/${randomUUID()}/${randomUUID()}${extension}`;
    const bucket = this.requireConfig('storage.bucket');
    // A parsed key holds only lowercase prefixes, hex, dashes and a dot, so
    // `CopySource` needs no URL encoding.
    await this.storageClient().send(
      new CopyObjectCommand({
        Bucket: bucket,
        CopySource: `${bucket}/${sourceKey}`,
        Key: key,
      }),
    );
    return key;
  }

  /**
   * Studio landing: copies a member-scoped image upload (a staff member's
   * `work-image` photo for the Studio page) to a fresh LANDING-SCOPED key
   * (`studio-landing/<uuid>/<uuid><ext>`, see `STUDIO_LANDING_SCOPED_PREFIX`)
   * inside the bucket and returns the new key, so the public Studio page
   * never publishes the uploader's user id. The source object is left in
   * place for the orphan sweep. Throws when the source object is missing
   * (`NoSuchKey`), which `isMissingObjectError` recognises.
   */
  async copyObjectToStudioLandingScope(sourceKey: string): Promise<string> {
    const extension = sourceKey.slice(sourceKey.lastIndexOf('.'));
    if (
      storageKeyOwnerId(sourceKey) === null ||
      !isPersonaScopedExtension(extension)
    ) {
      throw new BadRequestException('Invalid storage key');
    }
    const key = `${STUDIO_LANDING_SCOPED_PREFIX}/${randomUUID()}/${randomUUID()}${extension}`;
    const bucket = this.requireConfig('storage.bucket');
    // A parsed key holds only lowercase prefixes, hex, dashes and a dot, so
    // `CopySource` needs no URL encoding.
    await this.storageClient().send(
      new CopyObjectCommand({
        Bucket: bucket,
        CopySource: `${bucket}/${sourceKey}`,
        Key: key,
      }),
    );
    return key;
  }

  /**
   * Homepage landing: copies an image to a fresh HOMEPAGE-LANDING-SCOPED key
   * (`homepage-landing/<uuid>/<uuid><ext>`, see
   * `HOMEPAGE_LANDING_SCOPED_PREFIX`) inside the bucket and returns the new
   * key, so the public homepage never publishes a members-only key. The
   * source object is left in place: the caller decides what still points at
   * it. Throws when the source object is missing (`NoSuchKey`), which
   * `isMissingObjectError` recognises.
   *
   * Accepted sources, each an image key: a legacy member key that names its
   * uploader (a staff member's `work-image` homepage photo, a community or
   * gathering cover, a story cover), an owner-free member avatar key (a
   * featured member's own avatar) and a persona-scoped key. Refused with
   * `Invalid storage key`: a restricted source (a DM image, an event photo),
   * whose bytes must never land under a signed-out readable prefix, every
   * scoped copy (`homepage-landing`, `studio-landing`, `public-copies`), and
   * any other key (scene, VJ, Studio audio).
   */
  async copyObjectToHomepageLandingScope(sourceKey: string): Promise<string> {
    const extension = sourceKey.slice(sourceKey.lastIndexOf('.'));
    const isAllowedSourceShape =
      storageKeyOwnerId(sourceKey) !== null ||
      isMemberAvatarKey(sourceKey) ||
      isPersonaScopedKey(sourceKey);
    if (
      !isAllowedSourceShape ||
      StorageService.isScopedCopyKey(sourceKey) ||
      parseStorageKey(sourceKey)?.requiresSession !== false ||
      !isPersonaScopedExtension(extension)
    ) {
      throw new BadRequestException('Invalid storage key');
    }
    const key = `${HOMEPAGE_LANDING_SCOPED_PREFIX}/${randomUUID()}/${randomUUID()}${extension}`;
    const bucket = this.requireConfig('storage.bucket');
    // A parsed key holds only lowercase prefixes, hex, dashes and a dot, so
    // `CopySource` needs no URL encoding.
    await this.storageClient().send(
      new CopyObjectCommand({
        Bucket: bucket,
        CopySource: `${bucket}/${sourceKey}`,
        Key: key,
      }),
    );
    return key;
  }

  /**
   * Members-only images: copies an image to a fresh PUBLIC COPY key
   * (`public-copies/<uuid>/<uuid><ext>`, see `PUBLIC_COPY_PREFIX`) inside the
   * bucket and returns the new key. `PublicCopiesService` calls it when a
   * surface that stays reachable signed out (an opt-in public profile, a
   * community teaser, an Open persona page, a council seat) needs one of its
   * members-only images, records the copy in `public_copies`, and the files
   * route serves it only while that surface stays public. The source object
   * is left in place. Throws when the source object is missing (`NoSuchKey`),
   * which `isMissingObjectError` recognises.
   *
   * Accepts an image key of any kind whose reads are open to every signed-in
   * active member. Refused with `Invalid storage key`: a key that does not
   * parse, a restricted source (a DM image, an event photo, VJ and Studio
   * audio), whose bytes must never land under a signed-out readable prefix, a
   * scoped copy (`homepage-landing`, `studio-landing`, `public-copies`), which
   * already names nobody, and a non-image extension (a listing menu PDF).
   */
  async copyObjectToPublicCopyScope(sourceKey: string): Promise<string> {
    const extension = sourceKey.slice(sourceKey.lastIndexOf('.'));
    if (
      parseStorageKey(sourceKey)?.requiresSession !== false ||
      StorageService.isScopedCopyKey(sourceKey) ||
      !isPersonaScopedExtension(extension)
    ) {
      throw new BadRequestException('Invalid storage key');
    }
    const key = `${PUBLIC_COPY_PREFIX}/${randomUUID()}/${randomUUID()}${extension}`;
    const bucket = this.requireConfig('storage.bucket');
    // A parsed key holds only lowercase prefixes, hex, dashes and a dot, so
    // `CopySource` needs no URL encoding.
    await this.storageClient().send(
      new CopyObjectCommand({
        Bucket: bucket,
        CopySource: `${bucket}/${sourceKey}`,
        Key: key,
      }),
    );
    return key;
  }

  /** Whether a key is a server-made copy for a signed-out surface
   *  (`homepage-landing`, `studio-landing`, `public-copies`). A copy names
   *  nobody already, so the copy helpers never take one as a source. */
  private static isScopedCopyKey(key: string): boolean {
    return (
      isHomepageLandingScopedKey(key) ||
      isStudioLandingScopedKey(key) ||
      isPublicCopyKey(key)
    );
  }

  /**
   * SEC-136: copies one LEGACY member avatar (`avatars/<userId>/<uuid><ext>`)
   * to a fresh owner-free key (`member-avatars/<uuid>/<uuid><ext>`, see
   * `MEMBER_AVATAR_PREFIX`) inside the bucket and returns the new key. The
   * re-key CLI calls it, then registers the new key to the member in
   * `member_storage_keys` and swaps the references. The copy keeps the
   * source's stored metadata, Content-Type included (CopyObject's default
   * `COPY` directive). The source is left in place: the CLI deletes it in a
   * later run once nothing references it. Any other key is refused. Throws
   * when the source object is missing (`NoSuchKey`), which
   * `isMissingObjectError` recognises.
   */
  async copyObjectToMemberAvatarScope(sourceKey: string): Promise<string> {
    const extension = sourceKey.slice(sourceKey.lastIndexOf('.'));
    if (
      parseStorageKey(sourceKey) !== UPLOAD_KIND_SPECS.avatar ||
      storageKeyOwnerId(sourceKey) === null ||
      !isPersonaScopedExtension(extension)
    ) {
      throw new BadRequestException('Invalid storage key');
    }
    const key = `${MEMBER_AVATAR_PREFIX}/${randomUUID()}/${randomUUID()}${extension}`;
    const bucket = this.requireConfig('storage.bucket');
    // A parsed key holds only lowercase prefixes, hex, dashes and a dot, so
    // `CopySource` needs no URL encoding.
    await this.storageClient().send(
      new CopyObjectCommand({
        Bucket: bucket,
        CopySource: `${bucket}/${sourceKey}`,
        Key: key,
      }),
    );
    return key;
  }

  /**
   * T17: `putServerObject` for an unlinked persona. The same policy applies
   * (the kind's content types, byte cap and magic bytes), and the bytes land
   * under a fresh persona-scoped key that names nobody. Persona feed import
   * uses it for show and episode art.
   */
  async putPersonaServerObject(
    kind: UploadKind,
    bytes: Uint8Array,
    contentType: string,
  ): Promise<string> {
    const typeSpec = StorageService.contentTypeTableFor(kind)[contentType];
    if (!typeSpec || !isPersonaScopedExtension(typeSpec.extension)) {
      throw new BadRequestException(`Unsupported content type: ${contentType}`);
    }
    const kindSpec = UPLOAD_KIND_SPECS[kind];
    if (!kindSpec) {
      throw new BadRequestException(`Unsupported upload kind: ${kind}`);
    }
    if (bytes.byteLength === 0 || bytes.byteLength > kindSpec.maxBytes) {
      throw new BadRequestException(
        `File too large for ${kind}: max ${kindSpec.maxBytes} bytes`,
      );
    }
    if (
      !magicBytesMatchContentType(
        bytes.subarray(0, MAGIC_BYTE_PREFIX_LENGTH),
        contentType,
      )
    ) {
      throw new BadRequestException('File content does not match its type');
    }
    const key = StorageService.mintPersonaScopedKey(typeSpec.extension);
    await this.storageClient().send(
      new PutObjectCommand({
        Bucket: this.requireConfig('storage.bucket'),
        Key: key,
        Body: bytes,
        ContentType: contentType,
        ContentLength: bytes.byteLength,
      }),
    );
    return key;
  }

  /** Whether a bucket call failed because the object does not exist. */
  static isMissingObjectError(error: unknown): boolean {
    if (typeof error !== 'object' || error === null) {
      return false;
    }
    const candidate = error as {
      name?: unknown;
      Code?: unknown;
      $metadata?: { httpStatusCode?: unknown };
    };
    return (
      candidate.name === 'NoSuchKey' ||
      candidate.name === 'NotFound' ||
      candidate.Code === 'NoSuchKey' ||
      candidate.$metadata?.httpStatusCode === 404
    );
  }

  // Both segments random: the key says nothing about who uploaded the bytes
  // or which persona holds them.
  private static mintPersonaScopedKey(extension: string): string {
    return `${PERSONA_SCOPED_PREFIX}/${randomUUID()}/${randomUUID()}${extension}`;
  }

  /**
   * Open ONE stored object as a readable byte stream.
   *
   * The Art. 20 data export (`AccountController.downloadExport`) puts the
   * member's own uploaded files into the zip under `media/`, and it must do so
   * WITHOUT ever holding the set in memory: `archiver.append` accepts a
   * `Readable`, and piping the archive into the response applies backpressure
   * all the way back to this stream. That is why this returns the S3 body
   * as-is rather than `transformToByteArray()`-ing it the way the small ranged
   * magic-byte read above does.
   *
   * Deliberately NOT `createPresignedDownload`: that mints a URL for a browser
   * to follow, which would mean the server fetching its own presigned URL over
   * HTTP just to get bytes it can already ask the bucket for directly.
   *
   * THROWS on a missing/unreadable object (`NoSuchKey`, credentials, network).
   * The export treats a single failure as skippable — see
   * `AccountController.appendMediaEntries`, which records the skip in
   * `media/manifest.json` instead of destroying the whole download.
   */
  async openObjectStream(key: string): Promise<Readable> {
    const response = await this.storageClient().send(
      new GetObjectCommand({
        Bucket: this.requireConfig('storage.bucket'),
        Key: key,
      }),
    );
    const body = response.Body;
    // The SDK types `Body` as a union covering browser `ReadableStream`/`Blob`
    // too; on Node it is always a `Readable`, and anything else here means we
    // cannot stream it and the caller must treat the object as unreadable.
    if (!(body instanceof Readable)) {
      throw new InternalServerErrorException(
        `Stored object ${key} did not return a readable stream`,
      );
    }
    return body;
  }

  /**
   * Server-side backstop against content-type spoofing (security review M2):
   * reads the object's leading bytes and checks their magic signature against
   * the type the key's extension declares. Because uploads go straight to the
   * bucket via a presigned PUT (the backend never sees the bytes), this is the
   * only place the actual bytes are inspected: a `.png` key whose body is
   * really HTML/JS fails here.
   *
   * SEC-43: a JPEG whose EXIF still carries a GPS block fails here too, since
   * the server cannot strip it (see `jpegCarriesGpsLocation`). It answers
   * `'mismatch'`, so every serve route refuses it with its ordinary 404;
   * {@link inspectStoredObject} keeps the two causes apart for
   * `POST /uploads/confirm`.
   *
   * Returns:
   *  - `'valid'`      the bytes match the declared type (and carry no GPS);
   *  - `'mismatch'`   they do NOT match, carry GPS, or the extension is not a
   *                   known type; the caller must refuse to serve the object;
   *  - `'indeterminate'` the check could not run (object missing, storage/read
   *                   error). The caller decides its own fail-open/closed posture
   *                   for this case; a transient bucket error must not permanently
   *                   blank every image.
   */
  async validateImageMagicBytes(
    key: string,
  ): Promise<'valid' | 'mismatch' | 'indeterminate'> {
    return (await this.validateImageMagicBytesWithMetadata(key)).verdict;
  }

  /**
   * SEC-128: {@link validateImageMagicBytes} plus the `LastModified` and
   * `ETag` of the bytes it judged, from the same ranged GET. A presigned PUT
   * can be replayed on its key until the signature expires, so a caller that
   * memoises a pass needs to know when the judged bytes were written.
   */
  async validateImageMagicBytesWithMetadata(
    key: string,
  ): Promise<ImageMagicByteValidation> {
    const inspection = await this.inspectStoredObjectWithMetadata(key);
    const verdict =
      inspection.verdict === 'location_metadata'
        ? 'mismatch'
        : // Serve routes keep their own posture for an unreadable object,
          // missing or not, so the two read failures stay one answer here.
          inspection.verdict === 'missing'
          ? 'indeterminate'
          : inspection.verdict;
    return {
      verdict,
      lastModified: inspection.lastModified,
      eTag: inspection.eTag,
    };
  }

  /**
   * The detailed verdict behind {@link validateImageMagicBytes}. Ranged so it
   * never pulls a whole multi-MB object: the first
   * {@link MAGIC_BYTE_PREFIX_LENGTH} bytes, for a JPEG the first
   * {@link JPEG_METADATA_PREFIX_LENGTH} bytes, where its EXIF block lives,
   * and for a Studio audio key the first
   * {@link AUDIO_MAGIC_BYTE_PREFIX_LENGTH} bytes, where an MP3's first frame
   * header may sit behind padding. One GET per key.
   */
  async inspectStoredObject(key: string): Promise<StoredObjectVerdict> {
    return (await this.inspectStoredObjectWithMetadata(key)).verdict;
  }

  /**
   * SEC-128: {@link inspectStoredObject} plus the `LastModified` and `ETag`
   * the ranged GET answered with, so a caller can tell which write of the
   * object the verdict belongs to.
   */
  async inspectStoredObjectWithMetadata(
    key: string,
  ): Promise<StoredObjectInspection> {
    const withoutMetadata = (
      verdict: StoredObjectVerdict,
    ): StoredObjectInspection => ({ verdict, lastModified: null, eTag: null });
    // A Studio audio key (`.mp3`, `.m4a`) is outside the served-type table,
    // so its type comes from the Studio audio table, for that key shape only.
    const contentType =
      contentTypeForStorageKey(key) ?? studioAudioContentTypeForKey(key);
    if (!contentType) {
      // A key whose extension names none of the known content types
      // (images, documents, VJ media and Studio audio) can never be a
      // legitimate object, so it is a definite mismatch.
      return withoutMetadata('mismatch');
    }
    const isJpeg = contentType === 'image/jpeg';
    const isStudioAudio = isStudioAudioKey(key);
    const signatureLength = isStudioAudio
      ? AUDIO_MAGIC_BYTE_PREFIX_LENGTH
      : MAGIC_BYTE_PREFIX_LENGTH;
    let prefixBytes: Uint8Array;
    let lastModified: Date | null;
    let eTag: string | null;
    try {
      const response = await this.storageClient().send(
        new GetObjectCommand({
          Bucket: this.requireConfig('storage.bucket'),
          Key: key,
          Range: isJpeg
            ? StorageService.JPEG_METADATA_RANGE
            : isStudioAudio
              ? StorageService.AUDIO_MAGIC_BYTE_RANGE
              : StorageService.MAGIC_BYTE_RANGE,
        }),
      );
      if (!response.Body) {
        return withoutMetadata('indeterminate');
      }
      lastModified =
        response.LastModified instanceof Date &&
        !Number.isNaN(response.LastModified.getTime())
          ? response.LastModified
          : null;
      eTag = typeof response.ETag === 'string' ? response.ETag : null;
      prefixBytes = await response.Body.transformToByteArray();
    } catch (error) {
      if (StorageService.isMissingObjectError(error)) {
        return withoutMetadata('missing');
      }
      this.logger.warn(
        `Magic-byte read failed for ${key}: ${String(error)} (serving decision deferred to caller)`,
      );
      return withoutMetadata('indeterminate');
    }
    if (
      !magicBytesMatchContentType(
        prefixBytes.subarray(0, signatureLength),
        contentType,
      )
    ) {
      return { verdict: 'mismatch', lastModified, eTag };
    }
    return {
      verdict:
        isJpeg && jpegCarriesGpsLocation(prefixBytes)
          ? 'location_metadata'
          : 'valid',
      lastModified,
      eTag,
    };
  }

  // The ranged read both magic-byte checks share: the first
  // MAGIC_BYTE_PREFIX_LENGTH bytes of an object.
  private static readonly MAGIC_BYTE_RANGE = `bytes=0-${MAGIC_BYTE_PREFIX_LENGTH - 1}`;

  // Studio audio: the read an MP3's frame header scan needs.
  private static readonly AUDIO_MAGIC_BYTE_RANGE = `bytes=0-${AUDIO_MAGIC_BYTE_PREFIX_LENGTH - 1}`;

  // SEC-43: a JPEG's read also covers its EXIF segment.
  private static readonly JPEG_METADATA_RANGE = `bytes=0-${JPEG_METADATA_PREFIX_LENGTH - 1}`;

  /**
   * VJ (contract 5.3): the first {@link MAGIC_BYTE_PREFIX_LENGTH} bytes of an
   * object, one ranged GET. The VJ clip create reads the brand itself to name
   * a MOV (`isQuickTimeBrand`), which the verdict of
   * {@link validateImageMagicBytes} cannot tell apart from any other
   * mismatch. An object with no body answers an empty array. A failed read,
   * a missing object included, rethrows the SDK error; callers test it with
   * `StorageService.isMissingObjectError`.
   */
  async readObjectPrefixBytes(key: string): Promise<Uint8Array> {
    const response = await this.storageClient().send(
      new GetObjectCommand({
        Bucket: this.requireConfig('storage.bucket'),
        Key: key,
        Range: StorageService.MAGIC_BYTE_RANGE,
      }),
    );
    if (!response.Body) {
      return new Uint8Array(0);
    }
    return response.Body.transformToByteArray();
  }

  /**
   * Best-effort delete of a SINGLE stored object, addressed by the raw value an
   * image column holds. Used on avatar / listing-photo / community-post media
   * REPLACE or CLEAR so the object the column USED to point at stops orphaning
   * in the bucket the moment that column is overwritten — the per-object twin of
   * {@link deleteUserObjects}, which only ever ran at whole-account erasure.
   *
   * The stored value is one of two things (see `common/image-url.ts`): a storage
   * KEY this service minted, or an external `https://…` URL (a Google OAuth
   * avatar, a seeded Unsplash image). Only a key is ours to delete — anything
   * that is not a well-formed key (external URL, empty, malformed) is ignored
   * and returns `false` WITHOUT touching storage, so a caller can pass the old
   * column value blindly.
   *
   * Callers treat this as non-fatal: it is invoked AFTER the DB mutation that
   * dropped the reference has committed, object deletion is not transactional,
   * and a stale object is a storage-cost issue never a correctness one — so a
   * genuine storage failure DOES throw here and the caller wraps the call in
   * try/catch + log rather than letting it roll back (or fail) the primary
   * write. Returns whether a delete was actually issued.
   */
  async deleteObjectByReference(
    storedValue: string | null | undefined,
  ): Promise<boolean> {
    if (!storedValue || !isStorageKey(storedValue)) {
      return false;
    }
    await this.storageClient().send(
      new DeleteObjectCommand({
        Bucket: this.requireConfig('storage.bucket'),
        Key: storedValue,
      }),
    );
    return true;
  }

  /**
   * Delete a SINGLE object addressed by an already-validated storage key — the
   * admin media console's explicit "delete this file" action (audit tooling).
   *
   * Unlike {@link deleteObjectByReference}, which is given a column's stored
   * value and silently no-ops on anything that isn't a key (external URL,
   * empty), this expects a well-formed key the caller has already asserted
   * (`AdminMediaService.assertKnownKey`) and always issues the delete — an admin
   * pressing "delete" on a listed object should never silently do nothing.
   * Deletes the raw bucket object only; any DB row still referencing the key is
   * the caller's concern (the console deliberately does not clear references).
   */
  async deleteObjectByKey(key: string): Promise<void> {
    await this.storageClient().send(
      new DeleteObjectCommand({
        Bucket: this.requireConfig('storage.bucket'),
        Key: key,
      }),
    );
  }

  // The S3 `DeleteObjects` API deletes at most 1000 keys per request.
  private static readonly DELETE_BATCH_SIZE = 1000;

  /**
   * Erase every stored object a member uploaded — the storage-side half of
   * account erasure (audit §B P1). The DB rows that referenced these objects
   * (avatar, work images, listing/gathering photos, group/story covers) are
   * cascaded away when the `users` row is hard-deleted, but the objects
   * themselves live in the bucket outside Postgres and would otherwise keep
   * serving through `GET /files/*` forever.
   *
   * Enumeration is by key PREFIX, not from the DB: every key this service mints
   * embeds the uploader's user id as its middle segment
   * (`<prefix>/<userId>/<uuid><ext>` — see `presignImageUpload` and
   * `storageKeyOwnerId`), so listing `<prefix>/<userId>/` under each upload kind
   * returns exactly this member's objects — including any abandoned/orphaned
   * uploads that were presigned but never persisted to a DB column, which a
   * DB-column sweep would miss.
   *
   * Returns the number of objects deleted. Per-object delete errors are logged
   * and counted out (the batch call itself does not fail on them), so the caller
   * gets an honest count. The caller runs this AFTER the erasure DB transaction
   * commits and treats a thrown failure as best-effort — object deletion is not
   * transactional, so it must never run before the row removal it mirrors.
   *
   * SEC-136: an owner-free member avatar (`member-avatars/<uuid>/<uuid>`)
   * carries no user id, so no prefix sweep finds it. Erasure reads those
   * keys from `member_storage_keys` (`MemberStorageKeysService.listKeysOf`)
   * and deletes them on its own; this sweep still covers every legacy
   * `avatars/<userId>/...` object.
   */
  async deleteUserObjects(userId: string): Promise<number> {
    const bucket = this.requireConfig('storage.bucket');
    const client = this.storageClient();
    let deletedCount = 0;
    // Distinct prefixes only — every upload kind namespaces under its own.
    const prefixes = new Set(
      Object.values(UPLOAD_KIND_SPECS).map((spec) => spec.prefix),
    );
    for (const prefix of prefixes) {
      const keys = await this.listObjectKeys(
        client,
        bucket,
        `${prefix}/${userId}/`,
      );
      deletedCount += await this.deleteObjectsByKey(client, bucket, keys);
    }
    return deletedCount;
  }

  /**
   * Every stored object owned by one member, across ALL upload kinds, for the
   * admin media console's "filter by uploader" view. Fans out one prefix sweep
   * per kind (`<prefix>/<userId>/`) — the SAME per-kind fan-out `deleteUserObjects`
   * uses, since a member's keys are spread across kind prefixes and S3 prefixes
   * are left-anchored (there is no single prefix that spans kinds). Follows
   * pagination to the end within each kind so a member with more than one page
   * of a given kind is fully enumerated; the total across kinds is bounded (a
   * member has at most a handful of avatars/covers plus their gallery/listing
   * photos), so unlike the paginated `listObjects` this returns them all at once
   * and the console renders a single page with no continuation token.
   *
   * SEC-136: owner-free member avatars are absent from this listing (their
   * keys carry no user id). `MemberStorageKeysService.listObjectsOf` lists
   * them from the registry; callers merge both.
   */
  async listUserObjects(userId: string): Promise<StoredObject[]> {
    const bucket = this.requireConfig('storage.bucket');
    const client = this.storageClient();
    const prefixes = new Set(
      Object.values(UPLOAD_KIND_SPECS).map((spec) => spec.prefix),
    );
    const objects: StoredObject[] = [];
    for (const prefix of prefixes) {
      objects.push(
        ...(await this.listStoredObjects(
          client,
          bucket,
          `${prefix}/${userId}/`,
        )),
      );
    }
    return objects;
  }

  /**
   * ONE page of raw bucket objects for the admin media console (audit tooling).
   * Unlike the private `listObjectKeys` sweep used by account erasure, this does
   * NOT follow pagination internally — it returns a single `ListObjectsV2` page
   * plus the continuation token, so the admin UI can page on demand. `prefix` is
   * validated to a known upload-kind prefix by the caller (`AdminMediaService`);
   * an absent prefix lists the whole user-upload space, which is intended here.
   */
  async listObjects(params: {
    prefix?: string;
    continuationToken?: string;
    maxKeys: number;
  }): Promise<{
    objects: StoredObject[];
    nextContinuationToken: string | null;
  }> {
    const { prefix, continuationToken, maxKeys } = params;
    const response = await this.storageClient().send(
      new ListObjectsV2Command({
        Bucket: this.requireConfig('storage.bucket'),
        Prefix: prefix,
        ContinuationToken: continuationToken,
        MaxKeys: maxKeys,
      }),
    );
    const objects: StoredObject[] = (response.Contents ?? [])
      .filter(
        (object): object is typeof object & { Key: string } =>
          typeof object.Key === 'string',
      )
      .map((object) => ({
        key: object.Key,
        size: object.Size ?? 0,
        lastModified: object.LastModified
          ? object.LastModified.toISOString()
          : null,
      }));
    return {
      objects,
      nextContinuationToken: response.IsTruncated
        ? (response.NextContinuationToken ?? null)
        : null,
    };
  }

  /**
   * T17: size and last-modified of ONE object, in the shape a bucket listing
   * gives (`StoredObject`), or null when the object does not exist. A
   * persona-scoped key cannot be listed by its uploader's prefix, so My
   * uploads, the Art. 20 export and the admin console's uploader view read
   * each registered one this way.
   */
  async describeObject(key: string): Promise<StoredObject | null> {
    try {
      const response = await this.storageClient().send(
        new HeadObjectCommand({
          Bucket: this.requireConfig('storage.bucket'),
          Key: key,
        }),
      );
      return {
        key,
        size: response.ContentLength ?? 0,
        lastModified: response.LastModified
          ? response.LastModified.toISOString()
          : null,
      };
    } catch (error) {
      if (StorageService.isMissingObjectError(error)) {
        return null;
      }
      throw error;
    }
  }

  /**
   * The object's REAL content type + length straight from storage metadata,
   * for the admin console's on-demand content-type-spoofing check (a `.png`
   * key whose stored `Content-Type` is actually `text/html`). One `HeadObject`
   * per click — never run across a whole listing.
   */
  async headObject(
    key: string,
  ): Promise<{ contentType: string | null; contentLength: number | null }> {
    const response = await this.storageClient().send(
      new HeadObjectCommand({
        Bucket: this.requireConfig('storage.bucket'),
        Key: key,
      }),
    );
    return {
      contentType: response.ContentType ?? null,
      contentLength: response.ContentLength ?? null,
    };
  }

  // Every key under a prefix, following `ListObjectsV2` pagination to the end so
  // a member with more than one page of objects is fully enumerated.
  private async listObjectKeys(
    client: S3Client,
    bucket: string,
    prefix: string,
  ): Promise<string[]> {
    const keys: string[] = [];
    let continuationToken: string | undefined;
    do {
      const response = await client.send(
        new ListObjectsV2Command({
          Bucket: bucket,
          Prefix: prefix,
          ContinuationToken: continuationToken,
        }),
      );
      for (const object of response.Contents ?? []) {
        if (object.Key) {
          keys.push(object.Key);
        }
      }
      continuationToken = response.IsTruncated
        ? response.NextContinuationToken
        : undefined;
    } while (continuationToken);
    return keys;
  }

  // Every object under a prefix (key + size + lastModified), following
  // `ListObjectsV2` pagination to the end — the metadata-carrying sibling of
  // `listObjectKeys` (which returns keys only for the delete sweep). Used by
  // `listUserObjects` so the admin console gets the same size/date columns it
  // shows for the paginated `listObjects` path.
  private async listStoredObjects(
    client: S3Client,
    bucket: string,
    prefix: string,
  ): Promise<StoredObject[]> {
    const objects: StoredObject[] = [];
    let continuationToken: string | undefined;
    do {
      const response = await client.send(
        new ListObjectsV2Command({
          Bucket: bucket,
          Prefix: prefix,
          ContinuationToken: continuationToken,
        }),
      );
      for (const object of response.Contents ?? []) {
        if (object.Key) {
          objects.push({
            key: object.Key,
            size: object.Size ?? 0,
            lastModified: object.LastModified
              ? object.LastModified.toISOString()
              : null,
          });
        }
      }
      continuationToken = response.IsTruncated
        ? response.NextContinuationToken
        : undefined;
    } while (continuationToken);
    return objects;
  }

  // Deletes keys in `DeleteObjects`-sized batches, returning how many actually
  // went. `DeleteObjects` reports per-object failures in `Errors` WITHOUT failing
  // the request, so each is logged and subtracted from the deleted count.
  private async deleteObjectsByKey(
    client: S3Client,
    bucket: string,
    keys: string[],
  ): Promise<number> {
    let deletedCount = 0;
    for (
      let start = 0;
      start < keys.length;
      start += StorageService.DELETE_BATCH_SIZE
    ) {
      const batch = keys.slice(start, start + StorageService.DELETE_BATCH_SIZE);
      const response = await client.send(
        new DeleteObjectsCommand({
          Bucket: bucket,
          Delete: {
            Objects: batch.map((key) => ({ Key: key })),
            Quiet: true,
          },
        }),
      );
      for (const error of response.Errors ?? []) {
        this.logger.error(
          `Failed to delete object ${error.Key}: ${error.Code ?? ''} ${error.Message ?? ''}`.trim(),
        );
      }
      deletedCount += batch.length - (response.Errors?.length ?? 0);
    }
    return deletedCount;
  }

  private storageClient(): S3Client {
    if (!this.client) {
      this.client = this.buildS3Client(this.requireConfig('storage.endpoint'));
    }
    return this.client;
  }

  /**
   * The client that signs every URL handed to a BROWSER: the presigned PUT,
   * the presigned GET `FilesController` redirects to, and the Studio audio
   * stream. Server-side calls never use it; they go through `storageClient`.
   *
   * Local development only: in the `api` container the server reaches MinIO
   * at `http://minio:9000`, which a browser cannot resolve, so
   * AWS_PUBLIC_ENDPOINT_URL (`http://localhost:9000`) names the endpoint the
   * browser uses and the URL is signed for that host. Presigning is offline
   * signing, so this client never opens a connection. Unset, it is the same
   * client as `storageClient`, which is how production runs (env validation
   * refuses the variable when NODE_ENV=production).
   */
  private presigningClient(): S3Client {
    const publicEndpoint = this.config.get<string>('storage.publicEndpoint');
    if (!publicEndpoint) {
      return this.storageClient();
    }
    if (!this.publicPresigningClient) {
      this.publicPresigningClient = this.buildS3Client(publicEndpoint);
    }
    return this.publicPresigningClient;
  }

  private buildS3Client(endpoint: string): S3Client {
    return new S3Client({
      endpoint,
      region: this.requireConfig('storage.region'),
      // Railway Buckets use virtual-hosted-style URLs (bucket as subdomain)
      // and reject path-style requests, so this stays false there. The local
      // MinIO bucket sets AWS_S3_FORCE_PATH_STYLE=true, which env validation
      // refuses when NODE_ENV=production.
      forcePathStyle:
        this.config.get<boolean>('storage.isForcePathStyle') === true,
      credentials: {
        accessKeyId: this.requireConfig('storage.accessKey'),
        secretAccessKey: this.requireConfig('storage.secretKey'),
      },
    });
  }

  private requireConfig(key: string): string {
    const value = this.config.get<string>(key);
    if (!value) {
      // Log the exact missing key for operators; never leak internal config
      // key names to API clients.
      this.logger.error(`Object storage is not configured (missing ${key})`);
      throw new InternalServerErrorException(
        'Object storage is not configured',
      );
    }
    return value;
  }
}
