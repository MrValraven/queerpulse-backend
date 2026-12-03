import { ForbiddenException } from '@nestjs/common';
import { codedErrorBody, PLATFORM_ERROR_CODE } from '../common/coded-error';
import { getMemberKeyOwner } from './member-storage-key-owners';
import {
  isHomepageLandingScopedKey,
  isMemberAvatarKey,
  isPersonaScopedKey,
  isPublicCopyKey,
  isStudioLandingScopedKey,
  isStudioSceneScopedKey,
  storageKeyOwnerId,
} from './storage-key';

// SEC-136: the refusal for an owner-free member avatar key, the code and
// sentence `StorageKeyOwnershipInterceptor` sends for the same case.
const MEMBER_AVATAR_NOT_YOURS_BODY = codedErrorBody(
  PLATFORM_ERROR_CODE.UPLOAD_NOT_YOURS,
  'Referenced upload does not belong to you',
);

/**
 * Shared service-side backstop for the multi-editor image surfaces listed in
 * `SHARED_UPLOAD_HANDLERS` (see `shared-upload-handlers.ts`).
 *
 * Those handlers keep the interceptor's foreign-upload exemption so a
 * collaborator can re-save an entity whose photo a DIFFERENT collaborator
 * uploaded (the edit form is seeded with the currently stored `/files/<key>`
 * URL and re-sends it verbatim). The exemption alone would also let a member
 * point the field at a NEW upload that is not theirs, which is the
 * impersonation vector. This function draws the line the interceptor cannot:
 * a foreign upload is allowed ONLY when it is ALREADY the stored value
 * (nothing changed); a foreign upload the entity does not already carry is a
 * new reference and is refused, exactly as the strict interceptor rule would.
 *
 * Call it in the service BEFORE mutating, once per image field, passing the
 * field's currently stored value(s) as `alreadyStored`. The interceptor has
 * already collapsed any `/files/<key>` URL to its bare key by the time this
 * runs, so both sides of the comparison are canonical keys.
 *
 * SEC-136: an owner-free member avatar key (`member-avatars/<uuid>/...`)
 * names nobody, so its owner is read from the in-process owner memo
 * (`member-storage-key-owners.ts`), which the interceptor filled from the
 * registry for this very request. It is allowed when already stored or when
 * the memo names the requester; a foreign, ownerless or unknown key is
 * refused with the `UPLOAD_NOT_YOURS` code. This stays synchronous: an
 * unknown key is refused, never looked up, so the check fails closed.
 */
export function assertNoForeignUploadIntroduced(
  requesterUserId: string,
  incoming: string | null | undefined,
  alreadyStored: readonly (string | null | undefined)[],
): void {
  if (!incoming) {
    return;
  }
  // T17: a persona-scoped key names no uploader (`storageKeyOwnerId` is null
  // for it), so it is allowed only where it is already stored. Studio
  // discovery: so is a scene-scoped key, and so is a landing-scoped key.
  // Homepage landing: so is a homepage-landing-scoped key. Members-only
  // images: so is a public copy key, which only the server mints.
  if (
    isPersonaScopedKey(incoming) ||
    isStudioSceneScopedKey(incoming) ||
    isStudioLandingScopedKey(incoming) ||
    isHomepageLandingScopedKey(incoming) ||
    isPublicCopyKey(incoming)
  ) {
    if (alreadyStored.includes(incoming)) {
      return;
    }
    throw new ForbiddenException('Referenced upload does not belong to you');
  }
  if (isMemberAvatarKey(incoming)) {
    if (alreadyStored.includes(incoming)) {
      return;
    }
    if (getMemberKeyOwner(incoming) === requesterUserId) {
      return;
    }
    throw new ForbiddenException(MEMBER_AVATAR_NOT_YOURS_BODY);
  }
  const ownerUserId = storageKeyOwnerId(incoming);
  if (ownerUserId === null || ownerUserId === requesterUserId) {
    return;
  }
  if (alreadyStored.includes(incoming)) {
    return;
  }
  // Same wording as the interceptor's, and deliberately free of the owner's id
  // so a 403 cannot confirm who uploaded a key.
  throw new ForbiddenException('Referenced upload does not belong to you');
}

/**
 * T17: `assertNoForeignUploadIntroduced` for the persona editor writes, where
 * a persona-scoped key may also come from ANOTHER persona the requester
 * co-owns (copying a persona copies its images). Such a key is allowed when
 * it is already stored, or when `isMemberOfKeyPersona` confirms the
 * requester belongs to the persona the key is registered to. The caller
 * then copies it to a key of its own (`PersonaImageKeysService`), so one key
 * is never shown by two personas. Every other value follows
 * `assertNoForeignUploadIntroduced` exactly.
 */
export async function assertNoForeignUploadIntroducedForPersona(
  requesterUserId: string,
  incoming: string | null | undefined,
  alreadyStored: readonly (string | null | undefined)[],
  isMemberOfKeyPersona: (
    storageKey: string,
    userId: string,
  ) => Promise<boolean>,
): Promise<void> {
  if (
    incoming &&
    isPersonaScopedKey(incoming) &&
    !alreadyStored.includes(incoming) &&
    (await isMemberOfKeyPersona(incoming, requesterUserId))
  ) {
    return;
  }
  assertNoForeignUploadIntroduced(requesterUserId, incoming, alreadyStored);
}
