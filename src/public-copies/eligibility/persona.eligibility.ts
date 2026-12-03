import {
  SubprofileStatus,
  SubprofileVisibility,
} from '../../subprofiles/entities/subprofile.entity';
import {
  personaCreatorActiveSql,
  unlinkedPersonaSql,
} from '../../subprofiles/persona-creator-gates';
import { SUBPROFILE_MODERATION_SUBJECT_TYPE } from '../../subprofiles/subprofile-takedown';
import {
  STUDIO_ARTIST_KIND_LIST_SQL,
  openUpcomingEventSql,
} from '../../studio/studio-discovery-sql';
import {
  landingArtistPersonaSql,
  landingLiveArtistSql,
  landingPreviewEligibleSql,
} from '../../studio/studio-landing-sql';
import { PublicCopySurface } from '../entities/public-copy.entity';
import type { PublicCopyCandidateSource } from './public-copy-candidate-source';

/**
 * Splits a `persona-item` target ref into the item id and the image slot.
 * The item's main image is the bare item id; a nested image adds a slot:
 * `<itemId>:before` for `structured.coverUp.beforeImageUrl` and
 * `<itemId>:session-<index>` for `structured.sessions[<index>].imageUrl`.
 */
export const PERSONA_ITEM_SLOT_SEPARATOR = ':';

/** Where an image sits on a persona item (`listItemImageRefs` order). */
export type PersonaItemImageSlot =
  | { kind: 'image' }
  | { kind: 'cover-up-before' }
  | { kind: 'session'; index: number };

/** The `target_ref` of one persona item image slot. */
export function personaItemImageTargetRef(
  itemId: string,
  slot: PersonaItemImageSlot,
): string {
  if (slot.kind === 'image') {
    return itemId;
  }
  if (slot.kind === 'cover-up-before') {
    return `${itemId}${PERSONA_ITEM_SLOT_SEPARATOR}before`;
  }
  return `${itemId}${PERSONA_ITEM_SLOT_SEPARATOR}session-${slot.index}`;
}

/**
 * The persona page a signed-out visitor may open at `/p/:handle` (and read
 * the posts of), as `SubprofilePublicReadService.assertPublicViewVisible`
 * decides it for a viewer who is not an active member, over the persona
 * aliased `sp`:
 * - the creator's account is active (SEC-33, `personaCreatorActiveSql`);
 * - no `removed_at`;
 * - published;
 * - `open` visibility (`private` and `network` are refused);
 * - unlinked (a linked persona names its owner, so it is members only);
 * - no moderator takedown (`content_moderation`, subject type
 *   `subprofile`, keyed by the persona id, hidden or removed).
 */
const PUBLIC_PERSONA_PAGE_WHERE_SQL = `(${personaCreatorActiveSql('sp')}
      AND "sp"."removed_at" IS NULL
      AND "sp"."status" = '${SubprofileStatus.Published}'
      AND "sp"."visibility" = '${SubprofileVisibility.Open}'
      AND ${unlinkedPersonaSql('sp')}
      AND NOT EXISTS (
        SELECT 1 FROM "content_moderation" "persona_moderation"
        WHERE "persona_moderation"."subject_type" = '${SUBPROFILE_MODERATION_SUBJECT_TYPE}'
          AND "persona_moderation"."subject_id" = "sp"."id"::text
          AND ("persona_moderation"."hidden_at" IS NOT NULL
            OR "persona_moderation"."removed_at" IS NOT NULL)
      ))`;

/** An approved landing preview, its track and release, under the aliases
 *  `landing_preview`, `landing_track` and `landing_release`, as
 *  `StudioLandingReadService` joins them. */
const LANDING_PREVIEW_FROM_SQL = `"studio_landing_previews" "landing_preview"
        INNER JOIN "studio_tracks" "landing_track" ON "landing_track"."id" = "landing_preview"."track_id"
        INNER JOIN "studio_releases" "landing_release" ON "landing_release"."id" = "landing_track"."release_id"`;

/**
 * A persona the public Studio landing (`GET /studio/landing`) shows with its
 * avatar, over the persona aliased `sp`. A landing persona first (a Studio
 * artist kind, listenable, creator active), then one of:
 * - an artist card the artist consented to (`studio_landing_artist_cards`);
 * - the release persona of an approved preview whose track passes every
 *   landing rule (`landingPreviewEligibleSql`);
 * - a linked live artist with an event affiliation on an open upcoming
 *   public event, which covers the next event card. That card shows the
 *   earliest such event only, so this branch is a little wider than the
 *   card: it keeps serving while the artist has any upcoming public event.
 * The landing shows linked and unlinked artists alike, so this branch reads
 * no link visibility of its own.
 */
