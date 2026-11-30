// DO NOT RUN: authored for review only; the maintainer runs migrations.
import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * `communities.kind`: whether a row is a `community` or a `book_club`. Book
 * clubs share the table so the roster, privacy and moderation machinery stays
 * unchanged, while every community listing filters on the kind.
 *
 * The enum is created with its final two labels and never altered, so the
 * default migration transaction stays: there is no enum `ADD VALUE`, which
 * Postgres refuses inside a transaction block. `ADD ... DEFAULT` with a
 * constant default on PG11+ is catalog-only, so adding the NOT NULL column
 * rewrites nothing.
 *
 * The backfill converts every top-level community that carries the retired
 * `book-club` tag, the same predicate as `1821700000000-AddCommunityNowReading`
 * plus `parent_id IS NULL` (a space is never a book club). The same statement
 * removes the retired tag from `tags`, clears `allows_subcommunities` on the
 * converted rows, so an admin switch left on cannot open spaces under a book
 * club later, and clears `is_featured`, because a featured book club would
 * blank the communities hub hero, which lists communities only. A follow-up
 * statement removes the retired tag from spaces (rows with a `parent_id`):
 * spaces copied the tag from their parent, and a resave would fail the tag
 * validator. `down` re-adds the tag on book clubs but cannot restore the
 * cleared `allows_subcommunities` and `is_featured` flags, nor the tag on the
 * spaces, because the previous values are not recorded.
 *
 * The last `up` statement only reports: it counts spaces whose parent was just
 * converted, so the maintainer sees any space that now sits under a book club
 * in the migration output. It changes no row.
 *
 * No index is added on `kind`. Every listing combines `kind` with predicates
 * that are already indexed, and the choice of a `kind` index waits for an
 * EXPLAIN against real data.
 */
export class AddCommunityKind1841000000000 implements MigrationInterface {
  name = 'AddCommunityKind1841000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TYPE "communities_kind_enum" AS ENUM('community', 'book_club')`,
    );
    await queryRunner.query(
      `ALTER TABLE "communities" ADD "kind" "communities_kind_enum" NOT NULL DEFAULT 'community'`,
    );
    await queryRunner.query(
      `UPDATE "communities" SET "kind" = 'book_club', "tags" = array_remove("tags", 'book-club'), "allows_subcommunities" = false, "is_featured" = false WHERE 'book-club' = ANY("tags") AND "parent_id" IS NULL`,
    );
    await queryRunner.query(
      `UPDATE "communities" SET "tags" = array_remove("tags", 'book-club') WHERE 'book-club' = ANY("tags") AND "parent_id" IS NOT NULL`,
    );
    await queryRunner.query(
      `DO $$ DECLARE space_count integer; BEGIN SELECT count(*) INTO space_count FROM "communities" "space" JOIN "communities" "parent" ON "parent"."id" = "space"."parent_id" WHERE "parent"."kind" = 'book_club'; RAISE NOTICE 'AddCommunityKind: % spaces sit under a book club', space_count; END $$`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `UPDATE "communities" SET "tags" = array_append("tags", 'book-club') WHERE "kind" = 'book_club' AND NOT ('book-club' = ANY("tags"))`,
    );
    await queryRunner.query(`ALTER TABLE "communities" DROP COLUMN "kind"`);
    await queryRunner.query(`DROP TYPE "communities_kind_enum"`);
  }
}
