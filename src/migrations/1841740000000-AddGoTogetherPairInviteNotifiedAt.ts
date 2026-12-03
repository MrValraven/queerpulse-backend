// PENDING: merging this migration runs it on the next deploy. Delete this line once it has run in production.
import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * ENG-739. A Go together pair invite can sit dormant until the friend could
 * answer it (SEC-118), and the friend gets its notification once, when it
 * goes live. `event_match_entries.pair_invite_notified_at` records on the
 * inviter's entry that the notification went out.
 *
 * Every invite pending today was sent before dormant invites existed, so its
 * notification already went out at creation. Those rows are stamped with
 * their `updated_at`, so the reconcile sweep never sends them a second one.
 */
export class AddGoTogetherPairInviteNotifiedAt1841740000000 implements MigrationInterface {
  name = 'AddGoTogetherPairInviteNotifiedAt1841740000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "event_match_entries" ADD "pair_invite_notified_at" TIMESTAMP WITH TIME ZONE`,
    );
    await queryRunner.query(
      `UPDATE "event_match_entries" SET "pair_invite_notified_at" = "updated_at" WHERE "pair_status" = 'pending'`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "event_match_entries" DROP COLUMN "pair_invite_notified_at"`,
    );
  }
}
