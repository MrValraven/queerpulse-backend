import { BadRequestException } from '@nestjs/common';
import { codedErrorBody } from '../common/coded-error';
import {
  publicMediaReferenceFromImageUrl,
  storageKeyFromImageUrl,
} from '../common/image-url';
import { isPublicPhotoKey } from './public-photo-key';
import { storageKeyOwnerId } from './storage-key';
import { UPLOAD_ERROR_CODE } from './upload-error-codes';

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
 *   - anything that is not a member storage key once our own
 *     `<apiBaseUrl>/files/<key>` URL is collapsed to its key: an external
 *     `https://` URL, or a key that names no uploader, whose ownership
 *     `assertNoForeignUploadIntroduced` decides.
 */
export function assertPublicPhotoKey(
  incoming: string | null | undefined,
  alreadyStored: readonly (string | null | undefined)[],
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
  if (storageKeyOwnerId(storedValue) === null) {
    return;
  }
  if (isPublicPhotoKey(storedValue)) {
    return;
  }
  throw new BadRequestException(
    codedErrorBody(
      UPLOAD_ERROR_CODE.UPLOAD_NOT_PUBLIC_PHOTO,
      'This upload comes from a chat, an event or a menu, so it cannot be shown as a public photo. Upload the photo again or choose another one.',
    ),
  );
}