const STUDIO_LANDING_PERSONA_WHERE_SQL = `(${landingArtistPersonaSql('sp')}
      AND (
        EXISTS (
          SELECT 1 FROM "studio_landing_artist_cards" "landing_card"
          WHERE "landing_card"."subprofile_id" = "sp"."id"
            AND "landing_card"."has_consent"
        )
        OR EXISTS (
          SELECT 1 FROM ${LANDING_PREVIEW_FROM_SQL}
          WHERE "landing_release"."subprofile_id" = "sp"."id"
            AND "landing_preview"."status" = 'approved'
            AND ${landingPreviewEligibleSql('landing_track', 'landing_release', 'sp')}
        )
        OR (
          "sp"."link_visibility" = 'linked'
          AND ${landingLiveArtistSql('sp')}
          AND EXISTS (
            SELECT 1 FROM "subprofile_affiliations" "landing_affiliation"
            INNER JOIN "events" "landing_event" ON "landing_event"."slug" = "landing_affiliation"."target_slug"
            WHERE "landing_affiliation"."subprofile_id" = "sp"."id"
              AND "landing_affiliation"."target_type" = 'event'
              AND ${openUpcomingEventSql('landing_event')}
              AND "landing_event"."visibility" = 'public'
          )
        )
      ))`;

/**
 * Persona avatar: served while the persona's page is public or the Studio
 * landing shows the persona, and `avatar_url` still holds the copied value.
 * Keyed by `pc.subprofile_id`.
 */
const PERSONA_AVATAR_PUBLIC_COPY_SQL = `("pc"."surface" = '${PublicCopySurface.PersonaAvatar}' AND EXISTS (
    SELECT 1 FROM "subprofiles" "sp"
    WHERE "sp"."id" = "pc"."subprofile_id"
      AND "sp"."avatar_url" = "pc"."source_key"
      AND (${PUBLIC_PERSONA_PAGE_WHERE_SQL} OR ${STUDIO_LANDING_PERSONA_WHERE_SQL})
  ))`;

/** Persona cover: served while the page is public and `cover_url` still
 *  holds the copied value. */
const PERSONA_COVER_PUBLIC_COPY_SQL = `("pc"."surface" = '${PublicCopySurface.PersonaCover}' AND EXISTS (
    SELECT 1 FROM "subprofiles" "sp"
    WHERE "sp"."id" = "pc"."subprofile_id"
      AND ${PUBLIC_PERSONA_PAGE_WHERE_SQL}
      AND "sp"."cover_url" = "pc"."source_key"
  ))`;

/**
 * Persona item image: served while the page is public and the slot
 * `pc.target_ref` names (`personaItemImageTargetRef`) on an item of this
 * persona still holds the copied value. The slot part is checked against a
 * fixed pattern before its index is cast, so a malformed ref matches
 * nothing.
 */
const PERSONA_ITEM_PUBLIC_COPY_SQL = `("pc"."surface" = '${PublicCopySurface.PersonaItem}' AND EXISTS (
    SELECT 1 FROM "subprofiles" "sp"
      INNER JOIN "subprofile_items" "si" ON "si"."subprofile_id" = "sp"."id"
    WHERE "sp"."id" = "pc"."subprofile_id"
      AND ${PUBLIC_PERSONA_PAGE_WHERE_SQL}
      AND "si"."id"::text = split_part("pc"."target_ref", '${PERSONA_ITEM_SLOT_SEPARATOR}', 1)
      AND (CASE
        WHEN split_part("pc"."target_ref", '${PERSONA_ITEM_SLOT_SEPARATOR}', 2) = ''
          THEN "si"."image_url"
        WHEN split_part("pc"."target_ref", '${PERSONA_ITEM_SLOT_SEPARATOR}', 2) = 'before'
          THEN "si"."structured" -> 'coverUp' ->> 'beforeImageUrl'
        WHEN split_part("pc"."target_ref", '${PERSONA_ITEM_SLOT_SEPARATOR}', 2) ~ '^session-[0-9]{1,4}$'
          THEN "si"."structured" -> 'sessions'
            -> (substring(split_part("pc"."target_ref", '${PERSONA_ITEM_SLOT_SEPARATOR}', 2) FROM 9)::int)
            ->> 'imageUrl'
      END) = "pc"."source_key"
  ))`;

