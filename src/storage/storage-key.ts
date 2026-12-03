import {
  CINEMA_CAPTION_UPLOAD_TYPES,
  DOCUMENT_UPLOAD_TYPES,
  IMAGE_UPLOAD_TYPES,
  STUDIO_AUDIO_UPLOAD_TYPES,
  VJ_CLIP_UPLOAD_TYPES,
  VJ_PREVIEW_UPLOAD_TYPES,
  VJ_THUMBNAIL_UPLOAD_TYPES,
} from './upload-content-types';
import { UPLOAD_KIND_SPECS, UploadKindSpec } from './upload-kinds';
import type { VjClipMimeType } from '../vj/vj.contract';

// The single authority on what a storage key looks like. Both alternations are
// derived from the tables that already own them, so adding an upload kind or an
// image type never needs a second edit here.
//
// This regex is the path-traversal boundary for `GET /files/*`: the segment
// pattern admits only hex and dashes, so `..` can never appear in a key that
// parses. Everything else (unknown prefixes, odd extensions, probe strings)
// is rejected the same way, and the caller turns that into a 404 so the route
// never reveals which keys exist.

// Studio audio keys stay out of this pattern on purpose: `GET /files/*` never
// serves them (a track streams through a presigned GET after the grant
// check), and their middle segment is random, so the ownership check below
// must never read it as a user id. `isStudioAudioKey` is their shape check.
//
// VJ keys (`vj-clips/...`, `vj-thumbnails/...`) are left out for the same
// reason: they carry two random segments, so the owner check must never read
// the middle one.
// VJ v2: preview keys (`vj-previews/...`) carry two random segments too and
// stay out on the same terms.
const UPLOAD_PREFIXES = Object.values(UPLOAD_KIND_SPECS)
  .filter(
    (spec) =>
      spec !== UPLOAD_KIND_SPECS.studio_audio &&
      spec !== UPLOAD_KIND_SPECS.vj_clip &&
      spec !== UPLOAD_KIND_SPECS.vj_thumbnail &&
      spec !== UPLOAD_KIND_SPECS.vj_preview,
  )
  .map((spec) => spec.prefix);

const IMAGE_EXTENSIONS = Object.values(IMAGE_UPLOAD_TYPES).map(
  (spec) => spec.extension,
);

const DOCUMENT_EXTENSIONS = Object.values(DOCUMENT_UPLOAD_TYPES).map(
  (spec) => spec.extension,
);

function escapeForRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export const UUID_SEGMENT =
  '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';

// Extension matching is case-sensitive (only lowercase accepted) while UUID
// hex-digit matching accepts both cases. This asymmetry is safe: the upload
// controller always emits lowercase extensions, so uppercase `.JPG` is correctly
// rejected as a malformed key.
//
// The middle segment (the owner's user id, minted as `user.userId` in
// `uploads.controller.ts`) is captured too: `storageKeyOwnerId` below reuses
// this same pattern, so the ownership check can
// never drift out of sync with what actually parses as a key.
// Cinema v1: `cinema-captions/<userId>/<uuid>.vtt` parses so ownership checks
// reach it. Nothing serves a `.vtt` through `GET /files/*` (no content type is
// mapped for it), and `POST /uploads/confirm` refuses caption keys.
const KNOWN_EXTENSIONS = [
  ...IMAGE_EXTENSIONS,
  ...DOCUMENT_EXTENSIONS,
  ...Object.values(CINEMA_CAPTION_UPLOAD_TYPES).map((spec) => spec.extension),
];

const STORAGE_KEY_PATTERN = new RegExp(
  `^(${UPLOAD_PREFIXES.map(escapeForRegex).join('|')})/(${UUID_SEGMENT})/${UUID_SEGMENT}(${KNOWN_EXTENSIONS.map(escapeForRegex).join('|')})$`,
);

const SPECS_BY_PREFIX = new Map<string, UploadKindSpec>(
  Object.values(UPLOAD_KIND_SPECS).map((spec) => [spec.prefix, spec]),
);

