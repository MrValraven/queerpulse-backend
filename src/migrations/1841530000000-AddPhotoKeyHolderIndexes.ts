// PENDING: merging this migration runs it on the next deploy. Delete this line once it has run in production.
import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Indexes behind the raw key route's holder lookups (SEC-124, SEC-125 in
 * `FilesController.serve`). A raw `/files/<key>` request by someone who is
 * not the uploader now asks which rows store that key, so a taken-down
 * surface stops serving its photo. Each lookup is an equality on a column
 * that most rows leave empty, so each index is partial on the rows that
 * carry a value, and stays small.
 *
 * - `IDX_community_posts_image`: `findCommunityPostPhotoKeyHolders` reads
 *   `community_posts.image = $1` for every raw `work/...` or
 *   `forum-photos/...` key a non-uploader requests. Community posts render
 *   their photo by raw key, so this runs on ordinary board reads, and
 *   `community_posts` is one of the largest member-written tables.
 * - `IDX_events_cover_image_url`: `findRowPhotoKeyState` reads
 *   `events.cover_image_url = $1` for every raw event, community and listing
 *   photo key. `events` grows with every event ever created.
 * - `IDX_communities_cover_image_url` and `IDX_communities_avatar_image_url`:
 *   the same lookup reads both community columns, combined with a BitmapOr.
 *   It runs for every raw event, community and listing photo key (the admin
 *   landing picker still renders a community cover by raw key), and one
 *   small index per column keeps it off a scan of every community and
 *   space.
 * - `IDX_listing_reviews_photo`: the listing kinds also read
 *   `listing_reviews.photo = $1`. A review without a photo stores `''`
 *   (the column is NOT NULL), so the index is partial on `photo <> ''`.
 *
 * The listing jsonb slots (gallery, cover, shop items, menu) get no index
 * here: `listings` is a small curated directory, the lookup runs only for
 * the listing kinds, and an index per jsonb slot would cost every listing
 * write for a rare read.
 *
 * Each query repeats its index's predicate (`IS NOT NULL`, `<> ''`), since
 * the planner cannot infer it from an equality on a bound parameter.
 *
 * These tables carry production traffic, so a blocking build is not
 * acceptable. `CREATE INDEX CONCURRENTLY` cannot run inside a transaction
 * block; this migration runs on its own with `transaction = false` (honoured
 * because `src/data-source.ts` sets `migrationsTransactionMode: 'each'`).
 */
export class AddPhotoKeyHolderIndexes1841530000000 implements MigrationInterface {
  name = 'AddPhotoKeyHolderIndexes1841530000000';

  // Runs outside a transaction for `CREATE INDEX CONCURRENTLY`.
  // Re-runnability comes from the deploy preflight dropping invalid indexes;
  // `IF NOT EXISTS` is forbidden here because it hides schema drift.
  transaction = false as const;

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE INDEX CONCURRENTLY "IDX_community_posts_image" ON "community_posts" ("image") WHERE "image" IS NOT NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX CONCURRENTLY "IDX_events_cover_image_url" ON "events" ("cover_image_url") WHERE "cover_image_url" IS NOT NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX CONCURRENTLY "IDX_communities_cover_image_url" ON "communities" ("cover_image_url") WHERE "cover_image_url" IS NOT NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX CONCURRENTLY "IDX_communities_avatar_image_url" ON "communities" ("avatar_image_url") WHERE "avatar_image_url" IS NOT NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX CONCURRENTLY "IDX_listing_reviews_photo" ON "listing_reviews" ("photo") WHERE "photo" <> ''`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX CONCURRENTLY "IDX_listing_reviews_photo"`,
    );
    await queryRunner.query(
      `DROP INDEX CONCURRENTLY "IDX_communities_avatar_image_url"`,
    );
    await queryRunner.query(
      `DROP INDEX CONCURRENTLY "IDX_communities_cover_image_url"`,
    );
    await queryRunner.query(
      `DROP INDEX CONCURRENTLY "IDX_events_cover_image_url"`,
    );
    await queryRunner.query(
      `DROP INDEX CONCURRENTLY "IDX_community_posts_image"`,
    );
  }
}
