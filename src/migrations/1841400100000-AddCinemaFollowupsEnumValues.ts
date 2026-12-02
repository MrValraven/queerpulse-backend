// PENDING: merging this migration runs it on the next deploy. Delete this line once it has run in production.
import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Cinema follow-ups enum label: `cinema` joins
 * `feed_source_mutes_source_kind_enum`, so a member can turn down the Cinema
 * "new films" card in their feed. The sentinel source id is
 * `CINEMA_FEED_SOURCE_ID`. The tables and columns are in
 * `AddCinemaFollowups1841400000000`.
 *
 * TWO-PHASE / NON-TRANSACTIONAL, like every other `ADD VALUE` migration
 * here: a new label must be COMMITTED before any statement may use it, so
 * this opts out of the wrapping transaction (`transaction = false`, honoured
 * because `data-source.ts` sets `migrationsTransactionMode: 'each'`). Nothing
 * in this file uses the label, and `IF NOT EXISTS` keeps a re-run safe.
 */
export class AddCinemaFollowupsEnumValues1841400100000 implements MigrationInterface {
  name = 'AddCinemaFollowupsEnumValues1841400100000';

  transaction = false as const;

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TYPE "feed_source_mutes_source_kind_enum" ADD VALUE IF NOT EXISTS 'cinema'`,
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