/**
 * The prefix of a PERSONA-SCOPED key: `persona/<uuid>/<uuid><ext>`.
 *
 * Every other key embeds its uploader's user id as the middle segment, and
 * `toImageUrl` publishes the key as `/files/<key>`. On an unlinked
 * (pseudonymous) persona that segment would tie the persona to the person
 * behind it: the same id appears in their own member avatar URL. So an
 * unlinked persona's images live under this prefix, where both segments are
 * random and say nothing about who uploaded the bytes or which persona holds
 * them. The two-segment shape is kept so a persona key parses, routes and
 * splits like every other key.
 *
 * Nothing presigns under this prefix: it is not an `UploadKind`, so the
 * upload routes never mint one. The server writes these keys itself, by
 * copying a member's own upload (`StorageService.copyObjectToPersonaScope`)
 * or by storing server-fetched art (`StorageService.putPersonaServerObject`),
 * and records each one in `persona_storage_keys`, which is what authorizes
 * and serves it.
 */
export const PERSONA_SCOPED_PREFIX = 'persona';

/**
 * The read policy of a persona-scoped key: readable by every signed-in active
 * member, like the three kinds a persona image comes from (`avatar`,
 * `persona-cover`, `work-image`). Members-only on `GET /files/*`: a signed-out
 * visitor to an Open, published persona page sees a `public-copies` copy of
 * each image, whose key names nobody. 10 MB is the largest of those three
 * caps.
 */
export const PERSONA_SCOPED_KIND_SPEC: UploadKindSpec = {
  prefix: PERSONA_SCOPED_PREFIX,
  maxBytes: 10 * 1024 * 1024,
  requiresSession: false,
  signedOutReadable: false,
};

// Images only: a persona holds avatars, covers and item images.
const PERSONA_SCOPED_KEY_PATTERN = new RegExp(
  `^${escapeForRegex(PERSONA_SCOPED_PREFIX)}/${UUID_SEGMENT}/${UUID_SEGMENT}(${IMAGE_EXTENSIONS.map(escapeForRegex).join('|')})$`,
);

/** Whether a value is a persona-scoped key (`persona/<uuid>/<uuid><ext>`). */
export function isPersonaScopedKey(value: string): boolean {
  return typeof value === 'string' && PERSONA_SCOPED_KEY_PATTERN.test(value);
}

/** Whether an image extension (`.jpg`) may end a persona-scoped key. */
export function isPersonaScopedExtension(extension: string): boolean {
  return IMAGE_EXTENSIONS.includes(extension);
}

/**
 * SEC-136: the prefix of an OWNER-FREE member avatar key:
 * `member-avatars/<uuid>/<uuid><ext>`.
 *
 * A legacy avatar key (`avatars/<userId>/<uuid><ext>`) publishes its
 * uploader's user id in every avatar URL, so anyone holding that id from
 * another source (an export, a connection row) could match it to a face.
 * A new member avatar upload is minted under this prefix instead, where both
 * segments are random. The upload kind stays `avatar` on the wire.
 *
 * Ownership lives in `member_storage_keys` (`MemberStorageKeysService`),
 * the same model persona-scoped keys use: `GET /files/*` serves the key only
 * while a row names it, and confirm, crop, erasure, the export and My
 * uploads read the owner from that row. `storageKeyOwnerId` answers null for
 * these keys, so an ownership check must test `isMemberAvatarKey` (or use
 * `isMemberScopedKey`) first. Legacy `avatars/<userId>/...` keys keep
 * parsing and keep their owner segment until the re-key CLI moves them.
 */
export const MEMBER_AVATAR_PREFIX = 'member-avatars';

/**
 * The read policy of an owner-free member avatar key: the same as the legacy
 * `avatar` kind it replaces, with the same byte cap. Members-only on
 * `GET /files/*`: an opt-in public profile shows a `public-copies` copy and a
 * featured homepage slot a `homepage-landing` copy.
 */
