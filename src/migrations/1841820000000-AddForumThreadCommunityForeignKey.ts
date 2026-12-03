// PENDING: merging this migration runs it on the next deploy. Delete this line once it has run in production.
import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * ENG-745. `forum_thread.community_id` has carried no foreign key since
 * `1785903500000-AddForumThreadCommunityId`, so a community row removed by
 * hand left its threads pointing at nothing. The read gate now fails closed
 * on such a thread (`ForumThreadsService.isCommunityThreadHiddenFrom` and
 * `forumThreadCommunityOpenSql`); this adds the database half, so the row can
 * no longer go missing in the first place.
 *
 * ON DELETE RESTRICT. Deleting a community that still has threads is refused.
 * The two other behaviours are both worse here: CASCADE would delete every
 * thread and reply its members wrote, and SET NULL would turn a gated
 * community's threads into flat forum threads readable by every member. No
 * app path deletes a community today (archiving is the product's "gone"), so
 * the refusal only ever meets a hand-run data operation, which should stop
 * and decide what happens to the threads first. Same choice as
 * `FK_communities_parent` (`1821400000000-AddSubcommunities`).
 *
 * EXISTING ORPHANS. The constraint is added `NOT VALID`, which enforces it
 * for every new or changed `community_id` and for every later community
 * delete without checking the rows already there. It is then validated only
 * when no orphan exists, so the migration never fails on old data and never
 * deletes or reopens a thread. An orphan, if any, stays as it is (hidden by
 * the read gate from everyone but platform moderators) and the constraint
 * stays `NOT VALID` until someone resolves the orphans and runs
 * `ALTER TABLE "forum_thread" VALIDATE CONSTRAINT "FK_forum_thread_community_id"`.
 * Find them with:
 *
 *   SELECT "id", "slug", "community_id" FROM "forum_thread"
 *   WHERE "community_id" IS NOT NULL
 *     AND NOT EXISTS (
 *       SELECT 1 FROM "communities" WHERE "communities"."id" = "forum_thread"."community_id"
 *     );
 *
 * `IDX_forum_thread_community_id` already indexes the column (from the
 * migration that added it), so the RESTRICT check on a community delete is an
 * index lookup and no new index is needed. `NOT VALID` takes only a brief lock,
 * and `VALIDATE CONSTRAINT` does not block reads or writes on either table.
 */
export class AddForumThreadCommunityForeignKey1841820000000 implements MigrationInterface {
  name = 'AddForumThreadCommunityForeignKey1841820000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "forum_thread" ADD CONSTRAINT "FK_forum_thread_community_id"
        FOREIGN KEY ("community_id") REFERENCES "communities"("id")
        ON DELETE RESTRICT ON UPDATE NO ACTION
        NOT VALID
    `);
    const orphanRows = (await queryRunner.query(`
      SELECT EXISTS (
        SELECT 1 FROM "forum_thread" "thread"
        WHERE "thread"."community_id" IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM "communities" "community"
            WHERE "community"."id" = "thread"."community_id"
          )
      ) AS "has_orphans"
    `)) as Array<{ has_orphans: boolean }>;
    const hasOrphans = orphanRows[0]?.has_orphans === true;
    if (!hasOrphans) {
      await queryRunner.query(
        `ALTER TABLE "forum_thread" VALIDATE CONSTRAINT "FK_forum_thread_community_id"`,
      );
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "forum_thread" DROP CONSTRAINT "FK_forum_thread_community_id"`,
    );
  }
}
