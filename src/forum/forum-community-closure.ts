import type { ForumThread } from './entities/forum-thread.entity';
import { COMMUNITY_MODERATION_SUBJECT_TYPE } from '../communities/community-read-gate';
import { COMMUNITY_STAFF_ROLES } from '../communities/community-staff-access';
import {
  ownRosterRowCountsSql,
  parentStaffOfSpaceSql,
} from '../communities/subcommunity-rules';

// Enum values and a fixed subject type only, so inlining them as SQL literals
// is safe and the predicate binds nothing but the viewer parameter. That keeps
// it usable inside raw `query()` calls too (`funding-saver-visibility.ts`).
const COMMUNITY_STAFF_ROLES_SQL = COMMUNITY_STAFF_ROLES.map(
  (role) => `'${role}'`,
).join(', ');

/** A moderator hid or removed the community whose row `communityAlias` names. */
function communityTakenDownSql(
  communityAlias: string,
  moderationAlias: string,
): string {
  return `EXISTS (
    SELECT 1 FROM "content_moderation" "${moderationAlias}"
    WHERE "${moderationAlias}"."subject_type" = '${COMMUNITY_MODERATION_SUBJECT_TYPE}'
      AND "${moderationAlias}"."subject_id" = "${communityAlias}"."slug"
      AND (
        "${moderationAlias}"."hidden_at" IS NOT NULL
        OR "${moderationAlias}"."removed_at" IS NOT NULL
      )
  )`;
}

/**
 * The parent of the `closure_c` space is still there, live and up: not
 * archived and not taken down. Only meaningful for a space; callers pair it
 * with `"closure_c"."parent_id" IS NULL`.
 */
function closureParentOpenSql(): string {
  return `EXISTS (
          SELECT 1 FROM "communities" "closure_parent"
          WHERE "closure_parent"."id" = "closure_c"."parent_id"
            AND "closure_parent"."archived_at" IS NULL
            AND NOT ${communityTakenDownSql('closure_parent', 'closure_parent_cm')}
        )`;
}

/**
 * The viewer holds an effective role in the `closure_c` community: their own
 * roster row (which inside a space counts only while they hold the parent row
 * too, `ownRosterRowCountsSql`) or staff standing in the space's parent
 * (`parentStaffOfSpaceSql`). `rolesSql` narrows the own row to those roles;
 * the inherited arm is staff by definition.
 */
function viewerHoldsRoleSql(
  memberAlias: string,
  viewerParam: string,
  rolesSql?: string,
): string {
  const roleFilter = rolesSql
    ? `AND "${memberAlias}"."role" IN (${rolesSql})`
    : '';
  return `(
    EXISTS (
      SELECT 1 FROM "community_members" "${memberAlias}"
      WHERE "${memberAlias}"."community_id" = "closure_c"."id"
        AND "${memberAlias}"."user_id" = :${viewerParam}
        ${roleFilter}
        AND ${ownRosterRowCountsSql('"closure_c"."id"', viewerParam)}
    )
    OR ${parentStaffOfSpaceSql('"closure_c"."id"', viewerParam)}
  )`;
}

/**
 * SEC-166 / ENG-745: the closures a community draws around its whole
 * interior, as one SQL predicate over a forum thread row. True when the
 * thread's community row exists AND the viewer passes all three closures
 * `assertCommunityInteriorReadable` (`src/communities/community-read-gate.ts`)
 * applies to the community's own board and roster:
 *
 * - a moderator takedown (hidden or removed) closes it to everyone but the
 *   community's own staff (owner, co-owner, mod; parent staff in a space);
 * - an archive closes it to everyone with no effective role in it, while
 *   its roster keeps reading (PRD-143);
 * - a space whose parent is gone, archived or itself taken down closes to
 *   everyone with no effective role in the space.
 *
 * A thread whose community row is missing fails closed: `forum_thread`
 * carried `community_id` with no foreign key until
 * `1841820000000-AddForumThreadCommunityForeignKey`, so a row deleted by hand
 * hides its threads from everyone.
 *
 * The access-tier gate is separate (`applyCommunityAccessFilter` and its
 * twins), because cross-posting opens the tier gate and nothing else: a
 * cross-posted thread is the community's own content, so an archive or a
 * takedown closes it with the rest of the community.
 *
 * Callers AND it under `<thread>.community_id IS NULL OR ...`, so a thread
 * that belongs to no community is never touched. `threadAlias` is written
 * as given (`t` or `"thread"`); `viewerParam` is the bound viewer parameter
 * name without its colon, as `ownRosterRowCountsSql` takes it.
 */
