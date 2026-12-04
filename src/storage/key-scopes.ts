import { randomUUID } from 'node:crypto';
import { UUID_SEGMENT, escapeForRegex } from './storage-key-segments';
import {
  IMAGE_UPLOAD_TYPES,
  VJ_CLIP_UPLOAD_TYPES,
  VJ_PREVIEW_UPLOAD_TYPES,
  VJ_THUMBNAIL_UPLOAD_TYPES,
} from './upload-content-types';
import { UPLOAD_KIND_SPECS, UploadKindSpec } from './upload-kinds';

// The one table of KEY SCOPES: the storage key shapes whose two segments are
// both random, so the key names nobody (`<prefix>/<uuid>/<uuid><ext>`). Every
// rule that differs by scope lives on its row: the key pattern, the read
// policy, which request bodies may carry one, how a service checks one, which
// sources may be copied into it, and how the orphan sweep keeps it.
//
// `storage-key.ts` derives its scope exports from this table. This module must
// never import `storage-key.ts`: that module loads this one, and a circular
// load would leave the pattern inputs undefined here.

export type KeyScope =
  | 'persona'
  | 'member-avatars'
  | 'studio-scene'
  | 'studio-landing'
  | 'homepage-landing'
  | 'public-copies'
  | 'vj-clips'
  | 'vj-thumbnails'
  | 'vj-previews';

/** What a handler may declare with `@AcceptsStorageKeys`. */
export type KeyGrant =
  | 'shared-upload'
  | 'persona'
  | 'studio-scene'
  | 'studio-landing'
  | 'vj'
  | 'listing-framing-reference-urls';

/**
 * How `StorageKeyOwnershipInterceptor` treats a key of the scope in a request
 * body:
 * - `granted-handlers`: passes only on a handler declaring `grant`, for a
 *   signed-in requester; refused everywhere else.
 * - `refused-everywhere`: a server-made copy no body may carry.
 * - `registry-owner`: passes when `member_storage_keys` names the requester.
 *
 * The grants that are no scope's body grant (`shared-upload`,
 * `listing-framing-reference-urls`) are read by the interceptor directly.
 */
export type KeyScopeBodyRule =
  | { kind: 'granted-handlers'; grant: KeyGrant }
  | { kind: 'refused-everywhere' }
  | { kind: 'registry-owner' };

/**
 * How `assertNoForeignUploadIntroduced` treats a key of the scope:
 * - `already-stored`: passes only when the entity already stores it.
 * - `already-stored-or-registry-owner`: passes when stored, or when the
 *   registry names the requester as its owner.
 * - `unchecked`: passes (the scope names no owner and has no registry).
 */
export type KeyScopeServiceRule =
  'already-stored' | 'already-stored-or-registry-owner' | 'unchecked';

/** Facts about a copy source, computed by the caller from storage-key.ts. */
export interface CopySourceFacts {
  /** `keyScopeOf(source)`. */
  sourceScope: KeyScope | null;
  /** `parseStorageKey(source)`. */
  parsedKindSpec: UploadKindSpec | null;
  /** `storageKeyOwnerId(source)`: the uploader a legacy key names. */
  legacyOwnerUserId: string | null;
  /** Whether the source ends in an image extension (`isPersonaScopedExtension`). */
  isImageExtension: boolean;
}

export interface ScopeCopyOptions {
  /** Whether a source of the target scope itself is accepted (a persona
   *  unlink, a persona copied from another persona). */
  allowsSameScopeSource?: boolean;
}

/** One orphan sweep query: `sql` takes `$1`, the scope's keys, and each row
 *  carries the referenced key in the field `column`. */
export interface KeyScopeReferenceQuery {
  sql: string;
  column: string;
}

export interface KeyScopeSpec {
  prefix: string;
  /** The read policy `parseStorageKey` answers for a key of the scope. */
  kindSpec: UploadKindSpec;
  /** `^prefix/<uuid>/<uuid>(extensions)$`. */
  pattern: RegExp;
  bodyRule: KeyScopeBodyRule;
  serviceRule: KeyScopeServiceRule;
  /** Whether the service refusal carries the `UPLOAD_NOT_YOURS` code. The
   *  other scopes refuse with the plain sentence. */
  isServiceRefusalCoded: boolean;
  /** A copy the server makes for a signed-out surface; never a copy source. */
  isServerMadeCopy: boolean;
  /** Whether `StorageService.copyObjectToOwner` refuses a source of the scope. */
  isRefusedAsOwnerCopySource: boolean;
  /** The sources `StorageService.copyObjectTo*Scope` accepts, or null when
   *  nothing is copied into the scope. */
  copyTarget: {
    isAcceptedSource(
      source: CopySourceFacts,
      options: ScopeCopyOptions,
    ): boolean;
  } | null;
  sweep: {
    /** The tables that keep a key of the scope alive beyond the media
     *  reference resolver. */
    referenceSql: readonly KeyScopeReferenceQuery[];
    /** Whether a deleted key's registry row is forgotten with it. */
    isRegistryForgottenOnDelete: boolean;
  };
}

