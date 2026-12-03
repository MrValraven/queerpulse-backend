import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { DataSource, EntityManager } from 'typeorm';
import { isUniqueViolation } from '../common/db-errors';
import { reportBackgroundError } from '../common/report-background-error';
import { StorageService } from '../storage/storage.service';
import { PublicCopySurface } from './entities/public-copy.entity';
import { PUBLIC_COPY_ELIGIBLE_SQL } from './public-copy-eligibility';
import { readPublicCopySource } from './public-copy-source';

/** Which image a public copy stands for. Omitted ids read as null. */
export type PublicCopyTarget = {
  surface: PublicCopySurface;
  userId?: string;
  communityId?: string;
  subprofileId?: string;
  targetRef?: string;
};

/** The copy a target holds today. */
export interface StoredPublicCopy {
  publicKey: string;
  sourceKey: string;
}

/**
 * Postgres advisory-lock key for the nightly public copy prune. Advisory
 * locks share ONE global namespace, so this differs from every other key in
 * `src/` (the `793_640_00x_000` series of the Studio, cinema, identity and
 * Go together jobs, and the migration lock 481_205_733_107_400).
 */
export const PUBLIC_COPY_PRUNE_LOCK_KEY = 793_640_012_000;

/** How many ineligible rows one prune statement removes. */
const PRUNE_BATCH_SIZE = 500;

/**
 * How long a failed copy is remembered (a source gone from the bucket, a
 * `NoSuchKey`, any copy error), so a signed-out page showing that image
 * stops asking the bucket for it on every view.
 */
export const FAILED_COPY_MEMORY_MILLISECONDS = 5 * 60 * 1000;

/** The most failed copies remembered at once; the oldest is dropped first. */
export const FAILED_COPY_MEMORY_LIMIT = 1000;

/**
 * The target columns, matched exactly as `UQ_public_copies_target` indexes
 * them (nulls read as empty text), so the lookup uses that index. Bound as
 * `$1` surface, `$2` user id, `$3` community id, `$4` persona id, `$5`
 * target ref.
 */
const TARGET_MATCH_SQL = `"surface" = $1
  AND COALESCE("user_id"::text, '') = COALESCE($2::text, '')
  AND COALESCE("community_id"::text, '') = COALESCE($3::text, '')
  AND COALESCE("subprofile_id"::text, '') = COALESCE($4::text, '')
  AND COALESCE("target_ref", '') = COALESCE($5::text, '')`;

/** The five bound values `TARGET_MATCH_SQL` reads. Ids are lowercased, the
 *  form `uuid::text` prints. */
export function targetParameters(target: PublicCopyTarget): unknown[] {
  return [
    target.surface,
    target.userId?.toLowerCase() ?? null,
    target.communityId?.toLowerCase() ?? null,
    target.subprofileId?.toLowerCase() ?? null,
    target.targetRef || null,
  ];
}

/** The five target columns the way the unique index reads them: ids
 *  lowercased, an absent id or target ref as empty text. */
function targetColumns(
  target: PublicCopyTarget,
): [string, string, string, string, string] {
  return [
    target.surface,
    target.userId?.toLowerCase() ?? '',
    target.communityId?.toLowerCase() ?? '',
    target.subprofileId?.toLowerCase() ?? '',
    target.targetRef || '',
  ];
}

/** One target as text, for matching a batch read back to its targets. */
function targetIdentity(target: PublicCopyTarget): string {
  return JSON.stringify(targetColumns(target));
}

/** The failed copy memory key: one target and the source value it failed
 *  to copy. */
function copyFailureKey(target: PublicCopyTarget, sourceValue: string): string {
  return JSON.stringify([targetIdentity(target), sourceValue]);
}

/** What `replaceRow` did inside its transaction. */
interface RowReplacement {
  /** The key of a row already made from the same source (a concurrent call
   *  recorded it first), kept as it is; null when the fresh copy went in. */
  keptKey: string | null;
  /** The keys of the rows the fresh copy replaced. */
  replacedKeys: string[];
}

/** One target of a batch that needs its stored copy read. */
interface PendingPublicCopy {
  index: number;
  target: PublicCopyTarget;
  sourceValue: string;
}

