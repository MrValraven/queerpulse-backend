import { UserStatus } from '../users/entities/user.entity';
import { ProfileVisibility } from '../users/entities/profile.entity';
import {
  LISTING_MODERATION_SUBJECT_TYPES as LISTING_SUBJECT_TYPES,
  MEMBER_MODERATION_SUBJECT,
  MEMBER_MODERATION_SUBJECT_TYPE as MEMBER_SUBJECT_TYPE,
} from '../content-moderation/moderation-subject';
import { personaPublicVisibilitySql } from '../subprofiles/persona-public-visibility';
import { ADULT_LISTING_CATEGORY_SLUG } from './listing-categories';
import { listingReadSqlClauses } from './listing-read-surfaces';

/**
 * SQL boolean fragments for the "Meet the team" reads. Each one restates a
 * rule that already lives in code, so a team read shows exactly what the
 * matching single-record read shows:
 *
 * - `SubprofilePublicReadService.assertPublicViewVisible`
 *   (`src/subprofiles/subprofile-public-read.service.ts`): a persona is
 *   visible when it is published, kept (no `removed_at`), free of a moderator
 *   takedown, open or network, and unblocked in both directions. A `network`
 *   persona or a linked persona waits for an active member.
 * - `PublicProfilesService` (`src/public-profiles/public-profiles.service.ts`):
 *   a member profile is visible when it is open, not self-hidden and not
 *   under a moderator takedown (`isTakenDown`).
 * - `DirectoryService.loadLiveOr404` (`src/listings/directory.service.ts`): a
 *   listing is public when it is live, shown by its owner and not under a
 *   takedown keyed by its slug.
 *
 * Every function takes the outer alias and returns an expression over quoted
 * names. Inner subquery aliases carry the outer alias as a prefix, so two
 * fragments never collide in one query. `notBlockedEitherWaySql` takes no
 * outer alias and uses the fixed inner alias "team_block", which stays safe in
 * sibling or nested NOT EXISTS scopes because the member column is always
 * qualified. Aliases and columns are code
 * constants; viewers always arrive as positional parameters.
 */

/**
 * The moderation subject types a listing takedown can be filed under, the
 * ones `LISTING_MODERATION_SUBJECT` reads, the same types every takedown
 * fact in `LISTING_READ_SURFACES` reads.
 */
export const LISTING_MODERATION_SUBJECT_TYPES = LISTING_SUBJECT_TYPES;

/**
 * A persona that may appear on a team at all: published, kept, with a
 * handle, open or network visibility, no takedown, and an active owner. The
 * `teamEligible` variant of `PERSONA_PUBLIC_VISIBILITY`, with alias-scoped
 * inner names.
 */
export function eligiblePersonaSql(personaAlias: string): string {
  return personaPublicVisibilitySql('teamEligible', personaAlias, {
    moderationAlias: `${personaAlias}_moderation`,
    creatorAlias: `${personaAlias}_owner`,
  });
}

/** The `content_moderation.subject_type` a member takedown is filed under.
 *  Mirrors the private `PublicProfilesService.MEMBER_SUBJECT_TYPE`. */
export const MEMBER_MODERATION_SUBJECT_TYPE = MEMBER_SUBJECT_TYPE;

/**
 * A member that may appear on a team at all: an active account, an open
 * profile, not self-hidden (`hidden_until` unset or already past) and free of
 * a moderator takedown filed under their slug or user id (the rule of
 * `PublicProfilesService.isTakenDown`). The caller joins both the profile and
 * the user row under the given aliases.
 */
export function eligibleMemberSql(
  profileAlias: string,
  userAlias: string,
): string {
  return [
    `"${userAlias}"."status" = '${UserStatus.Active}'`,
    `"${profileAlias}"."visibility" = '${ProfileVisibility.Open}'`,
    `("${profileAlias}"."hidden_until" IS NULL OR "${profileAlias}"."hidden_until" <= now())`,
    MEMBER_MODERATION_SUBJECT.notTakenDownSql(profileAlias),
  ].join(' AND ');
}

/**
 * True when the member did not hide their profile from the viewer
 * (`hidden_from_members.owner_id = member AND hidden_from_user_id = viewer`).
 * `viewerParameter` is a positional parameter such as `$2` and `memberColumn`
 * a quoted column reference such as `"member_profile"."user_id"`. Uses the
 * fixed inner alias "team_hidden", safe for the same reason as "team_block".
 */
export function notHiddenFromViewerSql(
  viewerParameter: string,
  memberColumn: string,
): string {
  return `NOT EXISTS (SELECT 1 FROM "hidden_from_members" "team_hidden" WHERE "team_hidden"."owner_id" = ${memberColumn} AND "team_hidden"."hidden_from_user_id" = ${viewerParameter})`;
}

/**
 * True when no block exists between the viewer and the member, in either
 * direction. `viewerParameter` is a positional parameter such as `$2` and
 * `memberColumn` a quoted column reference such as `"persona"."user_id"`.
 */
export function notBlockedEitherWaySql(
  viewerParameter: string,
  memberColumn: string,
): string {
  return `NOT EXISTS (SELECT 1 FROM "blocks" "team_block" WHERE ("team_block"."blocker_id" = ${viewerParameter} AND "team_block"."blocked_id" = ${memberColumn}) OR ("team_block"."blocker_id" = ${memberColumn} AND "team_block"."blocked_id" = ${viewerParameter}))`;
}

/**
 * A live listing its owner shows and no moderator has taken down: the
 * `teamPublic` row of `LISTING_READ_SURFACES`, its clauses joined without
 * outer parentheses as the team reads have always spliced it.
 */
export function publiclyVisibleListingSql(listingAlias: string): string {
  return listingReadSqlClauses('teamPublic', listingAlias).join(' AND ');
}

/** Leaves out the 18+ category, which public reads never list. */
export function notAdultListingSql(listingAlias: string): string {
  return `NOT ('${ADULT_LISTING_CATEGORY_SLUG}' = ANY("${listingAlias}"."cats"))`;
}