export const MEMBER_AVATAR_SCOPED_KIND_SPEC: UploadKindSpec = {
  prefix: MEMBER_AVATAR_PREFIX,
  maxBytes: UPLOAD_KIND_SPECS.avatar.maxBytes,
  requiresSession: false,
  signedOutReadable: false,
};

// Images only: an avatar is always an image.
const MEMBER_AVATAR_KEY_PATTERN = new RegExp(
  `^${escapeForRegex(MEMBER_AVATAR_PREFIX)}/${UUID_SEGMENT}/${UUID_SEGMENT}(${IMAGE_EXTENSIONS.map(escapeForRegex).join('|')})$`,
);

/** Whether a value is an owner-free member avatar key
 *  (`member-avatars/<uuid>/<uuid><ext>`). */
export function isMemberAvatarKey(value: string): boolean {
  return typeof value === 'string' && MEMBER_AVATAR_KEY_PATTERN.test(value);
}

/**
 * Whether a value is a key a single member owns: a legacy key whose middle
 * segment names its uploader (`storageKeyOwnerId` answers), or an owner-free
 * member avatar key whose owner `member_storage_keys` records.
 */
export function isMemberScopedKey(value: string): boolean {
  return storageKeyOwnerId(value) !== null || isMemberAvatarKey(value);
}

/**
 * Studio discovery: the prefix of a SCENE-SCOPED key:
 * `studio-scene/<uuid>/<uuid><ext>`.
 *
 * Staff upload a scene cover as a `work-image`, whose key names the staff
 * member, and every member who opens a scene page sees the cover. So the
 * server copies that upload
 * under this prefix (`StorageService.copyObjectToStudioSceneScope`), where
 * both segments are random, and stores the copy. Nothing presigns under it.
 * `GET /files/*` serves one only while a `studio_scenes` row names it as its
 * cover, and the orphan sweep keeps exactly those, so a copy whose write
 * rolled back is never served and is reclaimed.
 */
export const STUDIO_SCENE_SCOPED_PREFIX = 'studio-scene';

/** The read policy of a scene-scoped key: readable by every signed-in active
 *  member, like the `work-image` it is copied from, with the same 10 MB cap.
 *  Members-only on `GET /files/*`. */
export const STUDIO_SCENE_SCOPED_KIND_SPEC: UploadKindSpec = {
  prefix: STUDIO_SCENE_SCOPED_PREFIX,
  maxBytes: 10 * 1024 * 1024,
  requiresSession: false,
  signedOutReadable: false,
};

const STUDIO_SCENE_SCOPED_KEY_PATTERN = new RegExp(
  `^${escapeForRegex(STUDIO_SCENE_SCOPED_PREFIX)}/${UUID_SEGMENT}/${UUID_SEGMENT}(${IMAGE_EXTENSIONS.map(escapeForRegex).join('|')})$`,
);

/** Whether a value is a scene-scoped key (`studio-scene/<uuid>/<uuid><ext>`). */
export function isStudioSceneScopedKey(value: string): boolean {
  return (
    typeof value === 'string' && STUDIO_SCENE_SCOPED_KEY_PATTERN.test(value)
  );
}

/**
 * Studio landing v2: the prefix of a LANDING-SCOPED key:
 * `studio-landing/<uuid>/<uuid><ext>`.
 *
 * Staff upload a Studio page photo as a `work-image`, whose key names the
 * staff member, and the Studio page is public. So the server copies that
 * upload under this prefix, where both segments are random, and stores the
 * copy. Nothing presigns under it. `GET /files/*` serves one only while a
 * `studio_landing_photos` row stores it, and the orphan sweep keeps exactly
 * those, so a copy whose write rolled back is never served and is reclaimed.
 */
export const STUDIO_LANDING_SCOPED_PREFIX = 'studio-landing';

/** The read policy of a landing-scoped key: signed-out readable, because its
 *  key names nobody and the Studio page that stores it is public. The files
 *  route serves it only while a `studio_landing_photos` row stores it. Same
 *  10 MB cap as the `work-image` it is copied from. */
