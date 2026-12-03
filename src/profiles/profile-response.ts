import type { AmbassadorFocusArea } from '../ambassadors/ambassador-focus-areas';
import type { Ambassador } from '../ambassadors/entities/ambassador.entity';
import { toImageUrl } from '../common/image-url';
import { shownAvatarValue, toVisibleAvatarUrl } from '../common/member-ref';
import type { CropRect } from '../media-crops/crop-rect';
import { cropFor } from '../media-crops/crop-response';
import { Profile, ProfileVisibility } from '../users/entities/profile.entity';
import { directoryBlurb } from './directory-blurb';
import { FeaturedCommunityRefView } from './featured-communities';
import { ActivityAction, describeActivity } from './activity-describe';
import { Activity } from './entities/activity.entity';
import { BoardPost } from './entities/board-post.entity';
import { Shaping, ShapingKind } from './entities/shaping.entity';
import { Skill } from './entities/skill.entity';
import { SocialLink } from './entities/social-link.entity';
import { WorkItem, WorkLink } from './entities/work-item.entity';
import { ActivityBand } from './last-active';
import { RespondsWithin } from './now-insights.service';
import { OpenToEntry } from './open-to';
import type { RelatedCloseness } from './related-closeness';
import { facetsForLabels } from './identities';
import {
  photoFramingBeside,
  type MemberPhotoFraming,
} from './member-photo-framing';
import { matchNeighbourhood } from './neighbourhoods';
import { withoutUnlistedWork } from './professions';

/**
 * Options for `toProfileCard` (a narrower object than boolean parameters,
 * matching the style the other mappers in this file use for a card's
 * identity-gating flags). Both default to `false` so a caller that forgets
 * one gets the safe card: `adultWork` stripped, and the member's own privacy
 * settings left off.
 */
export interface ProfileCardOptions {
  shouldIncludeUnlistedWork?: boolean;
  /**
   * Whether this card's subject IS the viewer. Only then does the card carry
   * the member's own privacy settings (`visibility` and the three toggles).
   * See `ProfileCard.photoVisible`.
   */
  isOwner?: boolean;
}

export interface ProfileCard {
  slug: string;
  firstName: string;
  lastName: string;
  pronouns: string | null;
  // How the member's name is said aloud. Ungated — same as `pronouns` above.
  pronunciation: string | null;
  tagline: string | null;
  avatarUrl: string | null;
  tags: string[];
  // Professional-identity facts, ungated by `visibility` like `tags` above,
  // for every LISTED discipline/profession. The one exception is `adultWork`
  // and its six professions: `toProfileCard` strips them by default, and a
  // caller opts back in with `shouldIncludeUnlistedWork` only for the owner
  // or (on the full profile) an accepted connection. See
  // Profile.discipline/profession/languages and
  // src/profiles/professions.ts#UNLISTED_DISCIPLINE_IDS.
  discipline: string[];
  profession: string[];
  languages: string[];
  vouchCount: number;
  // Owner-only (ENG-444): the member's profile tier and their three
  // member-controlled visibility toggles. A card reaches every member, and a
  // directory page of cards carrying `photoVisible: false` or
  // `visibility: 'private'` is a list of exactly the members who chose to
  // hide, the same leak the Ambassador toggle below was closed for. The keys
  // are ABSENT (no `undefined` value, no default) for every viewer but the
  // member themselves (`ProfileCardOptions.isOwner`); the owner reads them
  // to render the real settings-sheet state. The CONTENT they govern is gated
  // separately, per viewer: see gateAvatarUrl/gateLocation and
  // `VouchService.listVouchers`. The single-profile responses put
  // `visibility` back for every viewer: see FullProfileResponse.visibility.
  visibility?: string;
  photoVisible?: boolean;
  hoodVisible?: boolean;
  vouchersVisible?: boolean;
  // The Ambassador tag toggle is deliberately absent here: a card reaches
  // every member, and a `false` would single out exactly the ambassadors who
  // chose to hide. It travels owner-only on FullProfileResponse instead.
}

