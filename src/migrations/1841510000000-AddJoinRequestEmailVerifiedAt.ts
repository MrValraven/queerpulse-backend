// PENDING: merging this migration runs it on the next deploy. Delete this line once it has run in production.
import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * SEC-157. Marks which join requests carry an address the applicant proved
 * they hold, and gives the address's real owner a way past a row filed in
 * their name before that proof existed.
 *
 * 1. `join_requests.email_verified_at` (timestamptz, nullable). The email-code
 *    filing route (`POST /auth/email-code/join-request/verify`, SEC-10) stamps
 *    it through `JoinRequestsService.submit`. THE BACKFILL IS THE NULL DEFAULT:
 *    every row that exists when this runs was filed before SEC-10, with an
 *    address nobody proved, so every one of them stays NULL (unverified) by
 *    construction and no UPDATE is needed. Nothing may ever backfill a past
 *    row to verified: no record says who held that inbox.
 *
 * 2. `superseded` on `join_requests_status_enum`. When the real owner files
 *    through the email-code flow while an unverified row for the same address
 *    is still pending, `submit` closes that row with this status in the same
 *    transaction as the new insert. None of the four existing statuses fits:
 *    `declined` and `approved` would record a reviewer decision nobody made,
 *    and `waitlisted` is an open state the queue still acts on. The new status
 *    is terminal, and `UQ_join_requests_pending_email` (`WHERE status =
 *    'pending'`) stops covering the closed row, so the insert beside it does
 *    not collide.
 *
 * `ALTER TYPE ... ADD VALUE` is safe in this transaction for the reason
 * `AddJoinRequestWaitlistedStatus1790100000000` gives: `src/data-source.ts`
 * sets `migrationsTransactionMode: 'each'`, and nothing in `up()` writes or
 * compares the new label. It is first used at runtime, in a later transaction.
 *
 * `down()` drops the column. Postgres has no `DROP VALUE`, so the `superseded`
 * label stays on the type; any row already closed with it keeps it, and code
 * from before this migration reads such a row through its default branches
 * (the applicant's status page says "under review").
 */
export class AddJoinRequestEmailVerifiedAt1841510000000 implements MigrationInterface {
  name = 'AddJoinRequestEmailVerifiedAt1841510000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "join_requests" ADD "email_verified_at" TIMESTAMP WITH TIME ZONE`,
    );
    await queryRunner.query(
      `ALTER TYPE "join_requests_status_enum" ADD VALUE 'superseded'`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "join_requests" DROP COLUMN "email_verified_at"`,
    );
  }
}