const MEGABYTE = 1024 * 1024;

const IMAGE_EXTENSIONS = Object.values(IMAGE_UPLOAD_TYPES).map(
  (spec) => spec.extension,
);

const VJ_CLIP_EXTENSIONS = Object.values(VJ_CLIP_UPLOAD_TYPES).map(
  (spec) => spec.extension,
);

const VJ_THUMBNAIL_EXTENSIONS = Object.values(VJ_THUMBNAIL_UPLOAD_TYPES).map(
  (spec) => spec.extension,
);

const VJ_PREVIEW_EXTENSIONS = Object.values(VJ_PREVIEW_UPLOAD_TYPES).map(
  (spec) => spec.extension,
);

function scopedKeyPattern(
  prefix: string,
  extensions: readonly string[],
): RegExp {
  return new RegExp(
    `^${escapeForRegex(prefix)}/${UUID_SEGMENT}/${UUID_SEGMENT}(${extensions.map(escapeForRegex).join('|')})$`,
  );
}

const NO_REFERENCE_QUERIES: readonly KeyScopeReferenceQuery[] = [];

// Persona: images only, since a persona holds avatars, covers and item
// images. Readable by every signed-in active member, like the three kinds a
// persona image comes from; 10 MB is the largest of their caps.
const PERSONA_PREFIX = 'persona' as const;
const PERSONA_KIND_SPEC: UploadKindSpec = {
  prefix: PERSONA_PREFIX,
  maxBytes: 10 * MEGABYTE,
  requiresSession: false,
  signedOutReadable: false,
};

// SEC-136 member avatars: images only. The same read policy and byte cap as
// the legacy `avatar` kind they replace.
const MEMBER_AVATARS_PREFIX = 'member-avatars' as const;
const MEMBER_AVATARS_KIND_SPEC: UploadKindSpec = {
  prefix: MEMBER_AVATARS_PREFIX,
  maxBytes: UPLOAD_KIND_SPECS.avatar.maxBytes,
  requiresSession: false,
  signedOutReadable: false,
};

// Studio discovery scene covers: members-only, like the `work-image` each one
// is copied from, with the same 10 MB cap.
const STUDIO_SCENE_PREFIX = 'studio-scene' as const;
const STUDIO_SCENE_KIND_SPEC: UploadKindSpec = {
  prefix: STUDIO_SCENE_PREFIX,
  maxBytes: 10 * MEGABYTE,
  requiresSession: false,
  signedOutReadable: false,
};

// Studio page photos: signed-out readable, because the key names nobody and
// the Studio page that stores it is public.
const STUDIO_LANDING_PREFIX = 'studio-landing' as const;
const STUDIO_LANDING_KIND_SPEC: UploadKindSpec = {
  prefix: STUDIO_LANDING_PREFIX,
  maxBytes: 10 * MEGABYTE,
  requiresSession: false,
  signedOutReadable: true,
};

// Homepage images: signed-out readable, because the key names nobody and the
// homepage that stores it is public.
const HOMEPAGE_LANDING_PREFIX = 'homepage-landing' as const;
const HOMEPAGE_LANDING_KIND_SPEC: UploadKindSpec = {
  prefix: HOMEPAGE_LANDING_PREFIX,
  maxBytes: 10 * MEGABYTE,
  requiresSession: false,
  signedOutReadable: true,
};

// Public copies of members-only images: signed-out readable, served only
// while the surface that holds the copy stays public.
const PUBLIC_COPIES_PREFIX = 'public-copies' as const;
const PUBLIC_COPIES_KIND_SPEC: UploadKindSpec = {
  prefix: PUBLIC_COPIES_PREFIX,
  maxBytes: 10 * MEGABYTE,
  requiresSession: false,
  signedOutReadable: true,
};

/** Whether a source's scope is a server-made copy for a signed-out surface
 *  (`homepage-landing`, `studio-landing`, `public-copies`). */
