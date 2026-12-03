import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { codedErrorBody } from '../common/coded-error';
import { MediaCropService } from '../media-crops/media-crops.service';
import { toBareKey } from './bare-key';
import { MemberStorageKeysService } from './member-storage-keys.service';
import {
  SlotPhotoKind,
  planSlotPhotoAdoption,
  slotPhotoBareKey,
} from './slot-photo-adoption';
import {
  StorageMaintenanceService,
  UnreferencedKeysResult,
} from './storage-maintenance.service';
import { isStorageKey } from './storage-key';
import { StorageService } from './storage.service';
import { UPLOAD_ERROR_CODE } from './upload-error-codes';
import type { UploadKind } from './upload-kinds';

/**
 * SEC-160: copy on write for photo slots.
 *
 * A community post or a listing slot may be saved with one of the member's
 * own photos of another kind (an avatar or a story cover reused from Your
 * photos). `GET /files/<key>` serves a raw key by its KIND's rules, so such a
 * photo kept serving under the avatar's rules after its post was taken down
 * or its listing withdrawn: the SEC-124 / SEC-125 holder checks only run for
 * the slot's own kinds. A holder lookup on every avatar serve was rejected
 * for cost, so the slot stores a copy of its own kind instead, which those
 * checks cover.
 *
 * Lives beside `StorageService` (not on it) because it reads the member key
 * registry (`MemberStorageKeysService`, which itself depends on
 * `StorageService`) and the crop table.
 *
 * ENG-743 and ENG-747 add the two cleanup halves a slot write needs, both
 * gated on the orphan sweep's own reference check
 * (`StorageMaintenanceService.areUnreferenced`):
 * `replacedPhotosSafeToDelete` for delete-on-replace, and
 * `discardSlotPhotoCopies` for a copy whose write then failed.
 */
@Injectable()
export class SlotPhotoKeysService {
  private readonly logger = new Logger(SlotPhotoKeysService.name);

  constructor(
    private readonly storage: StorageService,
    private readonly memberStorageKeys: MemberStorageKeysService,
    private readonly mediaCrops: MediaCropService,
    // ENG-743: the orphan sweep's reference check, so a replaced or failed
    // photo is deleted only when no row anywhere still shows it.
    private readonly storageMaintenance: StorageMaintenanceService,
  ) {}

  /**
   * ENG-743: which of `replacedValues` (the photo values a slot held before
   * a write that has now committed) the caller may delete from the bucket.
   *
   * A member can reuse one library photo on several posts, forum posts,
   * listings and reviews, so a key a slot stops holding may still show
   * somewhere else. A value is returned only when it is one of our storage
   * keys (the only values `StorageService.deleteObjectByReference` acts on)
   * and the reference check finds nothing that still holds it. Call it after
   * the write has committed, so the slot's own old row no longer counts.
   *
   * Fails safe: when the check cannot run (it throws) or is degraded (a
   * reference source could not be read), nothing is returned and every
   * photo stays; the orphan sweep can reclaim it later. Never throws.
   */
  async replacedPhotosSafeToDelete(
    replacedValues: readonly (string | null | undefined)[],
  ): Promise<string[]> {
    const candidateValues = [
      ...new Set(
        replacedValues.filter(
          (value): value is string => !!value && isStorageKey(value),
        ),
      ),
    ];
    if (candidateValues.length === 0) {
      return [];
    }
    let referenceCheck: UnreferencedKeysResult;
    try {
      referenceCheck =
        await this.storageMaintenance.areUnreferenced(candidateValues);
    } catch (error) {
      // The error class only: a driver message can quote a key, which names
      // its owner.
      this.logger.warn(
        `Checking whether ${candidateValues.length} replaced photo(s) still show elsewhere failed (${
          error instanceof Error ? error.name : typeof error
        }); keeping them`,
      );
      return [];
    }
    if (referenceCheck.isDegraded) {
      this.logger.warn(
        `The media reference check was degraded; keeping ${candidateValues.length} replaced photo(s)`,
      );
      return [];
    }
    return candidateValues.filter((value) =>
      referenceCheck.unreferencedKeys.has(toBareKey(value)),
    );
  }