/**
 * A "People close by" card: a member similar to the profile owner by craft or
 * neighbourhood (see `ProfilesService.loadRelated`), carrying two fields a
 * plain `ProfileCard` has no use for.
 *
 * `location` is here because this card renders a "role - neighbourhood" line
 * and `ProfileCard` carries no location at all; it is gated exactly as
 * `toMemberCard` gates it (the member's profile is `open` AND they are the
 * viewer or opted into `hoodVisible`).
 *
 * `closeness` is the one reason the card shows, owner-relative. See
 * ./related-closeness.ts.
 */
export interface RelatedCard extends ProfileCard {
  location: string | null;
  closeness: RelatedCloseness | null;
}

export interface SocialLinkView {
  platform: string;
  urlOrHandle: string;
}

export interface WorkView {
  category: string;
  title: string;
  year: string;
  imageUrl: string | null;
  /** Crop rect for `imageUrl`, when the owner reframed it. */
  crop?: CropRect;
  links: WorkLink[];
}

export interface BoardView {
  kind: string;
  title: string;
  slug: string;
  status: string;
  closedNote: string | null;
  closedAt: string | null;
  expiresAt: string;
  createdAt: string;
  tags: string[];
  renewCount: number;
  responseCount: number;
  helloCount: number;
  responders: BoardResponderView[];
}

// How many responder avatars a row shows. The full count travels separately so
// the UI can render a "+N" overflow without the extra rows on the wire.
export const BOARD_RESPONDERS_SHOWN = 3;

export interface BoardResponderView {
  slug: string;
  first: string;
  last: string | null;
  initials: string;
  tint: string;
  avatarUrl: string | null;
}

// `last` is ungated — see `toProfileCard`/`ProfileCard.lastName`, which ships
// the member's last name to every viewer with no visibility toggle guarding
// it (unlike `avatarUrl`/`photoVisible` and `location`/`hoodVisible` above).
// So the initials below can read straight off it with no gate to respect.
function boardResponderInitials(first: string, last: string | null): string {
  const firstLetter = first.slice(0, 1).toUpperCase();
  const lastLetter = (last ?? '').trim().slice(0, 1).toUpperCase();
  return `${firstLetter}${lastLetter}`;
}

/**
 * Shape the responder list a board row shows. Photos run through the same
 * `photoVisible` gate every other avatar on a profile does, so a member who
 * hides their photo appears here as initials — two letters (first + last)
 * when a last name is on file, one when it isn't (see
 * `boardResponderInitials`).
 */
export function buildBoardResponderSummary(
  responders: {
    slug: string;
    first: string;
    last?: string | null;
    avatarUrl?: string | null;
    photoVisible?: boolean;
    tint?: string;
  }[],
  responseCount: number,
): { responders: BoardResponderView[]; responseCount: number } {
  return {
    responseCount,
    responders: responders
      .slice(0, BOARD_RESPONDERS_SHOWN)
      .map((responder) => ({
        slug: responder.slug,
        first: responder.first,
        last: responder.last ?? null,
        initials: boardResponderInitials(
          responder.first,
          responder.last ?? null,
        ),
        tint: responder.tint ?? 'default',
        // The caller hands over an already resolved URL, so the shared photo
        // gate passes the value through as it is, or `null` when hidden.
        avatarUrl: shownAvatarValue(responder),
      })),
  };
}

export interface SkillView {
  name: string;
  meta: string;
}

export interface GroupView {
  name: string;
  role: string;
}

export interface ShapingView {
  kind: string;
  title: string;
  note: string;
}

export interface ActivityView {
  kind: string;
  title: string;
  sub: string | null;
  to: string | null;
  // ISO timestamp of when the action happened, for a relative "2 days ago".
  occurredAt: string;
  // The title split into a verb and its subject (see `describeActivity`).
  // Both null when the title does not parse; the frontend then shows `title`.
  action: ActivityAction | null;
  subject: string | null;
}

export interface ProfileRelations {
  socials: SocialLink[];
  work: WorkItem[];
  board: BoardPost[];
  skills: Skill[];
  groups: GroupView[];
  shapings: Shaping[];
  activity: Activity[];
  related: RelatedCard[];
  featuredCommunities: FeaturedCommunityRefView[];
}