export const STUDIO_LANDING_SCOPED_KIND_SPEC: UploadKindSpec = {
  prefix: STUDIO_LANDING_SCOPED_PREFIX,
  maxBytes: 10 * 1024 * 1024,
  requiresSession: false,
  signedOutReadable: true,
};

const STUDIO_LANDING_SCOPED_KEY_PATTERN = new RegExp(
  `^${escapeForRegex(STUDIO_LANDING_SCOPED_PREFIX)}/${UUID_SEGMENT}/${UUID_SEGMENT}(${IMAGE_EXTENSIONS.map(escapeForRegex).join('|')})$`,
);

/** Whether a value is a landing-scoped key
 *  (`studio-landing/<uuid>/<uuid><ext>`). */
export function isStudioLandingScopedKey(value: string): boolean {
  return (
    typeof value === 'string' && STUDIO_LANDING_SCOPED_KEY_PATTERN.test(value)
  );
}

/**
 * Homepage landing: the prefix of a HOMEPAGE-LANDING-SCOPED key:
 * `homepage-landing/<uuid>/<uuid><ext>`.
 *
 * The homepage is public, and every image it shows is a copy under this
 * prefix, where both segments are random: a featured member's staff-uploaded
 * photo (a `work-image` whose key names the staff member) or, failing that, a
 * copy of the member's own avatar, plus the featured community, gathering and
 * story images. `LandingService` makes each copy
 * (`StorageService.copyObjectToHomepageLandingScope`) and stores it on the
 * `landing_feature` row. Nothing presigns under it. `GET /files/*` serves one
 * only while a `landing_feature` row stores it and the featured target is
 * still eligible for the homepage (see `FilesController`), and the orphan
 * sweep keeps exactly the keys a slot stores, so a copy whose write rolled
 * back is never served and is reclaimed.
 */
export const HOMEPAGE_LANDING_SCOPED_PREFIX = 'homepage-landing';

/** The read policy of a homepage-landing-scoped key: signed-out readable,
 *  because its key names nobody and the homepage that stores it is public.
 *  10 MB, the largest cap of the kinds it is copied from. */
export const HOMEPAGE_LANDING_SCOPED_KIND_SPEC: UploadKindSpec = {
  prefix: HOMEPAGE_LANDING_SCOPED_PREFIX,
  maxBytes: 10 * 1024 * 1024,
  requiresSession: false,
  signedOutReadable: true,
};

const HOMEPAGE_LANDING_SCOPED_KEY_PATTERN = new RegExp(
  `^${escapeForRegex(HOMEPAGE_LANDING_SCOPED_PREFIX)}/${UUID_SEGMENT}/${UUID_SEGMENT}(${IMAGE_EXTENSIONS.map(escapeForRegex).join('|')})$`,
);

/** Whether a value is a homepage-landing-scoped key
 *  (`homepage-landing/<uuid>/<uuid><ext>`). */
export function isHomepageLandingScopedKey(value: string): boolean {
  return (
    typeof value === 'string' && HOMEPAGE_LANDING_SCOPED_KEY_PATTERN.test(value)
  );
}

/**
 * Members-only images: the prefix of a PUBLIC COPY key:
 * `public-copies/<uuid>/<uuid><ext>`.
 *
 * Every uploaded kind is members-only on `GET /files/*`. A surface that stays
 * reachable signed out (an opt-in public profile, a community teaser, an
 * Open persona page, a council seat, a press contact, an inviter, a quiz
 * host) shows a copy of each image under this prefix, where both segments
 * are random and say nothing about who uploaded the bytes or whose they are.
 * Nothing presigns under it. The server mints each copy itself
 * (`StorageService.copyObjectToPublicCopyScope`) and records it in the
 * `public_copies` registry (`PublicCopiesService`), which names the surface
 * and the live source value. `GET /files/*` serves one only while that row
 * exists and the surface is still public with the same source, and the
 * registry's nightly prune removes copies whose surface closed.
 */
