// DO NOT RUN: authored for review only. The maintainer runs it after the
// SEC-160 copy on write (`SlotPhotoKeysService`) is deployed.
import { NestFactory } from '@nestjs/core';
import { DataSource, EntityManager } from 'typeorm';
import { AppModule } from '../app.module';
import { MediaCropService } from '../media-crops/media-crops.service';
import { AVATAR_KEY_TAIL_SQL_PATTERN } from './avatar-storage-key';
import { MemberStorageKeysService } from './member-storage-keys.service';
import { SlotPhotoKeysService } from './slot-photo-keys.service';
import {
  describeRealignError,
  formatRealignSummary,
  listingSlotValues,
  parseRealignArguments,
  replaceListingSlotValues,
  runSlotPhotoRealign,
  type ListingSlotColumns,
  type RealignPorts,
  type RealignRow,
  type RealignTable,
} from './slot-photo-realign';
import { StorageService } from './storage.service';

/**
 * SEC-160 part 2: gives every photo slot that already holds a member photo
 * of another kind (an avatar or a story cover reused from Your photos) a
 * copy of the slot's own kind, so the raw key route applies the slot's read
 * rules to it (SEC-124 for community posts, SEC-125 for listings). New saves
 * already do this (`SlotPhotoKeysService.adoptPhotoKeyForSlot`); this run
 * fixes the rows saved before.
 *
 * USAGE (from queerpulse-backend/)
 *   Dry run, community posts (writes nothing):
 *     npx ts-node -r tsconfig-paths/register src/storage/slot-photo-realign-cli.ts
 *   Copy and swap, community posts:
 *     npx ts-node -r tsconfig-paths/register src/storage/slot-photo-realign-cli.ts --apply
 *   Listing gallery, cover, shop item and menu photos and review photos too:
 *     npx ts-node -r tsconfig-paths/register src/storage/slot-photo-realign-cli.ts --listings
 *     npx ts-node -r tsconfig-paths/register src/storage/slot-photo-realign-cli.ts --apply --listings
 *   Production (compiled dist/), same flags:
 *     node dist/storage/slot-photo-realign-cli.js
 *     node dist/storage/slot-photo-realign-cli.js --apply
 *     node dist/storage/slot-photo-realign-cli.js --listings
 *     node dist/storage/slot-photo-realign-cli.js --apply --listings
 *   Forum post photos that hold a member avatar key (SEC-170), dev and prod:
 *     npx ts-node -r tsconfig-paths/register src/storage/slot-photo-realign-cli.ts --forum
 *     npx ts-node -r tsconfig-paths/register src/storage/slot-photo-realign-cli.ts --apply --forum
 *     node dist/storage/slot-photo-realign-cli.js --forum
 *     node dist/storage/slot-photo-realign-cli.js --apply --forum
 *   Run the forum mode before the avatar re-key's --delete-old
 *   (`member-avatar-rekey-cli.ts`), which keeps every old avatar a forum
 *   photo still holds and names this command.
 *   (A `--` before the flags, as npm wants it, is accepted too.)
 *   Run `--listings` once more after the listing write paths adopt photos on
 *   save, to catch anything saved in between.
 *
 * WHAT IT DOES, per row (ordered by id, 200 rows a page)
 *   - Reads each slot: `community_posts.image`; with `--listings` also
 *     `listings.photo_gallery[].image`, `cover_photo.image`,
 *     `shop_items[].photo.image`, `menu.file.url` and `listing_reviews.photo`;
 *     with `--forum` also `forum_post.image` and
 *     `forum_post_photo.storage_key`.
 *   - A value needs a copy when it is a member image key of a kind the
 *     slot's holder check does not read (`planSlotPhotoAdoption`). The copy
 *     goes under the same owner: the key's own owner segment, or the
 *     registry owner of an owner-free member avatar key (one whose owner was
 *     erased is skipped). The source's crop is copied with it.
 *   - A forum photo value needs a copy when it is a member avatar key of
 *     either shape (`planForumPhotoAdoption`): the profile shows that key as
 *     its raw URL, so the post could be tied to the member. The copy is a
 *     `forum-photos/<ownerUserId>/<uuid>` key, the shape the forum composer
 *     mints, which the forum serve checks, erasure and the export all find.
 *   - Swaps the values in ONE transaction per row, each guarded on the old
 *     value (a listing row is read under its row lock first), and keeps the
 *     legacy `listings.photos` mirror in step with the gallery.
 *   - Old objects are left in place: they belong to the member's library,
 *     and the orphan sweep reclaims any that nothing references any more.
 *
 * RESUMING. Every step converges on a re-run, wherever a crash hit:
 *   - after a copy, before the swap: the copy is unreferenced and the orphan
 *     sweep reclaims it (its crop row stays behind); the re-run copies again;
 *   - during the swap: the transaction rolls back; the re-run copies and
 *     swaps again;
 *   - after the swap: the slot holds its own kind, which the re-run keeps;
 *   - a row edited during the run: its guarded swap misses, the unused copy
 *     and its crop are deleted, and the edit's own save adopted its photo.
 *
 * Output prints counts only, never a key or a user id. `process.exitCode`
 * is 1 when anything failed.
 */