/**
 * How many of the VIEWER's own accepted connections have vouched for the
 * member whose profile this is: the "three members you know vouched for them"
 * trust cue, computed per read because it is viewer-relative and therefore
 * never a column.
 *
 * `null` means "no answer", and there are exactly three reasons for it, all
 * deliberate:
 *  - the viewer IS the member (mutual vouchers with yourself is not a
 *    question), and
 *  - the member has turned `vouchersVisible` off. A viewer-relative count over
 *    a set the viewer already knows by name is a partial roster: with three
 *    connections and a count of one, the viewer has narrowed "who vouched for
 *    them" to three people, and often to one. A member who hid their roster
 *    hid it from this read too. `null` is honest where `0` would be a lie
 *    ("nobody you know did") about a set the viewer is not allowed to see. On
 *    this single-profile read it discloses no more than the vouchers endpoint
 *    beside it, which answers a hidden roster with the true count and no
 *    names. The toggle itself stays off every card (see ProfileCard), so no
 *    list response can enumerate who hid their roster; the frontend reads a
 *    non-owner's hidden roster off this `null`.
 *  - the member turned on "Keep my trust network private" (`privateNetwork`,
 *    SEC-17), which hides the roster from every other member for the same
 *    reason.
 *
 * `0` therefore always means the real answer is zero.
 */
export type MutualVoucherCount = number | null;

export interface FullProfileResponse extends ProfileCard {
  // The profile tier, for EVERY viewer of this one profile, unlike the list
  // cards (see ProfileCard.visibility). The profile page prints it as the
  // hero's eyebrow and the limited note picks its words by it (a `network`
  // stranger is told a connection opens the rest, a `private` one is not).
  // A single read already says `limited`, so the tier adds only
  // network-versus-private for one member the viewer opened; the enumerable
  // surfaces (`GET /members`, suggestions, related) never carry it.
  visibility: string;
  verified: boolean;
  joinedAt: string;
  // See MutualVoucherCount. Gated in ProfilesService, never here.
  mutualVoucherCount: MutualVoucherCount;
  // The coarse "recently active" band, or `null` when the member has opted out
  // (for any viewer but themselves) and when nothing has been recorded yet.
  // NEVER a timestamp: the finest value behind this is a month, and the finest
  // value on the wire is one of three buckets. See ./last-active.ts, and note
  // that `LimitedProfileResponse` deliberately carries no band at all, same as
  // it carries no location or openTo.
  activityBand: ActivityBand | null;
  bio: string | null;
  // Portuguese translation of `bio`. Ungated — same as `bio` above.
  bioPt: string | null;
  location: string | null;
  now: string | null;
  // What the member is explicitly not here for, shown alongside `now`.
  // Ungated — same as `now` above.
  notHereFor: string | null;
  // How fast this member answers hellos, as a coarse phrase, or null when
  // there are too few answered requests to say. Ungated, same as `now` and
  // `notHereFor` above. Derived on read from the member's own answered
  // requests: nothing is recorded to produce it.
  respondsWithin: RespondsWithin | null;
  openTo: OpenToEntry[];
  // Private Interests preferences — populated only when the requester is the
  // profile owner; `[]` for everyone else (see toFullProfile's `isOwner`).
  // `lookingFor` is the one exception: other viewers get it when the member
  // turned `lookingForPublic` on.
  identities: string[];
  lookingFor: string[];
  // Member's own choice of whether the above is visible to other viewers.
  // Owner-only (see toFullProfile's `isOwner`); omitted for every other
  // viewer so the DTO never lists who keeps their list private.
  lookingForPublic?: boolean;
  // Private preference — populated only for the profile owner (see
  // toFullProfile's `isOwner`); omitted entirely for every other viewer so it
  // never leaks on another member's public/network profile.
  privateNetwork?: boolean;
  // Owner-only: the member's consent to being featured on the admin-curated
  // homepage (see Profile.featuredConsent). Never surfaced to non-owner
  // viewers, mirroring privateNetwork above.
  featuredConsent?: boolean;
  // Owner-only: when set and in the future, the member has hidden their
  // profile until this instant (see Profile.hiddenUntil /
  // UpdateProfileDto.hiddenUntil). Never surfaced to non-owner viewers,
  // mirroring privateNetwork/featuredConsent above — knowing exactly when
  // someone will reappear from hiding is itself a minor privacy leak.
  hiddenUntil?: string | null;
  // Owner-only: the member's own active Ambassador grant, or `null` when they
  // have none. Never surfaced to non-owner viewers, mirroring
  // privateNetwork/featuredConsent/hiddenUntil above. See
  // AmbassadorStatusService.findActive.
  ambassador?: { since: string; focusArea: AmbassadorFocusArea } | null;
  // Owner-only: whether the member shows their Ambassador tag (see
  // Profile.isAmbassadorTagVisible). Omitted for every other viewer, because
  // a visible `false` would mark exactly the ambassadors who chose to hide.
  isAmbassadorTagVisible?: boolean;
  socials: SocialLinkView[];
  work: WorkView[];
  board: BoardView[];
  skills: SkillView[];
  groups: GroupView[];
  shapings: ShapingView[];
  activity: ActivityView[];
  related: RelatedCard[];
  // Communities the member has pinned to their profile, resolved for display.
  // Visible to anyone who can see the full profile (self/open/connected), like
  // the other public sections; empty on the limited card.
  featuredCommunities: FeaturedCommunityRefView[];
  limited: false;
}

