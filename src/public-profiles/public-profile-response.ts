import { toImageUrl } from '../common/image-url';
import { Activity } from '../profiles/entities/activity.entity';
import { Profile } from '../users/entities/profile.entity';
import { SocialLink } from '../profiles/entities/social-link.entity';
import { WorkItem } from '../profiles/entities/work-item.entity';

export interface PublicSocialLinkView {
  platform: string;
  urlOrHandle: string;
}

/**
 * One "Recent activity" entry as the open web sees it.
 *
 * Deliberately carries NO deep link (`toLink` is dropped): a public activity
 * entry states a fact ("Posted in X"), it does not hand a logged-out visitor a
 * map of the member's in-app URLs. Only `kind` (for the icon), `title` and an
 * optional `sub` cross the boundary.
 */
export interface PublicActivityView {
  kind: string;
  title: string;
  sub: string | null;
}

export interface PublicWorkView {
  category: string;
  title: string;
  year: string;
  imageUrl: string | null;
}

/**
 * The image values the public page emits, resolved by
 * `PublicProfilesService.getBySlug` through
 * `PublicCopiesService.publicValueFor` after the publish and takedown gates
 * passed. Each one is a `public-copies/...` key, an allowed external
 * `https://` URL, or null. Every `/files/*` object is served to signed-in
 * active members only, so a raw `avatar_url` or `image_url` column value
 * would show a signed-out visitor a broken image and name the member's
 * private key. The mapper never reads those columns: it emits only these.
 */
export interface PublicProfileImages {
  /** Null when `photoVisible` is off: the caller never asks for a copy. */
  avatarValue: string | null;
  /** Keyed by `WorkItem.id`, the `targetRef` of the work copy. */
  workImageValueByItemId: ReadonlyMap<string, string | null>;
}

/**
 * The ONLY member data this backend serves to an unauthenticated caller.
 *
 * 🔴 This interface is a published surface, not an internal DTO. Everything on
 * it is readable by anyone on the open web — scrapers, search-engine crawlers,
 * an ex, an employer — with no account, no invite and no audit trail. Treat any
 * addition here as a product decision about publishing to the world, not as a
 * field mapping.
 *
 * The maintainer's decided set is: display name, pronouns, tagline, avatar,
 * bio, links/socials, and public work/portfolio. Nothing else.
 */
export interface PublicProfileResponse {
  slug: string;
  displayName: string;
  pronouns: string | null;
  tagline: string | null;
  /** Null once the member has turned "Show your photo" off — the toggle binds
   *  on the open web exactly as it does in-app. See the mapper. */
  avatarUrl: string | null;
  bio: string | null;
  socials: PublicSocialLinkView[];
  work: PublicWorkView[];
  // Recent public activity. This is a DELIBERATE addition to the published set
  // (2026-08-03): the profile "Recent activity" feed became real, and it is now
  // shown on the opt-in public page for a doubly-opted-in member (visibility =
  // open AND public_profile_enabled). It is safe to publish because the rows
  // are already filtered at the WRITE: the activity table only ever records
  // public-visibility events, forum threads, and posts in public-tier
  // communities — nothing from a members-only / invite / private space (see the
  // profiles `ActivityListener`). No deep links are exposed (see
  // `PublicActivityView`). Reconsider this the day a non-public action can
  // reach the activity table.
  activity: PublicActivityView[];
}