export const PUBLIC_COPY_PREFIX = 'public-copies';

/** The read policy of a public copy key: signed-out readable, because its key
 *  names nobody and the files route serves it only while its surface stays
 *  public. 10 MB, the largest cap of the image kinds it is copied from. */
export const PUBLIC_COPY_SCOPED_KIND_SPEC: UploadKindSpec = {
  prefix: PUBLIC_COPY_PREFIX,
  maxBytes: 10 * 1024 * 1024,
  requiresSession: false,
  signedOutReadable: true,
};

/** `public-copies/<uuid>/<uuid><ext>`, images only. */
export const PUBLIC_COPY_KEY_PATTERN = new RegExp(
  `^${escapeForRegex(PUBLIC_COPY_PREFIX)}/${UUID_SEGMENT}/${UUID_SEGMENT}(${IMAGE_EXTENSIONS.map(escapeForRegex).join('|')})$`,
);

/** Whether a value is a public copy key (`public-copies/<uuid>/<uuid><ext>`). */
export function isPublicCopyKey(key: string): boolean {
  return typeof key === 'string' && PUBLIC_COPY_KEY_PATTERN.test(key);
}

const VJ_CLIP_EXTENSIONS = Object.values(VJ_CLIP_UPLOAD_TYPES).map(
  (spec) => spec.extension,
);

const VJ_THUMBNAIL_EXTENSIONS = Object.values(VJ_THUMBNAIL_UPLOAD_TYPES).map(
  (spec) => spec.extension,
);

const VJ_PREVIEW_EXTENSIONS = Object.values(VJ_PREVIEW_UPLOAD_TYPES).map(
  (spec) => spec.extension,
);

/** `vj-clips/<uuid>/<uuid>.mp4|.webm|.gif`, as `presignVjUpload` mints it. */
export const VJ_CLIP_KEY_PATTERN = new RegExp(
  `^${escapeForRegex(UPLOAD_KIND_SPECS.vj_clip.prefix)}/${UUID_SEGMENT}/${UUID_SEGMENT}(${VJ_CLIP_EXTENSIONS.map(escapeForRegex).join('|')})$`,
);

/** `vj-thumbnails/<uuid>/<uuid>.webp`, as `presignVjUpload` mints it. */
export const VJ_THUMBNAIL_KEY_PATTERN = new RegExp(
  `^${escapeForRegex(UPLOAD_KIND_SPECS.vj_thumbnail.prefix)}/${UUID_SEGMENT}/${UUID_SEGMENT}(${VJ_THUMBNAIL_EXTENSIONS.map(escapeForRegex).join('|')})$`,
);

/** `vj-previews/<uuid>/<uuid>.webm|.mp4`, as `presignVjUpload` mints it. */
export const VJ_PREVIEW_KEY_PATTERN = new RegExp(
  `^${escapeForRegex(UPLOAD_KIND_SPECS.vj_preview.prefix)}/${UUID_SEGMENT}/${UUID_SEGMENT}(${VJ_PREVIEW_EXTENSIONS.map(escapeForRegex).join('|')})$`,
);

/** Whether a value is a VJ clip key. */
export function isVjClipKey(value: string): boolean {
  return typeof value === 'string' && VJ_CLIP_KEY_PATTERN.test(value);
}

/** Whether a value is a VJ thumbnail key. */
export function isVjThumbnailKey(value: string): boolean {
  return typeof value === 'string' && VJ_THUMBNAIL_KEY_PATTERN.test(value);
}

/** Whether a value is a VJ animated preview key. */
export function isVjPreviewKey(value: string): boolean {
  return typeof value === 'string' && VJ_PREVIEW_KEY_PATTERN.test(value);
}

/** Whether a value is a VJ clip, thumbnail or preview key. */
export function isVjKey(value: string): boolean {
  return isVjClipKey(value) || isVjThumbnailKey(value) || isVjPreviewKey(value);
}

