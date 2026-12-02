// PENDING: merging this migration runs it on the next deploy. Delete this line once it has run in production.
import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * SEC-112. Naming a member on a volunteering opportunity's team becomes an
 * invite they answer. `volunteer_opportunity_team` gains a `status`:
 * `invited` (named and waiting on an answer, never shown publicly), `accepted` (shown in
 * "Who's already in") and `declined` (said no or left; kept so a later save
 * cannot re-invite them).
 *
 * EVERY EXISTING ROW BECOMES `invited`. Those rows were written without the
 * member's consent, so they leave public view until the member accepts. The
 * column default does this for every row in one step.
 *
 * varchar under a CHECK, matching how the entity maps it, so a later status
 * needs no two-phase `ADD VALUE` migration. No new FK: the inviter is always
 * the opportunity's poster, already on `volunteer_opportunities.poster_id`.
 *
 * The composite index serves the invitee's "my pending invites" read
 * (`user_id` + `status`); the existing single-column `user_id` index stays for
 * the erasure cascade and the data export.
 */
export class AddVolunteerTeamInviteConsent1841520000000 implements MigrationInterface {
  name = 'AddVolunteerTeamInviteConsent1841520000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "volunteer_opportunity_team" ADD "status" character varying(16) NOT NULL DEFAULT 'invited'`,
    );
    await queryRunner.query(
      `ALTER TABLE "volunteer_opportunity_team" ADD CONSTRAINT "CK_volunteer_opportunity_team_status" CHECK ("status" IN ('invited', 'accepted', 'declined'))`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_volunteer_opportunity_team_user_id_status" ON "volunteer_opportunity_team" ("user_id", "status")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX "public"."IDX_volunteer_opportunity_team_user_id_status"`,
    );
    await queryRunner.query(
      `ALTER TABLE "volunteer_opportunity_team" DROP CONSTRAINT "CK_volunteer_opportunity_team_status"`,
    );
    await queryRunner.query(
      `ALTER TABLE "volunteer_opportunity_team" DROP COLUMN "status"`,
    );
  }
}
