import { contentTypeForStorageKey } from './served-object';
import { parseStorageKey, storageKeyOwnerId } from './storage-key';
import { UPLOAD_KIND_SPECS, UploadKind } from './upload-kinds';

// The member photo kinds a photo reference may resolve to. A slot can hold a
// past upload reused from "Your photos", so each slot accepts the member's
// own photo kinds alone. Session-gated kinds (message attachments, event
// photos), platform artwork (stickers, VJ, Studio) and menu files are left
// out. The forum composer uploads as `work-image`.
//
// The one source of truth for both sides of a photo slot: `FilesController`
// serves a public photo reference only for these kinds, and the write paths
// that fill such a slot (`assertPublicPhotoKey`) refuse any other kind, so a
// saved photo is always one the route will serve.
export const MEMBER_PHOTO_KINDS: ReadonlySet<UploadKind> = new Set<UploadKind>([
  'avatar',
  'work-image',
  'story-cover',
  'persona-cover',
  'listing-photo',
  'listing-cover',
  'community-cover',
  'community-avatar',
  'event-cover',
  'forum-photo',
]);

/**
 * Whether `storageKey` is a key a public photo reference (a listing,
 * review, event or community photo slot, or a forum post photo) may serve: a
 * member key (it names an uploader, the case references exist for) of a kind
 * that needs no session, listed in `MEMBER_PHOTO_KINDS`, of an `image/*`
 * type. Pure: it reads the key's shape alone.
 */
export function isPublicPhotoKey(storageKey: string): boolean {
  const kindSpec = parseStorageKey(storageKey);
  if (
    !kindSpec ||
    kindSpec.requiresSession ||
    storageKeyOwnerId(storageKey) === null
  ) {
    return false;
  }
  const isMemberPhotoKind = [...MEMBER_PHOTO_KINDS].some(
    (kind) => UPLOAD_KIND_SPECS[kind] === kindSpec,
  );
  const contentType = contentTypeForStorageKey(storageKey);
  return isMemberPhotoKind && (contentType?.startsWith('image/') ?? false);
}
