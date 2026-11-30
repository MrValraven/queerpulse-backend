// DO NOT RUN: authored for review only; the maintainer runs migrations.
import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Member photo framing: `profiles.photo_framing` holds `{ focusX, focusY,
 * zoom }` for the tall portrait on the directory and feed cards. The column is
 * nullable and `NULL` means never framed (or reset by an avatar change), so
 * there is nothing to backfill, and adding a nullable column without a default
 * rewrites no existing rows.
 */
export class AddProfilePhotoFraming1841200000000 implements MigrationInterface {
  name = 'AddProfilePhotoFraming1841200000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "profiles" ADD COLUMN "photo_framing" jsonb NULL`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "profiles" DROP COLUMN "photo_framing"`,
    );
  }
}
