import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { MemberStorageKey } from './entities/member-storage-key.entity';
import {
  forgetMemberKeyOwners,
  getMemberKeyOwner,
  rememberMemberKeyOwners,
  setMemberKeyOwner,
} from './member-storage-key-owners';
import { isMemberAvatarKey, storageKeyOwnerId } from './storage-key';
import {
  PresignedUpload,
  StorageService,
  StoredObject,
} from './storage.service';
import type { UploadKind } from './upload-kinds';

/** An owner-free member object, as My uploads, the export and the admin
 *  console list it. `legacyKey` is the old `avatars/<userId>/...` key the
 *  re-key CLI copied it from while that object still exists, so a caller
 *  that also lists the legacy prefix can drop the duplicate. */
export interface MemberStoredObject extends StoredObject {
  uploadKind: UploadKind;
  legacyKey: string | null;
}

/** What `GET /files/*` needs to serve an owner-free member avatar key. */
export interface MemberKeyServingRegistration {
  /** The owner, or null once that account was erased. */
  userId: string | null;
  /** The owner's account status, or null when there is no owner. */
  ownerStatus: string | null;
}

/** Anything that runs a raw statement: a `DataSource`, an `EntityManager`
 *  or a repository. */
export interface MemberKeyOwnerQuerySource {
  query(sql: string, parameters?: unknown[]): Promise<unknown>;
}

/**
 * The registered owner of every owner-free member avatar key in `storageKeys`,
 * in ONE read. Keys that are not member avatar keys are ignored without a
 * query; a key with no registry row is absent from the result; a row whose
 * owner was erased maps to null. Pure: it does not touch the owner memo, so
 * the caller decides what to remember (`rememberMemberKeyOwners`).
 */
export async function findMemberKeyOwners(
  querySource: MemberKeyOwnerQuerySource,
  storageKeys: readonly string[],
): Promise<Map<string, string | null>> {
  const memberAvatarKeys = [
    ...new Set(storageKeys.filter((key) => isMemberAvatarKey(key))),
  ];
  const ownerIdByKey = new Map<string, string | null>();
  if (memberAvatarKeys.length === 0) {
    return ownerIdByKey;
  }
  const rows = (await querySource.query(
    `SELECT "storage_key", "user_id" FROM "member_storage_keys"
      WHERE "storage_key" = ANY($1)`,
    [memberAvatarKeys],
  )) as { storage_key: string; user_id: string | null }[];
  for (const row of rows) {
    ownerIdByKey.set(row.storage_key, row.user_id ?? null);
  }
  return ownerIdByKey;
}

/**
 * SEC-136: the registry of owner-free member avatar keys
 * (`member-avatars/<uuid>/<uuid><ext>`).
 *
 * A legacy avatar key carried its uploader's user id, and every avatar URL
 * published it. A new avatar is minted under a key that names nobody, and
 * this service records whose it is in `member_storage_keys`, the same model
 * `PersonaImageKeysService` follows for persona-scoped keys. Everything that
 * used to read the owner from the key reads it here: `GET /files/*`
 * (`findServingRegistration`), confirm and crop (`ownerOf`), erasure
 * (`listKeysOf`), the export, My uploads and the admin console
 * (`listObjectsOf`, `ownersOf`), and any check that accepts both key shapes
 * (`resolveOwnerId`). Every registry read also fills the in-process owner
 * memo (`member-storage-key-owners.ts`) that synchronous checks read.
 */
@Injectable()
export class MemberStorageKeysService {
  constructor(
    private readonly storage: StorageService,
    @InjectRepository(MemberStorageKey)
    private readonly registry: Repository<MemberStorageKey>,
  ) {}

  /**
   * Presigns a member avatar upload under a fresh owner-free key and
   * registers it to `userId`. The row is written once the presign succeeds,
   * so a refused request (unsupported type, over the cap) leaves nothing
   * behind; a failed insert throws, so the caller never receives a key no
   * row authorizes. The memo learns the owner at once, so the profile write
   * that stores the key next is recognised as the member's own.
   */
  async presignAvatar(
    userId: string,
    request: { contentType: string; byteSize: number },
  ): Promise<PresignedUpload> {
    const presigned = await this.storage.presignMemberAvatarUpload({
      contentType: request.contentType,
      byteSize: request.byteSize,
    });
    await this.registry.insert({
      storageKey: presigned.key,
      userId,
      uploadKind: 'avatar',
      legacyKey: null,
    });
    setMemberKeyOwner(presigned.key, userId);
    return presigned;
  }