function isServerMadeCopyScope(scope: KeyScope | null): boolean {
  return scope !== null && KEY_SCOPES[scope].isServerMadeCopy;
}

/** The VJ library scopes: admin platform artwork, never copied into a
 *  member facing scope. */
const VJ_KEY_SCOPES: ReadonlySet<KeyScope> = new Set<KeyScope>([
  'vj-clips',
  'vj-thumbnails',
  'vj-previews',
]);

function isVjScope(scope: KeyScope | null): boolean {
  return scope !== null && VJ_KEY_SCOPES.has(scope);
}

/** Whether every signed-in active member may read the source's kind. A
 *  session-gated kind (a DM image, an event photo, a VJ upload) holds bytes
 *  a scope read by a wider audience must never receive (`requiresSession`
 *  in `upload-kinds.ts`). */
function isMemberReadableSource(source: CopySourceFacts): boolean {
  return source.parsedKindSpec?.requiresSession === false;
}

// `copyObjectToPersonaScope`: any parsed image key every signed-in active
// member may read, except a public copy, a VJ key and, unless the caller
// allows it, another persona-scoped key.
function isAcceptedPersonaSource(
  source: CopySourceFacts,
  options: ScopeCopyOptions,
): boolean {
  return (
    source.parsedKindSpec !== null &&
    isMemberReadableSource(source) &&
    !isVjScope(source.sourceScope) &&
    source.sourceScope !== 'public-copies' &&
    (source.sourceScope !== 'persona' ||
      options.allowsSameScopeSource === true) &&
    source.isImageExtension
  );
}

// `copyObjectToMemberAvatarScope`: a legacy `avatars/<userId>/...` image key.
function isAcceptedMemberAvatarSource(source: CopySourceFacts): boolean {
  return (
    source.parsedKindSpec === UPLOAD_KIND_SPECS.avatar &&
    source.legacyOwnerUserId !== null &&
    source.isImageExtension
  );
}

// `copyObjectToStudioSceneScope`: a member-scoped image key (a legacy key
// naming its uploader, or an owner-free member avatar) of a kind every
// signed-in active member may read.
function isAcceptedStudioSceneSource(source: CopySourceFacts): boolean {
  return (
    (source.legacyOwnerUserId !== null ||
      source.sourceScope === 'member-avatars') &&
    isMemberReadableSource(source) &&
    source.isImageExtension
  );
}

// `copyObjectToStudioLandingScope`: a legacy image key naming its uploader,
// of a kind every signed-in active member may read.
function isAcceptedStudioLandingSource(source: CopySourceFacts): boolean {
  return (
    source.legacyOwnerUserId !== null &&
    isMemberReadableSource(source) &&
    source.isImageExtension
  );
}

// `copyObjectToHomepageLandingScope`: a legacy key, an owner-free member
// avatar or a persona-scoped key, never a server-made copy, and only from a
// kind every signed-in active member may read.
function isAcceptedHomepageLandingSource(source: CopySourceFacts): boolean {
  return (
    (source.legacyOwnerUserId !== null ||
      source.sourceScope === 'member-avatars' ||
      source.sourceScope === 'persona') &&
    !isServerMadeCopyScope(source.sourceScope) &&
    source.parsedKindSpec?.requiresSession === false &&
    source.isImageExtension
  );
}

// `copyObjectToPublicCopyScope`: any image key every signed-in active member
// may read, never a server-made copy.
function isAcceptedPublicCopySource(source: CopySourceFacts): boolean {
  return (
    source.parsedKindSpec?.requiresSession === false &&
    !isServerMadeCopyScope(source.sourceScope) &&
    source.isImageExtension
  );
}

