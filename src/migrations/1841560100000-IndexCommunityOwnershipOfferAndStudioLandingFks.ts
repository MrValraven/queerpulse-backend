// PENDING: merging this migration runs it on the next deploy. Delete this line once it has run in production.
import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Indexes the foreign-key columns that had no index leading with them
 * (ENG-733). Without one, deleting or re-keying the referenced row (a user
 * account deletion, a community or track deletion) makes Postgres scan the
 * whole referencing table to run the ON DELETE action for every parent row.
 *
 * `community_ownership_offers` (1840820000000):
 * - `community_id`: the only index on it is the partial unique
 *   `UQ_community_ownership_offers_open` (`status = 'offered'`), which cannot
 *   find accepted, declined or expired offers for the CASCADE.
 * - `offered_by_user_id`, `from_owner_id`: ON DELETE SET NULL to `users`.
 * - `offeree_id` is already covered by the leading column of
 *   `IDX_community_ownership_offers_offeree_id_status`.
 *
 * Studio landing v2 (1838100000000):
 * - `studio_landing_previews.track_id`: the only index is the partial unique
 *   `UQ_studio_landing_previews_open_track` (pending or approved), so the
 *   CASCADE from `studio_tracks` could not find declined or withdrawn rows.
 * - `studio_landing_previews.requested_by_id`, `decided_by_id`,
 *   `studio_landing_artist_cards.created_by_id`,
 *   `studio_landing_photos.updated_by_id`,
 *   `studio_founding_artists.added_by_id` and
 *   `studio_landing_settings.updated_by_id`: staff audit columns, ON DELETE
 *   SET NULL to `users`. The photo and settings tables hold one or two rows,
 *   so their indexes cost nothing and keep every FK in the file indexed.
 * - `subprofile_id` on the artist cards and founding artists, and `user_id` on
 *   `studio_access_requests`, are covered by their unique constraints.
 *
 * Audit columns are mostly NULL, so their indexes are partial on
 * `IS NOT NULL`; the FK action's `col = $1` lookup implies that predicate.
 *
 * `CREATE INDEX CONCURRENTLY` cannot run inside a transaction block, so this
 * migration runs on its own with `transaction = false` (honoured because
 * `src/data-source.ts` sets `migrationsTransactionMode: 'each'`). The
 * ownership-offer table is created by 1840820000000, which runs first by
 * timestamp order.
 */
export class IndexCommunityOwnershipOfferAndStudioLandingFks1841560100000 implements MigrationInterface {
  name = 'IndexCommunityOwnershipOfferAndStudioLandingFks1841560100000';

  // Runs outside a transaction for `CREATE INDEX CONCURRENTLY`.
  // Re-runnability comes from the deploy preflight dropping invalid indexes;
  // `IF NOT EXISTS` is forbidden here because it hides schema drift.
  transaction = false as const;

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE INDEX CONCURRENTLY "IDX_community_ownership_offers_community_id" ON "community_ownership_offers" ("community_id")`,
    );
    await queryRunner.query(
      `CREATE INDEX CONCURRENTLY "IDX_community_ownership_offers_offered_by_user_id" ON "community_ownership_offers" ("offered_by_user_id") WHERE "offered_by_user_id" IS NOT NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX CONCURRENTLY "IDX_community_ownership_offers_from_owner_id" ON "community_ownership_offers" ("from_owner_id") WHERE "from_owner_id" IS NOT NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX CONCURRENTLY "IDX_studio_landing_previews_track_id" ON "studio_landing_previews" ("track_id")`,
    );
    await queryRunner.query(
      `CREATE INDEX CONCURRENTLY "IDX_studio_landing_previews_requested_by_id" ON "studio_landing_previews" ("requested_by_id") WHERE "requested_by_id" IS NOT NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX CONCURRENTLY "IDX_studio_landing_previews_decided_by_id" ON "studio_landing_previews" ("decided_by_id") WHERE "decided_by_id" IS NOT NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX CONCURRENTLY "IDX_studio_landing_artist_cards_created_by_id" ON "studio_landing_artist_cards" ("created_by_id") WHERE "created_by_id" IS NOT NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX CONCURRENTLY "IDX_studio_landing_photos_updated_by_id" ON "studio_landing_photos" ("updated_by_id") WHERE "updated_by_id" IS NOT NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX CONCURRENTLY "IDX_studio_founding_artists_added_by_id" ON "studio_founding_artists" ("added_by_id") WHERE "added_by_id" IS NOT NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX CONCURRENTLY "IDX_studio_landing_settings_updated_by_id" ON "studio_landing_settings" ("updated_by_id") WHERE "updated_by_id" IS NOT NULL`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX CONCURRENTLY "IDX_studio_landing_settings_updated_by_id"`,
    );
    await queryRunner.query(
      `DROP INDEX CONCURRENTLY "IDX_studio_founding_artists_added_by_id"`,
    );
    await queryRunner.query(
      `DROP INDEX CONCURRENTLY "IDX_studio_landing_photos_updated_by_id"`,
    );
    await queryRunner.query(
      `DROP INDEX CONCURRENTLY "IDX_studio_landing_artist_cards_created_by_id"`,
    );
    await queryRunner.query(
      `DROP INDEX CONCURRENTLY "IDX_studio_landing_previews_decided_by_id"`,
    );
    await queryRunner.query(
      `DROP INDEX CONCURRENTLY "IDX_studio_landing_previews_requested_by_id"`,
    );
    await queryRunner.query(
      `DROP INDEX CONCURRENTLY "IDX_studio_landing_previews_track_id"`,
    );
    await queryRunner.query(
      `DROP INDEX CONCURRENTLY "IDX_community_ownership_offers_from_owner_id"`,
    );
    await queryRunner.query(
      `DROP INDEX CONCURRENTLY "IDX_community_ownership_offers_offered_by_user_id"`,
    );
    await queryRunner.query(
      `DROP INDEX CONCURRENTLY "IDX_community_ownership_offers_community_id"`,
    );
  }
}
