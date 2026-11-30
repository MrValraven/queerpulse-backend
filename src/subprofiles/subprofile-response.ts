// Pure entity → wire-view mappers. Shapes are IDENTICAL to GLOBAL CONTRACT C3
// (mirrored by the frontend `subprofiles.api.ts` types) so the API and UI never
// drift. No DB access, no side effects — safe to unit-test directly.

import { toImageUrl } from '../common/image-url';
import type { CommunityKind } from '../communities/entities/community.entity';
import type { CropRect } from '../media-crops/crop-rect';
import { cropFor } from '../media-crops/crop-response';
import {
  Subprofile,
  SubprofileKind,
  SubprofileLinkVisibility,
  SubprofileStatus,
  SubprofileVisibility,
  type SkinData,
} from './entities/subprofile.entity';
import {
  SubprofileItem,
  SubprofileSection,
  type GigState,
  type ItemStructured,
  type WorkState,
} from './entities/subprofile-item.entity';
import { SubprofileSocialLink } from './entities/subprofile-social-link.entity';
import type { CardTableSummary } from './subprofile-table-summary';
import {
  emptyCardCredits,
  type CardCreditsView,
} from './subprofile-credits-response';
import type { ListingWorksAt } from '../listings/listing-team-response';
import type { FlashDayEventRef } from './flash-day-event-links';
import { mapItemImageRefs } from './subprofile-item-images';
import { isTattooBodyPhotoSection } from './tattoo-artist-vocab';
import { visibleItemsForKind } from './subprofile-kinds';
import { publicSkinDataFor } from './skin-data-key-owner';

export interface SubprofileItemView {
  id: string;
  section: SubprofileSection;
  title: string;
  subtitle: string | null;
  description: string | null;
  url: string | null;
  imageUrl: string | null;
  /** Crop rect for `imageUrl`, when the owner reframed it — absent (never a
   * bare `undefined` key on the wire) for an image with no saved crop. */
  crop?: CropRect;
  date: string | null;
  meta: string | null;
  tags: string[];
  isFeatured: boolean;
  collaborators: CollaboratorView[];
  // Personas redesign Phase 0 (design plan "Shared Contract").
  venue: string | null;
  doors: string | null;
  ticketUrl: string | null;
  gigState: GigState | null;
  medium: string | null;
  dimensions: string | null;
  edition: string | null;
  workState: WorkState | null;
  structured: ItemStructured | null;
  /** Present on `flash_days` items only: the public event the item links to,
   *  resolved at read time, or null when the item links to no event anyone
   *  can see. */
  linkedEvent?: FlashDayEventRef | null;
  /** ISO 8601 first-published timestamp (item row creation on QueerPulse). */
  createdAt: string;
}

/**
 * Who an item view is for and what the caller resolved for it. The owner
 * audience sees the photo flags exactly as stored; a visitor sees only the
 * resolved `isBlurred`. `linkedEventsByItemId` holds the public event each
 * `flash_days` item links to, keyed by item id.
 */
export interface ItemReadContext {
  isOwnerAudience: boolean;
  linkedEventsByItemId: ReadonlyMap<string, FlashDayEventRef>;
}

// Resolved collaboration credit — exposed for BOTH linked and unlinked
// personas (a collaborator names someone else, not the owner; anonymity-safe).
export interface CollaboratorView {
  handle: string;
  type: 'member' | 'persona';
  name: string;
  avatarUrl: string | null;
  slug: string | null; // member profile slug for /members/:slug; null for personas (use handle)
}

export interface SocialLinkView {
  platform: string;
  urlOrHandle: string;
}

export interface EndorserView {
  slug: string;
  name: string;
  avatarUrl: string | null;
  note: string | null;
}

// Owner-only follower row — GET /subprofiles/:id/followers, visible ONLY to a
// co-owner of the persona (the endpoint 403s every non-owner). Unlike
// `EndorserView` there is no `note` field: following carries no note.
export interface FollowerView {
  slug: string;
  name: string;
  avatarUrl: string | null;
}

