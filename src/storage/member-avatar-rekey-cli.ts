// DO NOT RUN: authored for review only. The maintainer runs it after
// migration 1841535000000-AddMemberStorageKeys has been applied.
import { NestFactory } from '@nestjs/core';
import { DataSource } from 'typeorm';
import { AppModule } from '../app.module';
import { MEDIA_REFERENCE_SOURCES } from '../media-references/media-reference-sources';
import {
  SubprofileSection,
  type ItemStructured,
} from '../subprofiles/entities/subprofile-item.entity';
import { SubprofileLinkVisibility } from '../subprofiles/entities/subprofile.entity';
import { listItemImageRefs } from '../subprofiles/subprofile-item-images';
import { AVATAR_KEY_TAIL_SQL_PATTERN } from './avatar-storage-key';
import { FILES_PREFIX, toBareKey } from './bare-key';
import {
  buildForumPhotoAvatarCountStatement,
  buildForumPhotoHeldKeysStatement,
  countReferenceRows,
  describeRekeyError,
  findUncoveredReferenceFields,
  formatRekeySummary,
  parseRekeyArguments,
  resolveRekeyRegistryNames,
  resolveRekeySwapPlan,
  runRekeyApply,
  runRekeyDeleteOld,
  runRekeyDryRun,
  swapReferencesInTransaction,
  type RekeyPorts,
  type RekeyRegistryNames,
  type RekeySwapPlan,
} from './member-avatar-rekey';
import { StorageMaintenanceService } from './storage-maintenance.service';
import { isMemberScopedKey } from './storage-key';
import { StorageService } from './storage.service';
import { UPLOAD_KIND_SPECS } from './upload-kinds';

/**
 * SEC-136 part 2: moves existing member avatars from
 * `avatars/<userId>/<uuid><ext>` to owner-free
 * `member-avatars/<uuid>/<uuid><ext>` keys registered in
 * `member_storage_keys`, so no avatar URL publishes a user id any more.
 *
 * USAGE (from queerpulse-backend/, in this order)
 *   0. Re-home unlinked personas first; --apply refuses until this is done:
 *        npx ts-node -r tsconfig-paths/register src/storage/persona-image-backfill-cli.ts --apply
 *   0b. Give forum photos that hold an avatar key their own forum photo key
 *      (SEC-170). The re-key never rewrites a forum photo, and --delete-old
 *      keeps every old avatar a forum photo still holds, so this step can
 *      also run later; until it runs those photos share the avatar's object:
 *        npx ts-node -r tsconfig-paths/register src/storage/slot-photo-realign-cli.ts --apply --forum
 *   1. Dry run (writes nothing):
 *        pnpm run storage:rekey-avatars
 *   2. Copy, register and swap every reference:
 *        pnpm run storage:rekey-avatars --apply
 *   3. Wait 24 to 48 hours (open tabs, caches and link previews still load
 *      the old URLs; old keys keep working until --delete-old).
 *   4. Delete the old objects nothing references any more:
 *        pnpm run storage:rekey-avatars --delete-old
 *   Production (compiled dist/), same order:
 *        node dist/storage/persona-image-backfill-cli.js --apply
 *        node dist/storage/slot-photo-realign-cli.js --apply --forum
 *        pnpm run storage:rekey-avatars:prod
 *        pnpm run storage:rekey-avatars:prod --apply
 *        (wait 24 to 48 hours)
 *        pnpm run storage:rekey-avatars:prod --delete-old
 *   (A `--` before the flag, as npm wants it, is accepted too.)
 *
 * MODES
 *   - Default dry run: counts the legacy keys, the rows that reference them
 *     and what --delete-old could delete today. Writes nothing.
 *   - --apply: for each old key K, copy the bytes to a new key N and insert
 *     the registry row (N, owner or null once erased, 'avatar', K); then, per
 *     batch of about 100 keys in ONE transaction, replace K with N in every
 *     reference column (`REKEY_SWAP_COLUMNS`), move K's crop to N and raise
 *     `edit_version` on each changed persona. Direct SQL only. Forum post
 *     photos are never rewritten (SEC-170, `REKEY_FORUM_PHOTO_COLUMNS`): the
 *     dry run and --apply count the ones still holding an avatar key and
 *     name the forum realign.
 *   - --delete-old: deletes K only when no forum photo holds it and the
 *     orphan sweep's own reference check
 *     (`StorageMaintenanceService.areUnreferenced`) finds nothing pointing
 *     at it, then clears `legacy_key`. A degraded check deletes nothing and
 *     exits non-zero; a still-referenced K is kept and reported.
 *   --apply and --delete-old are refused together.
 *
 * RESUMING. Every step converges on a re-run, whatever point a crash hit:
 *   - after the copy, before the row: the copy is unreferenced and the orphan
 *     sweep reclaims it; the re-run copies again;
 *   - after the row, before the swap: the re-run reuses the row (and copies
 *     afresh if the sweep took N meanwhile);
 *   - during the swap: the transaction rolls back; the re-run swaps again;
 *   - after the swap: a re-run finds nothing left to replace;
 *   - during --delete-old, between delete and clear: the re-run deletes again
 *     (a missing object deletes cleanly) and clears.
 *
 * Output prints counts and redacted keys (a star where the user id was) and
 * never a user id. `process.exitCode` is 1 when anything failed.
 */