  /**
   * ENG-747: removes the copies `adoptPhotoKeyForSlot` made for a write that
   * then failed (a duplicate review answered 409, a rolled back listing
   * edit), with the crop rows copied onto them, so neither stays behind as
   * an orphan. The orphan sweep is off by default and never removes a crop
   * row, so without this both would build up.
   *
   * `copiedValues` are the values `adoptPhotoKeyForSlot` returned that
   * differ from what the request sent: that is always a fresh copy. They
   * still go through the reference check first, so a write whose commit
   * landed although its promise rejected never loses a photo it shows.
   *
   * Best effort and never throws: the caller calls it from its failure path
   * and then rethrows the write's own error, which this must never mask.
   */
  async discardSlotPhotoCopies(
    copiedValues: readonly (string | null | undefined)[],
  ): Promise<void> {
    const copiedKeys = [
      ...new Set(
        copiedValues
          .filter((value): value is string => !!value)
          .map((value) => slotPhotoBareKey(value)),
      ),
    ];
    if (copiedKeys.length === 0) {
      return;
    }
    const deletableKeys = await this.replacedPhotosSafeToDelete(copiedKeys);
    for (const copiedKey of deletableKeys) {
      try {
        await this.storage.deleteObjectByKey(copiedKey);
        await this.mediaCrops.remove(copiedKey);
      } catch (error) {
        this.logger.warn(
          `Removing a photo copy left by a failed write failed: ${
            error instanceof Error ? error.name : typeof error
          }`,
        );
      }
    }
  }

  /**
   * The value a photo slot of `slotKind` stores for `value`, sent by
   * `requesterUserId`. Call it AFTER the write's ownership checks (the
   * interceptor and `assertNoForeignUploadIntroduced`) and before saving.
   *
   * | value                                                     | result            |
   * |-----------------------------------------------------------|-------------------|
   * | empty (`null`, `undefined`, `''`)                         | returned as is    |
   * | listed in `alreadyStored` (the slot's current values)     | returned as is    |
   * | external URL, plain text, public media reference          | returned as is    |
   * | persona, scene, landing or VJ key (names no member)       | returned as is    |
   * | session-gated key (DM image, event photo)                 | returned as is    |
   * | non-image key (menu PDF, document)                        | returned as is    |
   * | member key of a kind the slot accepts                     | returned as is    |
   * | member key of another kind, owned by someone else         | returned as is    |
   * | member image key of another kind, owned by the requester  | copy, new key     |
   * | owner-free member avatar key the registry gives the requester | copy, new key |
   *
   * The accepted kinds are `SLOT_PHOTO_ACCEPTED_KINDS`. A copy is a fresh key
   * of `slotKind` under the requester, returned in the form `value` came in
   * (bare key, `/files/<key>` or `<apiBaseUrl>/files/<key>`). A crop saved on
   * the source is copied to it, so the slot shows the photo framed as before.
   * The source stays where it is: it belongs to the member's library, and
   * nothing here deletes it. A foreign key is left for the ownership check
   * the caller ran first to decide.
   *
   * Refusals, each with its reason code: the source object is gone
   * (`UPLOAD_NOT_FOUND`, 404); the copy failed for another reason, a bucket
   * or network error (`UPLOAD_COPY_FAILED`, 503).
   *
   * Copies are made by the server inside the bucket, so they do not count
   * against the per-member daily presign allowance (`PresignByteQuotaService`
   * charges presigns alone).
   */
  async adoptPhotoKeyForSlot(
    value: string,
    slotKind: SlotPhotoKind,
    requesterUserId: string,
    alreadyStored?: readonly (string | null | undefined)[],
  ): Promise<string>;
  async adoptPhotoKeyForSlot(
    value: string | null | undefined,
    slotKind: SlotPhotoKind,
    requesterUserId: string,
    alreadyStored?: readonly (string | null | undefined)[],
  ): Promise<string | null | undefined>;
  async adoptPhotoKeyForSlot(
    value: string | null | undefined,
    slotKind: SlotPhotoKind,
    requesterUserId: string,
    alreadyStored: readonly (string | null | undefined)[] = [],
  ): Promise<string | null | undefined> {
    if (!value) {
      return value;
    }
    if (
      alreadyStored.includes(value) ||
      alreadyStored.includes(slotPhotoBareKey(value))
    ) {
      return value;
    }
    const plan = planSlotPhotoAdoption(value, slotKind);
    if (plan.action === 'keep') {
      return value;
    }
    const ownerUserId =
      plan.ownerUserId ??
      (await this.memberStorageKeys.ownerOf(plan.sourceKey));
    if (ownerUserId === null || ownerUserId !== requesterUserId) {
      return value;
    }
    const copiedKey = await this.copyToSlotKind(
      plan.sourceKey,
      ownerUserId,
      slotKind,
    );
    if (copiedKey === null) {
      throw new NotFoundException(
        codedErrorBody(
          UPLOAD_ERROR_CODE.UPLOAD_NOT_FOUND,
          'The photo chosen from your library is no longer stored',
        ),
      );
    }
    return `${plan.valuePrefix}${copiedKey}`;
  }