export function forumThreadCommunityOpenSql(
  threadAlias: string,
  viewerParam: string,
): string {
  const viewerHoldsRole = viewerHoldsRoleSql('closure_mem', viewerParam);
  const viewerIsStaff = viewerHoldsRoleSql(
    'closure_staff_mem',
    viewerParam,
    COMMUNITY_STAFF_ROLES_SQL,
  );
  return `EXISTS (
    SELECT 1 FROM "communities" "closure_c"
    WHERE "closure_c"."id" = ${threadAlias}."community_id"
      AND (
        NOT ${communityTakenDownSql('closure_c', 'closure_cm')}
        OR ${viewerIsStaff}
      )
      AND (
        "closure_c"."archived_at" IS NULL
        OR ${viewerHoldsRole}
      )
      AND (
        "closure_c"."parent_id" IS NULL
        OR ${viewerHoldsRole}
        OR ${closureParentOpenSql()}
      )
  )`;
}

/**
 * SEC-168: the same three closures `forumThreadCommunityOpenSql` draws, read
 * for a reader who holds no role in the community, so every role arm drops
 * out. True when the community row whose id `communityIdSql` names exists,
 * no moderator has taken it down, it is not archived, and it is either
 * top-level or a space whose parent is live and up.
 *
 * For questions about every member at once, which no single viewer answers:
 * the forum-wide publish probe (`ForumThreadsService.isThreadForumWide`).
 * The access-tier gate stays separate here too. `communityIdSql` is written
 * as given (`"com"."id"`, `t."community_id"`); a missing row reads as closed.
 */
export function forumCommunityOpenToEveryoneSql(
  communityIdSql: string,
): string {
  return `EXISTS (
    SELECT 1 FROM "communities" "closure_c"
    WHERE "closure_c"."id" = ${communityIdSql}
      AND NOT ${communityTakenDownSql('closure_c', 'closure_cm')}
      AND "closure_c"."archived_at" IS NULL
      AND (
        "closure_c"."parent_id" IS NULL
        OR ${closureParentOpenSql()}
      )
  )`;
}

/**
 * ENG-765 (decision 8, "Held"): a thread its community's archive holds back.
 * True when the thread has not made its announcement yet (`fannedOutAt` is
 * null), its community is archived, and its scheduled instant falls after the
 * moment of the archive. Such a thread stays unpublished while the archive
 * lasts: hidden wherever a scheduled thread is hidden, to everyone but its
 * author and the staff paths that already reach a scheduled thread, and it
 * sends no announcement. An unarchive clears `archived_at`, which ends the
 * hold with no write of its own, and the thread then goes live by the normal
 * path (its first read or list after `publishedAt`).
 *
 * A thread that already announced itself is never held, whatever its dates:
 * it went live, and the archive freezes it as it stands (decision 6). Only
 * `create` sets `publishedAt`, so a thread that announced before the archive
 * cannot move past it later.
 *
 * `communityArchivedAt` is the archive stamp of the thread's own community
 * row, `null` or `undefined` when it is live or has no row. A caller that
 * leaves `fannedOutAt` unselected reads it as unannounced, which fails closed.
 */
export function isThreadHeldByArchive(
  thread: Pick<ForumThread, 'fannedOutAt' | 'publishedAt'>,
  communityArchivedAt: Date | null | undefined,
): boolean {
  return (
    thread.fannedOutAt == null &&
    communityArchivedAt != null &&
    thread.publishedAt.getTime() > communityArchivedAt.getTime()
  );
}

/**
 * The SQL twin of `isThreadHeldByArchive`: true while the thread row is NOT
 * held by its community's archive. A thread in no community, or one that
 * already announced itself, passes on its own columns and never reaches the
 * community read, which keeps the subquery off nearly every row of a browse
 * page.
 *
 * Callers AND it next to the forum's read gate (`forumThreadLiveSql` in
 * `forum-threads.service.ts` pairs the two) wherever a scheduled thread is
 * hidden, with the same author and staff bypasses. Kept out of the frozen
 * `forumThreadVisibleSql` text, whose arms the partial indexes match on.
 * `threadAlias` is written as given (`t`, `"t"`, `"thread"`); it binds no
 * parameters.
 */
export function forumThreadNotHeldByArchiveSql(threadAlias: string): string {
  return `(
    ${threadAlias}."fanned_out_at" IS NOT NULL
    OR ${threadAlias}."community_id" IS NULL
    OR NOT EXISTS (
      SELECT 1 FROM "communities" "held_c"
      WHERE "held_c"."id" = ${threadAlias}."community_id"
        AND "held_c"."archived_at" IS NOT NULL
        AND ${threadAlias}."published_at" > "held_c"."archived_at"
    )
  )`;
}