// Resolved event/community link — exposed for BOTH linked and unlinked
// personas (persona → entity, not owner; anonymity-safe).
export interface AffiliationView {
  targetType: string;
  targetSlug: string;
  role: string;
  name: string;
  imageUrl: string | null;
  // Community targets only: `community` or `book_club`, so the client links to
  // `/community/` or `/book-club/`. Absent on event targets.
  kind?: CommunityKind;
}

// Owner-facing (full) view — GET /subprofiles/mine, GET /subprofiles/:id, and
// every mutation.
export interface SubprofileView {
  id: string;
  kind: SubprofileKind;
  slug: string;
  handle: string | null;
  displayName: string;
  avatarUrl: string | null;
  /** Crop rect for `avatarUrl`, when the owner reframed it. */
  avatarCrop?: CropRect;
  tagline: string | null;
  bio: string | null;
  coverUrl: string | null;
  /** Crop rect for `coverUrl`, when the owner reframed it. */
  coverCrop?: CropRect;
  accent: string | null;
  availability: string | null;
  ctaLabel: string | null;
  ctaUrl: string | null;
  linkVisibility: SubprofileLinkVisibility;
  visibility: SubprofileVisibility;
  status: SubprofileStatus;
  /**
   * Where this persona sits in the VIEWING member's own list, zero-based
   * (`subprofile_members.position`). Per-member: a co-owned persona carries a
   * different number for each co-owner, because each of them arranges their
   * own profile. `PUT /subprofiles/order` is the only thing that writes it.
   */
  position: number;
  items: SubprofileItemView[];
  socialLinks: SocialLinkView[];
  endorsementCount: number;
  followerCount: number;
  affiliations: AffiliationView[];
  // Personas redesign Phase 0 (design plan "Shared Contract").
  skinData?: SkinData | null;
  // Personas redesign Phase 2 (dashboard plan Decision §5): the persona's
  // true co-owner headcount (creator + every invited/accepted co-owner), so
  // the owner dashboard's `SideCard` can show a "co-owned by N" badge without
  // an N+1 `listMembers` fetch per card. The creator always holds a
  // `subprofile_members` row from the moment the persona is created (see
  // `SubprofilesService.create`), so this is never less than 1.
  memberCount: number;
  /**
   * ENG-451: the persona's edit counter (`subprofiles.edit_version`). Each
   * successful PATCH, section PUT, social-links PUT, affiliations PUT or item
   * revision restore raises it by 1 and answers with the new value (the
   * restore answers `{ ok, editVersion }`, with no owner view). The editor
   * sends the value it loaded back as `expectedEditVersion`, and a save built
   * on an older value gets a 409 `PERSONA_EDIT_CONFLICT`. Owner view only.
   */
  editVersion: number;
}

// Personas redesign Phase 1b (design plan Task 1 Shared Contract): the signal
// a restricted (403) public persona read returns, mirrored verbatim by the
// frontend. `removed` reflects the persona's own `removedAt` — nothing sets
// that column yet (the admin takedown action is a separate, later feature;
// see the migration's DO-NOT-RUN comment).
export type RestrictedState = 'private' | 'members_only' | 'removed';

export interface RestrictedAccessBody {
  restrictedState: RestrictedState;
}

// Builds the exact 403 response body the Shared Contract requires — pass
// straight to `new ForbiddenException(...)` so Nest serialises it verbatim.
export function restrictedAccessBody(
  state: RestrictedState,
): RestrictedAccessBody {
  return { restrictedState: state };
}

