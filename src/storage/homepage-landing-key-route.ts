import { photoVisibleSql } from '../common/member-ref';
import { EVENT_MODERATION_SUBJECT_TYPE } from '../events/event-read-surfaces';
import { isHomepageLandingScopedKey } from './storage-key';

/**
 * Homepage landing: whether `GET /files/*` may serve a homepage-landing
 * scoped key (`homepage-landing/<uuid>/<uuid><ext>`). The key names nobody
 * and is the one image kind a signed-out visitor of the homepage loads, so
 * it is served only while a `landing_feature` slot stores it AND the slot
 * would show it on the public homepage right now. The rule applies to every
 * viewer, with one staff allowance on member slots (below). A copy whose
 * write rolled back, a replaced copy, or a copy whose source has changed
 * answers false, like an unknown key.
 *
 * The SQL lives here, apart from `FilesController`, so the route needs no
 * landing import. Each branch mirrors a landing eligibility rule in
 * `LandingService` (`isMemberEligible`, `isCommunityEligible`,
 * `isGatheringEligible`, `isStoryEligible`); keep them in sync by hand.
 *
 * - Member slot (`copy.photoKey`): the member shows their photo, consented
 *   to being featured, has an open profile that is not paused, and an active
 *   account. A copy of the member's avatar (`photoSource: 'avatar'`) is
 *   served only while the profile still stores the avatar value it was
 *   copied from (`photoSourceKey`), so a member who changes or removes their
 *   photo stops serving the old copy on the next request. The slot must be
 *   active, except for a staff viewer (`$2` true), so the admin editor can
 *   preview a paused slot while everyone else stops loading it.
 * - Community, gathering and story slots (`copy.imageKey`): the slot is
 *   active, the target still stores the cover the copy was made from
 *   (`imageSourceKey`), and the target is still eligible for the homepage.
 *   A community is publicly listed and clear of a moderator takedown keyed
 *   by its slug or id, as `community.eligibility.ts` in `public-copies`
 *   reads it.
 *
 * Parameters: `$1` the key, `$2` whether the viewer is staff.
 */
export const SERVABLE_HOMEPAGE_LANDING_KEY_SQL = `SELECT 1 AS "found"
  WHERE EXISTS (
    SELECT 1
      FROM "landing_feature" lf
      JOIN "profiles" p ON p."user_id" = lf."target_id"
      JOIN "users" u ON u."id" = p."user_id"
     WHERE lf."section" = 'member'
       AND (lf."active" = true OR $2)
       AND lf."copy"->>'photoKey' = $1
       AND (lf."copy"->>'photoSource' IS DISTINCT FROM 'avatar'
         OR lf."copy"->>'photoSourceKey' = p."avatar_url")
       AND ${photoVisibleSql('p')}
       AND p."featured_consent" = true
       AND p."visibility" = 'open'
       AND (p."hidden_until" IS NULL OR p."hidden_until" <= now())
       AND u."status" = 'active'
  )
  OR EXISTS (
    SELECT 1
      FROM "landing_feature" lf
      JOIN "communities" c ON c."id" = lf."target_id"
     WHERE lf."section" = 'community'
       AND lf."active" = true
       AND lf."copy"->>'imageKey' = $1
       AND lf."copy"->>'imageSourceKey' = c."cover_image_url"
       AND c."is_publicly_listed" = true
       AND c."access_tier" = 'public'
       AND c."archived_at" IS NULL
       AND c."parent_id" IS NULL
       AND c."kind" = 'community'
       AND NOT EXISTS (
         SELECT 1 FROM "content_moderation" community_moderation
          WHERE community_moderation."subject_type" = 'community'
            AND community_moderation."subject_id" IN (c."slug", c."id"::text)
            AND (community_moderation."hidden_at" IS NOT NULL
              OR community_moderation."removed_at" IS NOT NULL)
       )
  )
  OR EXISTS (
    SELECT 1
      FROM "landing_feature" lf
      JOIN "events" e ON e."id" = lf."target_id"
     WHERE lf."section" = 'gathering'
       AND lf."active" = true
       AND lf."copy"->>'imageKey' = $1
       AND lf."copy"->>'imageSourceKey' = e."cover_image_url"
       AND e."status" = 'published'
       AND e."visibility" = 'public'
       AND COALESCE(e."end_at", e."start_at") > now()
       AND NOT EXISTS (
         SELECT 1 FROM "content_moderation" moderation
          WHERE moderation."subject_type" = '${EVENT_MODERATION_SUBJECT_TYPE}'
            AND moderation."subject_id" = e."id"::text
            AND (moderation."hidden_at" IS NOT NULL
              OR moderation."removed_at" IS NOT NULL)
       )
  )
  OR EXISTS (
    SELECT 1
      FROM "landing_feature" lf
      JOIN "magazine_article" a ON a."id" = lf."target_id"
     WHERE lf."section" = 'story'
       AND lf."active" = true
       AND lf."copy"->>'imageKey' = $1
       AND lf."copy"->>'imageSourceKey' = a."hero_image_key"
       AND a."published_at" IS NOT NULL
       AND a."published_at" <= now()
       AND a."translation_of_article_id" IS NULL
  )`;

/** Anything that runs a parameterised query: a repository, a `DataSource`
 *  or an `EntityManager`. */
export interface HomepageLandingKeyQueryable {
  query: (sql: string, params?: unknown[]) => Promise<unknown>;
}

/** Whether a homepage-landing scoped key may be served now. A staff viewer
 *  (`isStaffViewer`) also reads a member photo on a paused slot. Any other
 *  value answers false with no query. */
export async function isServableHomepageLandingKey(
  queryable: HomepageLandingKeyQueryable,
  key: string,
  isStaffViewer: boolean,
): Promise<boolean> {
  if (!isHomepageLandingScopedKey(key)) {
    return false;
  }
  const rows = await queryable.query(SERVABLE_HOMEPAGE_LANDING_KEY_SQL, [
    key,
    isStaffViewer,
  ]);
  return Array.isArray(rows) && rows.length > 0;
}