/** A page size the bucket listing accepts. */
const LISTING_PAGE_SIZE = 1000;

interface PersonaRow {
  id: string;
  avatar_url: string | null;
  cover_url: string | null;
}

/**
 * Copied from `persona-image-backfill-cli.ts`, which runs `main()` on import
 * and so cannot be imported: how many references on one persona are still
 * member-scoped (a key carrying a member id, or an owner-free member avatar
 * key).
 */
async function countMemberScopedReferences(
  dataSource: DataSource,
  persona: PersonaRow,
): Promise<number> {
  const rows: { value: string }[] = await dataSource.query(
    `SELECT "image_url" AS "value" FROM "subprofile_items"
      WHERE "subprofile_id" = $1 AND "image_url" IS NOT NULL
     UNION ALL
     SELECT "image_key" AS "value" FROM "subprofile_feeds"
      WHERE "subprofile_id" = $1 AND "image_key" IS NOT NULL`,
    [persona.id],
  );
  const nestedItemRows: { structured: ItemStructured }[] =
    await dataSource.query(
      `SELECT "structured" FROM "subprofile_items"
        WHERE "subprofile_id" = $1 AND "section" IN ($2, $3)
          AND "structured" IS NOT NULL`,
      [persona.id, SubprofileSection.CoverUps, SubprofileSection.InProgress],
    );
  return [
    persona.avatar_url,
    persona.cover_url,
    ...rows.map((row) => row.value),
    ...nestedItemRows.flatMap((row) =>
      listItemImageRefs({ structured: row.structured }),
    ),
  ]
    .filter((value): value is string => Boolean(value))
    .filter((value) => isMemberScopedKey(toBareKey(value))).length;
}

async function countUnlinkedPersonaReferences(
  dataSource: DataSource,
): Promise<number> {
  const personas: PersonaRow[] = await dataSource.query(
    `SELECT "id", "avatar_url", "cover_url" FROM "subprofiles"
      WHERE "link_visibility" = $1
      ORDER BY "id"`,
    [SubprofileLinkVisibility.Unlinked],
  );
  let referenceCount = 0;
  for (const persona of personas) {
    referenceCount += await countMemberScopedReferences(dataSource, persona);
  }
  return referenceCount;
}