export interface LimitedProfileResponse extends ProfileCard {
  // For every viewer, same reason as FullProfileResponse.visibility.
  visibility: string;
  verified: boolean;
  joinedAt: string;
  // Carried on the limited card on purpose, unlike location/openTo/activity.
  // The limited card is precisely the "should I send this stranger a
  // connection request?" surface, which is where a trust cue is worth most,
  // and it discloses no more than the ungated `vouchCount` already beside it.
  // Same gate as the full profile: see MutualVoucherCount.
  mutualVoucherCount: MutualVoucherCount;
  openTo: [];
  socials: [];
  work: [];
  board: [];
  skills: [];
  groups: [];
  shapings: [];
  activity: [];
  related: [];
  featuredCommunities: [];
  limited: true;
}

// Retained for the members list endpoint (searchMembers), which uses a card
// shape with extra location/openTo fields.
export interface MemberCard extends ProfileCard {
  location: string | null;
  openTo: OpenToEntry[];
  // Neighbourhood matched out of `location` — see neighbourhoods.ts. Gated
  // behind `open` visibility, same as `location`/`openTo` above, since it's
  // derived from `location` and must not leak it indirectly for a
  // network/private profile.
  hood: string | null;
  // Directory facets this member's PUBLISHED identities answer to — the
  // inverse of the `?identities=` query filter, present so the directory's
  // per-facet count badges have something to count. See
  // `identities.ts#facetsForLabels`.
  identityFacets: string[];
  // Years on QueerPulse, floor-rounded from `joinedAt`. Ungated — mirrors the
  // `MostVouched` sort's vouchCount in being a plain derived number, not
  // profile content.
  years: number;
  // The coarse "recently active" band. `null` covers three distinct cases the
  // card renders identically (as nothing at all): the member opted out, the
  // member has held no session since the signal existed, and this build simply
  // did not ask for it. See ./last-active.ts.
  activityBand: ActivityBand | null;
  // The member's own framing of their photo inside the tall portrait. Emitted
  // only beside an avatar this card emits (`gatePhotoFraming`), so it never
  // reveals a hidden photo or that one exists.
  photoFraming: MemberPhotoFraming | null;
}

export const SHAPING_KIND_ORDER: ShapingKind[] = [
  ShapingKind.Film,
  ShapingKind.Book,
  ShapingKind.Song,
  ShapingKind.Moment,
];

export function sortShapings(rows: Shaping[]): Shaping[] {
  return [...rows].sort(
    (a, b) =>
      SHAPING_KIND_ORDER.indexOf(a.kind) - SHAPING_KIND_ORDER.indexOf(b.kind),
  );
}

