import { ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { codedErrorBody } from '../../common/coded-error';
import type { CropRect } from '../../media-crops/crop-rect';
import { toBareKey } from '../bare-key';
import type { SlotPhotoKind } from '../slot-photo-adoption';
import { isMemberAvatarKey, isStorageKey } from '../storage-key';
import { UPLOAD_ERROR_CODE } from '../upload-error-codes';
import { UPLOAD_KIND_SPECS } from '../upload-kinds';
import type { ImageSlotStore } from './image-slot-store';

/** How the next `copyToSlotKind` fails: the source is gone, or the bucket
 *  answered with a transient error. */
export type InMemoryCopyFailure = 'missing' | 'transient';

/**
 * An `ImageSlotStore` held in memory, for specs anywhere in the codebase.
 * It ships under `src` without a spec suffix so any spec can import it.
 *
 * Copies are minted as `<kind prefix>/<owner>/<uuid><extension>`, the shape
 * the real copy makes, so they parse as real keys. The reference check
 * compares bare keys, as the orphan sweep does, and drops values that are
 * not storage keys, as `replacedPhotosSafeToDelete` does.
 */
export class InMemoryImageSlotStore implements ImageSlotStore {
  private readonly storedObjects = new Set<string>();
  private readonly registryOwnerByKey = new Map<string, string | null>();
  private readonly cropByKey = new Map<string, CropRect>();
  private readonly referencedKeys = new Set<string>();
  private readonly personaMemberIdsByKey = new Map<string, Set<string>>();
  private readonly copiedKeyLog: string[] = [];
  private readonly deletedKeyLog: string[] = [];
  private pendingCopyFailure: InMemoryCopyFailure | null = null;
  private isReferenceCheckDegraded = false;

  /** Every key `copyToSlotKind` minted, in order. */
  get copiedKeys(): readonly string[] {
    return this.copiedKeyLog;
  }

  /** Every key `deleteCopy` or `deleteReplaced` removed, in order. */
  get deletedKeys(): readonly string[] {
    return this.deletedKeyLog;
  }

  /** Stores an object under `storageKey`, with a crop when one is given. */
  seedObject(storageKey: string, crop?: CropRect): void {
    this.storedObjects.add(storageKey);
    if (crop) {
      this.cropByKey.set(storageKey, crop);
    }
  }

  /** Registers an owner-free member avatar key to its owner, or to null
   *  for an owner whose account was erased. */
  registerMemberKey(storageKey: string, ownerUserId: string | null): void {
    this.registryOwnerByKey.set(storageKey, ownerUserId);
  }

  /** Records that `userId` belongs to the persona `storageKey` is registered to. */
  addPersonaMember(storageKey: string, userId: string): void {
    const memberIds =
      this.personaMemberIdsByKey.get(storageKey) ?? new Set<string>();
    memberIds.add(userId);
    this.personaMemberIdsByKey.set(storageKey, memberIds);
  }

  /** Records that a row somewhere still shows `value`. */
  markReferenced(value: string): void {
    this.referencedKeys.add(toBareKey(value));
  }

  /** Makes the next `copyToSlotKind` call fail as `failure` describes. */
  failNextCopy(failure: InMemoryCopyFailure): void {
    this.pendingCopyFailure = failure;
  }

  /** Makes every later reference check report a degraded read. */
  degradeReferenceCheck(): void {
    this.isReferenceCheckDegraded = true;
  }

  hasObject(storageKey: string): boolean {
    return this.storedObjects.has(storageKey);
  }

  cropOf(storageKey: string): CropRect | undefined {
    return this.cropByKey.get(storageKey);
  }

  /** Whether the member key registry still holds a row for `storageKey`. */
  hasRegistryRow(storageKey: string): boolean {
    return this.registryOwnerByKey.has(storageKey);
  }

  ownersOfMemberKeys(
    storageKeys: readonly string[],
  ): Promise<ReadonlyMap<string, string | null>> {
    const ownerIdByKey = new Map<string, string | null>();
    for (const storageKey of storageKeys) {
      if (
        isMemberAvatarKey(storageKey) &&
        this.registryOwnerByKey.has(storageKey)
      ) {
        ownerIdByKey.set(
          storageKey,
          this.registryOwnerByKey.get(storageKey) ?? null,
        );
      }
    }
    return Promise.resolve(ownerIdByKey);
  }

  copyToSlotKind(
    sourceKey: string,
    ownerUserId: string,
    slotKind: SlotPhotoKind,
  ): Promise<string | null> {
    const copyFailure = this.pendingCopyFailure;
    this.pendingCopyFailure = null;
    if (copyFailure === 'transient') {
      return Promise.reject(
        new ServiceUnavailableException(
          codedErrorBody(
            UPLOAD_ERROR_CODE.UPLOAD_COPY_FAILED,
            'The photo chosen from your library could not be copied just now',
          ),
        ),
      );
    }
    if (copyFailure === 'missing' || !this.storedObjects.has(sourceKey)) {
      return Promise.resolve(null);
    }
    const extensionStart = sourceKey.lastIndexOf('.');
    const extension =
      extensionStart === -1 ? '' : sourceKey.slice(extensionStart);
    const copiedKey = `${UPLOAD_KIND_SPECS[slotKind].prefix}/${ownerUserId}/${randomUUID()}${extension}`;
    this.storedObjects.add(copiedKey);
    const sourceCrop = this.cropByKey.get(sourceKey);
    if (sourceCrop) {
      this.cropByKey.set(copiedKey, { ...sourceCrop });
    }
    this.copiedKeyLog.push(copiedKey);
    return Promise.resolve(copiedKey);
  }

  unreferencedValues(
    values: readonly (string | null | undefined)[],
  ): Promise<string[]> {
    if (this.isReferenceCheckDegraded) {
      return Promise.resolve([]);
    }
    const candidateValues = [
      ...new Set(
        values.filter(
          (value): value is string => !!value && isStorageKey(value),
        ),
      ),
    ];
    return Promise.resolve(
      candidateValues.filter(
        (value) => !this.referencedKeys.has(toBareKey(value)),
      ),
    );
  }

  deleteCopy(storageKey: string): Promise<void> {
    this.storedObjects.delete(storageKey);
    this.cropByKey.delete(toBareKey(storageKey));
    this.deletedKeyLog.push(storageKey);
    return Promise.resolve();
  }

  deleteReplaced(value: string): Promise<void> {
    if (isStorageKey(value)) {
      this.storedObjects.delete(value);
      this.deletedKeyLog.push(value);
      // An owner-free member avatar key's registry row and crop go with
      // its object, as the real store forgets them.
      if (isMemberAvatarKey(value)) {
        this.registryOwnerByKey.delete(value);
        this.cropByKey.delete(value);
      }
    }
    return Promise.resolve();
  }

  isMemberOfKeyPersona(storageKey: string, userId: string): Promise<boolean> {
    return Promise.resolve(
      this.personaMemberIdsByKey.get(storageKey)?.has(userId) ?? false,
    );
  }
}
