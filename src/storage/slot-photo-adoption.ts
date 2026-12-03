import {
  publicMediaReferenceFromImageUrl,
  storageKeyFromImageUrl,
} from '../common/image-url';
import { toBareKey } from './bare-key';
import { contentTypeForStorageKey } from './served-object';
import {
  isMemberAvatarKey,
  parseStorageKey,
  storageKeyOwnerId,
} from './storage-key';
import { UPLOAD_KIND_SPECS, UploadKind, UploadKindSpec } from './upload-kinds';

/**
 * SEC-160: the upload kinds a photo slot stores its own copies as. A slot
 * saved with one of the member's own photos of another kind stores a copy
 * of this kind (`SlotPhotoKeysService.adoptPhotoKeyForSlot`).
 *
 * - `work-image`: a community post photo (the community composer's kind).
 * - `listing-photo`: a listing gallery photo, a shop item photo and a
 *   listing review photo.
 * - `listing-cover`: a listing's cover.
 * - `listing-menu`: a listing's menu file, when it is a photo.
 */
export type SlotPhotoKind =
  'work-image' | 'listing-photo' | 'listing-cover' | 'listing-menu';

const LISTING_SLOT_ACCEPTED_KINDS: ReadonlySet<UploadKind> =
  new Set<UploadKind>(['listing-photo', 'listing-cover', 'listing-menu']);

/**
 * The kinds a slot keeps as they are, because the raw key route already
 * checks the slot's holder for them: SEC-124 reads community posts for
 * `work-image` and `forum-photo` keys, and SEC-125 reads every listing slot
 * and review photo for the three listing kinds (see `FilesController`'s
 * `COMMUNITY_POST_PHOTO_KIND_SPECS` and `LISTING_PHOTO_KEY_KIND_SPECS`).
 * A key of any other kind is served by that kind's own rules, which is the
 * gap a copy closes.
 */
export const SLOT_PHOTO_ACCEPTED_KINDS: Readonly<
  Record<SlotPhotoKind, ReadonlySet<UploadKind>>
> = {
  'work-image': new Set<UploadKind>(['work-image', 'forum-photo']),
  'listing-photo': LISTING_SLOT_ACCEPTED_KINDS,
  'listing-cover': LISTING_SLOT_ACCEPTED_KINDS,
  'listing-menu': LISTING_SLOT_ACCEPTED_KINDS,
};

/**
 * What a slot does with one stored or incoming value:
 * - `keep`: store it as it is;
 * - `copy`: store a copy of `sourceKey` of the slot's kind, written back as
 *   `valuePrefix + <new key>` so the stored form mirrors the incoming one
 *   (bare key, `/files/<key>` or `<apiBaseUrl>/files/<key>`).
 *   `ownerUserId` is the owner the key names, or null for an owner-free
 *   member avatar key, whose owner the registry holds.
 */
export type SlotPhotoAdoptionPlan =
  | { action: 'keep' }
  | {
      action: 'copy';
      sourceKey: string;
      ownerUserId: string | null;
      valuePrefix: string;
    };

const KEEP: SlotPhotoAdoptionPlan = { action: 'keep' };

function uploadKindOfSpec(kindSpec: UploadKindSpec): UploadKind | null {
  const matchingKind = (Object.keys(UPLOAD_KIND_SPECS) as UploadKind[]).find(
    (kind) => UPLOAD_KIND_SPECS[kind] === kindSpec,
  );
  return matchingKind ?? null;
}

/**
 * The bare storage key a stored or incoming value names, in any of the
 * three forms a slot may hold, or the value itself when it names none.
 */
export function slotPhotoBareKey(value: string): string {
  return storageKeyFromImageUrl(toBareKey(value));
}

/**
 * Pure: whether a slot of `slotKind` keeps `value` or stores a copy of it.
 * Reads the value's shape alone; ownership is the caller's.
 *
 * Kept as they are:
 *   - an empty value;
 *   - a public media reference, in either form (the ownership interceptor
 *     resolves one to the stored key before a service runs);
 *   - anything that is not one of our keys (an external URL, plain text);
 *   - a key that names no member: persona, scene, landing and VJ keys, which
 *     their own rules govern;
 *   - a session-gated key (a DM image, an event photo): its bytes must never
 *     be copied under a public prefix, and its own rule already serves it to
 *     its uploader alone;
 *   - a key of a kind the slot accepts (`SLOT_PHOTO_ACCEPTED_KINDS`);
 *   - a key that is not an image (a menu PDF, a document).
 *
 * Copied: a member image key of any other public kind, an owner-free member
 * avatar key included (the raw route serves it by the avatar's rules, so it
 * is adopted like a legacy avatar key).
 */
export function planSlotPhotoAdoption(
  value: string | null | undefined,
  slotKind: SlotPhotoKind,
): SlotPhotoAdoptionPlan {
  if (!value) {
    return KEEP;
  }
  if (publicMediaReferenceFromImageUrl(value) !== null) {
    return KEEP;
  }
  const bareKey = slotPhotoBareKey(value);
  if (!value.endsWith(bareKey)) {
    return KEEP;
  }
  const kindSpec = parseStorageKey(bareKey);
  if (!kindSpec || kindSpec.requiresSession) {
    return KEEP;
  }
  if (!contentTypeForStorageKey(bareKey)?.startsWith('image/')) {
    return KEEP;
  }
  const valuePrefix = value.slice(0, value.length - bareKey.length);
  if (isMemberAvatarKey(bareKey)) {
    return {
      action: 'copy',
      sourceKey: bareKey,
      ownerUserId: null,
      valuePrefix,
    };
  }
  const ownerUserId = storageKeyOwnerId(bareKey);
  const uploadKind = uploadKindOfSpec(kindSpec);
  if (
    ownerUserId === null ||
    uploadKind === null ||
    SLOT_PHOTO_ACCEPTED_KINDS[slotKind].has(uploadKind)
  ) {
    return KEEP;
  }
  return { action: 'copy', sourceKey: bareKey, ownerUserId, valuePrefix };
}