/**
 * Explicit ALLOWLIST projection — deliberately not `{ ...profile }` minus an
 * omit list, and deliberately not built on `toProfileCard`/`toFullProfile`.
 *
 * The difference matters on the day someone adds a column to `profiles`. With a
 * spread-minus-omit, a new column is published to the open web the moment it
 * merges, and the only thing standing between a member and that disclosure is
 * whether the author of an unrelated migration remembered this file exists.
 * With a named-field allowlist, a new column is invisible here until someone
 * writes its name in, which is exactly the review conversation that should
 * happen. The same reasoning is why this does not reuse the member-facing
 * mappers in `src/profiles/profile-response.ts`: those are shaped for an
 * authenticated audience and grow fields (they already carry `identities`,
 * `lookingFor`, `openTo`, `vouchCount`, `location`, `visibility`) that must
 * never cross this boundary.
 *
 * Fields consciously NOT published, each verified against the entities:
 *   - `users.email`                         — contact data, never public.
 *   - `profiles.identities`                 — special-category data (owner-only).
 *   - `profiles.discoverableIdentities`     — opt-in for the MEMBER directory
 *                                             only; publishing it here would
 *                                             re-scope a consent that was given
 *                                             for a signed-in audience.
 *   - `profiles.lookingFor`, `openTo`       — private/relational intent.
 *   - anything from `member_preferences`    — `outAtWork` and `transSupport` are
 *                                             outness disclosures; the flag
 *                                             itself is a gate, not a field.
 *   - vouch counts, connections, groups     — social graph.
 *   - `profiles.location`, `now`, `tags`    — not in the decided set; `location`
 *                                             in particular is safety-sensitive.
 *   - `verified`, `joinedAt`, `visibility`  — account/moderation state.
 *   - `board`, `skills`, `shapings`,
 *     `related`                             — not in the decided set.
 *
 * `activity` IS now published (see the field's note on `PublicProfileResponse`)
 * — a deliberate 2026-08-03 decision, safe only because the activity table is
 * write-filtered to public-visible actions.
 */
export function toPublicProfile(
  profile: Profile,
  socials: SocialLink[],
  work: WorkItem[],
  activity: Activity[],
  images: PublicProfileImages,
): PublicProfileResponse {
  return {
    slug: profile.slug,
    // A single display name rather than first/last as separate fields: the
    // public page renders one name, and splitting it invites callers to build
    // "lastname" indexes off an endpoint meant to show a person, not a record.
    //
    // PUBLISHING THE SURNAME IS A DELIBERATE DECISION, not an artefact of the
    // entity having `firstName`/`lastName`. It was raised and kept: this page
    // is opt-in AND requires `visibility = open`, and a public figure being
    // findable by their full name is the point of opting in. Understand the
    // cost before changing it in either direction — a surname on an
    // anonymously-readable, search-indexable page is what makes someone
    // findable by an employer, a landlord, or family, and once crawlers have
    // it, un-publishing does not un-index it.
    displayName: `${profile.firstName} ${profile.lastName}`.trim(),
    pronouns: profile.pronouns,
    tagline: profile.tagline,
    // `photoVisible` binds here too, and binds hardest here. Publishing the
    // page is one decision ("people may find me"); showing a face is another
    // ("people may recognise me"), and a member who turns "Show your photo"
    // off has withdrawn the second from every signed-in member. The open web
    // is the LEAST privileged audience — see the visibility composition rule
    // in `PublicProfilesService.getBySlug` — so it cannot keep what signed-in
    // members have lost. The cost of getting this wrong is one-way: a face on
    // a crawlable page stays in an index long after the toggle flips.
    //
    // No owner-self exception, and none is possible: this endpoint is
    // anonymous, so there is no viewer to be the owner. The member previews
    // their own published page through `PublicProfileOwnPreview` (FE), which
    // is a signed-in read of their own profile.
    //
    // The service applies that toggle before it asks for a copy, and hands in
    // only the public copy (or an external URL): `profile.avatarUrl` is a
    // member-only key and is never read here.
    avatarUrl: toImageUrl(images.avatarValue),
    bio: profile.bio,
    socials: socials.map((s) => ({
      platform: s.platform,
      urlOrHandle: s.urlOrHandle,
    })),
    work: work.map((workItem) => ({
      category: workItem.category,
      title: workItem.title,
      year: workItem.year,
      // The work item's public copy; its stored `imageUrl` key stays private.
      imageUrl: toImageUrl(
        images.workImageValueByItemId.get(workItem.id) ?? null,
      ),
    })),
    // Named-field projection, no `toLink`: the open web gets the fact of the
    // action, never the in-app path (see `PublicActivityView`).
    activity: activity.map((entry) => ({
      kind: entry.kind,
      title: entry.title,
      sub: entry.sub,
    })),
  };
}