/**
 * Persona post image: served while the page is public, the persona is a
 * Studio artist kind (the only kinds whose posts the read lists) and the post
 * `pc.target_ref` names still belongs to it and holds the copied value in
 * `image_key`.
 */
const PERSONA_POST_PUBLIC_COPY_SQL = `("pc"."surface" = '${PublicCopySurface.PersonaPost}' AND EXISTS (
    SELECT 1 FROM "subprofiles" "sp"
      INNER JOIN "subprofile_posts" "persona_post" ON "persona_post"."subprofile_id" = "sp"."id"
    WHERE "sp"."id" = "pc"."subprofile_id"
      AND ${PUBLIC_PERSONA_PAGE_WHERE_SQL}
      AND "sp"."kind" IN (${STUDIO_ARTIST_KIND_LIST_SQL})
      AND "persona_post"."id"::text = "pc"."target_ref"
      AND "persona_post"."image_key" = "pc"."source_key"
  ))`;

/**
 * Studio landing preview cover: served while the preview `pc.target_ref`
 * names is approved, its track passes every landing rule
 * (`landingPreviewEligibleSql`, which includes the release persona's own
 * landing rule), the release still belongs to `pc.subprofile_id` and its
 * `cover_key` still holds the copied value.
 */
const STUDIO_PREVIEW_COVER_PUBLIC_COPY_SQL = `("pc"."surface" = '${PublicCopySurface.StudioPreviewCover}' AND EXISTS (
    SELECT 1 FROM ${LANDING_PREVIEW_FROM_SQL}
      INNER JOIN "subprofiles" "landing_persona" ON "landing_persona"."id" = "landing_release"."subprofile_id"
    WHERE "landing_preview"."id"::text = "pc"."target_ref"
      AND "landing_persona"."id" = "pc"."subprofile_id"
      AND "landing_preview"."status" = 'approved'
      AND ${landingPreviewEligibleSql('landing_track', 'landing_release', 'landing_persona')}
      AND "landing_release"."cover_key" = "pc"."source_key"
  ))`;

/**
 * The persona surfaces' eligibility, over the `public_copies` row `pc`:
 * `persona-avatar`, `persona-cover`, `persona-item` and `persona-post` for
 * an Open, published, unlinked persona page at `/p/:handle` (the avatar also
 * while the Studio landing shows the persona), and `studio-preview-cover`
 * for the Studio landing preview covers. Every branch requires
 * `pc.source_key` to equal the live column value.
 */
export const PERSONA_PUBLIC_COPY_SQL = `(${PERSONA_AVATAR_PUBLIC_COPY_SQL}
  OR ${PERSONA_COVER_PUBLIC_COPY_SQL}
  OR ${PERSONA_ITEM_PUBLIC_COPY_SQL}
  OR ${PERSONA_POST_PUBLIC_COPY_SQL}
  OR ${STUDIO_PREVIEW_COVER_PUBLIC_COPY_SQL})`;

/**
 * The persona surfaces' backfill targets: every image a public persona page
 * or the Studio landing shows today. Items of a section the persona's kind
 * hides are listed too (the read hides them by kind, which SQL does not
 * know), so the backfill may copy a few images no page shows yet.
 */