// The RAW card, carrying the member's tagline exactly as they wrote it. Used by
// the profile endpoints (via toFullProfile/toLimitedProfile) and by `related`.
// Do NOT resolve the directory blurb fallback here: the profile editor seeds its
// short-bio input from this field, so borrowed bio text would let a member save
// words they never typed. The fallback belongs to the list path — toMemberCard.
//
// Safe by default: `discipline`/`profession` are stripped of unlisted
// (`adultWork`) ids unless the caller opts in with
// `shouldIncludeUnlistedWork`. Every caller of this mapper gets the strip for
// free instead of repeating it by hand, so a future card built on
// `toProfileCard` can't forget it. See professions.ts#withoutUnlistedWork.
//
// Safe by default for the privacy settings too: `visibility` and the three
// toggles ride the card only with `isOwner`, so a new card surface built on
// this mapper cannot start listing who hid what. See ProfileCard.photoVisible.
export function toProfileCard(
  profile: Profile,
  vouchCount: number,
  {
    shouldIncludeUnlistedWork = false,
    isOwner = false,
  }: ProfileCardOptions = {},
): ProfileCard {
  const rawWork = {
    discipline: profile.discipline ?? [],
    profession: profile.profession ?? [],
  };
  const work = shouldIncludeUnlistedWork
    ? rawWork
    : withoutUnlistedWork(rawWork);
  return {
    slug: profile.slug,
    firstName: profile.firstName,
    lastName: profile.lastName,
    pronouns: profile.pronouns,
    pronunciation: profile.pronunciation,
    tagline: profile.tagline,
    avatarUrl: toImageUrl(profile.avatarUrl),
    tags: profile.tags,
    discipline: work.discipline,
    profession: work.profession,
    languages: profile.languages ?? [],
    vouchCount,
    ...(isOwner ? ownPrivacySettings(profile) : {}),
  };
}

/**
 * The member's own privacy settings, spread onto a card only when its subject
 * is the viewer (`ProfileCardOptions.isOwner`). Same conditional-spread shape
 * as the owner-only fields in `toFullProfile`, so the keys are absent for
 * everyone else.
 */
function ownPrivacySettings(
  profile: Profile,
): Required<
  Pick<
    ProfileCard,
    'visibility' | 'photoVisible' | 'hoodVisible' | 'vouchersVisible'
  >
> {
  return {
    visibility: profile.visibility,
    photoVisible: profile.photoVisible,
    hoodVisible: profile.hoodVisible,
    vouchersVisible: profile.vouchersVisible,
  };
}

/** Whole years between `joinedAt` and now, floor-rounded (never negative). */
function tenureYears(joinedAt: Date): number {
  const ms = Date.now() - joinedAt.getTime();
  return Math.max(0, Math.floor(ms / (365.25 * 24 * 60 * 60 * 1000)));
}

/**
 * `avatarUrl` gated by the member's `photoVisible` toggle. `isOwner` means
 * "this card's subject IS the viewer" — true for the profile owner's own
 * full/limited profile read, but ALSO true when a member turns up as their
 * OWN row in a directory search result or another profile's `related` list;
 * either way they always see their own real photo. Everyone else sees `null`
 * once the member has turned `photoVisible` off. Shared by `toFullProfile`,
 * `toMemberCard`, and `ProfilesService.loadRelated`'s `related` list so the
 * three non-owner-facing card surfaces can't drift out of sync with each
 * other.
 */
export function gateAvatarUrl(p: Profile, isOwner: boolean): string | null {
  return toVisibleAvatarUrl(p, isOwner ? 'self' : 'others');
}

/**
 * The member's photo framing gated exactly like `gateAvatarUrl`: it is
 * non-null only when the avatar this card emits is non-null. A photo hidden
 * from a non-owner, a stored value `toImageUrl` refuses, and a member with no
 * photo all answer `null`, so the framing can never leak the photo or its
 * existence. Shared by every card surface that already uses `gateAvatarUrl`.
 */
