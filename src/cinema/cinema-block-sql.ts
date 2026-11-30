import { CINEMA_DIRECTOR_ROLES } from './cinema.constants';

/*
 * The Cinema block rule, spelled once.
 *
 * "Blocked" is a row in `blocks` either way between the viewer and a member,
 * the same test as `BlockFilterService.isBlockedEitherWay`, `blockedUserIds`
 * and `excludeBlocked`. Mutes do not apply.
 *
 * The member behind a persona is the persona's creator alone
 * (`subprofiles.user_id`), never its co-owners, as Studio does with
 * `creditPersonaCreatorIdSql`: one co-owner must not be able to erase a
 * shared persona for a viewer (`SubprofilePublicReadService`).
 *
 * 1. A film is hidden from the viewer when any director or co-director credit
 *    names a persona whose creator is blocked either way with the viewer
 *    (`titleVisibleThroughBlocksSql`).
 * 2. On a film that stays visible, any other credit, curator or persona whose
 *    creator is blocked either way is dropped
 *    (`personaCreatorClearOfBlocksSql`).
 *
 * The viewer's own personas never hide from the viewer (rule 5): a persona
 * the viewer created or is a member of (`subprofile_members`, the table
 * Studio's `personaCreditActiveSql` reads) is exempt even when its creator
 * is blocked either way with the viewer. Every predicate below carries the
 * exemption, so a film directed by the viewer's own co-owned persona stays
 * visible to them.
 *
 * Every alias and column passed here is a literal from Cinema's own query
 * builders, never member input, and the viewer always travels as a bound
 * parameter: a positional `$n` for raw queries or a TypeORM `:name` for a
 * query builder. Both are checked so a mistake fails loudly at build time of
 * the query rather than splicing text.
 */

const SQL_IDENTIFIER_PATTERN = /^[a-z_][a-z0-9_]*$/;
const QUOTED_COLUMN_PATTERN = /^"[a-z_][a-z0-9_]*"\."[a-z_][a-z0-9_]*"$/;
const VIEWER_PLACEHOLDER_PATTERN = /^(\$[1-9][0-9]*|:[A-Za-z][A-Za-z0-9_]*)$/;

const DIRECTOR_ROLE_LIST_SQL = CINEMA_DIRECTOR_ROLES.map(
  (role) => `'${role}'`,
).join(', ');

function assertViewerPlaceholder(viewerPlaceholder: string): void {
  if (!VIEWER_PLACEHOLDER_PATTERN.test(viewerPlaceholder)) {
    throw new Error(
      `Cinema block SQL needs a bound viewer parameter ($n or :name), got ${viewerPlaceholder}`,
    );
  }
}

function assertQuotedColumn(columnExpression: string): void {
  if (!QUOTED_COLUMN_PATTERN.test(columnExpression)) {
    throw new Error(
      `Cinema block SQL needs a quoted "alias"."column" literal, got ${columnExpression}`,
    );
  }
}

function assertAlias(alias: string): void {
  if (!SQL_IDENTIFIER_PATTERN.test(alias)) {
    throw new Error(`Cinema block SQL needs a plain alias, got ${alias}`);
  }
}

/** True when the creator of the persona at `personaIdColumn` (a quoted
 *  `"alias"."column"` holding a persona id) is blocked either way with the
 *  viewer and the viewer is not a member of that persona. A NULL persona id
 *  never matches, so an unlinked credit or a pick with no curator stays. */
export function personaCreatorBlockedSql(
  personaIdColumn: string,
  viewerPlaceholder: string,
): string {
  assertQuotedColumn(personaIdColumn);
  assertViewerPlaceholder(viewerPlaceholder);
  return `EXISTS (
      SELECT 1 FROM "subprofiles" "cinema_block_creator"
        JOIN "blocks" "cinema_block"
          ON ("cinema_block"."blocker_id" = ${viewerPlaceholder} AND "cinema_block"."blocked_id" = "cinema_block_creator"."user_id")
          OR ("cinema_block"."blocked_id" = ${viewerPlaceholder} AND "cinema_block"."blocker_id" = "cinema_block_creator"."user_id")
       WHERE "cinema_block_creator"."id" = ${personaIdColumn}
         AND NOT EXISTS (
           SELECT 1 FROM "subprofile_members" "cinema_block_own_member"
            WHERE "cinema_block_own_member"."subprofile_id" = "cinema_block_creator"."id"
              AND "cinema_block_own_member"."user_id" = ${viewerPlaceholder}
         )
    )`;
}

/** The negation of `personaCreatorBlockedSql`: the persona (or its absence)
 *  is clear of any block with the viewer. */
export function personaCreatorClearOfBlocksSql(
  personaIdColumn: string,
  viewerPlaceholder: string,
): string {
  return `NOT ${personaCreatorBlockedSql(personaIdColumn, viewerPlaceholder)}`;
}

/** True when the title at `titleAlias` holds a director or co-director credit
 *  whose persona creator is blocked either way with the viewer, and no
 *  director or co-director credit on it names a persona the viewer is a
 *  member of. A film the viewer co-directed stays visible to them even when
 *  the other co-director's creator is blocked with them, so it matches what
 *  `GET /cinema/credits/mine` lists. */
export function titleHiddenByBlockSql(
  titleAlias: string,
  viewerPlaceholder: string,
): string {
  assertAlias(titleAlias);
  assertViewerPlaceholder(viewerPlaceholder);
  return `(EXISTS (
      SELECT 1 FROM "cinema_title_credits" "cinema_block_director_credit"
       WHERE "cinema_block_director_credit"."title_id" = "${titleAlias}"."id"
         AND "cinema_block_director_credit"."role" IN (${DIRECTOR_ROLE_LIST_SQL})
         AND ${personaCreatorBlockedSql('"cinema_block_director_credit"."persona_id"', viewerPlaceholder)}
    )
    AND NOT EXISTS (
      SELECT 1 FROM "cinema_title_credits" "cinema_block_own_director_credit"
        JOIN "subprofile_members" "cinema_block_own_director_member"
          ON "cinema_block_own_director_member"."subprofile_id" = "cinema_block_own_director_credit"."persona_id"
         AND "cinema_block_own_director_member"."user_id" = ${viewerPlaceholder}
       WHERE "cinema_block_own_director_credit"."title_id" = "${titleAlias}"."id"
         AND "cinema_block_own_director_credit"."role" IN (${DIRECTOR_ROLE_LIST_SQL})
    ))`;
}

/** Rule 1 as a predicate to AND beside `visibleCinemaTitleSql`: no director
 *  or co-director of the title is blocked either way with the viewer. */
export function titleVisibleThroughBlocksSql(
  titleAlias: string,
  viewerPlaceholder: string,
): string {
  return `NOT ${titleHiddenByBlockSql(titleAlias, viewerPlaceholder)}`;
}

/** One-row query for a single title already loaded: `$1` the title id, `$2`
 *  the viewer. Answers `is_hidden`. */
export const TITLE_HIDDEN_BY_BLOCK_SQL = `
SELECT ${titleHiddenByBlockSql('title', '$2')} AS "is_hidden"
  FROM "cinema_titles" "title"
 WHERE "title"."id" = $1`;