// Public view — owner identity is stripped when the persona is `unlinked`.
export interface SubprofilePublicView {
  // A non-identifying uuid, safe to expose for linked and unlinked personas:
  // an unlink gives the row a fresh one (ENG-447, `issueFreshPersonaId`), so
  // the id a named persona showed never leads to its pseudonymous page.
  id: string;
  kind: SubprofileKind;
  slug: string;
  handle: string | null;
  displayName: string;
  avatarUrl: string | null;
  /** Crop rect for `avatarUrl`, when the owner reframed it. */
  avatarCrop?: CropRect;
  tagline: string | null;
  bio: string | null;
  coverUrl: string | null;
  /** Crop rect for `coverUrl`, when the owner reframed it. */
  coverCrop?: CropRect;
  accent: string | null;
  availability: string | null;
  /** PRD-435: when `availability` or the therapist status last changed (ISO
   *  string), so a card can show how fresh the status is. Null when the
   *  persona never stated either. */
  availabilityUpdatedAt: string | null;
  ctaLabel: string | null;
  ctaUrl: string | null;
  linkVisibility: SubprofileLinkVisibility;
  // Who may open the persona: `open`, `network` (signed-in members only) or
  // `private`. A non-owner only ever reaches `open` or `network` here: the
  // single-persona reads answer `private` with a 403, and `listForProfile`
  // lists a private persona for its own owners alone. Follow and endorse accept an `open`
  // persona only, so the frontend reads this to hide both buttons and skip
  // the endorser list on a `network` persona (PRD-428).
  visibility: SubprofileVisibility;
  // Personas redesign Phase 1b: present so an owner/co-owner viewing their own
  // unpublished persona through the public read can tell it's a draft (drives
  // the frontend's `SubprofileDraftBanner`). For every non-owner viewer this
  // is always `published` — `resolvePublicAccess` 404s anything else before a
  // DTO is ever built for them.
  status: SubprofileStatus;
  items: SubprofileItemView[];
  socialLinks: SocialLinkView[];
  endorsementCount: number;
  viewerEndorsed: boolean;
  followerCount: number;
  viewerFollowing: boolean;
  affiliations: AffiliationView[];
  // "Meet the team": the listings this persona works at, accepted links to
  // publicly visible listings in answer order, at most 10. Always present;
  // `listForProfile` serves `[]`.
  worksAt: ListingWorksAt[];
  ownerSlug?: string; // linked only
  ownerName?: string; // linked only
  // Is the current viewer a co-owner (creator or invited member) of THIS
  // persona? Lets the frontend show the "edit" affordance on a co-owner's
  // nested persona even when viewing a co-owner's profile, without an N+1
  // members fetch per card.
  viewerIsMember: boolean;
  /** Studio landing v2: a founding Studio artist, for the badge on the persona page. */
  isFoundingArtist: boolean;
  // Personas redesign Phase 0 (design plan "Shared Contract"). Display data —
  // present on the public view for BOTH linked and unlinked personas (not
  // identifying).
  skinData?: SkinData | null;
}

