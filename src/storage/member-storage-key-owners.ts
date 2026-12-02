/**
 * SEC-136: a bounded, per-process memo of who owns each owner-free member
 * avatar key (`member-avatars/<uuid>/<uuid><ext>`).
 *
 * Such a key names nobody, so its owner lives in `member_storage_keys`. A
 * few checks have to answer synchronously (the "no foreign upload" backstop
 * runs inside service code that holds no repository), so they read this
 * memo. It is filled by:
 * - `MemberStorageKeysService.presignAvatar`, the moment a key is minted;
 * - every registry read of `MemberStorageKeysService` (`ownerOf`,
 *   `ownersOf`, `resolveOwnerId`);
 * - the storage key ownership interceptor, which resolves every member
 *   avatar key in a request body in one batched read
 *   (`findMemberKeyOwners`) before the handler runs, so a cold memo after a
 *   restart never refuses a member's own avatar.
 *
 * An entry maps a key to its owner's user id, or to null when the row has
 * no owner (the account was erased). A key with no registry row is never
 * stored: a row written by another process later must still be found by a
 * fresh read. A key's owner never changes to another member (the column is
 * only ever cleared by erasure), so an entry never goes stale in a way that
 * grants anything: a remembered owner whose account was erased has no
 * session left to present.
 *
 * Bounded at `MEMBER_KEY_OWNER_MEMO_LIMIT` entries. At the cap the OLDEST
 * entry is evicted (Map insertion order; a write moves its key to the
 * newest end), so the entries an interceptor just filled survive until its
 * handler has read them. A missing entry reads as unknown, and every reader
 * treats unknown as "not yours", so eviction can only refuse, never grant.
 *
 * Every function here is total: none throws, whatever it is handed.
 */

/** The most keys the memo holds before it evicts the oldest. */
export const MEMBER_KEY_OWNER_MEMO_LIMIT = 5000;

const ownerIdByKey = new Map<string, string | null>();

/**
 * The remembered owner of an owner-free member avatar key: the user id, null
 * when the registry row has no owner, or undefined when the memo does not
 * know the key (never seen, or evicted). Callers treat undefined as unknown
 * and either read the registry or refuse.
 */
export function getMemberKeyOwner(
  storageKey: string,
): string | null | undefined {
  if (typeof storageKey !== 'string') {
    return undefined;
  }
  return ownerIdByKey.get(storageKey);
}

/** Remembers one registered key's owner (null for a row with no owner). */
export function setMemberKeyOwner(
  storageKey: string,
  ownerId: string | null,
): void {
  if (typeof storageKey !== 'string' || storageKey.length === 0) {
    return;
  }
  if (ownerId !== null && typeof ownerId !== 'string') {
    return;
  }
  // Delete first so the write moves the key to the newest end.
  ownerIdByKey.delete(storageKey);
  while (ownerIdByKey.size >= MEMBER_KEY_OWNER_MEMO_LIMIT) {
    const oldestKey = ownerIdByKey.keys().next().value;
    if (oldestKey === undefined) {
      break;
    }
    ownerIdByKey.delete(oldestKey);
  }
  ownerIdByKey.set(storageKey, ownerId);
}

/** Remembers a batch of registered keys' owners, as `findMemberKeyOwners`
 *  returns them. Keys absent from the map are left as they are. */
export function rememberMemberKeyOwners(
  ownerIdsByKey: ReadonlyMap<string, string | null>,
): void {
  if (!ownerIdsByKey || typeof ownerIdsByKey.forEach !== 'function') {
    return;
  }
  ownerIdsByKey.forEach((ownerId, storageKey) => {
    setMemberKeyOwner(storageKey, ownerId);
  });
}

/** Drops keys whose objects (and registry rows) were deleted. */
export function forgetMemberKeyOwners(storageKeys: readonly string[]): void {
  if (!Array.isArray(storageKeys)) {
    return;
  }
  for (const storageKey of storageKeys) {
    if (typeof storageKey === 'string') {
      ownerIdByKey.delete(storageKey);
    }
  }
}

/** How many keys the memo holds now (for specs and diagnostics). */
export function memberKeyOwnerMemoSize(): number {
  return ownerIdByKey.size;
}

/** Empties the memo. Specs call it between cases. */
export function clearMemberKeyOwners(): void {
  ownerIdByKey.clear();
}
