// PENDING: merging this migration runs it on the next deploy. Delete this line once it has run in production.
import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * ENG-740. `volunteer_team_accepted`, `volunteer_team_declined` and
 * `volunteer_team_left` join `notifications_type_enum`: the bell rows a
 * volunteering poster gets when someone they named on the team answers the
 * invite or leaves the team.
 *
 * TWO-PHASE / NON-TRANSACTIONAL, like every other `ADD VALUE` migration
 * here: a new label must be COMMITTED before any statement may use it, so
 * this opts out of the wrapping transaction (`transaction = false`, honoured
 * because `data-source.ts` sets `migrationsTransactionMode: 'each'`). Nothing
 * in this file uses the labels, and `IF NOT EXISTS` keeps a re-run safe.
 */
export class AddVolunteerTeamAnswerNotificationTypes1841740100000 implements MigrationInterface {
  name = 'AddVolunteerTeamAnswerNotificationTypes1841740100000';

  transaction = false as const;

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TYPE "notifications_type_enum" ADD VALUE IF NOT EXISTS 'volunteer_team_accepted'`,
    );
    await queryRunner.query(
      `ALTER TYPE "notifications_type_enum" ADD VALUE IF NOT EXISTS 'volunteer_team_declined'`,
    );
    await queryRunner.query(
      `ALTER TYPE "notifications_type_enum" ADD VALUE IF NOT EXISTS 'volunteer_team_left'`,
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