/**
 * Members-only images: the copies a signed-out visitor sees.
 *
 * Every `/files/*` object is served to signed-in active members only. A
 * public surface emits `toImageUrl(await publicValueFor(target, column))`
 * as the image: a `public-copies/<uuid>/<uuid><ext>` copy of the column's
 * image that names nobody, recorded in `public_copies`. `GET /files/*`
 * serves the copy only while `isServablePublicCopyKey` passes, so a surface
 * that turns private, or a replaced source, stops serving on the next
 * request with no write here. The nightly `pruneIneligible` then deletes
 * those rows and their objects, and the orphan sweep reclaims any copy whose
 * row is gone.
 *
 * Copy first, then write the row (the `LandingMemberPhotoService` order): a
 * copy whose write failed is deleted at once and is never served, since no
 * row names it. A replaced copy goes after the write commits, best effort.
 *
 * `StorageModule` must never import this module: the storage layer reads
 * `public_copies` through plain SQL.
 */
@Injectable()
export class PublicCopiesService {
  private readonly logger = new Logger(PublicCopiesService.name);

  /**
   * Failed copies by `copyFailureKey`, each with the time it is forgotten.
   * Insertion order is age order, so the first entry is the oldest. Per
   * process: another replica learns of a failure on its own first try.
   */
  private readonly failedCopyExpiryByKey = new Map<string, number>();

  constructor(
    private readonly storage: StorageService,
    private readonly dataSource: DataSource,
  ) {}

  /**
   * The value a public surface emits for an image column, which the caller
   * wraps with `toImageUrl`:
   * - null for an empty or unusable value (a scoped copy, a session-only
   *   kind, a disallowed URL);
   * - an allowed external `https://` value, unchanged;
   * - else the target's copy key, made now when the target holds none or
   *   holds one made from another value.
   * Best effort: any failure is reported and answers null, so a public page
   * shows initials or no image. A copy that failed a moment ago answers null
   * with no new attempt (`FAILED_COPY_MEMORY_MILLISECONDS`). Call it only
   * AFTER the surface's own public gate passed: it copies whatever it is
   * handed. For many targets at once use `publicValuesFor`.
   */
  async publicValueFor(
    target: PublicCopyTarget,
    sourceValue: string | null,
  ): Promise<string | null> {
    try {
      const source = readPublicCopySource(sourceValue);
      if (source.kind === 'external') {
        return source.url;
      }
      if (source.kind === 'unusable' || sourceValue === null) {
        return null;
      }
      if (this.hasRecentCopyFailure(target, sourceValue)) {
        return null;
      }
      const existing = await this.findCopy(target);
      if (existing !== null && existing.sourceKey === sourceValue) {
        return existing.publicKey;
      }
      return await this.refresh(target, sourceValue);
    } catch (error) {
      reportBackgroundError(this.logger, 'public-copy-read', error, {
        logErrorClassOnly: true,
      });
      return null;
    }
  }

  /**
   * `publicValueFor` for many targets: `sourceValues[index]` is the value of
   * `targets[index]` (a missing one reads as null), and the answer holds
   * each target's value at the same index. The stored copies of the whole
   * batch are read with one query, and only targets with no copy of their
   * value are copied. A target and value listed twice is copied once. Best
   * effort per target: a failed read answers null for every stored image of
   * the batch (external values still pass), a failed copy answers null for
   * its target alone.
   */
  async publicValuesFor(
    targets: PublicCopyTarget[],
    sourceValues: (string | null)[],
  ): Promise<(string | null)[]> {
    const values: (string | null)[] = targets.map(() => null);
    const pending: PendingPublicCopy[] = [];
    targets.forEach((target, index) => {
      const sourceValue = sourceValues[index] ?? null;
      const source = readPublicCopySource(sourceValue);
      if (source.kind === 'external') {
        values[index] = source.url;
      } else if (
        source.kind === 'storage' &&
        sourceValue !== null &&
        !this.hasRecentCopyFailure(target, sourceValue)
      ) {
        pending.push({ index, target, sourceValue });
      }
    });
    if (pending.length === 0) {
      return values;
    }
    let storedCopies: Map<string, StoredPublicCopy>;
    try {
      storedCopies = await this.findCopies(
        pending.map((pendingCopy) => pendingCopy.target),
      );
    } catch (error) {
      reportBackgroundError(this.logger, 'public-copy-read', error, {
        logErrorClassOnly: true,
      });
      return values;
    }
    const refreshesByKey = new Map<string, Promise<string | null>>();
    await Promise.all(
      pending.map(async ({ index, target, sourceValue }) => {
        const stored = storedCopies.get(targetIdentity(target));
        if (stored !== undefined && stored.sourceKey === sourceValue) {
          values[index] = stored.publicKey;
          return;
        }
        const refreshKey = copyFailureKey(target, sourceValue);
        let refreshing = refreshesByKey.get(refreshKey);
        if (refreshing === undefined) {
          refreshing = this.refresh(target, sourceValue).catch(
            (error: unknown) => {
              reportBackgroundError(this.logger, 'public-copy-read', error, {
                logErrorClassOnly: true,
              });
              return null;
            },
          );
          refreshesByKey.set(refreshKey, refreshing);
        }
        values[index] = await refreshing;
      }),
    );
    return values;
  }

