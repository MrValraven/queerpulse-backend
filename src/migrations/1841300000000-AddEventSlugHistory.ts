// DO NOT RUN: authored for review only; the maintainer runs migrations.
import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Event slug history: renaming an event now gives it a new slug built from
 * the new title, and `event_slug_history` keeps every slug it answered to
 * before so old links keep resolving to it. `slug` is the primary key, so one
 * old link names exactly one event; `event_id` cascades with the event and is
 * indexed for the per-event cleanup a rename back to an earlier title runs.
 * The table starts empty: no event has been renamed under this rule yet, so
 * there is nothing to backfill.
 */
export class AddEventSlugHistory1841300000000 implements MigrationInterface {
  name = 'AddEventSlugHistory1841300000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE "event_slug_history" (
        "slug" character varying NOT NULL,
        "event_id" uuid NOT NULL,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_event_slug_history" PRIMARY KEY ("slug"),
        CONSTRAINT "FK_event_slug_history_event_id" FOREIGN KEY ("event_id")
          REFERENCES "events"("id") ON DELETE CASCADE ON UPDATE NO ACTION
      )`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_event_slug_history_event_id" ON "event_slug_history" ("event_id")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX "public"."IDX_event_slug_history_event_id"`,
    );
    await queryRunner.query(`DROP TABLE "event_slug_history"`);
  }
}
