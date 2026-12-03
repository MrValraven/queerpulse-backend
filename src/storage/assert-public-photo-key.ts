import { BadRequestException } from '@nestjs/common';
import { codedErrorBody } from '../common/coded-error';
import {
  publicMediaReferenceFromImageUrl,
  storageKeyFromImageUrl,
} from '../common/image-url';
import { isPublicPhotoKey } from './public-photo-key';
import { isMemberAvatarKey, isStorageKey } from './storage-key';
import { UPLOAD_ERROR_CODE } from './upload-error-codes';

/** How the calling slot stores what it accepts. */
export interface AssertPublicPhotoKeyOptions {
  /**
   * ENG-753: the slot stores a copy of the member's own photo of another
   * kind (`SlotPhotoKeysService.adoptPhotoKeyForSlot`, called after this
   * check), so an owner-free member avatar key the requester owns becomes a
   * public photo key before it is saved. Community posts, listing photos and
   * listing reviews pass `true`; a slot that saves the key as sent leaves it
   * unset. The ownership itself is `assertNoForeignUploadIntroduced`'s to
   * decide, as for every other key.
   */
  isCopiedToSlotKind?: boolean;
}

/**
 * Service-side check for a photo slot that a public photo reference serves
 * (a community cover or avatar, rendered as
 * `<apiBaseUrl>/files/communities/<id>/cover?v=...`). That route serves only
 * keys `isPublicPhotoKey` accepts and answers 404 for any other, so a slot
 * saved with one of the member's own uploads of another kind (a group
 * avatar, a listing menu file, a session-gated message or event photo, a
 * message document) would save fine and then never show. This refuses such
 * a value at the write with `UPLOAD_NOT_PUBLIC_PHOTO`.
 *
 * Modelled on `assertNoForeignUploadIntroduced` and called right next to it,
 * once per image field, with the field's currently stored value(s) as
 * `alreadyStored`. It lets through:
 *
 *   - an empty value (the slot is being cleared);
 *   - a value already stored (an edit form resends the current photo, so a
 *     steward editing other fields of a community whose cover is already
 *     broken can still save);
 *   - a public media reference in either form (the ownership interceptor
 *     resolves it to the stored key before the service runs);
 *   - anything that is not one of our storage keys once our own
 *     `<apiBaseUrl>/files/<key>` URL is collapsed to its key: an external
 *     `https://` URL or plain text, which no reference route serves;
 *   - with `isCopiedToSlotKind`, an owner-free member avatar key, which the
 *     caller copies to a public photo kind before saving.
 *
 * ENG-753: every other storage key outside `isPublicPhotoKey` is refused,
 * the owner-free ones included (`member-avatars/`, persona, Studio, VJ),
 * since the public photo reference route answers 404 for each of them. That
 * matches the write rule to the read rule exactly. A member's avatar saved
 * as sent on a forum post photo, an event cover or a community cover would
 * otherwise share the avatar's key, and its lifetime.
 */
export function assertPublicPhotoKey(
  incoming: string | null | undefined,
  alreadyStored: readonly (string | null | undefined)[],
  options: AssertPublicPhotoKeyOptions = {},
): void {
  if (!incoming) {
    return;
  }
  if (publicMediaReferenceFromImageUrl(incoming) !== null) {
    return;
  }
  const storedValue = storageKeyFromImageUrl(incoming);
  if (alreadyStored.includes(incoming) || alreadyStored.includes(storedValue)) {
    return;
  }
  if (!isStorageKey(storedValue)) {
    return;
  }
  if (isPublicPhotoKey(storedValue)) {
    return;
  }
  if (options.isCopiedToSlotKind && isMemberAvatarKey(storedValue)) {
    return;
  }
  throw new BadRequestException(
    codedErrorBody(
      UPLOAD_ERROR_CODE.UPLOAD_NOT_PUBLIC_PHOTO,
      'This upload is a profile photo or comes from a chat, an event or a menu, so it cannot be shown as a public photo here. Upload the photo again or choose another one.',
    ),
  );
}