  /** The copy a target holds, or null. */
  async findCopy(target: PublicCopyTarget): Promise<StoredPublicCopy | null> {
    const rows: { public_key: string; source_key: string }[] =
      await this.dataSource.query(
        `SELECT "public_key", "source_key" FROM "public_copies"
          WHERE ${TARGET_MATCH_SQL} LIMIT 1`,
        targetParameters(target),
      );
    const row = rows[0];
    return row
      ? { publicKey: row.public_key, sourceKey: row.source_key }
      : null;
  }

  /**
   * Makes a fresh copy of `sourceValue` for `target` and records it,
   * replacing the copy the target held. Answers what `publicValueFor` would
   * emit: the new key, an external URL as it is (the old copy discarded), or
   * null for an unusable value (the old copy discarded). Throws when the
   * copy or the write fails; a fresh copy whose write failed is deleted, and
   * a failed bucket copy is remembered for `FAILED_COPY_MEMORY_MILLISECONDS`
   * (`publicValueFor` and `publicValuesFor` skip it meanwhile). When a
   * concurrent call recorded a copy of the same value first, that copy is
   * kept and returned and this one deleted.
   */
  async refresh(
    target: PublicCopyTarget,
    sourceValue: string | null,
  ): Promise<string | null> {
    const source = readPublicCopySource(sourceValue);
    if (source.kind !== 'storage' || sourceValue === null) {
      await this.discard(target);
      return source.kind === 'external' ? source.url : null;
    }
    let freshKey: string;
    try {
      freshKey = await this.storage.copyObjectToPublicCopyScope(
        source.storageKey,
      );
    } catch (error) {
      this.rememberCopyFailure(target, sourceValue);
      throw error;
    }
    this.failedCopyExpiryByKey.delete(copyFailureKey(target, sourceValue));
    let replacement: RowReplacement;
    try {
      replacement = await this.dataSource.transaction((manager) =>
        this.replaceRow(manager, target, freshKey, sourceValue),
      );
    } catch (error) {
      await this.deleteObjectsQuietly([freshKey]);
      if (isUniqueViolation(error)) {
        const winner = await this.findCopy(target);
        if (winner !== null && winner.sourceKey === sourceValue) {
          return winner.publicKey;
        }
      }
      throw error;
    }
    if (replacement.keptKey !== null) {
      await this.deleteObjectsQuietly([freshKey]);
      return replacement.keptKey;
    }
    await this.deleteObjectsQuietly(replacement.replacedKeys);
    return freshKey;
  }

  /** Removes the target's copy, row and object. Answers how many rows went. */
  async discard(target: PublicCopyTarget): Promise<number> {
    const removedKeys = await this.deleteRows(
      `DELETE FROM "public_copies" WHERE ${TARGET_MATCH_SQL} RETURNING "public_key"`,
      targetParameters(target),
    );
    await this.deleteObjectsQuietly(removedKeys);
    return removedKeys.length;
  }

  /**
   * Removes the target's copy when it was made from anything but
   * `currentSource` (any copy when `currentSource` is null). For a write
   * path that replaced or cleared a source and wants the old copy gone
   * before the nightly prune.
   */
  async discardStale(
    target: PublicCopyTarget,
    currentSource: string | null,
  ): Promise<number> {
    const removedKeys = await this.deleteRows(
      `DELETE FROM "public_copies"
        WHERE ${TARGET_MATCH_SQL}
          AND "source_key" IS DISTINCT FROM $6::text
        RETURNING "public_key"`,
      [...targetParameters(target), currentSource],
    );
    await this.deleteObjectsQuietly(removedKeys);
    return removedKeys.length;
  }

  /** Every copy key recorded for a member's own images, for erasure, which
   *  reads them before the account row (and its cascade) goes. */
  async keysOfUser(userId: string): Promise<string[]> {
    const rows: { public_key: string }[] = await this.dataSource.query(
      `SELECT "public_key" FROM "public_copies" WHERE "user_id" = $1`,
      [userId],
    );
    return rows.map((row) => row.public_key);
  }

  /** How many rows `PUBLIC_COPY_ELIGIBLE_SQL` no longer admits. */
  async countIneligibleCopies(): Promise<number> {
    const rows: { ineligible_count: number | string }[] =
      await this.dataSource.query(
        `SELECT COUNT(*)::int AS "ineligible_count" FROM "public_copies" "pc"
          WHERE NOT ${PUBLIC_COPY_ELIGIBLE_SQL}`,
      );
    return Number(rows[0]?.ineligible_count ?? 0);
  }