/** The content type a VJ clip key's extension stands for, or null. */
export function vjClipContentTypeForKey(value: string): VjClipMimeType | null {
  if (!isVjClipKey(value)) {
    return null;
  }
  const extension = value.slice(value.lastIndexOf('.'));
  const matchingEntry = Object.entries(VJ_CLIP_UPLOAD_TYPES).find(
    ([, spec]) => spec.extension === extension,
  );
  return matchingEntry ? (matchingEntry[0] as VjClipMimeType) : null;
}

/** The content type a VJ preview key's extension stands for, or null. */
export function vjPreviewContentTypeForKey(
  value: string,
): 'video/webm' | 'video/mp4' | null {
  if (!isVjPreviewKey(value)) {
    return null;
  }
  const extension = value.slice(value.lastIndexOf('.'));
  const matchingEntry = Object.entries(VJ_PREVIEW_UPLOAD_TYPES).find(
    ([, spec]) => spec.extension === extension,
  );
  return matchingEntry
    ? (matchingEntry[0] as 'video/webm' | 'video/mp4')
    : null;
}

/**
 * Resolves a storage key to the upload kind that owns it, or `null` when the
 * value is not a well-formed key for a known kind. A persona-scoped key
 * resolves to `PERSONA_SCOPED_KIND_SPEC`, a scene-scoped key to
 * `STUDIO_SCENE_SCOPED_KIND_SPEC`, (SEC-136) an owner-free member avatar
 * key to `MEMBER_AVATAR_SCOPED_KIND_SPEC`, and a public copy key to
 * `PUBLIC_COPY_SCOPED_KIND_SPEC`.
 */
export function parseStorageKey(value: string): UploadKindSpec | null {
  if (typeof value !== 'string') {
    return null;
  }
  if (PERSONA_SCOPED_KEY_PATTERN.test(value)) {
    return PERSONA_SCOPED_KIND_SPEC;
  }
  if (MEMBER_AVATAR_KEY_PATTERN.test(value)) {
    return MEMBER_AVATAR_SCOPED_KIND_SPEC;
  }
  if (STUDIO_SCENE_SCOPED_KEY_PATTERN.test(value)) {
    return STUDIO_SCENE_SCOPED_KIND_SPEC;
  }
  if (STUDIO_LANDING_SCOPED_KEY_PATTERN.test(value)) {
    return STUDIO_LANDING_SCOPED_KIND_SPEC;
  }
  if (HOMEPAGE_LANDING_SCOPED_KEY_PATTERN.test(value)) {
    return HOMEPAGE_LANDING_SCOPED_KIND_SPEC;
  }
  if (PUBLIC_COPY_KEY_PATTERN.test(value)) {
    return PUBLIC_COPY_SCOPED_KIND_SPEC;
  }
  if (VJ_CLIP_KEY_PATTERN.test(value)) {
    return UPLOAD_KIND_SPECS.vj_clip;
  }
  if (VJ_THUMBNAIL_KEY_PATTERN.test(value)) {
    return UPLOAD_KIND_SPECS.vj_thumbnail;
  }
  if (VJ_PREVIEW_KEY_PATTERN.test(value)) {
    return UPLOAD_KIND_SPECS.vj_preview;
  }
  const match = STORAGE_KEY_PATTERN.exec(value);
  if (!match) {
    return null;
  }
  const prefix = match[1];
  if (prefix === undefined) {
    return null;
  }
  return SPECS_BY_PREFIX.get(prefix) ?? null;
}

/** Whether a stored image value is one of our keys rather than an external URL. */
export function isStorageKey(value: string): boolean {
  return parseStorageKey(value) !== null;
}