export const KEY_SCOPES = {
  // T17: an unlinked persona's images. The server writes these keys itself
  // and records each one in `persona_storage_keys`.
  persona: {
    prefix: PERSONA_PREFIX,
    kindSpec: PERSONA_KIND_SPEC,
    pattern: scopedKeyPattern(PERSONA_PREFIX, IMAGE_EXTENSIONS),
    bodyRule: { kind: 'granted-handlers', grant: 'persona' },
    serviceRule: 'already-stored',
    isServiceRefusalCoded: false,
    isServerMadeCopy: false,
    isRefusedAsOwnerCopySource: true,
    copyTarget: { isAcceptedSource: isAcceptedPersonaSource },
    sweep: {
      referenceSql: NO_REFERENCE_QUERIES,
      isRegistryForgottenOnDelete: false,
    },
  },
  // SEC-136: owner-free member avatars, owned through `member_storage_keys`.
  'member-avatars': {
    prefix: MEMBER_AVATARS_PREFIX,
    kindSpec: MEMBER_AVATARS_KIND_SPEC,
    pattern: scopedKeyPattern(MEMBER_AVATARS_PREFIX, IMAGE_EXTENSIONS),
    bodyRule: { kind: 'registry-owner' },
    serviceRule: 'already-stored-or-registry-owner',
    isServiceRefusalCoded: true,
    isServerMadeCopy: false,
    isRefusedAsOwnerCopySource: true,
    copyTarget: { isAcceptedSource: isAcceptedMemberAvatarSource },
    sweep: {
      referenceSql: NO_REFERENCE_QUERIES,
      isRegistryForgottenOnDelete: true,
    },
  },
  // Studio discovery: a scene cover, kept while a `studio_scenes` row names it.
  'studio-scene': {
    prefix: STUDIO_SCENE_PREFIX,
    kindSpec: STUDIO_SCENE_KIND_SPEC,
    pattern: scopedKeyPattern(STUDIO_SCENE_PREFIX, IMAGE_EXTENSIONS),
    bodyRule: { kind: 'granted-handlers', grant: 'studio-scene' },
    serviceRule: 'already-stored',
    isServiceRefusalCoded: false,
    isServerMadeCopy: false,
    isRefusedAsOwnerCopySource: true,
    copyTarget: { isAcceptedSource: isAcceptedStudioSceneSource },
    sweep: {
      referenceSql: [
        {
          sql: `SELECT "cover_key" FROM "studio_scenes" WHERE "cover_key" = ANY($1)`,
          column: 'cover_key',
        },
      ],
      isRegistryForgottenOnDelete: false,
    },
  },
  // Studio landing v2: a Studio page photo, kept while a
  // `studio_landing_photos` row stores it.
  'studio-landing': {
    prefix: STUDIO_LANDING_PREFIX,
    kindSpec: STUDIO_LANDING_KIND_SPEC,
    pattern: scopedKeyPattern(STUDIO_LANDING_PREFIX, IMAGE_EXTENSIONS),
    bodyRule: { kind: 'granted-handlers', grant: 'studio-landing' },
    serviceRule: 'already-stored',
    isServiceRefusalCoded: false,
    isServerMadeCopy: true,
    isRefusedAsOwnerCopySource: true,
    copyTarget: { isAcceptedSource: isAcceptedStudioLandingSource },
    sweep: {
      referenceSql: [
        {
          sql: `SELECT "image_key" FROM "studio_landing_photos" WHERE "image_key" = ANY($1)`,
          column: 'image_key',
        },
      ],
      isRegistryForgottenOnDelete: false,
    },
  },
  // Homepage landing: a homepage image, kept while a `landing_feature` slot
  // stores it (a member slot only while the member's profile exists).
  'homepage-landing': {
    prefix: HOMEPAGE_LANDING_PREFIX,
    kindSpec: HOMEPAGE_LANDING_KIND_SPEC,
    pattern: scopedKeyPattern(HOMEPAGE_LANDING_PREFIX, IMAGE_EXTENSIONS),
    bodyRule: { kind: 'refused-everywhere' },
    serviceRule: 'already-stored',
    isServiceRefusalCoded: false,
    isServerMadeCopy: true,
    isRefusedAsOwnerCopySource: true,
    copyTarget: { isAcceptedSource: isAcceptedHomepageLandingSource },
    sweep: {
      referenceSql: [
        {
          sql: `SELECT lf."copy"->>'photoKey' AS "photo_key" FROM "landing_feature" lf JOIN "profiles" p ON p."user_id" = lf."target_id" WHERE lf."section" = 'member' AND lf."copy"->>'photoKey' = ANY($1)`,
          column: 'photo_key',
        },
        {
          sql: `SELECT lf."copy"->>'imageKey' AS "image_key" FROM "landing_feature" lf WHERE lf."copy"->>'imageKey' = ANY($1)`,
          column: 'image_key',
        },
      ],
      isRegistryForgottenOnDelete: false,
    },
  },
  // Members-only images: a public copy, kept while its `public_copies` row
  // exists.
  'public-copies': {
    prefix: PUBLIC_COPIES_PREFIX,
    kindSpec: PUBLIC_COPIES_KIND_SPEC,
    pattern: scopedKeyPattern(PUBLIC_COPIES_PREFIX, IMAGE_EXTENSIONS),
    bodyRule: { kind: 'refused-everywhere' },
    serviceRule: 'already-stored',
    isServiceRefusalCoded: false,
    isServerMadeCopy: true,
    isRefusedAsOwnerCopySource: true,
    copyTarget: { isAcceptedSource: isAcceptedPublicCopySource },
    sweep: {
      referenceSql: [
        {
          sql: `SELECT "public_key" FROM "public_copies" WHERE "public_key" = ANY($1)`,
          column: 'public_key',
        },
      ],
      isRegistryForgottenOnDelete: false,
    },
  },
  // VJ: `vj-clips/<uuid>/<uuid>.mp4|.webm|.gif`, as `presignVjUpload` mints it.
  'vj-clips': {
    prefix: UPLOAD_KIND_SPECS.vj_clip.prefix,
    kindSpec: UPLOAD_KIND_SPECS.vj_clip,
    pattern: scopedKeyPattern(
      UPLOAD_KIND_SPECS.vj_clip.prefix,
      VJ_CLIP_EXTENSIONS,
    ),
    bodyRule: { kind: 'granted-handlers', grant: 'vj' },
    serviceRule: 'unchecked',
    isServiceRefusalCoded: false,
    isServerMadeCopy: false,
    isRefusedAsOwnerCopySource: true,
    copyTarget: null,
    sweep: {
      referenceSql: NO_REFERENCE_QUERIES,
      isRegistryForgottenOnDelete: false,
    },
  },
  // VJ: `vj-thumbnails/<uuid>/<uuid>.webp`, as `presignVjUpload` mints it.
  'vj-thumbnails': {
    prefix: UPLOAD_KIND_SPECS.vj_thumbnail.prefix,
    kindSpec: UPLOAD_KIND_SPECS.vj_thumbnail,
    pattern: scopedKeyPattern(
      UPLOAD_KIND_SPECS.vj_thumbnail.prefix,
      VJ_THUMBNAIL_EXTENSIONS,
    ),
    bodyRule: { kind: 'granted-handlers', grant: 'vj' },
    serviceRule: 'unchecked',
    isServiceRefusalCoded: false,
    isServerMadeCopy: false,
    isRefusedAsOwnerCopySource: true,
    copyTarget: null,
    sweep: {
      referenceSql: NO_REFERENCE_QUERIES,
      isRegistryForgottenOnDelete: false,
    },
  },
  // VJ v2: `vj-previews/<uuid>/<uuid>.webm|.mp4`, as `presignVjUpload` mints it.
  'vj-previews': {
    prefix: UPLOAD_KIND_SPECS.vj_preview.prefix,
    kindSpec: UPLOAD_KIND_SPECS.vj_preview,
    pattern: scopedKeyPattern(
      UPLOAD_KIND_SPECS.vj_preview.prefix,
      VJ_PREVIEW_EXTENSIONS,
    ),
    bodyRule: { kind: 'granted-handlers', grant: 'vj' },
    serviceRule: 'unchecked',
    isServiceRefusalCoded: false,
    isServerMadeCopy: false,
    isRefusedAsOwnerCopySource: true,
    copyTarget: null,
    sweep: {
      referenceSql: NO_REFERENCE_QUERIES,
      isRegistryForgottenOnDelete: false,
    },
  },
} satisfies Record<KeyScope, KeyScopeSpec>;