  /**
   * Deletes every row `PUBLIC_COPY_ELIGIBLE_SQL` no longer admits, in
   * batches, then their objects (best effort: an object left behind has no
   * row and the orphan sweep reclaims it). Answers how many rows went.
   */
  async deleteIneligibleCopies(): Promise<number> {
    let removedCount = 0;
    for (;;) {
      const removedKeys = await this.deleteRows(
        `DELETE FROM "public_copies" WHERE "public_key" IN (
            SELECT "pc"."public_key" FROM "public_copies" "pc"
             WHERE NOT ${PUBLIC_COPY_ELIGIBLE_SQL}
             LIMIT ${PRUNE_BATCH_SIZE}
          ) RETURNING "public_key"`,
        [],
      );
      await this.deleteObjectsQuietly(removedKeys);
      removedCount += removedKeys.length;
      if (removedKeys.length < PRUNE_BATCH_SIZE) {
        return removedCount;
      }
    }
  }

  /**
   * The nightly prune. `@Cron` fires in every replica, so it is held to one
   * by a session-level `pg_try_advisory_lock` on a dedicated `QueryRunner`
   * (the `StudioMilestoneSweepService` pattern). Every failure is reported
   * and the scheduler sees none of them.
   */
  @Cron(CronExpression.EVERY_DAY_AT_3AM)
  async pruneIneligible(): Promise<void> {
    const lockRunner = this.dataSource.createQueryRunner();
    let hasLock = false;
    try {
      await lockRunner.connect();
      const lockRows = (await lockRunner.query(
        'SELECT pg_try_advisory_lock($1) AS locked',
        [PUBLIC_COPY_PRUNE_LOCK_KEY],
      )) as { locked: boolean }[];
      if (lockRows[0]?.locked !== true) {
        this.logger.debug(
          'Public copy prune skipped: another process holds the lock',
        );
        return;
      }
      hasLock = true;
      const removedCount = await this.deleteIneligibleCopies();
      if (removedCount > 0) {
        this.logger.log(`Public copy prune removed ${removedCount} copies`);
      }
    } catch (error) {
      reportBackgroundError(this.logger, 'public-copy-prune', error, {
        logErrorClassOnly: true,
      });
    } finally {
      try {
        if (hasLock) {
          await lockRunner.query('SELECT pg_advisory_unlock($1)', [
            PUBLIC_COPY_PRUNE_LOCK_KEY,
          ]);
        }
      } catch (error) {
        this.logger.warn(`Public copy prune unlock failed: ${String(error)}`);
      } finally {
        await lockRunner.release().catch((error: unknown) => {
          this.logger.warn(
            `Public copy prune connection release failed: ${String(error)}`,
          );
        });
      }
    }
  }

  // Inside one transaction: locks the target's row. A row already made from
  // `sourceValue` (a concurrent call recorded it first) is kept, so a copy of
  // the current source is never deleted. Else drops the row (keeping its key
  // for the object delete after commit) and records the fresh copy.
  private async replaceRow(
    manager: EntityManager,
    target: PublicCopyTarget,
    freshKey: string,
    sourceValue: string,
  ): Promise<RowReplacement> {
    const parameters = targetParameters(target);
    const lockedRows: { public_key: string; source_key: string }[] =
      await manager.query(
        `SELECT "public_key", "source_key" FROM "public_copies"
          WHERE ${TARGET_MATCH_SQL} FOR UPDATE`,
        parameters,
      );
    const currentCopy = lockedRows.find(
      (row) => row.source_key === sourceValue,
    );
    if (currentCopy !== undefined) {
      return { keptKey: currentCopy.public_key, replacedKeys: [] };
    }
    const removedRows: { public_key: string }[] = await manager.query(
      `WITH "removed" AS (
         DELETE FROM "public_copies" WHERE ${TARGET_MATCH_SQL}
         RETURNING "public_key"
       ) SELECT "public_key" FROM "removed"`,
      parameters,
    );
    await manager.query(
      `INSERT INTO "public_copies"
         ("public_key", "surface", "user_id", "community_id", "subprofile_id", "target_ref", "source_key")
       VALUES ($1, $2, $3::uuid, $4::uuid, $5::uuid, $6, $7)`,
      [freshKey, ...parameters, sourceValue],
    );
    return {
      keptKey: null,
      replacedKeys: removedRows.map((row) => row.public_key),
    };
  }