  /**
   * Copies `sourceKey` to a fresh key of `slotKind` owned by `ownerUserId`,
   * with the source's crop if it has one, and returns the new key, or null
   * when the source object is missing. Any other bucket failure throws
   * `UPLOAD_COPY_FAILED`. The realign CLI calls this directly with the
   * owner the key or the registry names.
   */
  async copyToSlotKind(
    sourceKey: string,
    ownerUserId: string,
    slotKind: SlotPhotoKind,
  ): Promise<string | null> {
    return this.copyToOwnerAsKind(sourceKey, ownerUserId, slotKind);
  }

  /**
   * SEC-170: copies `sourceKey` (a member avatar key a forum post photo
   * stored before ENG-753) to a fresh `forum-photos/<ownerUserId>/<uuid>`
   * key, the shape the forum composer's own uploads have, with the source's
   * crop. Same answers as `copyToSlotKind`. Only the realign CLI's forum
   * mode calls it, with the owner the key or the registry names.
   */
  async copyToForumPhotoKind(
    sourceKey: string,
    ownerUserId: string,
  ): Promise<string | null> {
    return this.copyToOwnerAsKind(sourceKey, ownerUserId, 'forum-photo');
  }

  private async copyToOwnerAsKind(
    sourceKey: string,
    ownerUserId: string,
    slotKind: UploadKind,
  ): Promise<string | null> {
    let copiedKey: string;
    try {
      copiedKey = await this.storage.copyObjectToOwnerAsKind(
        sourceKey,
        ownerUserId,
        slotKind,
      );
    } catch (error) {
      if (StorageService.isMissingObjectError(error)) {
        return null;
      }
      // A key the copy refuses by shape is a caller bug, never a blip, so
      // it keeps its own 400.
      if (error instanceof BadRequestException) {
        throw error;
      }
      // The error class only: a driver message can quote the key, which
      // names its owner.
      this.logger.warn(
        `Copying a library photo to a ${slotKind} slot failed: ${
          error instanceof Error ? error.name : typeof error
        }`,
      );
      throw new ServiceUnavailableException(
        codedErrorBody(
          UPLOAD_ERROR_CODE.UPLOAD_COPY_FAILED,
          'The photo chosen from your library could not be copied just now',
        ),
      );
    }
    const sourceCrop = (await this.mediaCrops.getMany([sourceKey])).get(
      sourceKey,
    );
    if (sourceCrop) {
      await this.mediaCrops.upsert(copiedKey, ownerUserId, sourceCrop);
    }
    return copiedKey;
  }
}
