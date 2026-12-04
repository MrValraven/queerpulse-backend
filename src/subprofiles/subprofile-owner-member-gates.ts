import type { EntityManager } from 'typeorm';
import { UserStatus } from '../users/entities/user.entity';
import {
  MEMBER_MODERATION_SUBJECT,
  MEMBER_MODERATION_SUBJECT_TYPE,
} from '../content-moderation/moderation-subject';
import { unlinkedPersonaSql } from './persona-creator-gates';

/**
 * SEC-135 / SEC-139: the member gates a profile read applies
 * (`ProfilesService.assertVisibleOrNotFound`), spelled for persona reads that
 * NAME a member: a linked persona's creator, an endorser, a follower. A member
 * who hid their profile from a viewer, chose "Hide me for 24 hours" or is
 * under a moderator takedown answers 404 on their profile, so no persona
 * surface may name them to that viewer either.
 *
 * Blocks stay with `BlockFilterService`, and account status with
 * `personaCreatorActiveSql` / `memberShownOnPeopleListSql`; these are the
 * three gates the persona reads were missing.
 *
 * `ProfilesService` holds the same rules privately and cannot be injected
 * here without a module cycle, so the SQL is spelled once in this file for
 * every subprofile read.
 */

/** The `content_moderation.subject_type` a member is taken down under: the
 *  seam's `MEMBER_MODERATION_SUBJECT_TYPE`, kept under this name. */
export const MEMBER_TAKEDOWN_SUBJECT_TYPE = MEMBER_MODERATION_SUBJECT_TYPE;

/**
 * True unless the member at `memberIdColumn` hid their profile from the
 * viewer bound at `viewerIdPlaceholder` (`:name` for a query builder, `$n`
 * for raw SQL). Same rule as `HiddenFromService.excludeHiddenFrom`, as a bare
 * predicate so a caller can OR it with `unlinkedPersonaSql` and pick its own
 * parameter name. Columns are spliced verbatim: pass fixed, quoted columns.
 */
export function memberNotHiddenFromViewerSql(
  memberIdColumn: string,
  viewerIdPlaceholder: string,
): string {
  return `NOT EXISTS (
      SELECT 1 FROM "hidden_from_members" "member_gate_hidden_from"
      WHERE "member_gate_hidden_from"."owner_id" = ${memberIdColumn}
        AND "member_gate_hidden_from"."hidden_from_user_id" = ${viewerIdPlaceholder}
    )`;
}

/** True unless the member has a live "Hide me for 24 hours". */
export function memberNotSelfHiddenSql(memberIdColumn: string): string {
  return `NOT EXISTS (
      SELECT 1 FROM "profiles" "member_gate_self_hide"
      WHERE "member_gate_self_hide"."user_id" = ${memberIdColumn}
        AND "member_gate_self_hide"."hidden_until" > now()
    )`;
}

/**
 * True unless the member is under a moderator takedown: a `member` subject
 * keyed by slug OR user id, hidden or removed (`MEMBER_MODERATION_SUBJECT`
 * under the `withheld` rule, as `excludeTakenDownMembers` applies it). The
 * column holds a user id, so the slug key is the member's profile slug, read
 * by a scalar subquery (`profiles.user_id` is the primary key, so it yields
 * at most one row, and NULL for a member with no profile).
 */
export function memberNotTakenDownSql(memberIdColumn: string): string {
  return MEMBER_MODERATION_SUBJECT.notTakenDownSql(
    (column) =>
      column === 'slug'
        ? `(SELECT "member_gate_takedown_profile"."slug" FROM "profiles" "member_gate_takedown_profile" WHERE "member_gate_takedown_profile"."user_id" = ${memberIdColumn})`
        : memberIdColumn,
    { innerAlias: 'member_gate_takedown' },
  );
}

/**
 * The three gates together for one member column. `viewerIdPlaceholder` is
 * `null` for a read with no viewer (signed out, or the admin wall preview),
 * which skips the viewer-relative hidden-from gate alone.
 */
export function memberShownToViewerSql(
  memberIdColumn: string,
  viewerIdPlaceholder: string | null,
): string {
  const clauses = [
    memberNotSelfHiddenSql(memberIdColumn),
    memberNotTakenDownSql(memberIdColumn),
  ];
  if (viewerIdPlaceholder !== null) {
    clauses.unshift(
      memberNotHiddenFromViewerSql(memberIdColumn, viewerIdPlaceholder),
    );
  }
  return `(${clauses.join(' AND ')})`;
}

/**
 * For a persona list (alias `personaAlias`): keeps an unlinked persona for
 * every viewer, and a linked one only while its creator passes
 * `memberShownToViewerSql`. A linked persona is dropped exactly where a block
 * with its creator drops it; an unlinked one never consults its creator
 * (SEC-02), so these gates cannot test who runs it.
 */
export function linkedPersonaCreatorShownSql(
  viewerIdPlaceholder: string | null,
  personaAlias = 'sp',
): string {
  return `(${unlinkedPersonaSql(personaAlias)} OR ${memberShownToViewerSql(
    `"${personaAlias}"."user_id"`,
    viewerIdPlaceholder,
  )})`;
}

/**
 * Which of `memberIds` must not be named to `viewerId`, as ONE query: an
 * inactive account, a hide from this viewer, a live 24h hide or a takedown.
 * The viewer is never withheld from themself. `isStaffViewer` drops the
 * account and takedown gates, the two a profile read waives for staff.
 *
 * Reads `users`, so an id with no user row is not reported; every caller
 * passes ids read off rows with a foreign key to `users`.
 */
export async function memberIdsWithheldFromViewer(
  manager: Pick<EntityManager, 'query'>,
  viewerId: string | null,
  memberIds: readonly string[],
  { isStaffViewer = false }: { isStaffViewer?: boolean } = {},
): Promise<Set<string>> {
  const candidateIds = [...new Set(memberIds)].filter(
    (memberId) => memberId !== viewerId,
  );
  if (!candidateIds.length) {
    return new Set();
  }
  const memberIdColumn = '"member_gate_user"."id"';
  const shownClauses = [memberNotSelfHiddenSql(memberIdColumn)];
  if (viewerId !== null) {
    shownClauses.push(memberNotHiddenFromViewerSql(memberIdColumn, '$2'));
  }
  if (!isStaffViewer) {
    shownClauses.push(
      `"member_gate_user"."status" = '${UserStatus.Active}'`,
      memberNotTakenDownSql(memberIdColumn),
    );
  }
  const rows = await manager.query<{ id: string }[]>(
    `SELECT "member_gate_user"."id" AS "id" FROM "users" "member_gate_user"
      WHERE "member_gate_user"."id" = ANY($1::uuid[])
        AND NOT (${shownClauses.join(' AND ')})`,
    viewerId !== null ? [candidateIds, viewerId] : [candidateIds],
  );
  return new Set(rows.map((row) => row.id));
}