async function listLegacyAvatarObjectKeys(
  storage: StorageService,
): Promise<string[]> {
  const keys: string[] = [];
  let continuationToken: string | undefined;
  do {
    const page = await storage.listObjects({
      prefix: `${UPLOAD_KIND_SPECS.avatar.prefix}/`,
      continuationToken,
      maxKeys: LISTING_PAGE_SIZE,
    });
    keys.push(...page.objects.map((object) => object.key));
    continuationToken = page.nextContinuationToken ?? undefined;
  } while (continuationToken);
  return keys;
}

function createPorts(
  dataSource: DataSource,
  storage: StorageService,
  maintenance: StorageMaintenanceService,
  plan: RekeySwapPlan,
  names: RekeyRegistryNames,
): RekeyPorts {
  const registry = `"${names.tableName}"`;
  const storageKeyColumn = `"${names.storageKeyColumnName}"`;
  const legacyKeyColumn = `"${names.legacyKeyColumnName}"`;
  return {
    log: (line) => console.log(line),
    warn: (line) => console.warn(line),
    listLegacyAvatarObjectKeys: () => listLegacyAvatarObjectKeys(storage),
    async listPendingLegacyKeys() {
      const rows: { legacy_key: string }[] = await dataSource.query(
        `SELECT ${legacyKeyColumn} AS "legacy_key" FROM ${registry}
          WHERE ${legacyKeyColumn} IS NOT NULL ORDER BY ${legacyKeyColumn}`,
      );
      return rows.map((row) => row.legacy_key);
    },
    countUnlinkedPersonaMemberScopedReferences: () =>
      countUnlinkedPersonaReferences(dataSource),
    async findRegisteredKeys(legacyKeys) {
      const rows: { storage_key: string; legacy_key: string }[] =
        await dataSource.query(
          `SELECT ${storageKeyColumn} AS "storage_key", ${legacyKeyColumn} AS "legacy_key"
             FROM ${registry} WHERE ${legacyKeyColumn} = ANY($1::text[])`,
          [[...legacyKeys]],
        );
      return new Map(rows.map((row) => [row.legacy_key, row.storage_key]));
    },
    async objectExists(storageKey) {
      return (await storage.describeObject(storageKey)) !== null;
    },
    async copyToMemberAvatarScope(legacyKey) {
      try {
        return await storage.copyObjectToMemberAvatarScope(legacyKey);
      } catch (error) {
        if (StorageService.isMissingObjectError(error)) {
          return null;
        }
        throw error;
      }
    },
    async findExistingUserIds(userIds) {
      const rows: { id: string }[] = await dataSource.query(
        `SELECT "${names.usersIdColumnName}"::text AS "id" FROM "${names.usersTableName}"
          WHERE "${names.usersIdColumnName}" = ANY($1::uuid[])`,
        [[...userIds]],
      );
      return new Set(rows.map((row) => row.id.toLowerCase()));
    },
    async registerCopy({ newKey, userId, legacyKey }) {
      const insertedRows: { storage_key: string }[] = await dataSource.query(
        `INSERT INTO ${registry}
           (${storageKeyColumn}, "${names.userIdColumnName}", "${names.uploadKindColumnName}", ${legacyKeyColumn})
         VALUES ($1, $2, 'avatar', $3)
         ON CONFLICT (${legacyKeyColumn}) WHERE ${legacyKeyColumn} IS NOT NULL DO NOTHING
         RETURNING ${storageKeyColumn} AS "storage_key"`,
        [newKey, userId, legacyKey],
      );
      if (insertedRows[0]) {
        return insertedRows[0].storage_key;
      }
      // A concurrent run registered this legacy key first: use its copy.
      const existingRows: { storage_key: string }[] = await dataSource.query(
        `SELECT ${storageKeyColumn} AS "storage_key" FROM ${registry}
          WHERE ${legacyKeyColumn} = $1`,
        [legacyKey],
      );
      if (!existingRows[0]) {
        throw new Error('Registry row neither inserted nor found');
      }
      return existingRows[0].storage_key;
    },
    async forgetRegistration(newKey, legacyKey) {
      await dataSource.query(
        `DELETE FROM ${registry}
          WHERE ${storageKeyColumn} = $1 AND ${legacyKeyColumn} = $2`,
        [newKey, legacyKey],
      );
    },
    swapReferences: (pairs) =>
      dataSource.transaction((manager) =>
        swapReferencesInTransaction(manager, plan, pairs),
      ),
    countReferenceRows: (legacyKeys) =>
      countReferenceRows(dataSource, plan, legacyKeys),
    areUnreferenced: (storageKeys) => maintenance.areUnreferenced(storageKeys),
    async countForumPhotoAvatarReferences() {
      const rows: { row_count: number }[] = await dataSource.query(
        buildForumPhotoAvatarCountStatement(plan.forumPhotoColumns),
        [AVATAR_KEY_TAIL_SQL_PATTERN],
      );
      return Number(rows[0]?.row_count ?? 0);
    },
    async findForumPhotoHeldKeys(legacyKeys) {
      if (legacyKeys.length === 0) {
        return new Set<string>();
      }
      const rows: { storage_key: string }[] = await dataSource.query(
        buildForumPhotoHeldKeysStatement(plan.forumPhotoColumns),
        [[...legacyKeys], FILES_PREFIX],
      );
      return new Set(rows.map((row) => row.storage_key));
    },
    deleteObject: (storageKey) => storage.deleteObjectByKey(storageKey),
    async clearLegacyKey(legacyKey) {
      await dataSource.transaction(async (manager) => {
        await manager.query(
          `UPDATE ${registry} SET ${legacyKeyColumn} = NULL
            WHERE ${legacyKeyColumn} = $1`,
          [legacyKey],
        );
        await manager.query(
          `DELETE FROM "${names.mediaCropsTableName}"
            WHERE "${names.mediaCropsKeyColumnName}" = $1`,
          [legacyKey],
        );
      });
    },
  };
}