export function gatePhotoFraming(
  p: Profile,
  isOwner: boolean,
): MemberPhotoFraming | null {
  return photoFramingBeside(gateAvatarUrl(p, isOwner), p.photoFraming);
}

/**
 * `location` gated by the member's `hoodVisible` toggle — same shape as
 * `gateAvatarUrl` above, shared for the same reason.
 */
export function gateLocation(p: Profile, isOwner: boolean): string | null {
  return isOwner || p.hoodVisible ? p.location : null;
}

export function toMemberCard(
  p: Profile,
  vouchCount: number,
  // Whether this card's subject IS the viewer running the search — see
  // `gateAvatarUrl`. Directory search never excludes the viewer's own
  // profile from their own results (see `ProfilesService.searchMembers`), so
  // this can legitimately be true, not just a theoretical parameter.
  isOwner = false,
  // Resolved by the caller through `visibleBand`, which is where the member's
  // opt-out is applied. Defaults to `null` so a caller that has no signal in
  // scope renders no band rather than an invented one.
  activityBand: ActivityBand | null = null,
): MemberCard {
  // The directory lists `open` members to everyone, a `network` member to
  // their direct connections and a `private` member to themself alone
  // (PRD-504, `directoryTierClause`). Only `open` profiles expose
  // location/openTo on the card; `network`/`private` keep them blank here,
  // mirroring toLimitedProfile so the card can't leak what the profile detail
  // deliberately hides. `hood` is derived from `location` and follows the
  // same gate for the same reason. Layered with the `hoodVisible` member
  // toggle: a viewer only ever sees `location`/`hood` when BOTH the profile
  // is `open` AND (they are the owner OR the member opted into `hoodVisible`).
  const open = p.visibility === ProfileVisibility.Open;
  const locationVisible = open && (isOwner || p.hoodVisible);
  // A member can select "sex work & adult content", but a non-owner must
  // never see `adultWork`/its professions on a directory card, or the
  // directory becomes a way to spot a sex worker by scrolling instead of
  // filtering. The owner keeps seeing it on their own card.
  // `toProfileCard` strips by default; `shouldIncludeUnlistedWork: isOwner`
  // opts back in only for the owner's own row. See
  // professions.ts#UNLISTED_DISCIPLINE_IDS. `isOwner` likewise puts the
  // member's own privacy settings on their own row only (ENG-444).
  const card = toProfileCard(p, vouchCount, {
    shouldIncludeUnlistedWork: isOwner,
    isOwner,
  });
  return {
    ...card,
    // The card DTO deliberately omits `bio`, so a browser can't do this itself —
    // the fallback has to happen here, where the bio is in scope. See
    // ./directory-blurb.ts; this is the list path only.
    //
    // The bio is borrowed only from an `open` profile (ENG-438): a
    // `network`/`private` member's bio sits behind the limited card, so its
    // opening must not print on a card every member scrolls past. The owner's
    // own row follows the same rule so it matches what strangers see, which
    // is what the profile editor's card preview promises.
    tagline: directoryBlurb(p.tagline, open ? p.bio : null),
    avatarUrl: gateAvatarUrl(p, isOwner),
    photoFraming: gatePhotoFraming(p, isOwner),
    location: locationVisible ? p.location : null,
    openTo: open ? p.openTo : [],
    hood: locationVisible ? matchNeighbourhood(p.location) : null,
    identityFacets: facetsForLabels(p.discoverableIdentities ?? []),
    years: tenureYears(p.joinedAt),
    activityBand,
  };
}

export function toBoardView(
  b: BoardPost,
  responses?: {
    responders: BoardResponderView[];
    responseCount: number;
    helloCount: number;
  },
): BoardView {
  return {
    kind: b.kind,
    title: b.title,
    slug: b.slug,
    status: b.status,
    closedNote: b.closedNote,
    closedAt: b.closedAt?.toISOString() ?? null,
    expiresAt: b.expiresAt.toISOString(),
    createdAt: b.createdAt.toISOString(),
    tags: b.tags ?? [],
    renewCount: b.renewCount ?? 0,
    responseCount: responses?.responseCount ?? 0,
    helloCount: responses?.helloCount ?? 0,
    responders: responses?.responders ?? [],
  };
}

