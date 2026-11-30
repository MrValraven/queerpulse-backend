// DO NOT RUN: authored for review only; the maintainer runs migrations.
import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * `events.external_rsvp_url`: the host's https link to RSVP on another site
 * (Shotgun, Eventbrite and the like). Display only, nullable, and nothing to
 * backfill: every existing event has no link. The service stores `capacity`
 * as null for an event that carries one, so no constraint is added here.
 * Adding a nullable column without a default rewrites nothing.
 */
export class AddEventExternalRsvpUrl1841010000000 implements MigrationInterface {
  name = 'AddEventExternalRsvpUrl1841010000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "events" ADD COLUMN "external_rsvp_url" varchar(500) NULL`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "events" DROP COLUMN "external_rsvp_url"`,
    );
  }
}
