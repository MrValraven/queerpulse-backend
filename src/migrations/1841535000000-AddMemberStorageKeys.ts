// PENDING: merging this migration runs it on the next deploy. Delete this line once it has run in production.
import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * SEC-136: member avatars move to keys that name nobody.
 *
 * A member avatar was keyed `avatars/<userId>/<uuid><ext>` and published as
 * `/files/<key>`, so every avatar URL carried its owner's user id, and
 * anyone holding that id from another source could match it to a face. A
 * new avatar upload is now minted under `member-avatars/<uuid>/<uuid><ext>`,
 * with both segments random.
 *
 * Such a key has no owner segment for the storage layer to read, so this
 * table records, per owner-free key:
 * - `user_id`: the member it belongs to. `GET /files/*` serves the key only
 *   while a row names it and withholds it while that member is suspended;
 *   confirm and crop accept it from that member only; erasure, the Art. 20
 *   export, My uploads and the admin media console find it here. Set null
 *   when the account is erased, since erasure keeps an object a surviving
 *   row still references.
 * - `upload_kind`: the kind the bytes were stored as (`avatar`), for labels.
 * - `legacy_key`: the old `avatars/<userId>/...` key the re-key CLI copied
 *   the bytes from, unique while set, so a resumed CLI run reuses its row.
 *
 * This migration only adds the table. It registers no existing key: an
 * owner-free key exists only once the CLI (`member-avatar-rekey-cli.ts`)
 * has copied the bytes, and registering legacy keys here would list them
 * twice beside the per-member prefix sweeps. Legacy keys keep serving
 * through their owner segment until the CLI moves them.
 *
 * `down` drops the table. Owner-free keys still stored in avatar columns
 * would then 404 until they are copied back.
 */
export class AddMemberStorageKeys1841535000000 implements MigrationInterface {
  name = 'AddMemberStorageKeys1841535000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "member_storage_keys" (
        "storage_key" character varying NOT NULL,
        "user_id" uuid,
        "upload_kind" character varying(40) NOT NULL,
        "legacy_key" character varying,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_member_storage_keys" PRIMARY KEY ("storage_key")
      )
    `);
    await queryRunner.query(
      `CREATE INDEX "IDX_member_storage_keys_user_id" ON "member_storage_keys" ("user_id")`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "UQ_member_storage_keys_legacy_key" ON "member_storage_keys" ("legacy_key") WHERE "legacy_key" IS NOT NULL`,
    );
    await queryRunner.query(`
      ALTER TABLE "member_storage_keys" ADD CONSTRAINT "FK_member_storage_keys_user"
        FOREIGN KEY ("user_id") REFERENCES "users"("id")
        ON DELETE SET NULL
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "member_storage_keys"`);
  }
}