// Directory / list card.
export interface SubprofileCardView {
  /** The persona uuid, non-identifying, so the card can follow by id. */
  id: string;
  handle: string;
  kind: SubprofileKind;
  displayName: string;
  avatarUrl: string | null;
  /** Crop rect for `avatarUrl`, when the owner reframed it. */
  crop?: CropRect;
  /** The persona's banner. Cover/accent/availability are persona-OWNED presence
   *  fields, never identifying, so (exactly like `toPublicDTO`) this is exposed
   *  for linked and unlinked rows alike — unlike `ownerSlug`/`ownerName`. */
  coverUrl: string | null;
  /** Crop rect for `coverUrl`, when the owner reframed it. Honoured as a FOCAL
   *  POINT on the card, never as an exact frame: the card's header band is far
   *  wider and shorter than the 3:1 box the crop was drawn in. */
  coverCrop?: CropRect;
  tagline: string | null;
  accent: string | null;
  availability: string | null;
  /** PRD-435: see `SubprofilePublicView.availabilityUpdatedAt`. */
  availabilityUpdatedAt: string | null;
  socialCount: number;
  tags: string[];
  // Personas redesign Phase 4 (design plan Decision §3): batched from
  // `SubprofileFollowersService.loadFollowerCountsFor` in the directory list
  // path (ONE batched query per page), mirroring `socialCount`/`tags`.
  followerCount: number;
  // Inc2 Task A: `directory()` now returns BOTH linked and unlinked personas
  // (all kinds), so the card needs enough to route a linked persona to
  // `/members/:ownerSlug/:slug` (unlinked rows still route by `handle`).
  linkVisibility: SubprofileLinkVisibility;
  // The owner member's profile slug — LINKED rows only, else null. Mirrors
  // `toPublicDTO`'s linked-only `ownerSlug` rule: never expose the owner tie
  // for an unlinked (pseudonymous) persona.
  ownerSlug: string | null;
  // The owner member's display name — LINKED rows only, else null, on exactly
  // the same rule as `ownerSlug` above. Lets the FE title a persona still named
  // after its profession as "Owner Name | Poet" (`personaTitleName`); an
  // unlinked persona gets null and keeps its bare name, since anonymity
  // outranks a nicer title. Batched from the SAME per-page owner-profile query
  // that already resolves `ownerSlug` — one extra column, never a new query.
  ownerName: string | null;
  // The persona's per-owner slug (for the `/members/:ownerSlug/:slug` route).
  slug: string;
  /** Quest personas only: cleaned "At the table" summary for the card line and Refine filters. */
  table?: CardTableSummary;
  /** Whether the viewer follows this persona (one batched lookup per page). */
  viewerFollowing: boolean;
  /** Whether the viewer holds a `subprofile_members` row for this persona. */
  viewerIsMember: boolean;
  /** Who this persona has been credited with, as the viewer may see it. */
  credits: CardCreditsView;
}

/** Per-viewer card state `toCardDTO` takes as its trailing options. */
export interface CardViewerOptions {
  viewerFollowing?: boolean;
  viewerIsMember?: boolean;
  credits?: CardCreditsView;
}

export interface SubprofileOwnerRef {
  slug: string;
  name: string;
}

// The raw stored keys (or external URLs — `toBareKey`/`cropFor` treat those
// as opaque, unmatched, keys) a persona's response DTO is about to emit an
// image for: its own avatar/cover plus every item's image. Collect these
// BEFORE `toImageUrl` resolves them to fetchable URLs, so
// `MediaCropService.getMany` can batch-resolve every crop for a page (or a
// single persona) in ONE query. Shared by `SubprofilesService` (owner reads)
// and `SubprofilePublicReadService` (public reads).
export function imageKeysFor(
  subprofile: Pick<Subprofile, 'avatarUrl' | 'coverUrl'>,
  items: Pick<SubprofileItem, 'imageUrl'>[],
): string[] {
  return [
    ...(subprofile.avatarUrl ? [subprofile.avatarUrl] : []),
    ...(subprofile.coverUrl ? [subprofile.coverUrl] : []),
    ...items.flatMap((item) => (item.imageUrl ? [item.imageUrl] : [])),
  ];
}

export function toItemView(
  item: SubprofileItem,
  collaboratorsByHandle: Map<string, CollaboratorView> = new Map(),
  // Pre-loaded crop lookup (batched by the caller via `MediaCropService.getMany`)
  // — see the module doc on `toSubprofileDTO` for why this stays a plain Map
  // parameter rather than an async fetch inside this (deliberately sync) mapper.
  crops: Map<string, CropRect> = new Map(),
  // The default is the visitor shape, so a caller that passes nothing gets
  // the safe public view.
  readContext: ItemReadContext = {
    isOwnerAudience: false,
    linkedEventsByItemId: new Map(),
  },
): SubprofileItemView {
  const structuredView = toItemStructuredView(item, readContext);
  return {
    id: item.id,
    section: item.section,
    title: item.title,
    subtitle: item.subtitle,
    description: item.description,
    url: item.url,
    imageUrl: toImageUrl(item.imageUrl),
    crop: cropFor(item.imageUrl, crops),
    date: item.date,
    meta: item.meta,
    tags: item.tags ?? [],
    isFeatured:
      item.section === SubprofileSection.Links ? false : item.isFeatured,
    collaborators: (item.collaborators ?? [])
      .map((handle) => collaboratorsByHandle.get(handle))
      .filter((view): view is CollaboratorView => Boolean(view)),
    venue: item.venue ?? null,
    doors: item.doors ?? null,
    ticketUrl: item.ticketUrl ?? null,
    gigState: item.gigState ?? null,
    medium: item.medium ?? null,
    dimensions: item.dimensions ?? null,
    edition: item.edition ?? null,
    workState: item.workState ?? null,
    structured: structuredView.structured,
    ...(structuredView.hasLinkedEvent
      ? { linkedEvent: structuredView.linkedEvent }
      : {}),
    createdAt: item.createdAt.toISOString(),
  };
}

