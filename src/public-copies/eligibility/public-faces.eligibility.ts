import { photoVisibleSql } from '../../common/member-ref';
import { GOVERNANCE_OVERVIEW_ID } from '../../governance/entities/governance-overview.entity';
import { InviteStatus } from '../../membership/entities/invite.entity';
import { PublicCopySurface } from '../entities/public-copy.entity';
import type { PublicCopyCandidateSource } from './public-copy-candidate-source';

/**
 * The small public faces' eligibility, over the `public_copies` row `pc`.
 *
 * Three surfaces have a public read that emits a copy:
 * - `council-seat-avatar`: the advisory council on `GET /governance/overview`,
 *   which the governance page and the Studio landing team both render;
 * - `press-contact-avatar`: the contacts on `GET /press-kit`;
 * - `invite-inviter-avatar`: the inviter card on `GET /invites/:code`.
 *
 * `quiz-host-avatar` has no branch: the signed-out join card
 * (`GET /quizshow/join-preview/:code`) carries the quiz title and status
 * only (contract 5.1), and the host card rides on `POST /quizshow/join`,
 * which only signed-in active members reach and which keeps the member's
 * own avatar URL. No public read emits that surface, so no row of it is
 * ever served, and the nightly prune removes any that appears.
 *
 * Every branch requires `pc.source_key` to equal the live column value, so a
 * replaced photo stops serving on the next request.
 */

/**
 * The member avatar a public face shows, over the profile aliased `p` and
 * the account aliased `u`: the account is `active` and the member shows
 * their photo (`photo_visible`, the `toVisibleAvatarUrl` gate), and
 * `avatar_url` still holds the copied value.
 */
const VISIBLE_MEMBER_AVATAR_WHERE_SQL = `"u"."status" = 'active'
      AND ${photoVisibleSql('"p"')}`;

/**
 * Every council seat on the singleton overview row, one `"seat"."entry"`
 * jsonb object per seat. A council value that is not an array reads as no
 * seats, so a malformed row can never make this fragment raise (it is part
 * of the files route's single eligibility statement for every surface).
 */
const COUNCIL_SEATS_FROM_SQL = `"governance_overview" "go"
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof("go"."council") = 'array'
          THEN "go"."council" ELSE '[]'::jsonb END
      ) AS "seat"("entry")
      INNER JOIN "profiles" "p"
        ON "p"."user_id"::text = lower("seat"."entry" ->> 'memberId')
      INNER JOIN "users" "u" ON "u"."id" = "p"."user_id"`;

/**
 * Council seat avatar: served while `pc.user_id` holds a seat on the
 * overview row and `GovernanceOverviewService.getOverview` shows that seat
 * with a face, as `MemberLookup.byUserIds` with `drop` and `toMemberRef`
 * read it (a profile row, an active account, the photo shown), and
 * `avatar_url` still holds the copied value. One person holds at most one
 * seat (`assertSeatsAreStaff`), so the seat is keyed by the member alone.
 */
const COUNCIL_SEAT_AVATAR_PUBLIC_COPY_SQL = `("pc"."surface" = '${PublicCopySurface.CouncilSeatAvatar}' AND EXISTS (
    SELECT 1 FROM ${COUNCIL_SEATS_FROM_SQL}
    WHERE "go"."id" = '${GOVERNANCE_OVERVIEW_ID}'
      AND "p"."user_id" = "pc"."user_id"
      AND ${VISIBLE_MEMBER_AVATAR_WHERE_SQL}
      AND "p"."avatar_url" = "pc"."source_key"
  ))`;

/**
 * Press contact avatar: served while the contact `pc.target_ref` names is
 * published (`active`, the filter `PressKitService.getPressKit` applies)
 * and its `avatar_url` still holds the copied value. A press contact is an
 * admin-curated row linked to no account, so `pc.user_id` stays null.
 */
const PRESS_CONTACT_AVATAR_PUBLIC_COPY_SQL = `("pc"."surface" = '${PublicCopySurface.PressContactAvatar}' AND EXISTS (
    SELECT 1 FROM "press_contact" "contact"
    WHERE "contact"."id"::text = "pc"."target_ref"
      AND "contact"."active" = true
      AND "contact"."avatar_url" = "pc"."source_key"
  ))`;

