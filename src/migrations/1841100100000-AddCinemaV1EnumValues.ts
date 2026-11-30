// DO NOT RUN: authored for review only; the maintainer runs migrations.
import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Cinema v1 enum labels: `cinema_title` joins `reports_subject_type_enum`
 * (members report a film), and `cinema_access_granted`,
 * `cinema_submission_decided` and `cinema_credited` join
 * `notifications_type_enum`. `saved_item_subject_type_enum` already holds
 * `film`, so saved films need no label here. The tables and columns are in
 * `AddCinemaV1_1841100000000`.
 *
 * TWO-PHASE / NON-TRANSACTIONAL, like every other `ADD VALUE` migration
 * here: a new label must be COMMITTED before any statement may use it, so
 * this opts out of the wrapping transaction (`transaction = false`, honoured
 * because `data-source.ts` sets `migrationsTransactionMode: 'each'`). Nothing
 * in this file uses the labels, and `IF NOT EXISTS` keeps a re-run safe.
 */
export class AddCinemaV1EnumValues1841100100000 implements MigrationInterface {
  name = 'AddCinemaV1EnumValues1841100100000';

  transaction = false as const;

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TYPE "reports_subject_type_enum" ADD VALUE IF NOT EXISTS 'cinema_title'`,
    );
    await queryRunner.query(
      `ALTER TYPE "notifications_type_enum" ADD VALUE IF NOT EXISTS 'cinema_access_granted'`,
    );
    await queryRunner.query(
      `ALTER TYPE "notifications_type_enum" ADD VALUE IF NOT EXISTS 'cinema_submission_decided'`,
    );
    await queryRunner.query(
      `ALTER TYPE "notifications_type_enum" ADD VALUE IF NOT EXISTS 'cinema_credited'`,
    );
  }

  public async down(): Promise<void> {
    // Not reversible: Postgres cannot drop an enum value. Fails loudly so the
    // ledger row stays.
    throw new Error(
      'Irreversible: Postgres cannot drop an enum value. Restore from a backup instead.',
    );
  }
}