interface ItemStructuredView {
  structured: ItemStructured | null;
  // True on `flash_days` items, which always carry `linkedEvent`.
  hasLinkedEvent: boolean;
  linkedEvent: FlashDayEventRef | null;
}

/**
 * Shapes an item's `structured` for one audience, on a copy (the entity is
 * left as loaded):
 * - nested image refs resolve through `toImageUrl`, and an unresolvable one
 *   reads as "";
 * - a visitor sees a body-photo item's `photo` as `{ isBlurred }` alone, with
 *   an absent flag read as true in `scar_work` and false in the other three
 *   body-photo sections, and sees no `photo` on any other section; the owner
 *   sees `photo` as stored;
 * - a `flash_days` item gets its linked event from the read context, and when
 *   none resolves its `flashDay` keeps only `cause`, so the response names
 *   no event that is missing or closed to the public.
 */
function toItemStructuredView(
  item: SubprofileItem,
  readContext: ItemReadContext,
): ItemStructuredView {
  const storedStructured = item.structured ?? null;
  // `mapItemImageRefs` hands back a fresh top-level `structured` object, so
  // the edits below never reach the entity.
  // Nested objects it leaves alone (`healed`, `flash`, ...) stay shared by
  // reference with the entity, so callers must never mutate a view in place.
  let structured: ItemStructured | null = storedStructured
    ? (mapItemImageRefs({ structured: storedStructured }, toImageUrl)
        .structured ?? null)
    : null;

  if (!readContext.isOwnerAudience) {
    if (isTattooBodyPhotoSection(item.section)) {
      const storedIsBlurred = storedStructured?.photo?.isBlurred;
      const isBlurred =
        typeof storedIsBlurred === 'boolean'
          ? storedIsBlurred
          : item.section === SubprofileSection.ScarWork;
      structured = { ...(structured ?? {}), photo: { isBlurred } };
    } else if (structured && 'photo' in structured) {
      delete structured.photo;
    }
  }

  const isFlashDay = item.section === SubprofileSection.FlashDays;
  const linkedEvent = isFlashDay
    ? (readContext.linkedEventsByItemId.get(item.id) ?? null)
    : null;
  if (isFlashDay && structured?.flashDay) {
    if (linkedEvent) {
      // The resolved event's slug wins, so a stored slug with stray
      // whitespace always matches `linkedEvent.slug`.
      structured.flashDay = {
        ...structured.flashDay,
        eventSlug: linkedEvent.slug,
      };
    } else {
      const flashDayWithoutSlug = { ...structured.flashDay };
      delete flashDayWithoutSlug.eventSlug;
      structured.flashDay = flashDayWithoutSlug;
    }
  }

  return { structured, hasLinkedEvent: isFlashDay, linkedEvent };
}

function toSocialLinkView(link: SubprofileSocialLink): SocialLinkView {
  return { platform: link.platform, urlOrHandle: link.urlOrHandle };
}

// Items ordered by (section, position) per C3.
function sortItems(items: SubprofileItem[]): SubprofileItem[] {
  return [...items].sort((a, b) => {
    if (a.section !== b.section) {
      return a.section < b.section ? -1 : 1;
    }
    return a.position - b.position;
  });
}

