import { assertNoForeignUploadIntroduced } from '../assert-no-foreign-upload';
import { assertPublicPhotoKey } from '../assert-public-photo-key';
import { requestMemberKeyOwner } from '../request-member-key-owners';
import type { ImageSlotPolicy } from './image-slot-policy';

/**
 * A policy whose slot stores the value as sent: no copy, nothing retired,
 * no persona co-owner lookup and no copied public photo rule. `shared-image`,
 * `public-photo` and `public-photo-unchecked-owner` are assignable to it.
 */
export type CheckOnlyImageSlotPolicy = ImageSlotPolicy & {
  ownership: 'member' | 'unchecked';
  publicPhoto: 'off' | 'as-sent';
  copyInto: null;
  shouldRetireReplaced: false;
};

/**
 * Sync and free of dependency injection: the ownership and public photo
 * steps of a slot that stores the value as sent, in the order `ImageSlots`
 * runs them. For a module that does not import `StorageModule`.
 *
 * Member avatar owners come from the request scope the ownership interceptor
 * opens around the handler (`request-member-key-owners.ts`), holding what the
 * registry said for this request's body. The process-wide owner memo is not
 * read. A key the request scope does not hold, or a call outside a request,
 * is refused: the check fails closed.
 */
export function checkImageSlot(
  requesterUserId: string,
  incoming: string | null | undefined,
  stored: readonly (string | null | undefined)[],
  policy: CheckOnlyImageSlotPolicy,
): void {
  if (policy.ownership === 'member') {
    assertNoForeignUploadIntroduced(requesterUserId, incoming, stored, {
      ownerOfMemberKey: requestMemberKeyOwner,
    });
  }
  if (policy.publicPhoto === 'as-sent') {
    assertPublicPhotoKey(incoming, stored);
  }
}