interface CommunityPostRow {
  id: string;
  image: string;
}

interface ListingRow extends ListingSlotColumns {
  id: string;
}

interface ReviewRow {
  id: string;
  photo: string;
}

interface ForumPhotoValueRow {
  id: string;
  value: string;
}

// Keyset paging by id. `$1` is the last id of the previous page or null.
const AFTER_ID_PREDICATE = `($1::uuid IS NULL OR "id" > $1::uuid)`;

/**
 * SEC-170: one page of forum rows whose photo column may hold an avatar key.
 * `$3` is `AVATAR_KEY_TAIL_SQL_PATTERN`, a loose superset of the shape;
 * `planForumPhotoAdoption` decides each value exactly.
 */
async function listForumPhotoValueRows(
  dataSource: DataSource,
  table: 'forum_post' | 'forum_post_photo',
  column: 'image' | 'storage_key',
  surface: 'forum_post.image' | 'forum_post_photo.storage_key',
  afterId: string | null,
  limit: number,
): Promise<RealignRow[]> {
  // Table and column names come from the fixed unions above, never input.
  const rows: ForumPhotoValueRow[] = await dataSource.query(
    `SELECT "id"::text AS "id", "${column}" AS "value" FROM "${table}"
      WHERE "${column}" ~ $3 AND ${AFTER_ID_PREDICATE}
      ORDER BY "id" LIMIT $2`,
    [afterId, limit, AVATAR_KEY_TAIL_SQL_PATTERN],
  );
  return rows.map((row): RealignRow => ({
    id: row.id,
    values: [{ surface, slotKind: 'forum-photo', value: row.value }],
  }));
}

function createPorts(
  dataSource: DataSource,
  storage: StorageService,
  slotPhotoKeys: SlotPhotoKeysService,
  memberStorageKeys: MemberStorageKeysService,
  mediaCrops: MediaCropService,
): RealignPorts {
  return {
    log: (line) => console.log(line),
    warn: (line) => console.warn(line),
    async listCommunityPostRows(afterId, limit) {
      const rows: CommunityPostRow[] = await dataSource.query(
        `SELECT "id"::text AS "id", "image" FROM "community_posts"
          WHERE "image" IS NOT NULL AND "image" <> '' AND ${AFTER_ID_PREDICATE}
          ORDER BY "id" LIMIT $2`,
        [afterId, limit],
      );
      return rows.map((row): RealignRow => ({
        id: row.id,
        values: [
          {
            surface: 'community_posts.image',
            slotKind: 'work-image',
            value: row.image,
          },
        ],
      }));
    },
    async listListingRows(afterId, limit) {
      const rows: ListingRow[] = await dataSource.query(
        `SELECT "id"::text AS "id", "photo_gallery", "cover_photo",
                "shop_items", "menu", "photos"
           FROM "listings"
          WHERE ${AFTER_ID_PREDICATE}
          ORDER BY "id" LIMIT $2`,
        [afterId, limit],
      );
      return rows.map((row): RealignRow => ({
        id: row.id,
        values: listingSlotValues(row),
      }));
    },
    async listReviewRows(afterId, limit) {
      const rows: ReviewRow[] = await dataSource.query(
        `SELECT "id"::text AS "id", "photo" FROM "listing_reviews"
          WHERE "photo" <> '' AND ${AFTER_ID_PREDICATE}
          ORDER BY "id" LIMIT $2`,
        [afterId, limit],
      );
      return rows.map((row): RealignRow => ({
        id: row.id,
        values: [
          {
            surface: 'listing_reviews.photo',
            slotKind: 'listing-photo',
            value: row.photo,
          },
        ],
      }));
    },
    listForumPostRows: (afterId, limit) =>
      listForumPhotoValueRows(
        dataSource,
        'forum_post',
        'image',
        'forum_post.image',
        afterId,
        limit,
      ),
    listForumPhotoRows: (afterId, limit) =>
      listForumPhotoValueRows(
        dataSource,
        'forum_post_photo',
        'storage_key',
        'forum_post_photo.storage_key',
        afterId,
        limit,
      ),
    resolveMemberAvatarOwner: (storageKey) =>
      memberStorageKeys.ownerOf(storageKey),
    copyToSlotKind: (sourceKey, ownerUserId, slotKind) =>
      slotKind === 'forum-photo'
        ? slotPhotoKeys.copyToForumPhotoKind(sourceKey, ownerUserId)
        : slotPhotoKeys.copyToSlotKind(sourceKey, ownerUserId, slotKind),
    swapRowValues: (table, rowId, replacements) =>
      dataSource.transaction((manager) =>
        swapRowValuesInTransaction(manager, table, rowId, replacements),
      ),
    async discardCopy(storageKey) {
      await storage.deleteObjectByKey(storageKey);
      await mediaCrops.remove(storageKey);
    },
  };
}