// Social links ordered by position per C3.
function sortSocialLinks(
  socialLinks: SubprofileSocialLink[],
): SubprofileSocialLink[] {
  return [...socialLinks].sort((a, b) => a.position - b.position);
}

/**
 * Personas ordered the way ONE member arranged their own list, top first.
 *
 * Ordering is per-member (`subprofile_members.position`), so a co-owned
 * persona can sit third on one owner's profile and first on another's. The
 * caller supplies the map from the membership rows it has ALREADY fetched for
 * that member, which is why this is an in-memory sort rather than an `ORDER
 * BY` on the persona query: there is no extra query to pay for, and a member
 * holds at most `MAX_SUBPROFILES` (12) personas.
 *
 * `createdAt` ASC is the deterministic tiebreak, so two personas that share a
 * position (possible while a reorder is in flight, and for rows still on the
 * migration's backfill) always come out in the same order. Gaps in the
 * sequence are fine: only the relative order is read.
 *
 * A persona missing from the map sinks to the bottom rather than floating to
 * the top. Both call sites build the map from the very rows the persona ids
 * came from, so this is unreachable; it keeps the comparison a total order
 * instead of silently promoting an unknown persona to first place.
 */
export function sortByMemberPosition<
  Row extends { id: string; createdAt: Date },
>(
  subprofiles: Row[],
  memberPositionsBySubprofileId: Map<string, number>,
): Row[] {
  const positionOf = (row: Row): number =>
    memberPositionsBySubprofileId.get(row.id) ?? Number.MAX_SAFE_INTEGER;
  return [...subprofiles].sort((left, right) => {
    const positionDifference = positionOf(left) - positionOf(right);
    if (positionDifference !== 0) {
      return positionDifference;
    }
    return left.createdAt.getTime() - right.createdAt.getTime();
  });
}

export function toSubprofileDTO(
  subprofile: Subprofile,
  items: SubprofileItem[],
  socialLinks: SubprofileSocialLink[] = [],
  endorsementCount = 0,
  followerCount = 0,
  affiliations: AffiliationView[] = [],
  collaboratorsByHandle: Map<string, CollaboratorView> = new Map(),
  memberCount = 1,
  // Pre-loaded crop lookup for `avatarUrl`/`coverUrl`/every item `imageUrl` —
  // the caller batches ONE `MediaCropService.getMany` for the whole page
  // (owner list, single owner read, publish, etc.) and passes the resulting
  // Map straight through; this mapper stays synchronous.
  crops: Map<string, CropRect> = new Map(),
  // This persona's rank in the VIEWING member's own list
  // (`subprofile_members.position`). Ordering is per-member, so only a caller
  // that knows whose list it is building can supply it: `listMine` reads it
  // off the membership rows it already holds.
  //
  // Undefined falls back to the persona's frozen `subprofiles.position` for
  // the single-persona responses (create, publish, `getOwnedDTO`, every
  // mutation) that answer about one persona without a list around it. Order
  // is unobservable in those responses, and paying a membership query to
  // populate a field nothing reads there would be a query for nothing. The
  // two reads where order IS observable both pass the real member position.
  memberPosition?: number,
  // The public event each `flash_days` item links to, keyed by item id.
  linkedEventsByItemId: ReadonlyMap<string, FlashDayEventRef> = new Map(),
): SubprofileView {
  const ownerReadContext: ItemReadContext = {
    isOwnerAudience: true,
    linkedEventsByItemId,
  };
  return {
    id: subprofile.id,
    kind: subprofile.kind,
    slug: subprofile.slug,
    handle: subprofile.handle,
    displayName: subprofile.displayName,
    avatarUrl: toImageUrl(subprofile.avatarUrl),
    avatarCrop: cropFor(subprofile.avatarUrl, crops),
    tagline: subprofile.tagline,
    bio: subprofile.bio,
    coverUrl: toImageUrl(subprofile.coverUrl),
    coverCrop: cropFor(subprofile.coverUrl, crops),
    accent: subprofile.accent,
    availability: subprofile.availability,
    ctaLabel: subprofile.ctaLabel,
    ctaUrl: subprofile.ctaUrl,
    linkVisibility: subprofile.linkVisibility,
    visibility: subprofile.visibility,
    status: subprofile.status,
    position: memberPosition ?? subprofile.position,
    // Stored items keep their section, and a section the current kind does
    // not use is hidden here, so every persona view agrees (C5).
    items: sortItems(visibleItemsForKind(subprofile.kind, items)).map((item) =>
      toItemView(item, collaboratorsByHandle, crops, ownerReadContext),
    ),
    socialLinks: sortSocialLinks(socialLinks).map(toSocialLinkView),
    endorsementCount,
    followerCount,
    affiliations,
    skinData: subprofile.skinData ?? null,
    memberCount,
    // A row built in memory before its insert returns carries no value yet;
    // the column default is 0.
    editVersion: subprofile.editVersion ?? 0,
  };
}