  /**
   * The member an owner-free member avatar key belongs to, or null when the
   * value is no such key, no row names it, or its owner was erased. Read
   * from the memo when it knows the key, else from the registry.
   */
  async ownerOf(storageKey: string): Promise<string | null> {
    if (!isMemberAvatarKey(storageKey)) {
      return null;
    }
    const rememberedOwnerId = getMemberKeyOwner(storageKey);
    if (rememberedOwnerId !== undefined) {
      return rememberedOwnerId;
    }
    const ownerIdByKey = await findMemberKeyOwners(this.registry, [storageKey]);
    rememberMemberKeyOwners(ownerIdByKey);
    return ownerIdByKey.get(storageKey) ?? null;
  }

  /**
   * The owner of each registered owner-free member avatar key among
   * `storageKeys`, in one read. Other keys, unregistered keys and rows whose
   * owner was erased are absent from the map (the shape
   * `PersonaImageKeysService.uploaderIdsFor` returns, so the admin console
   * can merge both).
   */
  async ownersOf(storageKeys: readonly string[]): Promise<Map<string, string>> {
    const ownerIdByKey = await findMemberKeyOwners(this.registry, storageKeys);
    rememberMemberKeyOwners(ownerIdByKey);
    const ownedKeys = new Map<string, string>();
    for (const [storageKey, ownerId] of ownerIdByKey) {
      if (ownerId !== null) {
        ownedKeys.set(storageKey, ownerId);
      }
    }
    return ownedKeys;
  }

  /**
   * The owner of any member-owned key, whatever its shape: the middle
   * segment of a legacy key (`avatars/<userId>/...` and every other
   * user-scoped kind), else the registry row of an owner-free member avatar
   * key. Null for anything else (persona, scene and landing keys, external
   * URLs) and for an unregistered or ownerless member avatar key.
   */
  async resolveOwnerId(storageKey: string): Promise<string | null> {
    const segmentOwnerId = storageKeyOwnerId(storageKey);
    if (segmentOwnerId !== null) {
      return segmentOwnerId;
    }
    return isMemberAvatarKey(storageKey) ? this.ownerOf(storageKey) : null;
  }

  /**
   * What `GET /files/*` needs to serve an owner-free member avatar key, in
   * ONE read: whether a row names it, its owner, and the owner's account
   * status. Null when no row names the key.
   */
  async findServingRegistration(
    storageKey: string,
  ): Promise<MemberKeyServingRegistration | null> {
    const rows: { user_id: string | null; owner_status: string | null }[] =
      await this.registry.query(
        `SELECT "registry"."user_id", "owner"."status" AS "owner_status"
           FROM "member_storage_keys" "registry"
           LEFT JOIN "users" "owner" ON "owner"."id" = "registry"."user_id"
          WHERE "registry"."storage_key" = $1`,
        [storageKey],
      );
    const row = rows[0];
    if (!row) {
      return null;
    }
    setMemberKeyOwner(storageKey, row.user_id ?? null);
    return { userId: row.user_id ?? null, ownerStatus: row.owner_status };
  }

  /** Every owner-free key registered to a member. Erasure reads them before
   *  the account row goes, since the column is set null with it. */
  async listKeysOf(userId: string): Promise<string[]> {
    const rows = await this.registry.find({
      where: { userId },
      select: { storageKey: true },
    });
    return rows.map((row) => row.storageKey);
  }

  /**
   * Every owner-free object registered to a member that still exists in the
   * bucket, with its size and date (one HEAD each: these keys cannot be
   * listed by a prefix). A row whose object is gone is skipped. For My
   * uploads, the Art. 20 export and the admin console's uploader view.
   */
  async listObjectsOf(userId: string): Promise<MemberStoredObject[]> {
    const rows = await this.registry.find({
      where: { userId },
      select: { storageKey: true, uploadKind: true, legacyKey: true },
    });
    const objects: MemberStoredObject[] = [];
    for (const row of rows) {
      const object = await this.storage.describeObject(row.storageKey);
      if (object) {
        objects.push({
          ...object,
          uploadKind: row.uploadKind,
          legacyKey: row.legacyKey,
        });
      }
    }
    return objects;
  }

  /**
   * Forgets owner-free member avatar keys whose objects were just deleted
   * (My uploads, the admin console, the orphan sweep, erasure): drops their
   * registry rows, so `GET /files/*` answers them with a 404 the moment the
   * object is gone, any reframe crop saved on them, and their memo entries.
   * Other keys are ignored.
   */
  async forgetDeletedKeys(storageKeys: readonly string[]): Promise<void> {
    const memberAvatarKeys = [
      ...new Set(storageKeys.filter((key) => isMemberAvatarKey(key))),
    ];
    if (memberAvatarKeys.length === 0) {
      return;
    }
    await this.registry.delete({ storageKey: In(memberAvatarKeys) });
    await this.registry.query(
      `DELETE FROM "media_crops" WHERE "storage_key" = ANY($1)`,
      [memberAvatarKeys],
    );
    forgetMemberKeyOwners(memberAvatarKeys);
  }
}
