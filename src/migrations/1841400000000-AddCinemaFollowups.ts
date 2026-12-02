// PENDING: merging this migration runs it on the next deploy. Delete this line once it has run in production.
import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Cinema follow-ups schema, in the order `up()` runs it.
 *
 * 1. `cinema_access_requests.is_from_invite` marks a request that arrived
 *    through a member invite, so staff can tell it apart in the queue.
 * 2. `cinema_titles.first_published_at` keeps the first time a film went live
 *    (backfilled from `published_at`) and its partial index orders the
 *    "new films" feed card and the persona films list.
 * 3. `cinema_submissions` gains the film-file columns (video status and
 *    failure reason, the three Mux ids, the replaced asset id, duration,
 *    aspect ratio, last event time) with their CHECK constraints and the two
 *    unique indexes that route a Mux webhook to exactly one submission.
 * 4. `screener_url` becomes nullable, because a submission can carry a film
 *    file instead of a screener link (`CHK_cinema_submissions_screener_https`
 *    stays; a NULL passes it).
 * 5. Two partial indexes serve the sweep of stuck uploads and the cleanup of
 *    Mux assets held by declined or withdrawn submissions.
 *
 * Mux ids and upload URLs are private and never logged.
 */
export class AddCinemaFollowups1841400000000 implements MigrationInterface {
  name = 'AddCinemaFollowups1841400000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "cinema_access_requests" ADD "is_from_invite" boolean NOT NULL DEFAULT false`,
    );

    await queryRunner.query(
      `ALTER TABLE "cinema_titles" ADD "first_published_at" TIMESTAMP WITH TIME ZONE`,
    );
    await queryRunner.query(
      `UPDATE "cinema_titles" SET "first_published_at" = "published_at" WHERE "published_at" IS NOT NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_cinema_titles_first_published_at" ON "cinema_titles" ("first_published_at" DESC, "id" DESC) WHERE "first_published_at" IS NOT NULL`,
    );

    await queryRunner.query(
      `ALTER TABLE "cinema_submissions" ADD "video_status" character varying(16) NOT NULL DEFAULT 'none'`,
    );
    await queryRunner.query(
      `ALTER TABLE "cinema_submissions" ADD "video_failure_reason" character varying(48)`,
    );
    await queryRunner.query(
      `ALTER TABLE "cinema_submissions" ADD "mux_upload_id" character varying`,
    );
    await queryRunner.query(
      `ALTER TABLE "cinema_submissions" ADD "mux_asset_id" character varying`,
    );
    await queryRunner.query(
      `ALTER TABLE "cinema_submissions" ADD "mux_playback_id" character varying`,
    );
    await queryRunner.query(
      `ALTER TABLE "cinema_submissions" ADD "replaced_mux_asset_id" character varying`,
    );
    await queryRunner.query(
      `ALTER TABLE "cinema_submissions" ADD "video_duration_seconds" integer`,
    );
    await queryRunner.query(
      `ALTER TABLE "cinema_submissions" ADD "video_aspect_ratio" character varying`,
    );
    await queryRunner.query(
      `ALTER TABLE "cinema_submissions" ADD "video_last_event_at" TIMESTAMP WITH TIME ZONE`,
    );
    await queryRunner.query(
      `ALTER TABLE "cinema_submissions" ALTER COLUMN "screener_url" DROP NOT NULL`,
    );

    await queryRunner.query(
      `ALTER TABLE "cinema_submissions" ADD CONSTRAINT "CHK_cinema_submissions_video_status"
        CHECK ("video_status" IN ('none','awaiting_upload','processing','ready','failed'))`,
    );
    await queryRunner.query(
      `ALTER TABLE "cinema_submissions" ADD CONSTRAINT "CHK_cinema_submissions_video_failure_reason"
        CHECK ("video_failure_reason" IS NULL OR "video_failure_reason" IN ('cinema_video_too_long','cinema_video_upload_expired','cinema_video_upload_failed','cinema_video_processing_failed'))`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "UQ_cinema_submissions_mux_upload_id" ON "cinema_submissions" ("mux_upload_id") WHERE "mux_upload_id" IS NOT NULL`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "UQ_cinema_submissions_mux_asset_id" ON "cinema_submissions" ("mux_asset_id") WHERE "mux_asset_id" IS NOT NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_cinema_submissions_video_sweep" ON "cinema_submissions" ("video_last_event_at")
        WHERE "video_status" IN ('awaiting_upload','processing')`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_cinema_submissions_closed_assets" ON "cinema_submissions" ("id")
        WHERE "status" IN ('declined','withdrawn') AND ("mux_upload_id" IS NOT NULL OR "mux_asset_id" IS NOT NULL OR "replaced_mux_asset_id" IS NOT NULL)`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX "public"."IDX_cinema_submissions_closed_assets"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."IDX_cinema_submissions_video_sweep"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."UQ_cinema_submissions_mux_asset_id"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."UQ_cinema_submissions_mux_upload_id"`,
    );
    await queryRunner.query(
      `ALTER TABLE "cinema_submissions" DROP CONSTRAINT "CHK_cinema_submissions_video_failure_reason"`,
    );
    await queryRunner.query(
      `ALTER TABLE "cinema_submissions" DROP CONSTRAINT "CHK_cinema_submissions_video_status"`,
    );

    const submissionsWithoutScreener = (await queryRunner.query(
      `SELECT 1 FROM "cinema_submissions" WHERE "screener_url" IS NULL LIMIT 1`,
    )) as unknown[];
    if (submissionsWithoutScreener.length > 0) {
      throw new Error(
        'Irreversible: some submissions have no screener link (they sent a film file instead).',
      );
    }
    await queryRunner.query(
      `ALTER TABLE "cinema_submissions" ALTER COLUMN "screener_url" SET NOT NULL`,
    );

    await queryRunner.query(
      `ALTER TABLE "cinema_submissions" DROP COLUMN "video_last_event_at"`,
    );
    await queryRunner.query(
      `ALTER TABLE "cinema_submissions" DROP COLUMN "video_aspect_ratio"`,
    );
    await queryRunner.query(
      `ALTER TABLE "cinema_submissions" DROP COLUMN "video_duration_seconds"`,
    );
    await queryRunner.query(
      `ALTER TABLE "cinema_submissions" DROP COLUMN "replaced_mux_asset_id"`,
    );
    await queryRunner.query(
      `ALTER TABLE "cinema_submissions" DROP COLUMN "mux_playback_id"`,
    );
    await queryRunner.query(
      `ALTER TABLE "cinema_submissions" DROP COLUMN "mux_asset_id"`,
    );
    await queryRunner.query(
      `ALTER TABLE "cinema_submissions" DROP COLUMN "mux_upload_id"`,
    );
    await queryRunner.query(
      `ALTER TABLE "cinema_submissions" DROP COLUMN "video_failure_reason"`,
    );
    await queryRunner.query(
      `ALTER TABLE "cinema_submissions" DROP COLUMN "video_status"`,
    );

    await queryRunner.query(
      `DROP INDEX "public"."IDX_cinema_titles_first_published_at"`,
    );
    await queryRunner.query(
      `ALTER TABLE "cinema_titles" DROP COLUMN "first_published_at"`,
    );

    await queryRunner.query(
      `ALTER TABLE "cinema_access_requests" DROP COLUMN "is_from_invite"`,
    );
  }
}