/** The availability stamp as an ISO string. A row built in memory before
 *  its insert, or projected without the column, carries no value yet. */
function availabilityUpdatedAtOf(subprofile: Subprofile): string | null {
  return subprofile.availabilityUpdatedAt
    ? subprofile.availabilityUpdatedAt.toISOString()
    : null;
}

export function toPublicDTO(
  subprofile: Subprofile,
  items: SubprofileItem[],
  owner?: SubprofileOwnerRef,
  socialLinks: SubprofileSocialLink[] = [],
  endorsementCount = 0,
  viewerEndorsed = false,
  followerCount = 0,
  viewerFollowing = false,
  affiliations: AffiliationView[] = [],
  collaboratorsByHandle: Map<string, CollaboratorView> = new Map(),
  viewerIsMember = false,
  // Pre-loaded crop lookup — see `toSubprofileDTO`'s param doc.
  crops: Map<string, CropRect> = new Map(),
  // Loaded by the caller (`loadWorksAt`) after its visibility decision.
  worksAt: ListingWorksAt[] = [],
  // The public event each `flash_days` item links to, keyed by item id.
  linkedEventsByItemId: ReadonlyMap<string, FlashDayEventRef> = new Map(),
  isFoundingArtist = false,
): SubprofilePublicView {
  const visitorReadContext: ItemReadContext = {
    isOwnerAudience: false,
    linkedEventsByItemId,
  };
  const view: SubprofilePublicView = {
    id: subprofile.id,
    kind: subprofile.kind,
    slug: subprofile.slug,
    handle: subprofile.handle,
    displayName: subprofile.displayName,
    avatarUrl: toImageUrl(subprofile.avatarUrl),
    avatarCrop: cropFor(subprofile.avatarUrl, crops),
    tagline: subprofile.tagline,
    bio: subprofile.bio,
    // Cover/accent/availability/CTA/socialLinks are persona-owned presence
    // fields — never identifying — so they are exposed here for BOTH linked
    // and unlinked personas. Only ownerSlug/ownerName (below) stay linked-only.
    coverUrl: toImageUrl(subprofile.coverUrl),
    coverCrop: cropFor(subprofile.coverUrl, crops),
    accent: subprofile.accent,
    availability: subprofile.availability,
    availabilityUpdatedAt: availabilityUpdatedAtOf(subprofile),
    ctaLabel: subprofile.ctaLabel,
    ctaUrl: subprofile.ctaUrl,
    linkVisibility: subprofile.linkVisibility,
    visibility: subprofile.visibility,
    status: subprofile.status,
    // Stored items keep their section, and a section the current kind does
    // not use is hidden here, so every persona view agrees (C5).
    items: sortItems(visibleItemsForKind(subprofile.kind, items)).map((item) =>
      toItemView(item, collaboratorsByHandle, crops, visitorReadContext),
    ),
    socialLinks: sortSocialLinks(socialLinks).map(toSocialLinkView),
    // endorsementCount/viewerEndorsed/followerCount/viewerFollowing are
    // exposed for BOTH linked and unlinked personas — the id is a
    // non-identifying uuid, and endorsement/follower state is not
    // identifying either (follower identities are never exposed — count
    // only). Only ownerSlug/ownerName (below) stay linked-only.
    endorsementCount,
    viewerEndorsed,
    followerCount,
    viewerFollowing,
    affiliations,
    worksAt,
    viewerIsMember,
    isFoundingArtist,
    skinData: publicSkinDataFor(subprofile.kind, subprofile.skinData),
  };
  // Owner identity is exposed ONLY for linked personas — never leak the tie for
  // an unlinked (pseudonymous) persona (design spec §4).
  if (subprofile.linkVisibility === SubprofileLinkVisibility.Linked && owner) {
    view.ownerSlug = owner.slug;
    view.ownerName = owner.name;
  }
  return view;
}