/** One guarded single-column swap: replaced only while the column still
 *  holds the old value. Answers whether it replaced it. */
async function swapGuardedColumn(
  manager: EntityManager,
  table: Exclude<RealignTable, 'listings'>,
  column: 'image' | 'photo' | 'storage_key',
  rowId: string,
  oldValue: string,
  newValue: string,
): Promise<boolean> {
  const changedRows: { id: string }[] = await manager.query(
    `WITH "changed" AS (
       UPDATE "${table}" SET "${column}" = $3
        WHERE "id" = $1::uuid AND "${column}" = $2
       RETURNING "id"
     )
     SELECT "id"::text AS "id" FROM "changed"`,
    [rowId, oldValue, newValue],
  );
  return changedRows.length > 0;
}

async function swapRowValuesInTransaction(
  manager: EntityManager,
  table: RealignTable,
  rowId: string,
  replacements: ReadonlyMap<string, string>,
): Promise<ReadonlySet<string>> {
  const replacedValues = new Set<string>();
  if (table !== 'listings') {
    const column =
      table === 'listing_reviews'
        ? 'photo'
        : table === 'forum_post_photo'
          ? 'storage_key'
          : 'image';
    for (const [oldValue, newValue] of replacements) {
      if (
        await swapGuardedColumn(
          manager,
          table,
          column,
          rowId,
          oldValue,
          newValue,
        )
      ) {
        replacedValues.add(oldValue);
      }
    }
    return replacedValues;
  }
  // A listing: read the slots under the row lock every listing editor write
  // takes, replace the old values that are still there, write back only the
  // columns that changed.
  const lockedRows: ListingSlotColumns[] = await manager.query(
    `SELECT "photo_gallery", "cover_photo", "shop_items", "menu", "photos"
       FROM "listings" WHERE "id" = $1::uuid FOR UPDATE`,
    [rowId],
  );
  const lockedRow = lockedRows[0];
  if (!lockedRow) {
    return replacedValues;
  }
  const { changedColumns, replacedValues: listingReplacedValues } =
    replaceListingSlotValues(lockedRow, replacements);
  const changedEntries = Object.entries(changedColumns);
  if (changedEntries.length === 0) {
    return replacedValues;
  }
  // Column names come from `ListingSlotColumns`'s fixed keys, never input.
  const assignments = changedEntries.map(
    ([columnName], index) => `"${columnName}" = $${index + 2}::jsonb`,
  );
  await manager.query(
    `UPDATE "listings" SET ${assignments.join(', ')} WHERE "id" = $1::uuid`,
    [rowId, ...changedEntries.map(([, value]) => JSON.stringify(value))],
  );
  return listingReplacedValues;
}

async function main(): Promise<void> {
  const parsed = parseRealignArguments(process.argv.slice(2));
  if (parsed.arguments === null) {
    console.error(parsed.errorMessage);
    process.exitCode = 1;
    return;
  }
  const realignArguments = parsed.arguments;
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn'],
  });
  try {
    const ports = createPorts(
      app.get(DataSource),
      app.get(StorageService),
      app.get(SlotPhotoKeysService),
      app.get(MemberStorageKeysService),
      app.get(MediaCropService),
    );
    const summary = await runSlotPhotoRealign(ports, realignArguments);
    for (const line of formatRealignSummary(realignArguments, summary)) {
      console.log(line);
    }
    if (summary.failureCount > 0) {
      process.exitCode = 1;
    }
  } finally {
    await app.close();
  }
}

void main().catch((error) => {
  // The class and code only: a driver message can quote a key.
  console.error(`Realign stopped: ${describeRealignError(error)}`);
  process.exitCode = 1;
});