export function toFullProfile(
  p: Profile,
  rels: ProfileRelations,
  vouchCount: number,
  // The Interests preferences are private; only surface them to the owner. Any
  // other viewer of a full (open/network) profile gets empty arrays.
  isOwner = false,
  // Whether this viewer may see the owner's unlisted (`adultWork`) work.
  // Already gated by the caller (`ProfilesService.buildFullProfile`): true
  // for the owner, and otherwise true only when the profile actually has
  // unlisted work AND the viewer is an accepted connection; the profile's
  // own `open`/`network`/`private` tier plays no part in this flag. This
  // mapper never decides who is connected, exactly like
  // `activityBand`/`mutualVoucherCount` below. See coordinator ruling 15 and
  // professions.ts#UNLISTED_DISCIPLINE_IDS.
  shouldIncludeUnlistedWork = false,
  // Pre-loaded crop lookup for `rels.work[].imageUrl` — the caller batches ONE
  // `MediaCropService.getMany` for the whole profile read and passes the
  // resulting Map straight through; this mapper stays synchronous.
  crops: Map<string, CropRect> = new Map(),
  // Already gated by `visibleBand` in the caller: this mapper never decides
  // whether the band may be shown, exactly like `crops` above is never fetched
  // here.
  activityBand: ActivityBand | null = null,
  // Already gated by the caller, exactly like `activityBand` above: this
  // mapper never decides whether the count may be shown. See
  // MutualVoucherCount and ProfilesService.loadMutualVoucherCount.
  mutualVoucherCount: MutualVoucherCount = null,
  // Computed by NowInsightsService.getRespondsWithin, ungated (see the field
  // comment above). Never fetched here: a per-profile aggregate belongs to
  // the single-profile read path only, never the member-directory list path.
  respondsWithin: RespondsWithin | null = null,
  // Response counts and the first few responders per board post, keyed by
  // `BoardPost.id`. The caller batches ONE query for the whole board (see
  // `ProfilesService.loadBoardResponses`) and passes the resulting Map
  // straight through; this mapper stays synchronous, same as `crops` above.
  boardResponses: Map<
    string,
    {
      responders: BoardResponderView[];
      responseCount: number;
      helloCount: number;
    }
  > = new Map(),
  // The owner's own active Ambassador grant, already resolved by the caller
  // (`ProfilesService.buildFullProfile` calls `AmbassadorStatusService.
  // findActive` on the owner path only). This mapper never decides who is an
  // ambassador, exactly like `activityBand`/`mutualVoucherCount` above.
  ownAmbassador: Ambassador | null = null,
): FullProfileResponse {
  return {
    ...toProfileCard(p, vouchCount, { shouldIncludeUnlistedWork, isOwner }),
    // For every viewer of this one profile. See FullProfileResponse.visibility.
    visibility: p.visibility,
    verified: p.verified,
    joinedAt: p.joinedAt.toISOString(),
    mutualVoucherCount,
    activityBand,
    bio: p.bio,
    bioPt: p.bioPt,
    // Overrides the ungated `avatarUrl` the spread above copied from
    // toProfileCard: a non-owner viewer sees the real photo only when the
    // member has opted in via `photoVisible`. The owner always sees their own
    // photo, same as every other owner-only override in this mapper. See
    // gateAvatarUrl/gateLocation, shared with toMemberCard/loadRelated so the
    // three non-owner-facing card surfaces can't drift out of sync.
    avatarUrl: gateAvatarUrl(p, isOwner),
    location: gateLocation(p, isOwner),
    now: p.now,
    notHereFor: p.notHereFor,
    respondsWithin,
    openTo: p.openTo,
    identities: isOwner ? (p.identities ?? []) : [],
    // Owner always sees their own list; others see it only when the member has
    // opted in via lookingForPublic.
    lookingFor: isOwner || p.lookingForPublic ? (p.lookingFor ?? []) : [],
    // Owner-only privacy toggle, same shape as photoVisible/hoodVisible/
    // vouchersVisible (ENG-444): a visitor reads the list above, which is
    // already empty when the member keeps it private.
    ...(isOwner ? { lookingForPublic: p.lookingForPublic ?? false } : {}),
    // Owner-only: never included in the object for a non-owner viewer, so it
    // cannot leak on another member's full profile response.
    ...(isOwner ? { privateNetwork: p.privateNetwork ?? false } : {}),
    ...(isOwner ? { featuredConsent: p.featuredConsent ?? false } : {}),
    ...(isOwner ? { hiddenUntil: p.hiddenUntil?.toISOString() ?? null } : {}),
    ...(isOwner
      ? {
          ambassador: ownAmbassador
            ? {
                since: ownAmbassador.grantedAt.toISOString(),
                focusArea: ownAmbassador.focusArea,
              }
            : null,
        }
      : {}),
    ...(isOwner ? { isAmbassadorTagVisible: p.isAmbassadorTagVisible } : {}),
    socials: rels.socials.map((s) => ({
      platform: s.platform,
      urlOrHandle: s.urlOrHandle,
    })),
    work: rels.work.map((workItem) => ({
      category: workItem.category,
      title: workItem.title,
      year: workItem.year,
      imageUrl: toImageUrl(workItem.imageUrl),
      crop: cropFor(workItem.imageUrl, crops),
      links: workItem.links,
    })),
    // `.map(toBoardView)` would hand toBoardView the array index as its
    // second argument (responses would then be typed `number`, a real type
    // error against the optional-object parameter above) — wrapped in an
    // arrow so each post's own responder slice gets zipped on instead.
    board: rels.board.map((b) => toBoardView(b, boardResponses.get(b.id))),
    skills: rels.skills.map((s) => ({ name: s.name, meta: s.meta })),
    groups: rels.groups,
    shapings: sortShapings(rels.shapings).map((s) => ({
      kind: s.kind,
      title: s.title,
      note: s.note,
    })),
    activity: rels.activity.map((a) => ({
      kind: a.kind,
      title: a.title,
      sub: a.sub,
      to: a.toLink,
      occurredAt: a.occurredAt.toISOString(),
      ...describeActivity(a),
    })),
    related: rels.related,
    featuredCommunities: rels.featuredCommunities,
    limited: false,
  };
}