/**
 * The invites whose link shows the inviter card today, over the invite
 * aliased `invite`, as `toPublicInviteView` reads it: the invite resolves as
 * `valid` (still `pending` and not past `expires_at`, `resolveInviteStatus`)
 * and the inviter is an active member with the photo shown.
 */
const USABLE_INVITE_FROM_SQL = `"invites" "invite"
      INNER JOIN "users" "u" ON "u"."id" = "invite"."inviter_id"
      INNER JOIN "profiles" "p" ON "p"."user_id" = "invite"."inviter_id"`;

const USABLE_INVITE_WHERE_SQL = `"invite"."status"::text = '${InviteStatus.Pending}'
      AND ("invite"."expires_at" IS NULL OR "invite"."expires_at" > now())
      AND ${VISIBLE_MEMBER_AVATAR_WHERE_SQL}`;

/**
 * Inviter avatar: served while the invite `pc.target_ref` names was sent by
 * `pc.user_id` and its link still shows the inviter card, and the inviter's
 * `avatar_url` still holds the copied value. Keyed per invite, so revoking
 * one link withdraws its copy while the inviter's other links keep theirs.
 */
const INVITE_INVITER_AVATAR_PUBLIC_COPY_SQL = `("pc"."surface" = '${PublicCopySurface.InviteInviterAvatar}' AND EXISTS (
    SELECT 1 FROM ${USABLE_INVITE_FROM_SQL}
    WHERE "invite"."id"::text = "pc"."target_ref"
      AND "invite"."inviter_id" = "pc"."user_id"
      AND ${USABLE_INVITE_WHERE_SQL}
      AND "p"."avatar_url" = "pc"."source_key"
  ))`;

/** The public faces' eligibility, over the `public_copies` row `pc`. */
export const PUBLIC_FACES_PUBLIC_COPY_SQL = `(${COUNCIL_SEAT_AVATAR_PUBLIC_COPY_SQL}
  OR ${PRESS_CONTACT_AVATAR_PUBLIC_COPY_SQL}
  OR ${INVITE_INVITER_AVATAR_PUBLIC_COPY_SQL})`;

/** Every public face shown today, for the backfill. */
export const PUBLIC_FACES_PUBLIC_COPY_CANDIDATES: readonly PublicCopyCandidateSource[] =
  [
    {
      surface: PublicCopySurface.CouncilSeatAvatar,
      candidatesSql: `SELECT DISTINCT "p"."user_id" AS "userId", NULL::uuid AS "communityId",
        NULL::uuid AS "subprofileId", NULL::text AS "targetRef",
        "p"."avatar_url" AS "sourceValue"
      FROM ${COUNCIL_SEATS_FROM_SQL}
      WHERE "go"."id" = '${GOVERNANCE_OVERVIEW_ID}'
        AND ${VISIBLE_MEMBER_AVATAR_WHERE_SQL}
        AND "p"."avatar_url" IS NOT NULL
      ORDER BY "p"."user_id"`,
    },
    {
      surface: PublicCopySurface.PressContactAvatar,
      candidatesSql: `SELECT NULL::uuid AS "userId", NULL::uuid AS "communityId",
        NULL::uuid AS "subprofileId", "contact"."id"::text AS "targetRef",
        "contact"."avatar_url" AS "sourceValue"
      FROM "press_contact" "contact"
      WHERE "contact"."active" = true
        AND "contact"."avatar_url" IS NOT NULL
      ORDER BY "contact"."id"`,
    },
    {
      surface: PublicCopySurface.InviteInviterAvatar,
      candidatesSql: `SELECT "invite"."inviter_id" AS "userId", NULL::uuid AS "communityId",
        NULL::uuid AS "subprofileId", "invite"."id"::text AS "targetRef",
        "p"."avatar_url" AS "sourceValue"
      FROM ${USABLE_INVITE_FROM_SQL}
      WHERE ${USABLE_INVITE_WHERE_SQL}
        AND "p"."avatar_url" IS NOT NULL
      ORDER BY "invite"."id"`,
    },
  ];
