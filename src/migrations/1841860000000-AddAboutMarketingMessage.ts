// PENDING: merging this migration runs it on the next deploy. Delete this line once it has run in production.
import { MigrationInterface, QueryRunner } from 'typeorm';
import { aboutMarketingMessagesSeed } from '../marketing-messages/marketing-messages-about.seed';

/**
 * Adds the general QueerPulse introduction message to `marketing_messages`,
 * after whatever the admin library already holds (`position` continues from
 * the current highest). Staff may have reordered or edited the existing rows,
 * so this only appends and never touches them.
 */
export class AddAboutMarketingMessage1841860000000 implements MigrationInterface {
  name = 'AddAboutMarketingMessage1841860000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    const positionRows = (await queryRunner.query(
      `SELECT COALESCE(MAX("position") + 1, 0) AS "next_position" FROM "marketing_messages"`,
    )) as Array<{ next_position: number }>;
    const nextPosition = Number(positionRows[0]?.next_position ?? 0);

    for (const [offset, message] of aboutMarketingMessagesSeed.entries()) {
      await queryRunner.query(
        `INSERT INTO "marketing_messages" ("title", "usage_note", "body_en", "body_pt", "position") VALUES ($1, $2, $3, $4, $5)`,
        [
          message.title,
          message.usageNote,
          message.bodyEn,
          message.bodyPt,
          nextPosition + offset,
        ],
      );
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DELETE FROM "marketing_messages" WHERE "title" = ANY($1)`,
      [aboutMarketingMessagesSeed.map((message) => message.title)],
    );
  }
}
