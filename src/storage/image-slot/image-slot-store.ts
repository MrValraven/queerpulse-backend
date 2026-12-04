import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { MediaCropService } from '../../media-crops/media-crops.service';
import { MemberStorageKey } from '../entities/member-storage-key.entity';
import { KEY_SCOPES, keyScopeOf } from '../key-scopes';
import { rememberMemberKeyOwners } from '../member-storage-key-owners';
import {
  MemberStorageKeysService,
  findMemberKeyOwners,
} from '../member-storage-keys.service';
import { PersonaImageKeysService } from '../persona-image-keys.service';
import type { SlotPhotoKind } from '../slot-photo-adoption';
import { SlotPhotoKeysService } from '../slot-photo-keys.service';
import { StorageService } from '../storage.service';

/**
 * Everything `ImageSlots` reads from or writes to the bucket, the key
 * registries and the crop table. `StorageImageSlotStore` is the production
 * adapter; `InMemoryImageSlotStore` backs the specs.
 */
export interface ImageSlotStore {
  /** The registry owner of an owner-free member avatar key: user id, null for an erased owner, undefined when no row. */
  ownersOfMemberKeys(
    storageKeys: readonly string[],
  ): Promise<ReadonlyMap<string, string | null>>;
  /** SlotPhotoKeysService.copyToSlotKind semantics: new key, null when the source is missing, throws 400 for a refused shape, 503 UPLOAD_COPY_FAILED otherwise. Copies the crop. */
  copyToSlotKind(
    sourceKey: string,
    ownerUserId: string,
    slotKind: SlotPhotoKind,
  ): Promise<string | null>;
  /** replacedPhotosSafeToDelete semantics: never throws, [] when the check fails or is degraded. */
  unreferencedValues(
    values: readonly (string | null | undefined)[],
  ): Promise<string[]>;
  /** deleteObjectByKey + mediaCrops.remove for one copy made by a failed write. May throw. */
  deleteCopy(storageKey: string): Promise<void>;
  /** StorageService.deleteObjectByReference for a retired value; when a delete was issued and the key's scope sets sweep.isRegistryForgottenOnDelete (an owner-free member avatar), its registry row and crop go too (MemberStorageKeysService.forgetDeletedKeys). May throw. */
  deleteReplaced(value: string): Promise<void>;
  /** PersonaImageKeysService.isMemberOfKeyPersona */
  isMemberOfKeyPersona(storageKey: string, userId: string): Promise<boolean>;
}

export const IMAGE_SLOT_STORE = Symbol('IMAGE_SLOT_STORE');

/**
 * The production `ImageSlotStore`: the bucket through `StorageService` and
 * `SlotPhotoKeysService`, the member key registry (`member_storage_keys`),
 * the persona key registry and the crop table.
 *
 * Member avatar owners are read from the registry, the source of truth, in
 * one query (`findMemberKeyOwners`), so an erased owner (null) stays
 * distinct from a key no row names (absent). Each read also fills the
 * in-process owner memo, as every other registry read does.
 */
@Injectable()
export class StorageImageSlotStore implements ImageSlotStore {
  constructor(
    private readonly slotPhotoKeys: SlotPhotoKeysService,
    private readonly storage: StorageService,
    private readonly mediaCrops: MediaCropService,
    private readonly personaImageKeys: PersonaImageKeysService,
    @InjectRepository(MemberStorageKey)
    private readonly memberKeyRegistry: Repository<MemberStorageKey>,
    private readonly memberStorageKeys: MemberStorageKeysService,
  ) {}

  async ownersOfMemberKeys(
    storageKeys: readonly string[],
  ): Promise<ReadonlyMap<string, string | null>> {
    const ownerIdByKey = await findMemberKeyOwners(
      this.memberKeyRegistry,
      storageKeys,
    );
    rememberMemberKeyOwners(ownerIdByKey);
    return ownerIdByKey;
  }

  copyToSlotKind(
    sourceKey: string,
    ownerUserId: string,
    slotKind: SlotPhotoKind,
  ): Promise<string | null> {
    return this.slotPhotoKeys.copyToSlotKind(sourceKey, ownerUserId, slotKind);
  }

  unreferencedValues(
    values: readonly (string | null | undefined)[],
  ): Promise<string[]> {
    return this.slotPhotoKeys.replacedPhotosSafeToDelete(values);
  }

  async deleteCopy(storageKey: string): Promise<void> {
    await this.storage.deleteObjectByKey(storageKey);
    await this.mediaCrops.remove(storageKey);
  }

  async deleteReplaced(value: string): Promise<void> {
    const isDeleteIssued = await this.storage.deleteObjectByReference(value);
    const scope = keyScopeOf(value);
    if (
      isDeleteIssued &&
      scope !== null &&
      KEY_SCOPES[scope].sweep.isRegistryForgottenOnDelete
    ) {
      // Only a key actually deleted: a kept key keeps its owner, and the
      // files route answers a forgotten key with a 404 at once.
      await this.memberStorageKeys.forgetDeletedKeys([value]);
    }
  }

  isMemberOfKeyPersona(storageKey: string, userId: string): Promise<boolean> {
    return this.personaImageKeys.isMemberOfKeyPersona(storageKey, userId);
  }
}