async function main(): Promise<void> {
  const parsedArguments = parseRekeyArguments(process.argv.slice(2));
  if (parsedArguments.mode === null) {
    console.error(parsedArguments.errorMessage);
    process.exitCode = 1;
    return;
  }
  const mode = parsedArguments.mode;
  // Fails before touching anything when a new reference source lands in
  // neither the swap table nor the documented exclusions.
  const uncoveredFields = findUncoveredReferenceFields(
    MEDIA_REFERENCE_SOURCES.map((source) => source.field),
  );
  if (uncoveredFields.length > 0) {
    console.error(
      `Reference field(s) missing from REKEY_SWAP_COLUMNS and REKEY_EXCLUDED_FIELDS: ${uncoveredFields.join(', ')}`,
    );
    process.exitCode = 1;
    return;
  }
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn'],
  });
  try {
    const dataSource = app.get(DataSource);
    let plan: RekeySwapPlan;
    let names: RekeyRegistryNames;
    try {
      plan = resolveRekeySwapPlan(dataSource);
      names = resolveRekeyRegistryNames(dataSource);
    } catch (error) {
      // These messages name entities and fields only, never a key.
      console.error(
        `The swap table no longer matches the entities: ${error instanceof Error ? error.message : describeRekeyError(error)}`,
      );
      process.exitCode = 1;
      return;
    }
    const ports = createPorts(
      dataSource,
      app.get(StorageService),
      app.get(StorageMaintenanceService),
      plan,
      names,
    );
    const summary =
      mode === 'apply'
        ? await runRekeyApply(ports)
        : mode === 'delete-old'
          ? await runRekeyDeleteOld(ports)
          : await runRekeyDryRun(ports);
    for (const line of formatRekeySummary(mode, summary)) {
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
  // The class and code only: a driver message can quote a legacy key.
  console.error(`Re-key stopped: ${describeRekeyError(error)}`);
  process.exitCode = 1;
});
