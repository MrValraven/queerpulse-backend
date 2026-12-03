import { photoVisibleSql } from '../../common/member-ref';
import { PublicCopySurface } from '../entities/public-copy.entity';
import type { PublicCopyCandidateSource } from './public-copy-candidate-source';

/**
 * The opt-in public profile (`GET /public/profiles/:slug`), as
 * `PublicProfilesService.publishedProfileQuery` and its takedown gate read
 * it, over the profile aliased `p`:
 * - the account is `active` (`users.status`);
 * - the member turned the public page on (`member_preferences`
 *   `public_profile_enabled`, an inner join, so a missing row fails closed);
 * - `profiles.visibility` is `open`;
 * - no live "Hide me for 24 hours" (`profiles.hidden_until`);
 * - no moderator takedown (`content_moderation`, subject type `member`,
 *   keyed by the slug or the user id, hidden or removed).
 */
const PUBLISHED_PROFILE_FROM_SQL = `"profiles" "p"
      INNER JOIN "users" "u" ON "u"."id" = "p"."user_id" AND "u"."status" = 'active'
      INNER JOIN "member_preferences" "mp" ON "mp"."user_id" = "p"."user_id" AND "mp"."public_profile_enabled" = true`;

const PUBLISHED_PROFILE_WHERE_SQL = `"p"."visibility" = 'open'
      AND ("p"."hidden_until" IS NULL OR "p"."hidden_until" <= now())
      AND NOT EXISTS (
        SELECT 1 FROM "content_moderation" "member_moderation"
        WHERE "member_moderation"."subject_type" = 'member'
          AND "member_moderation"."subject_id" IN ("p"."slug", "p"."user_id"::text)
          AND ("member_moderation"."hidden_at" IS NOT NULL
            OR "member_moderation"."removed_at" IS NOT NULL)
      )`;

/**
 * Profile avatar: served while the profile is published, the member shows
 * their photo (`photo_visible`, the `toVisibleAvatarUrl` gate) and
 * `avatar_url` still holds the copied value. Keyed by `pc.user_id`.
 */
const PROFILE_AVATAR_PUBLIC_COPY_SQL = `("pc"."surface" = '${PublicCopySurface.ProfileAvatar}' AND EXISTS (
    SELECT 1 FROM ${PUBLISHED_PROFILE_FROM_SQL}
    WHERE "p"."user_id" = "pc"."user_id"
      AND ${PUBLISHED_PROFILE_WHERE_SQL}
      AND ${photoVisibleSql('"p"')}
      AND "p"."avatar_url" = "pc"."source_key"
  ))`;

/**
 * Profile work image: served while the profile is published and the work
 * item `pc.target_ref` names still belongs to `pc.user_id` and still holds
 * the copied value in `image_url`. The public page emits every work item of
 * the member (`toPublicProfile`, `work[].imageUrl`), with no photo toggle.
 */
const PROFILE_WORK_PUBLIC_COPY_SQL = `("pc"."surface" = '${PublicCopySurface.ProfileWork}' AND EXISTS (
    SELECT 1 FROM ${PUBLISHED_PROFILE_FROM_SQL}
      INNER JOIN "work_items" "wi" ON "wi"."user_id" = "p"."user_id"
    WHERE "p"."user_id" = "pc"."user_id"
      AND ${PUBLISHED_PROFILE_WHERE_SQL}
      AND "wi"."id"::text = "pc"."target_ref"
      AND "wi"."image_url" = "pc"."source_key"
  ))`;

/** The profile surfaces' eligibility, over the `public_copies` row `pc`. */
export const PROFILE_PUBLIC_COPY_SQL = `(${PROFILE_AVATAR_PUBLIC_COPY_SQL}
  OR ${PROFILE_WORK_PUBLIC_COPY_SQL})`;

/** Every published profile's avatar and work images, for the backfill. */
export const PROFILE_PUBLIC_COPY_CANDIDATES: readonly PublicCopyCandidateSource[] =
  [
    {
      surface: PublicCopySurface.ProfileAvatar,
      candidatesSql: `SELECT "p"."user_id" AS "userId", NULL::uuid AS "communityId",
        NULL::uuid AS "subprofileId", NULL::text AS "targetRef",
        "p"."avatar_url" AS "sourceValue"
      FROM ${PUBLISHED_PROFILE_FROM_SQL}
      WHERE ${PUBLISHED_PROFILE_WHERE_SQL}
        AND ${photoVisibleSql('"p"')}
        AND "p"."avatar_url" IS NOT NULL
      ORDER BY "p"."user_id"`,
    },
    {
      surface: PublicCopySurface.ProfileWork,
      candidatesSql: `SELECT "p"."user_id" AS "userId", NULL::uuid AS "communityId",
        NULL::uuid AS "subprofileId", "wi"."id"::text AS "targetRef",
        "wi"."image_url" AS "sourceValue"
      FROM ${PUBLISHED_PROFILE_FROM_SQL}
        INNER JOIN "work_items" "wi" ON "wi"."user_id" = "p"."user_id"
      WHERE ${PUBLISHED_PROFILE_WHERE_SQL}
        AND "wi"."image_url" IS NOT NULL
      ORDER BY "p"."user_id", "wi"."id"`,
    },
  ];