/**
 * Extracts the owner user id embedded in a storage key
 * (`<prefix>/<ownerUserId>/<uuid><ext>`), or `null` when the value is not a
 * well-formed key. Reuses `STORAGE_KEY_PATTERN`, the sole authority on what a
 * key looks like, so this can never accept something `parseStorageKey` would
 * reject (or vice versa).
 *
 * A persona-scoped key has no owner segment and resolves to `null` here.
 * A caller doing an ownership check must therefore test
 * `isPersonaScopedKey` first: `null` alone reads as "not one of our keys".
 * The same holds for a scene-scoped key (`isStudioSceneScopedKey`), a
 * landing-scoped key (`isStudioLandingScopedKey`), a
 * homepage-landing-scoped key (`isHomepageLandingScopedKey`) and a public
 * copy key (`isPublicCopyKey`): a public copy names nobody, and its surface
 * lives in the `public_copies` registry.
 *
 * SEC-136: an owner-free member avatar key (`member-avatars/<uuid>/<uuid>`)
 * resolves to `null` here as well. Its owner lives in `member_storage_keys`
 * (`MemberStorageKeysService.resolveOwnerId` reads both shapes). A legacy
 * `avatars/<userId>/<uuid><ext>` key still answers its user id.
 */
export function storageKeyOwnerId(value: string): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const match = STORAGE_KEY_PATTERN.exec(value);
  if (!match) {
    return null;
  }
  return match[2] ?? null;
}

const STUDIO_AUDIO_EXTENSIONS = Object.values(STUDIO_AUDIO_UPLOAD_TYPES).map(
  (spec) => spec.extension,
);

/** `studio-audio/<uuid>/<uuid>.mp3|.m4a`, as `presignStudioAudioUpload` mints it. */
export const STUDIO_AUDIO_KEY_PATTERN = new RegExp(
  `^${escapeForRegex(UPLOAD_KIND_SPECS.studio_audio.prefix)}/${UUID_SEGMENT}/${UUID_SEGMENT}(${STUDIO_AUDIO_EXTENSIONS.map(escapeForRegex).join('|')})$`,
);

/** Whether a value is a Studio audio key. */
export function isStudioAudioKey(value: string): boolean {
  return typeof value === 'string' && STUDIO_AUDIO_KEY_PATTERN.test(value);
}

/** The content type a Studio audio key's extension stands for, or null. */
export function studioAudioContentTypeForKey(value: string): string | null {
  if (!isStudioAudioKey(value)) {
    return null;
  }
  const extension = value.slice(value.lastIndexOf('.'));
  const matchingEntry = Object.entries(STUDIO_AUDIO_UPLOAD_TYPES).find(
    ([, spec]) => spec.extension === extension,
  );
  return matchingEntry ? matchingEntry[0] : null;
}

/**
 * Contract 4.7: the prefix of a KEPT audio copy, `studio-kept-audio/<uuid>.mp3|.m4a`.
 * A persona unlink gives its confirmed buyers a private copy of each bought
 * track under a key of its own, so a buyer's download URL never matches the
 * re-keyed track's stream URL. The key has one random segment and no owner.
 * `GET /files/*` never serves it (it is outside `STORAGE_KEY_PATTERN`), and
 * it stays out of `STUDIO_AUDIO_KEY_PATTERN`, which the upload confirm reads.
 */
export const STUDIO_KEPT_AUDIO_PREFIX = 'studio-kept-audio';

export const STUDIO_KEPT_AUDIO_KEY_PATTERN = new RegExp(
  `^${escapeForRegex(STUDIO_KEPT_AUDIO_PREFIX)}/${UUID_SEGMENT}(${STUDIO_AUDIO_EXTENSIONS.map(escapeForRegex).join('|')})$`,
);

/** Whether a value is a kept audio copy key. */
export function isStudioKeptAudioKey(value: string): boolean {
  return typeof value === 'string' && STUDIO_KEPT_AUDIO_KEY_PATTERN.test(value);
}

/** Whether a presigned download may sign the key: Studio audio or a kept copy. */
export function isStudioDownloadableAudioKey(value: string): boolean {
  return isStudioAudioKey(value) || isStudioKeptAudioKey(value);
}
