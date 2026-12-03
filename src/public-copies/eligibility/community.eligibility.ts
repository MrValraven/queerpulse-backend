import { AccessTier } from '../../communities/entities/community.entity';
import { PublicCopySurface } from '../entities/public-copy.entity';
import type { PublicCopyCandidateSource } from './public-copy-candidate-source';

/**
 * The signed-out community teaser (`GET /communities/:slug/public`), as
 * `CommunityPublicService.getPublicTeaser` reads it, over the community
 * aliased `c`:
 * - the owner listed it publicly (`is_publicly_listed`);
 * - it is not archived (`archived_at`);
 * - it is a top-level community (`parent_id` is null), so a space is out;
 * - its tier is `public` or `request`;
 * - and no moderator takedown stands against it (`content_moderation`,
 *   subject type `community`, keyed by the slug as
 *   `CommunitiesService` writes it, or by the id).
 */
const TEASABLE_COMMUNITY_WHERE_SQL = `"c"."is_publicly_listed" = true
      AND "c"."archived_at" IS NULL
      AND "c"."parent_id" IS NULL
      AND "c"."access_tier"::text IN ('${AccessTier.Public}', '${AccessTier.Request}')
      AND NOT EXISTS (
        SELECT 1 FROM "content_moderation" "community_moderation"
        WHERE "community_moderation"."subject_type" = 'community'
          AND "community_moderation"."subject_id" IN ("c"."slug", "c"."id"::text)
          AND ("community_moderation"."hidden_at" IS NOT NULL
            OR "community_moderation"."removed_at" IS NOT NULL)
      )`;

/**
 * The community surfaces' eligibility, over the `public_copies` row `pc`:
 * the community `pc.community_id` names passes the teaser gate and its
 * `cover_image_url` (cover) or `avatar_image_url` (avatar) still holds the
 * copied value.
 */
export const COMMUNITY_PUBLIC_COPY_SQL = `("pc"."surface" IN ('${PublicCopySurface.CommunityCover}', '${PublicCopySurface.CommunityAvatar}') AND EXISTS (
    SELECT 1 FROM "communities" "c"
    WHERE "c"."id" = "pc"."community_id"
      AND ${TEASABLE_COMMUNITY_WHERE_SQL}
      AND (
        ("pc"."surface" = '${PublicCopySurface.CommunityCover}' AND "c"."cover_image_url" = "pc"."source_key")
        OR ("pc"."surface" = '${PublicCopySurface.CommunityAvatar}' AND "c"."avatar_image_url" = "pc"."source_key")
      )
  ))`;

/** Every teasable community's cover and avatar, for the backfill. */
export const COMMUNITY_PUBLIC_COPY_CANDIDATES: readonly PublicCopyCandidateSource[] =
  [
    {
      surface: PublicCopySurface.CommunityCover,
      candidatesSql: `SELECT NULL::uuid AS "userId", "c"."id" AS "communityId",
        NULL::uuid AS "subprofileId", NULL::text AS "targetRef",
        "c"."cover_image_url" AS "sourceValue"
      FROM "communities" "c"
      WHERE ${TEASABLE_COMMUNITY_WHERE_SQL}
        AND "c"."cover_image_url" IS NOT NULL
      ORDER BY "c"."id"`,
    },
    {
      surface: PublicCopySurface.CommunityAvatar,
      candidatesSql: `SELECT NULL::uuid AS "userId", "c"."id" AS "communityId",
        NULL::uuid AS "subprofileId", NULL::text AS "targetRef",
        "c"."avatar_image_url" AS "sourceValue"
      FROM "communities" "c"
      WHERE ${TEASABLE_COMMUNITY_WHERE_SQL}
        AND "c"."avatar_image_url" IS NOT NULL
      ORDER BY "c"."id"`,
    },
  ];