  // The stored copies of many targets in one query, by `targetIdentity`.
  // The join matches each target the way `UQ_public_copies_target` indexes
  // it, so every lookup uses that index.
  private async findCopies(
    targets: PublicCopyTarget[],
  ): Promise<Map<string, StoredPublicCopy>> {
    const columnsOfTargets = targets.map(targetColumns);
    const rows: {
      public_key: string;
      source_key: string;
      surface: string;
      user_ref: string;
      community_ref: string;
      subprofile_ref: string;
      target_ref: string;
    }[] = await this.dataSource.query(
      `SELECT "pc"."public_key", "pc"."source_key", "pc"."surface",
              "wanted"."user_ref", "wanted"."community_ref",
              "wanted"."subprofile_ref", "wanted"."target_ref"
         FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[])
           AS "wanted"("surface", "user_ref", "community_ref", "subprofile_ref", "target_ref")
         JOIN "public_copies" "pc"
           ON "pc"."surface" = "wanted"."surface"
          AND COALESCE("pc"."user_id"::text, '') = "wanted"."user_ref"
          AND COALESCE("pc"."community_id"::text, '') = "wanted"."community_ref"
          AND COALESCE("pc"."subprofile_id"::text, '') = "wanted"."subprofile_ref"
          AND COALESCE("pc"."target_ref", '') = "wanted"."target_ref"`,
      [
        columnsOfTargets.map((columns) => columns[0]),
        columnsOfTargets.map((columns) => columns[1]),
        columnsOfTargets.map((columns) => columns[2]),
        columnsOfTargets.map((columns) => columns[3]),
        columnsOfTargets.map((columns) => columns[4]),
      ],
    );
    const storedCopies = new Map<string, StoredPublicCopy>();
    for (const row of rows) {
      storedCopies.set(
        JSON.stringify([
          row.surface,
          row.user_ref,
          row.community_ref,
          row.subprofile_ref,
          row.target_ref,
        ]),
        { publicKey: row.public_key, sourceKey: row.source_key },
      );
    }
    return storedCopies;
  }

  // Whether copying `sourceValue` for `target` failed within the last
  // `FAILED_COPY_MEMORY_MILLISECONDS`. An expired entry is dropped.
  private hasRecentCopyFailure(
    target: PublicCopyTarget,
    sourceValue: string,
  ): boolean {
    const failureKey = copyFailureKey(target, sourceValue);
    const forgetAtMilliseconds = this.failedCopyExpiryByKey.get(failureKey);
    if (forgetAtMilliseconds === undefined) {
      return false;
    }
    if (forgetAtMilliseconds > Date.now()) {
      return true;
    }
    this.failedCopyExpiryByKey.delete(failureKey);
    return false;
  }

  // Remembers a failed copy, moving it to the newest place, and drops the
  // oldest entries past `FAILED_COPY_MEMORY_LIMIT`.
  private rememberCopyFailure(
    target: PublicCopyTarget,
    sourceValue: string,
  ): void {
    const failureKey = copyFailureKey(target, sourceValue);
    this.failedCopyExpiryByKey.delete(failureKey);
    this.failedCopyExpiryByKey.set(
      failureKey,
      Date.now() + FAILED_COPY_MEMORY_MILLISECONDS,
    );
    for (const oldestKey of this.failedCopyExpiryByKey.keys()) {
      if (this.failedCopyExpiryByKey.size <= FAILED_COPY_MEMORY_LIMIT) {
        break;
      }
      this.failedCopyExpiryByKey.delete(oldestKey);
    }
  }

  // Runs a `DELETE ... RETURNING "public_key"` wrapped in a CTE, so the
  // driver hands back plain rows (a bare DELETE answers `[rows, count]`).
  private async deleteRows(
    deleteSql: string,
    parameters: unknown[],
  ): Promise<string[]> {
    const rows: { public_key: string }[] = await this.dataSource.query(
      `WITH "removed" AS (${deleteSql}) SELECT "public_key" FROM "removed"`,
      parameters,
    );
    return rows.map((row) => row.public_key);
  }

  // Deletes copy objects whose rows are gone. A failure is reported: the
  // files route stopped serving the key with its row, and the orphan sweep
  // reclaims the object.
  private async deleteObjectsQuietly(publicKeys: string[]): Promise<void> {
    for (const publicKey of publicKeys) {
      try {
        await this.storage.deleteObjectByKey(publicKey);
      } catch (error) {
        reportBackgroundError(this.logger, 'public-copy-object-delete', error, {
          logErrorClassOnly: true,
        });
      }
    }
  }
}
