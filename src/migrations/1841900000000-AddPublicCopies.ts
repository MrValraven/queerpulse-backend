// PENDING: merging this migration runs it on the next deploy. Delete this line once it has run in production.
import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Members-only images: the registry of public copies.
 *
 * Every `/files/*` object is now served to signed-in active members only. A
 * surface a signed-out visitor may still open (an opt-in public profile, a
 * community teaser, an open persona page, a small public face) shows a copy
 * of its image under `public-copies/<uuid>/<uuid><ext>`, a key that names
 * nobody. This table records each live copy:
 * - `public_key`: the copy's bare key.
 * - `surface`: which public image slot it serves (`PublicCopySurface`).
 * - `user_id`, `community_id`, `subprofile_id`: the owner, each cascading on
 *   delete, so erasure and deletes take the rows along and the orphan sweep
 *   reclaims the objects.
 * - `target_ref`: the item, post, seat, contact, invite, quiz or preview id
 *   for surfaces with several images per owner.
 * - `source_key`: the raw column value copied. `GET /files/*` serves the copy
 *   only while that column still holds it and the surface is still public.
 *
 * `UQ_public_copies_target` keeps one live copy per target (nulls read as
 * empty text, so two rows with the same null columns still collide).
 *
 * This migration only adds the table. Copies are made lazily on the public
 * read path, and the backfill CLI (`public-copies-backfill-cli.ts`) makes
 * them ahead of time. `down` drops the table; the copied objects then go
 * with the next orphan sweep.
 */
export class AddPublicCopies1841900000000 implements MigrationInterface {
  name = 'AddPublicCopies1841900000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "public_copies" (
        "public_key" character varying NOT NULL,
        "surface" character varying(40) NOT NULL,
        "user_id" uuid,
        "community_id" uuid,
        "subprofile_id" uuid,
        "target_ref" character varying,
        "source_key" character varying NOT NULL,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_public_copies" PRIMARY KEY ("public_key")
      )
    `);
    await queryRunner.query(
      `CREATE INDEX "IDX_public_copies_user_id" ON "public_copies" ("user_id")`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_public_copies_community_id" ON "public_copies" ("community_id")`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_public_copies_subprofile_id" ON "public_copies" ("subprofile_id")`,
    );
    await queryRunner.query(`
      CREATE UNIQUE INDEX "UQ_public_copies_target" ON "public_copies" (
        "surface",
        (COALESCE("user_id"::text, '')),
        (COALESCE("community_id"::text, '')),
        (COALESCE("subprofile_id"::text, '')),
        (COALESCE("target_ref", ''))
      )
    `);
    await queryRunner.query(`
      ALTER TABLE "public_copies" ADD CONSTRAINT "FK_public_copies_user"
        FOREIGN KEY ("user_id") REFERENCES "users"("id")
        ON DELETE CASCADE
    `);
    await queryRunner.query(`
      ALTER TABLE "public_copies" ADD CONSTRAINT "FK_public_copies_community"
        FOREIGN KEY ("community_id") REFERENCES "communities"("id")
        ON DELETE CASCADE
    `);
    await queryRunner.query(`
      ALTER TABLE "public_copies" ADD CONSTRAINT "FK_public_copies_subprofile"
        FOREIGN KEY ("subprofile_id") REFERENCES "subprofiles"("id")
        ON DELETE CASCADE
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "public_copies"`);
  }
}
