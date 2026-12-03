// PENDING: merging this migration runs it on the next deploy. Delete this line once it has run in production.
import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Allows `cinema_video_no_picture` in `cinema_submissions.video_failure_reason`.
 *
 * A submission's film file is refused once Mux reports the asset ready with no
 * video track (an audio-only file declared as video): the asset is deleted at
 * Mux and the file fails with this reason, the same way a film over 4 hours
 * fails with `cinema_video_too_long`. The CHECK constraint from
 * `1841400000000-AddCinemaFollowups` is dropped and added again with the new
 * value; no row changes on the way up.
 *
 * `down()` first moves every `cinema_video_no_picture` row to
 * `cinema_video_processing_failed` (the closest reason the old list knows,
 * and its copy still asks the filmmaker for a new file), then restores the
 * old list. That rewrite is the one lossy step of this migration.
 */
export class AllowCinemaVideoNoPictureReason1841830000000 implements MigrationInterface {
  name = 'AllowCinemaVideoNoPictureReason1841830000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "cinema_submissions" DROP CONSTRAINT "CHK_cinema_submissions_video_failure_reason"`,
    );
    await queryRunner.query(
      `ALTER TABLE "cinema_submissions" ADD CONSTRAINT "CHK_cinema_submissions_video_failure_reason"
        CHECK ("video_failure_reason" IS NULL OR "video_failure_reason" IN ('cinema_video_too_long','cinema_video_upload_expired','cinema_video_upload_failed','cinema_video_processing_failed','cinema_video_no_picture'))`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `UPDATE "cinema_submissions" SET "video_failure_reason" = 'cinema_video_processing_failed' WHERE "video_failure_reason" = 'cinema_video_no_picture'`,
    );
    await queryRunner.query(
      `ALTER TABLE "cinema_submissions" DROP CONSTRAINT "CHK_cinema_submissions_video_failure_reason"`,
    );
    await queryRunner.query(
      `ALTER TABLE "cinema_submissions" ADD CONSTRAINT "CHK_cinema_submissions_video_failure_reason"
        CHECK ("video_failure_reason" IS NULL OR "video_failure_reason" IN ('cinema_video_too_long','cinema_video_upload_expired','cinema_video_upload_failed','cinema_video_processing_failed'))`,
    );
  }
}