export const PERSONA_PUBLIC_COPY_CANDIDATES: readonly PublicCopyCandidateSource[] =
  [
    {
      surface: PublicCopySurface.PersonaAvatar,
      candidatesSql: `SELECT NULL::uuid AS "userId", NULL::uuid AS "communityId",
        "sp"."id" AS "subprofileId", NULL::text AS "targetRef",
        "sp"."avatar_url" AS "sourceValue"
      FROM "subprofiles" "sp"
      WHERE (${PUBLIC_PERSONA_PAGE_WHERE_SQL} OR ${STUDIO_LANDING_PERSONA_WHERE_SQL})
        AND "sp"."avatar_url" IS NOT NULL
      ORDER BY "sp"."id"`,
    },
    {
      surface: PublicCopySurface.PersonaCover,
      candidatesSql: `SELECT NULL::uuid AS "userId", NULL::uuid AS "communityId",
        "sp"."id" AS "subprofileId", NULL::text AS "targetRef",
        "sp"."cover_url" AS "sourceValue"
      FROM "subprofiles" "sp"
      WHERE ${PUBLIC_PERSONA_PAGE_WHERE_SQL}
        AND "sp"."cover_url" IS NOT NULL
      ORDER BY "sp"."id"`,
    },
    {
      surface: PublicCopySurface.PersonaItem,
      candidatesSql: `SELECT NULL::uuid AS "userId", NULL::uuid AS "communityId",
        "sp"."id" AS "subprofileId", "si"."id"::text AS "targetRef",
        "si"."image_url" AS "sourceValue"
      FROM "subprofiles" "sp"
        INNER JOIN "subprofile_items" "si" ON "si"."subprofile_id" = "sp"."id"
      WHERE ${PUBLIC_PERSONA_PAGE_WHERE_SQL}
        AND "si"."image_url" IS NOT NULL
        AND "si"."image_url" <> ''
      ORDER BY "sp"."id", "si"."id"`,
    },
    {
      surface: PublicCopySurface.PersonaItem,
      candidatesSql: `SELECT NULL::uuid AS "userId", NULL::uuid AS "communityId",
        "sp"."id" AS "subprofileId",
        "si"."id"::text || '${PERSONA_ITEM_SLOT_SEPARATOR}before' AS "targetRef",
        "si"."structured" -> 'coverUp' ->> 'beforeImageUrl' AS "sourceValue"
      FROM "subprofiles" "sp"
        INNER JOIN "subprofile_items" "si" ON "si"."subprofile_id" = "sp"."id"
      WHERE ${PUBLIC_PERSONA_PAGE_WHERE_SQL}
        AND COALESCE("si"."structured" -> 'coverUp' ->> 'beforeImageUrl', '') <> ''
      ORDER BY "sp"."id", "si"."id"`,
    },
    {
      surface: PublicCopySurface.PersonaItem,
      candidatesSql: `SELECT NULL::uuid AS "userId", NULL::uuid AS "communityId",
        "sp"."id" AS "subprofileId",
        "si"."id"::text || '${PERSONA_ITEM_SLOT_SEPARATOR}session-' || ("session_entry"."position" - 1)::text AS "targetRef",
        "session_entry"."value" ->> 'imageUrl' AS "sourceValue"
      FROM "subprofiles" "sp"
        INNER JOIN "subprofile_items" "si" ON "si"."subprofile_id" = "sp"."id"
        CROSS JOIN LATERAL jsonb_array_elements(
          CASE WHEN jsonb_typeof("si"."structured" -> 'sessions') = 'array'
            THEN "si"."structured" -> 'sessions'
            ELSE '[]'::jsonb
          END
        ) WITH ORDINALITY AS "session_entry"("value", "position")
      WHERE ${PUBLIC_PERSONA_PAGE_WHERE_SQL}
        AND "session_entry"."position" <= 10000
        AND COALESCE("session_entry"."value" ->> 'imageUrl', '') <> ''
      ORDER BY "sp"."id", "si"."id", "session_entry"."position"`,
    },
    {
      surface: PublicCopySurface.PersonaPost,
      candidatesSql: `SELECT NULL::uuid AS "userId", NULL::uuid AS "communityId",
        "sp"."id" AS "subprofileId", "persona_post"."id"::text AS "targetRef",
        "persona_post"."image_key" AS "sourceValue"
      FROM "subprofiles" "sp"
        INNER JOIN "subprofile_posts" "persona_post" ON "persona_post"."subprofile_id" = "sp"."id"
      WHERE ${PUBLIC_PERSONA_PAGE_WHERE_SQL}
        AND "sp"."kind" IN (${STUDIO_ARTIST_KIND_LIST_SQL})
        AND "persona_post"."image_key" IS NOT NULL
      ORDER BY "sp"."id", "persona_post"."id"`,
    },
    {
      surface: PublicCopySurface.StudioPreviewCover,
      candidatesSql: `SELECT NULL::uuid AS "userId", NULL::uuid AS "communityId",
        "landing_persona"."id" AS "subprofileId",
        "landing_preview"."id"::text AS "targetRef",
        "landing_release"."cover_key" AS "sourceValue"
      FROM ${LANDING_PREVIEW_FROM_SQL}
        INNER JOIN "subprofiles" "landing_persona" ON "landing_persona"."id" = "landing_release"."subprofile_id"
      WHERE "landing_preview"."status" = 'approved'
        AND ${landingPreviewEligibleSql('landing_track', 'landing_release', 'landing_persona')}
        AND "landing_release"."cover_key" IS NOT NULL
      ORDER BY "landing_preview"."id"`,
    },
  ];
