// PENDING: merging this migration runs it on the next deploy. Delete this line once it has run in production.
import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Indexes behind the nightly refresh-token purge
 * (`AuthMaintenanceService.purgeExpiredRefreshTokens`, ENG-728).
 *
 * The purge deletes rows matching `expires_at < cutoff OR revoked_at < cutoff`
 * in batches, each batch choosing its ids with a subselect. Before this
 * migration `refresh_tokens` had indexes on `user_id`, `family_id` and
 * `token_hash` only, so every batch read the whole table.
 *
 * - `IDX_refresh_tokens_expires_at` serves the `expires_at < cutoff` branch.
 *   Every row has an expiry, so it is a plain btree.
 * - `IDX_refresh_tokens_revoked_at` serves the `revoked_at < cutoff` branch.
 *   Live tokens carry a NULL `revoked_at`, and `revoked_at < cutoff` is never
 *   true for them, so the index is partial on `revoked_at IS NOT NULL`. The
 *   planner combines the two with a BitmapOr.
 * - `IDX_refresh_tokens_replaced_by` serves the self-referencing
 *   `FK_refresh_tokens_replaced_by` (ON DELETE SET NULL). Deferring the
 *   constraint does not defer its referential action, so every deleted row
 *   runs `UPDATE ... SET replaced_by = NULL WHERE replaced_by = $1`
 *   immediately, which scanned the table once per deleted row. Only rotated
 *   rows carry a successor, and `replaced_by = $1` implies the column is not
 *   NULL, so the index is partial on `replaced_by IS NOT NULL`.
 *
 * `refresh_tokens` is written on every sign-in and every refresh, so a blocking
 * build is not acceptable. `CREATE INDEX CONCURRENTLY` cannot run inside a
 * transaction block; this migration runs on its own with `transaction = false`
 * (honoured because `src/data-source.ts` sets `migrationsTransactionMode:
 * 'each'`).
 *
 * No matching `@Index` decorator is added to the entity: TypeORM's decorator
 * cannot express a partial predicate, so these indexes live in this migration
 * alone (same arrangement as `IDX_subprofile_items_credited_recent`).
 */
export class AddRefreshTokenPurgeIndexes1841560000000 implements MigrationInterface {
  name = 'AddRefreshTokenPurgeIndexes1841560000000';

  // Runs outside a transaction for `CREATE INDEX CONCURRENTLY`.
  // Re-runnability comes from the deploy preflight dropping invalid indexes;
  // `IF NOT EXISTS` is forbidden here because it hides schema drift.
  transaction = false as const;

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE INDEX CONCURRENTLY "IDX_refresh_tokens_expires_at" ON "refresh_tokens" ("expires_at")`,
    );
    await queryRunner.query(
      `CREATE INDEX CONCURRENTLY "IDX_refresh_tokens_revoked_at" ON "refresh_tokens" ("revoked_at") WHERE "revoked_at" IS NOT NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX CONCURRENTLY "IDX_refresh_tokens_replaced_by" ON "refresh_tokens" ("replaced_by") WHERE "replaced_by" IS NOT NULL`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX CONCURRENTLY "IDX_refresh_tokens_replaced_by"`,
    );
    await queryRunner.query(
      `DROP INDEX CONCURRENTLY "IDX_refresh_tokens_revoked_at"`,
    );
    await queryRunner.query(
      `DROP INDEX CONCURRENTLY "IDX_refresh_tokens_expires_at"`,
    );
  }
}