export function toLimitedProfile(
  p: Profile,
  vouchCount: number,
  // Whether this card's subject IS the viewer — see `gateAvatarUrl`. A
  // limited profile is by definition almost always viewed by a non-owner
  // (that's why it's limited), but this mirrors `toFullProfile`/
  // `toMemberCard`'s signature rather than assuming `isOwner` is always
  // false, in case an owner-preview code path exists somewhere.
  isOwner = false,
  // Already gated by the caller. See MutualVoucherCount.
  mutualVoucherCount: MutualVoucherCount = null,
): LimitedProfileResponse {
  // Same rule as toMemberCard: a non-owner viewer of a limited profile must
  // not see `adultWork`/its professions either. See
  // professions.ts#UNLISTED_DISCIPLINE_IDS.
  const card = toProfileCard(p, vouchCount, {
    shouldIncludeUnlistedWork: isOwner,
    isOwner,
  });
  return {
    ...card,
    // For every viewer: the limited note picks its words by it. See
    // FullProfileResponse.visibility.
    visibility: p.visibility,
    // Overrides the ungated `avatarUrl`/`location`-adjacent fields the spread
    // above copied from toProfileCard — same gating as toFullProfile/
    // toMemberCard, so a `photoVisible: false` limited profile can't ship a
    // working real avatarUrl alongside that flag. See gateAvatarUrl.
    avatarUrl: gateAvatarUrl(p, isOwner),
    verified: p.verified,
    joinedAt: p.joinedAt.toISOString(),
    mutualVoucherCount,
    openTo: [],
    socials: [],
    work: [],
    board: [],
    skills: [],
    groups: [],
    shapings: [],
    activity: [],
    related: [],
    featuredCommunities: [],
    limited: true,
  };
}
