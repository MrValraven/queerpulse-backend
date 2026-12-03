// PENDING: merging this migration runs it on the next deploy. Delete this line once it has run in production.
import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * ENG-447 for the keys Cinema v1 and the public copies registry added.
 *
 * An unlink re-keys a persona with a single `UPDATE ... SET "id"`, which
 * Postgres only allows while every foreign key to `subprofiles.id` cascades
 * on update. `1841100000000-AddCinemaV1` declared five persona keys with
 * `ON UPDATE NO ACTION` and `1841900000000-AddPublicCopies` declared one with
 * no update action, so unlinking a persona that is credited on a film, curates
 * a collection or a programme pick, submitted a film or has a public copy of
 * its image fails.
 *
 * `up` re-creates each of the six keys with its name, column and `ON DELETE`
 * action unchanged, adding `ON UPDATE CASCADE`. `down` re-creates them as
 * those two migrations declared them.
 */
export class CascadeCinemaAndPublicCopyPersonaKeys1841910000000 implements MigrationInterface {
  name = 'CascadeCinemaAndPublicCopyPersonaKeys1841910000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "cinema_title_credits" DROP CONSTRAINT "FK_cinema_title_credits_persona"`,
    );
    await queryRunner.query(
      `ALTER TABLE "cinema_title_credits" ADD CONSTRAINT "FK_cinema_title_credits_persona" FOREIGN KEY ("persona_id") REFERENCES "subprofiles"("id") ON DELETE SET NULL ON UPDATE CASCADE`,
    );
    await queryRunner.query(
      `ALTER TABLE "cinema_collection_curators" DROP CONSTRAINT "FK_cinema_collection_curators_persona"`,
    );
    await queryRunner.query(
      `ALTER TABLE "cinema_collection_curators" ADD CONSTRAINT "FK_cinema_collection_curators_persona" FOREIGN KEY ("persona_id") REFERENCES "subprofiles"("id") ON DELETE CASCADE ON UPDATE CASCADE`,
    );
    await queryRunner.query(
      `ALTER TABLE "cinema_collection_titles" DROP CONSTRAINT "FK_cinema_collection_titles_why_curator"`,
    );
    await queryRunner.query(
      `ALTER TABLE "cinema_collection_titles" ADD CONSTRAINT "FK_cinema_collection_titles_why_curator" FOREIGN KEY ("why_curator_persona_id") REFERENCES "subprofiles"("id") ON DELETE SET NULL ON UPDATE CASCADE`,
    );
    await queryRunner.query(
      `ALTER TABLE "cinema_programme_picks" DROP CONSTRAINT "FK_cinema_programme_picks_curator"`,
    );
    await queryRunner.query(
      `ALTER TABLE "cinema_programme_picks" ADD CONSTRAINT "FK_cinema_programme_picks_curator" FOREIGN KEY ("curator_persona_id") REFERENCES "subprofiles"("id") ON DELETE SET NULL ON UPDATE CASCADE`,
    );
    await queryRunner.query(
      `ALTER TABLE "cinema_submissions" DROP CONSTRAINT "FK_cinema_submissions_persona"`,
    );
    await queryRunner.query(
      `ALTER TABLE "cinema_submissions" ADD CONSTRAINT "FK_cinema_submissions_persona" FOREIGN KEY ("persona_id") REFERENCES "subprofiles"("id") ON DELETE SET NULL ON UPDATE CASCADE`,
    );
    await queryRunner.query(
      `ALTER TABLE "public_copies" DROP CONSTRAINT "FK_public_copies_subprofile"`,
    );
    await queryRunner.query(
      `ALTER TABLE "public_copies" ADD CONSTRAINT "FK_public_copies_subprofile" FOREIGN KEY ("subprofile_id") REFERENCES "subprofiles"("id") ON DELETE CASCADE ON UPDATE CASCADE`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "public_copies" DROP CONSTRAINT "FK_public_copies_subprofile"`,
    );
    await queryRunner.query(
      `ALTER TABLE "public_copies" ADD CONSTRAINT "FK_public_copies_subprofile" FOREIGN KEY ("subprofile_id") REFERENCES "subprofiles"("id") ON DELETE CASCADE`,
    );
    await queryRunner.query(
      `ALTER TABLE "cinema_submissions" DROP CONSTRAINT "FK_cinema_submissions_persona"`,
    );
    await queryRunner.query(
      `ALTER TABLE "cinema_submissions" ADD CONSTRAINT "FK_cinema_submissions_persona" FOREIGN KEY ("persona_id") REFERENCES "subprofiles"("id") ON DELETE SET NULL ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "cinema_programme_picks" DROP CONSTRAINT "FK_cinema_programme_picks_curator"`,
    );
    await queryRunner.query(
      `ALTER TABLE "cinema_programme_picks" ADD CONSTRAINT "FK_cinema_programme_picks_curator" FOREIGN KEY ("curator_persona_id") REFERENCES "subprofiles"("id") ON DELETE SET NULL ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "cinema_collection_titles" DROP CONSTRAINT "FK_cinema_collection_titles_why_curator"`,
    );
    await queryRunner.query(
      `ALTER TABLE "cinema_collection_titles" ADD CONSTRAINT "FK_cinema_collection_titles_why_curator" FOREIGN KEY ("why_curator_persona_id") REFERENCES "subprofiles"("id") ON DELETE SET NULL ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "cinema_collection_curators" DROP CONSTRAINT "FK_cinema_collection_curators_persona"`,
    );
    await queryRunner.query(
      `ALTER TABLE "cinema_collection_curators" ADD CONSTRAINT "FK_cinema_collection_curators_persona" FOREIGN KEY ("persona_id") REFERENCES "subprofiles"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "cinema_title_credits" DROP CONSTRAINT "FK_cinema_title_credits_persona"`,
    );
    await queryRunner.query(
      `ALTER TABLE "cinema_title_credits" ADD CONSTRAINT "FK_cinema_title_credits_persona" FOREIGN KEY ("persona_id") REFERENCES "subprofiles"("id") ON DELETE SET NULL ON UPDATE NO ACTION`,
    );
  }
}
