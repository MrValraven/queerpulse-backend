// PENDING: merging this migration runs it on the next deploy. Delete this line once it has run in production.
import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * ENG-716: `landing_feature.created_by` may hold NULL.
 *
 * The column names the staff member who created a homepage slot and has no FK
 * to `users`, so erasing that staff member left their id on every slot they
 * made. The erasure processor now sets it to NULL
 * (`CLEAR_ERASED_STAFF_LANDING_CREATOR_SQL`), which needs the NOT NULL gone.
 * NULL reads as "creator unknown"; no code reads the column back.
 *
 * `down()` restores NOT NULL. Slots whose creator was erased get the nil uuid
 * first (the same placeholder erasure uses for an erased sender), so the
 * slots themselves survive the rollback and still name nobody.
 */
export class NullableLandingFeatureCreatedBy1841540000000 implements MigrationInterface {
  name = 'NullableLandingFeatureCreatedBy1841540000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "landing_feature" ALTER COLUMN "created_by" DROP NOT NULL`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `UPDATE "landing_feature" SET "created_by" = '00000000-0000-0000-0000-000000000000' WHERE "created_by" IS NULL`,
    );
    await queryRunner.query(
      `ALTER TABLE "landing_feature" ALTER COLUMN "created_by" SET NOT NULL`,
    );
  }
}
