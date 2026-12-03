// PENDING: merging this migration runs it on the next deploy. Delete this line once it has run in production.
import { MigrationInterface, QueryRunner } from 'typeorm';
import { marketingMessagesSeed } from '../marketing-messages/marketing-messages.seed';

/**
 * Adds `marketing_messages`, the admin-edited library of outreach copy at
 * `/admin/marketing-messages` (title, usage note, English and Portuguese
 * text, ordered by `position`), and seeds it with the starter messages from
 * `marketing-messages.seed.ts`, `position` = index in that list.
 */
export class AddMarketingMessages1841840000000 implements MigrationInterface {
  name = 'AddMarketingMessages1841840000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "marketing_messages" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "title" character varying NOT NULL,
        "usage_note" character varying,
        "body_en" text,
        "body_pt" text,
        "position" integer NOT NULL DEFAULT 0,
        "created_by" uuid,
        "updated_by" uuid,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_marketing_messages" PRIMARY KEY ("id")
      )
    `);
    await queryRunner.query(
      `CREATE INDEX "IDX_marketing_messages_position" ON "marketing_messages" ("position")`,
    );

    for (const [position, message] of marketingMessagesSeed.entries()) {
      await queryRunner.query(
        `INSERT INTO "marketing_messages" ("title", "usage_note", "body_en", "body_pt", "position") VALUES ($1, $2, $3, $4, $5)`,
        [
          message.title,
          message.usageNote,
          message.bodyEn,
          message.bodyPt,
          position,
        ],
      );
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "IDX_marketing_messages_position"`);
    await queryRunner.query(`DROP TABLE "marketing_messages"`);
  }
}