/**
 * Lightweight row for the cross-entity global search (`SearchService`) — only
 * standalone (unlinked) personas ever reach it, so the public `handle` is the
 * identifier and no owner tie is exposed. Mapped to a `SearchResultDTO` by
 * hand in `search/search-response.ts`.
 */
export interface SubprofileSearchRow {
  handle: string;
  displayName: string;
  tagline: string | null;
  kind: SubprofileKind;
}

export function toSubprofileSearchRow(
  subprofile: Subprofile,
): SubprofileSearchRow {
  return {
    handle: subprofile.handle ?? '',
    displayName: subprofile.displayName,
    tagline: subprofile.tagline,
    kind: subprofile.kind,
  };
}

export function toCardDTO(
  subprofile: Subprofile,
  socialCount = 0,
  tags: string[] = [],
  followerCount = 0,
  ownerSlug: string | null = null,
  // Pre-loaded crop lookup — see `toSubprofileDTO`'s param doc.
  crops: Map<string, CropRect> = new Map(),
  ownerName: string | null = null,
  // Quest personas only: batched by the caller (`loadTableSummariesFor`) from
  // one batched query over the page's ids, mirroring `tags`/`socialCount`.
  // Left out of the object for a non-Quest persona or a block that cleaned
  // to nothing.
  table?: CardTableSummary,
  // Per-viewer state batched by `directory()`. Every field defaults to the
  // "nothing known" answer so callers that predate it keep compiling.
  {
    viewerFollowing = false,
    viewerIsMember = false,
    credits = emptyCardCredits(),
  }: CardViewerOptions = {},
): SubprofileCardView {
  return {
    id: subprofile.id,
    handle: subprofile.handle ?? '',
    kind: subprofile.kind,
    displayName: subprofile.displayName,
    avatarUrl: toImageUrl(subprofile.avatarUrl),
    crop: cropFor(subprofile.avatarUrl, crops),
    coverUrl: toImageUrl(subprofile.coverUrl),
    coverCrop: cropFor(subprofile.coverUrl, crops),
    tagline: subprofile.tagline,
    accent: subprofile.accent,
    availability: subprofile.availability,
    availabilityUpdatedAt: availabilityUpdatedAtOf(subprofile),
    socialCount,
    tags,
    followerCount,
    linkVisibility: subprofile.linkVisibility,
    slug: subprofile.slug,
    // Owner identity is exposed ONLY for linked personas — mirrors
    // `toPublicDTO`'s linked-only rule (never leak the tie for an unlinked
    // persona, even if a caller passed a non-null `ownerSlug` by mistake).
    ownerSlug:
      subprofile.linkVisibility === SubprofileLinkVisibility.Linked
        ? ownerSlug
        : null,
    ownerName:
      subprofile.linkVisibility === SubprofileLinkVisibility.Linked
        ? ownerName
        : null,
    ...(table ? { table } : {}),
    viewerFollowing,
    viewerIsMember,
    credits,
  };
}
