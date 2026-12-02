// PENDING: merging this migration runs it on the next deploy. Delete this line once it has run in production.
import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * SEC-112. `volunteer_team_invite` joins `notifications_type_enum`: the bell
 * row a member gets when a poster names them on a volunteering opportunity's
 * team. The schema change itself is `AddVolunteerTeamInviteConsent1841520000000`.
 *
 * TWO-PHASE / NON-TRANSACTIONAL, like every other `ADD VALUE` migration
 * here: a new label must be COMMITTED before any statement may use it, so
 * this opts out of the wrapping transaction (`transaction = false`, honoured
 * because `data-source.ts` sets `migrationsTransactionMode: 'each'`). Nothing
 * in this file uses the label, and `IF NOT EXISTS` keeps a re-run safe.
 */
export class AddVolunteerTeamInviteNotificationType1841520100000 implements MigrationInterface {
  name = 'AddVolunteerTeamInviteNotificationType1841520100000';

  transaction = false as const;

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TYPE "notifications_type_enum" ADD VALUE IF NOT EXISTS 'volunteer_team_invite'`,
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