/** The order `keyScopeOf` (and so `parseStorageKey`) tries the scopes in. */
export const KEY_SCOPE_ORDER: readonly KeyScope[] = [
  'persona',
  'member-avatars',
  'studio-scene',
  'studio-landing',
  'homepage-landing',
  'public-copies',
  'vj-clips',
  'vj-thumbnails',
  'vj-previews',
];

/** The first scope in `KEY_SCOPE_ORDER` whose pattern matches `value`, or
 *  null (also for a value that is not a string). */
export function keyScopeOf(value: unknown): KeyScope | null {
  if (typeof value !== 'string') {
    return null;
  }
  for (const scope of KEY_SCOPE_ORDER) {
    if (KEY_SCOPES[scope].pattern.test(value)) {
      return scope;
    }
  }
  return null;
}

/** Whether `value` is a key of `scope`. A value that is not a string is not. */
export function isKeyInScope(value: unknown, scope: KeyScope): boolean {
  return typeof value === 'string' && KEY_SCOPES[scope].pattern.test(value);
}

/** A fresh key of `scope`: `<prefix>/<uuid>/<uuid><extension>`. */
export function mintScopedKey(scope: KeyScope, extension: string): string {
  return `${KEY_SCOPES[scope].prefix}/${randomUUID()}/${randomUUID()}${extension}`;
}
