import { ForbiddenException } from '@nestjs/common';
import { codedErrorBody, PLATFORM_ERROR_CODE } from '../common/coded-error';
import { KEY_SCOPES, keyScopeOf } from './key-scopes';
import { getMemberKeyOwner } from './member-storage-key-owners';
import { isPersonaScopedKey, storageKeyOwnerId } from './storage-key';

// SEC-136: the refusal for an owner-free member avatar key, the code and
// sentence `StorageKeyOwnershipInterceptor` sends for the same case.
const MEMBER_AVATAR_NOT_YOURS_BODY = codedErrorBody(
  PLATFORM_ERROR_CODE.UPLOAD_NOT_YOURS,
  'Referenced upload does not belong to you',
);

// The plain refusal: the interceptor's wording, deliberately free of the
// owner's id so a 403 cannot confirm who uploaded a key.
const FOREIGN_UPLOAD_SENTENCE = 'Referenced upload does not belong to you';

export interface ForeignUploadCheckOptions {
  /**
   * Reads the owner of an owner-free member avatar key. Defaults to the
   * in-process owner memo (`getMemberKeyOwner`); a caller that loaded the
   * registry itself passes its own lookup so the answer does not depend on
   * the memo.
   */
  ownerOfMemberKey?: (storageKey: string) => string | null | undefined;
}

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
 * `options.ownerOfMemberKey` replaces the memo with the caller's own owner
 * lookup (the image slot service loads the registry rows itself).
 *
 * Every key scope (`key-scopes.ts`) answers through its `serviceRule`: the
 * persona, studio scene, studio landing, homepage landing and public copy
 * scopes name no uploader, so a key of theirs is allowed only where it is
 * already stored; the VJ scopes are unchecked; member avatars follow the
 * registry rule above. A scope's `isServiceRefusalCoded` picks the coded
 * refusal body over the plain sentence.
 */
export function assertNoForeignUploadIntroduced(
  requesterUserId: string,
  incoming: string | null | undefined,
  alreadyStored: readonly (string | null | undefined)[],
  options: ForeignUploadCheckOptions = {},
): void {
  if (!incoming) {
    return;
  }
  const scope = keyScopeOf(incoming);
  if (scope !== null) {
    const scopeSpec = KEY_SCOPES[scope];
    switch (scopeSpec.serviceRule) {
      case 'unchecked':
        return;
      case 'already-stored':
        if (alreadyStored.includes(incoming)) {
          return;
        }
        break;
      case 'already-stored-or-registry-owner': {
        if (alreadyStored.includes(incoming)) {
          return;
        }
        const ownerOfMemberKey = options.ownerOfMemberKey ?? getMemberKeyOwner;
        if (ownerOfMemberKey(incoming) === requesterUserId) {
          return;
        }
        break;
      }
    }
    throw new ForbiddenException(
      scopeSpec.isServiceRefusalCoded
        ? MEMBER_AVATAR_NOT_YOURS_BODY
        : FOREIGN_UPLOAD_SENTENCE,
    );
  }
  const ownerUserId = storageKeyOwnerId(incoming);
  if (ownerUserId === null || ownerUserId === requesterUserId) {
    return;
  }
  if (alreadyStored.includes(incoming)) {
    return;
  }
  throw new ForbiddenException(FOREIGN_UPLOAD_SENTENCE);
}

/**
 * T17: `assertNoForeignUploadIntroduced` for the persona editor writes, where
 * a persona-scoped key may also come from ANOTHER persona the requester
 * co-owns (copying a persona copies its images). Such a key is allowed when
 * it is already stored, or when `isMemberOfKeyPersona` confirms the
 * requester belongs to the persona the key is registered to. The caller
 * then copies it to a key of its own (`PersonaImageKeysService`), so one key
 * is never shown by two personas. Every other value follows
 * `assertNoForeignUploadIntroduced` exactly, `options` included.
 */
export async function assertNoForeignUploadIntroducedForPersona(
  requesterUserId: string,
  incoming: string | null | undefined,
  alreadyStored: readonly (string | null | undefined)[],
  isMemberOfKeyPersona: (
    storageKey: string,
    userId: string,
  ) => Promise<boolean>,
  options: ForeignUploadCheckOptions = {},
): Promise<void> {
  if (
    incoming &&
    isPersonaScopedKey(incoming) &&
    !alreadyStored.includes(incoming) &&
    (await isMemberOfKeyPersona(incoming, requesterUserId))
  ) {
    return;
  }
  assertNoForeignUploadIntroduced(
    requesterUserId,
    incoming,
    alreadyStored,
    options,
  );
}
