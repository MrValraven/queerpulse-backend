import type { ObjectLiteral, Repository, SelectQueryBuilder } from 'typeorm';
import type { BlockFilterService } from '../social/block-filter.service';
import type { HiddenFromService } from '../social/hidden-from.service';
import type { Profile } from '../users/entities/profile.entity';
import { UserStatus } from '../users/entities/user.entity';
import {
  MEMBER_MODERATION_SUBJECT,
  MEMBER_MODERATION_SUBJECT_TYPE,
} from '../content-moderation/moderation-subject';

/**
 * ENG-756: THE visible-member boundary, in one place. "May this viewer see
 * this member at all?" is answered here for every reader that spells it in
 * SQL: `ProfilesService` (the directory, the related list, the board reads
 * and `visibleMemberIds`) and `ConnectionsService` (the shielded mutual
 * count). `ProfilesModule` imports `ConnectionsModule`, so the connections
 * side cannot inject `ProfilesService`; both call these plain functions
 * instead, so the two readers cannot drift apart.
 *
 * No Nest module and no injection: the block and hidden-from gates come in
 * as the two services' query builder methods, which each caller already
 * holds, and the batch read takes the caller's own `Profile` repository.
 */

/** The `content_moderation.subject_type` a member takedown is filed under,
 *  keyed by the member's slug OR raw user id. The seam's
 *  `MEMBER_MODERATION_SUBJECT_TYPE`, kept under this name for its readers. */
export const MEMBER_TAKEDOWN_SUBJECT_TYPE = MEMBER_MODERATION_SUBJECT_TYPE;

/** The block and hidden-from gates the boundary applies, as their services
 *  spell them. */
export interface MemberVisibilityGateServices {
  blockFilter: Pick<BlockFilterService, 'excludeBlocked'>;
  hiddenFrom: Pick<HiddenFromService, 'excludeHiddenFrom'>;
}

/**
 * Three of the four member gates, applied to any query builder carrying a
 * `Profile` join aliased `alias`:
 *
 *  - blocked either way (in either direction) never surfaces;
 *  - a member who hid their profile from this viewer never surfaces
 *    (directional);
 *  - a member with a live "Hide me for 24 hours" (`hidden_until`) leaves
 *    every viewer's results. This one is not viewer-relative.
 *
 * The fourth, moderator takedown, is `excludeTakenDownMembers` below; a
 * reader that filters a bounded pool after the fetch may apply it in that
 * form instead. `alias` is spliced into raw SQL, so pass a fixed alias
 * (never user input). The generic `E` lets the caller's root entity be
 * something other than `Profile` (a board post joined to its author).
 */
export function applyMemberVisibilityGates<E extends ObjectLiteral>(
  qb: SelectQueryBuilder<E>,
  viewerUserId: string,
  gateServices: MemberVisibilityGateServices,
  alias = 'p',
): void {
  const userIdColumn = `"${alias}"."user_id"`;
  gateServices.blockFilter.excludeBlocked(qb, viewerUserId, userIdColumn);
  gateServices.hiddenFrom.excludeHiddenFrom(qb, viewerUserId, userIdColumn);
  qb.andWhere(
    `("${alias}"."hidden_until" IS NULL OR "${alias}"."hidden_until" <= now())`,
  );
}

/**
 * The moderator-takedown gate as a `NOT EXISTS`, for readers that paginate
 * or count in SQL and so cannot filter after the fetch: a `member` subject
 * keyed by slug OR user id, withheld when it is hidden or removed. The
 * unique `(subject_type, subject_id)` index serves both keys. Applies to
 * every viewer, staff included. Spelled by `MEMBER_MODERATION_SUBJECT`
 * under the `withheld` rule.
 *
 * `alias` must be a plain SQL identifier (the seam refuses anything else).
 * Call at most once per query builder (fixed bound parameter name).
 */
export function excludeTakenDownMembers<E extends ObjectLiteral>(
  qb: SelectQueryBuilder<E>,
  alias = 'p',
): void {
  const notTakenDown = MEMBER_MODERATION_SUBJECT.whereNotTakenDown(alias, {
    parameterName: 'memberTakedownSubjectType',
    innerAlias: 'member_takedown',
  });
  qb.andWhere(notTakenDown.sql, notTakenDown.parameters);
}

/**
 * Which of `userIds` may appear by name in a list `viewerUserId` is reading:
 * an active account that passes every gate above, takedown included, as ONE
 * query for the whole batch. An empty batch reads nothing.
 */
export async function findVisibleMemberIds(
  profiles: Repository<Profile>,
  gateServices: MemberVisibilityGateServices,
  viewerUserId: string,
  userIds: readonly string[],
): Promise<Set<string>> {
  const candidateIds = [...new Set(userIds)];
  if (!candidateIds.length) {
    return new Set();
  }
  const qb = profiles
    .createQueryBuilder('p')
    .innerJoin('p.user', 'u', 'u.status = :active', {
      active: UserStatus.Active,
    })
    .select('p.user_id', 'user_id')
    .where('p.user_id IN (:...visibleCandidateIds)', {
      visibleCandidateIds: candidateIds,
    });
  applyMemberVisibilityGates(qb, viewerUserId, gateServices);
  excludeTakenDownMembers(qb);
  const rows = await qb.getRawMany<{ user_id: string }>();
  return new Set(rows.map((row) => row.user_id));
}
