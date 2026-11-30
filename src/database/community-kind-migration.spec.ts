// Lives beside the migration runner in `src/database`, outside
// `src/migrations`: the TypeORM CLI and `DatabaseModule` both require every
// `src/migrations/*.ts` file in development, and requiring a spec there throws
// `describe is not defined` before any migration runs.
//
// The spec runs the migration class against a recording query runner and
// compares each statement with the plan text, whitespace collapsed.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { QueryRunner } from 'typeorm';
import { AddCommunityKind1841000000000 } from '../migrations/1841000000000-AddCommunityKind';

const MIGRATION_PATH = join(
  __dirname,
  '..',
  'migrations',
  '1841000000000-AddCommunityKind.ts',
);

/** `sql` with whitespace runs folded and the space inside parentheses dropped. */
function collapsed(sql: string): string {
  return sql
    .replace(/\s+/g, ' ')
    .replace(/\( /g, '(')
    .replace(/ \)/g, ')')
    .trim();
}

/** The collapsed SQL of every `query` call one direction makes, in order. */
async function statementsOf(direction: 'up' | 'down'): Promise<string[]> {
  const query = jest.fn().mockResolvedValue(undefined);
  await new AddCommunityKind1841000000000()[direction]({
    query,
  } as unknown as QueryRunner);
  return query.mock.calls.map(([sql]: [string]) => collapsed(sql));
}

describe('AddCommunityKind1841000000000', () => {
  let upStatements: string[];
  let downStatements: string[];

  beforeAll(async () => {
    upStatements = await statementsOf('up');
    downStatements = await statementsOf('down');
  });

  it('opens with the review banner', () => {
    expect(readFileSync(MIGRATION_PATH, 'utf8').split('\n')[0]).toBe(
      '// DO NOT RUN: authored for review only; the maintainer runs migrations.',
    );
  });

  it('carries the ledger name', () => {
    expect(new AddCommunityKind1841000000000().name).toBe(
      'AddCommunityKind1841000000000',
    );
  });

  it('runs the 5 up statements in order', () => {
    expect(upStatements).toHaveLength(5);
    expect(upStatements[0]).toBe(
      `CREATE TYPE "communities_kind_enum" AS ENUM('community', 'book_club')`,
    );
    expect(upStatements[1]).toBe(
      `ALTER TABLE "communities" ADD "kind" "communities_kind_enum" NOT NULL DEFAULT 'community'`,
    );
    expect(upStatements[2]).toBe(
      `UPDATE "communities" SET "kind" = 'book_club', "tags" = array_remove("tags", 'book-club'), "allows_subcommunities" = false, "is_featured" = false WHERE 'book-club' = ANY("tags") AND "parent_id" IS NULL`,
    );
    expect(upStatements[3]).toBe(
      `UPDATE "communities" SET "tags" = array_remove("tags", 'book-club') WHERE 'book-club' = ANY("tags") AND "parent_id" IS NOT NULL`,
    );
    expect(upStatements[4]).toContain(`RAISE NOTICE`);
    expect(upStatements[4]).toContain(
      `JOIN "communities" "parent" ON "parent"."id" = "space"."parent_id" WHERE "parent"."kind" = 'book_club'`,
    );
  });

  it('runs the 3 down statements in order', () => {
    expect(downStatements).toEqual([
      `UPDATE "communities" SET "tags" = array_append("tags", 'book-club') WHERE "kind" = 'book_club' AND NOT ('book-club' = ANY("tags"))`,
      `ALTER TABLE "communities" DROP COLUMN "kind"`,
      `DROP TYPE "communities_kind_enum"`,
    ]);
  });

  it('carries no IF EXISTS guard', () => {
    expect([...upStatements, ...downStatements].join(' ')).not.toMatch(
      /IF (NOT )?EXISTS/,
    );
  });
});
