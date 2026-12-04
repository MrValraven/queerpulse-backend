import { toImageUrl, toImageUrlByReference } from '../common/image-url';
import {
  listingCoverPhotoReference,
  listingGalleryPhotoReference,
  listingReviewPhotoReference,
} from '../storage/public-media-reference';
import { listingCityOrDefault } from './listing-city';
import { MemberRef } from '../common/member-ref';
import { Event, EventVenueConfirmation } from '../events/entities/event.entity';
import type { CropRect } from '../media-crops/crop-rect';
import { cropFor } from '../media-crops/crop-response';
import {
  ListingEditSuggestion,
  ListingEditSuggestionStatus,
} from './entities/listing-edit-suggestion.entity';
import { ListingReview } from './entities/listing-review.entity';
import {
  Listing,
  ListingDayHours,
  ListingHoursException,
  ListingOperatingState,
  ListingPhotoSet,
  ListingPricingMode,
  ListingServiceOffering,
  ListingSocial,
  ListingStatus,
  ListingWitLine,
  SafeSpacePromise,
  SafeSpaceRemoval,
  SafeSpaceStatus,
  SafeSpaceVouch,
} from './entities/listing.entity';
import { ListingMenuView, toListingMenuView } from './listing-menu';
import { ListingOwnedBy, normalizeListingOwnedBy } from './listing-owned-by';
import {
  ListingCoverPolicy,
  ListingEntryMode,
  ListingInclusionPractice,
  ListingPaymentMethod,
  isSensitiveListingAttribute,
  listingLanguageLabels,
} from './listing-attributes';
import {
  ListingFullAccessibilityAnswerMap,
  normalizeListingAccessibilityAnswers,
} from './listing-accessibility';
import { isAdultListing } from './listing-categories';
import {
  ListingKind,
  ListingMobileDetails,
  hasListingMeetingPoint,
  listingKindOf,
  toListingMobileDetailsView,
} from './listing-mobile-details';
import {
  ListingOnlineDetails,
  ListingOnlineSummary,
  ListingPublicOnlineDetails,
  normalizeListingOnlineDetails,
  toListingOnlineSummary,
  toListingPublicOnlineDetails,
} from './listing-online-details';
import {
  ListingShopItemView,
  shopItemImageReferences,
  toListingShopItemViews,
} from './listing-shop-items';
import {
  coverImageReferences,
  galleryImageReferences,
  legacySlotsFromGallery,
  type ListingPhotoFraming,
} from './listing-photo-gallery';
// Pure date arithmetic over the published safe-space promises. A constants +
// functions module with no Nest provider and no entity of its own, so importing
// it here couples the two features by policy only, never by module graph.
import { isDueForReReview } from '../safe-space-nominations/safe-space-policy';
import type { ListingTeamMemberView } from './listing-team-response';

/**
 * One photo of a listing's ordered gallery as every response carries it.
 *
 * Field names mirror `ListingGalleryPhotoDto` exactly, so the array a client
 * reads here is the array it PATCHes back: `image` arrives resolved through
 * `toImageUrl` (a `/files/<key>` URL for one of our uploads), and the upload
 * interceptor collapses that back to the bare key on the way in.
 *
 * `alt` and `caption` are always present and always separate. `alt` describes
 * the photo for someone who cannot see it; `caption` is copy shown to
 * everyone. Rendering one in place of the other is a bug in either direction.
 *
 * `crop` is absent (never a bare `undefined` key on the wire) when this photo
 * has no saved crop rect. `framing` follows the same rule: it is absent when
 * the photo has none. The frontend renders `framing` first, then falls back to
 * `crop` read as a focal region, then to the centre at 1x (contract section 2).
 */
export interface ListingGalleryPhotoView {
  image: string | null;
  alt: string;
  caption: string;
  crop?: CropRect;
  framing?: ListingPhotoFraming;
}

/**
 * SEC-04: how a response addresses a listing's photos.
 *
 * `storage-key` is the `/files/<key>` URL, for the owner and editor wire
 * (`toListingDTO`, the framing echo) and the staff wire (the admin partner
 * list), whose forms re-send it on save. `opaque-reference` is for every
 * other read (the directory card and detail, the team card on a persona page
 * and in the team pickers, a business mailbox avatar), and it is the default
 * of `toGalleryView` and `toCoverPhoto`, so a caller that names no addressing
 * fails closed. A member storage key names its uploader
 * (`listing-photos/<uploaderUserId>/...`), which would out the owner of a
 * listing whose owner chose `visibility: 'anon'`, or a team member, to anyone
 * matching the id against an avatar URL. Those photos are rendered by the
 * listing's opaque reference (`listings/<listingId>/photos/<index>` or
 * `listings/<listingId>/cover`, see `storage/public-media-reference.ts`),
 * which `GET /files/*` resolves server-side.
 */
export type ListingPhotoAddressing = 'storage-key' | 'opaque-reference';

/**
 * A stored photo value as a read served to other people renders it (the
 * members-only directory, and a persona's page that signed-out visitors also
 * reach through `toListingTeamListing`): a member storage key becomes
 * `reference` (dropped to `null` when the row id cannot form one), and an
 * external URL or a key that names nobody passes through `toImageUrl`
 * unchanged, since it identifies no one.
 */
function toPublicPhotoUrl(
  storedValue: string | null | undefined,
  reference: string | null,
): string | null {
  return toImageUrlByReference(storedValue, reference);
}

/** One gallery entry's URL under `addressing`, `photoIndex` being its place in
 *  the ordered gallery (the place the opaque reference names). */
function toGalleryPhotoUrl(
  listing: Pick<Listing, 'id'>,
  storedValue: string | null | undefined,
  photoIndex: number,
  addressing: ListingPhotoAddressing,
): string | null {
  return addressing === 'opaque-reference'
    ? toPublicPhotoUrl(
        storedValue,
        listingGalleryPhotoReference(listing.id, photoIndex),
      )
    : toImageUrl(storedValue);
}

/**
 * Maps a listing's stored gallery to its response shape, resolving each image
 * reference and attaching any pre-loaded crop rect.
 *
 * Stays synchronous: the caller batches ONE `MediaCropService.getMany` for a
 * whole page (see `listingPhotoKeys`) and passes the resulting Map through.
 * `addressing` is `storage-key` for the owner and staff wire, passed
 * explicitly there, and `opaque-reference` (the default) for every other read
 * (see `ListingPhotoAddressing`).
 */
export function toGalleryView(
  listing: Listing,
  crops: Map<string, CropRect> = new Map(),
  addressing: ListingPhotoAddressing = 'opaque-reference',
): ListingGalleryPhotoView[] {
  return (listing.photoGallery ?? []).map((photo, photoIndex) => {
    const crop = cropFor(photo.image, crops);
    return {
      image: toGalleryPhotoUrl(listing, photo.image, photoIndex, addressing),
      alt: photo.alt ?? '',
      caption: photo.caption ?? '',
      ...(crop ? { crop } : {}),
      ...(photo.framing ? { framing: photo.framing } : {}),
    };
  });
}

/**
 * The image every directory card shows: the owner's own cover when they
 * picked one, else the first entry of the ordered gallery, else `null`.
 *
 * The cover's alt is used as stored, even when empty. Borrowing the gallery
 * photo's alt would describe a different picture.
 *
 * `addressing` defaults to `opaque-reference`, as `toGalleryView`'s does; the
 * owner and staff wires pass `storage-key` explicitly.
 */
export function toCoverPhoto(
  listing: Listing,
  crops: Map<string, CropRect> = new Map(),
  addressing: ListingPhotoAddressing = 'opaque-reference',
): ListingGalleryPhotoView | null {
  const ownCover = listing.coverPhoto;
  if (ownCover?.image) {
    const crop = cropFor(ownCover.image, crops);
    return {
      image:
        addressing === 'opaque-reference'
          ? toPublicPhotoUrl(
              ownCover.image,
              listingCoverPhotoReference(listing.id),
            )
          : toImageUrl(ownCover.image),
      alt: ownCover.alt ?? '',
      caption: '',
      ...(crop ? { crop } : {}),
    };
  }
  const firstGalleryPhoto = toGalleryView(listing, crops, addressing)[0];
  if (!firstGalleryPhoto) return null;
  // The gallery framing belongs to the detail gallery, and the card frames its
  // cover through the media crop.
  const { framing: _galleryFraming, ...coverFromGallery } = firstGalleryPhoto;
  return coverFromGallery;
}

/** The owner's own cover on the owner/editor wire. `null` when they have not
 * picked one, so the editor can tell "no cover" apart from "the card is using
 * your first photo". */
export interface ListingCoverPhotoView {
  image: string | null;
  alt: string;
  crop?: CropRect;
}

function toOwnCoverPhotoView(
  listing: Listing,
  crops: Map<string, CropRect>,
): ListingCoverPhotoView | null {
  const ownCover = listing.coverPhoto;
  if (!ownCover?.image) return null;
  const crop = cropFor(ownCover.image, crops);
  return {
    image: toImageUrl(ownCover.image),
    alt: ownCover.alt ?? '',
    ...(crop ? { crop } : {}),
  };
}

/**
 * LEGACY response-side shape of `photos`: four named slots, each `string |
 * null` because `toImageUrl('')` returns `null` for an empty slot.
 *
 * Superseded by `ListingGalleryPhotoView[]`, and still emitted (derived from
 * the first four gallery entries) so a frontend that has not moved to
 * `photoGallery` keeps rendering. It cannot see past the fourth photo and it
 * carries no captions.
 */
export interface ListingPhotoSetView {
  wide: string | null;
  d1: string | null;
  d2: string | null;
  vibe: string | null;
}

/** Per-slot crop rects for `ListingPhotoSetView` — a sibling map, not inline
 * on each slot, since `ListingPhotoSetView`'s fields are plain `string | null`
 * (mirrored verbatim by the frontend `ListingDraft` contract). A slot with no
 * saved crop is simply absent (never a bare `undefined` key on the wire). */
export interface ListingPhotoCropSetView {
  wide?: CropRect;
  d1?: CropRect;
  d2?: CropRect;
  vibe?: CropRect;
}

/** LEGACY per-slot crop lookup, derived from the first four gallery entries
 * so it agrees with `legacyPhotoSetView`. Same batching contract as
 * `toGalleryView`: the caller does ONE lookup for the whole page/detail. */
function toPhotoCrops(
  photos: ListingPhotoSet,
  crops: Map<string, CropRect>,
): ListingPhotoCropSetView {
  return {
    wide: cropFor(photos.wide, crops),
    d1: cropFor(photos.d1, crops),
    d2: cropFor(photos.d2, crops),
    vibe: cropFor(photos.vibe, crops),
  };
}

/**
 * Every raw stored reference (storage key or external URL) a listing's photos
 * are about to emit — collected BEFORE `toImageUrl` resolves them, so
 * `MediaCropService.getMany` can batch-resolve every crop for a page (or a
 * single listing) in ONE query.
 *
 * Reads the owner's cover photo and the ordered gallery, which is the source
 * of truth. The legacy `photos` slots are a derived mirror of the first four
 * entries, so they add nothing here. Shop item photos are read too: they carry
 * crops the same way the gallery's do.
 */
export function listingPhotoKeys(listing: Listing): string[] {
  return [
    ...coverImageReferences(listing.coverPhoto),
    ...galleryImageReferences(listing.photoGallery),
    ...shopItemImageReferences(listing.shopItems),
  ];
}

/**
 * The raw references a directory card emits: the owner's cover photo and the
 * gallery (the card falls back to the first gallery photo when there is no
 * cover). A card carries no shop items (they reach the detail page and the
 * owner wire, which read `listingPhotoKeys`), so a card grid's batched crop
 * lookup leaves their photos out.
 */
export function listingCardPhotoKeys(listing: Listing): string[] {
  return [
    ...coverImageReferences(listing.coverPhoto),
    ...galleryImageReferences(listing.photoGallery),
  ];
}

/** The legacy four-slot photo/alt pair a response still emits, derived from
 * the ordered gallery rather than read off the mirror columns, so the wire
 * shape agrees with `photoGallery` even for a row whose mirror has drifted. */
function legacyPhotoSets(listing: Listing): {
  photos: ListingPhotoSet;
  alt: ListingPhotoSet;
} {
  return legacySlotsFromGallery(listing.photoGallery ?? []);
}

/** The legacy `photos` response object (resolved URLs per named slot). The
 *  slots mirror the first four gallery entries in order (`legacySlotsFromGallery`),
 *  so a slot's opaque reference is that gallery entry's. */
function legacyPhotoSetView(
  listing: Pick<Listing, 'id'>,
  photos: ListingPhotoSet,
  addressing: ListingPhotoAddressing,
): ListingPhotoSetView {
  return {
    wide: toGalleryPhotoUrl(listing, photos.wide, 0, addressing),
    d1: toGalleryPhotoUrl(listing, photos.d1, 1, addressing),
    d2: toGalleryPhotoUrl(listing, photos.d2, 2, addressing),
    vibe: toGalleryPhotoUrl(listing, photos.vibe, 3, addressing),
  };
}

/**
 * The business's own report of whether it is still trading, in the shape every
 * listing response carries it. Separate from the moderation `status`, and
 * separate again from any safe-space badge.
 *
 * `setAt` is an ISO-8601 instant (or `null` while the listing is `open`), so
 * the frontend composes the localized "Temporarily closed since 4 March" line
 * itself: the backend emits primitives, the same split `UpcomingEventDTO`
 * already follows.
 */
export interface OperatingStateView {
  state: ListingOperatingState;
  note: string | null;
  setAt: string | null;
  /** Free-text destination of a `moved` business. `null` for every other
   * state, and for a move whose destination was never written down. */
  movedToAddress: string | null;
}

/** Builds the shared operating-state view from a listing row. Reads the
 * supporting fields only for a non-`open` state, so a listing that reopened
 * can never leak the note or address of a closure it has left behind, even if
 * a stale value somehow survived on the row. */
export function operatingStateView(listing: Listing): OperatingStateView {
  const isOpen = listing.operatingState === ListingOperatingState.Open;
  return {
    state: listing.operatingState,
    note: isOpen ? null : listing.operatingStateNote || null,
    setAt: isOpen ? null : (listing.operatingStateSetAt?.toISOString() ?? null),
    movedToAddress:
      listing.operatingState === ListingOperatingState.Moved
        ? listing.movedToAddress || null
        : null,
  };
}

/**
 * The venue's accessibility answers as every listing response carries them.
 *
 * `answers` is always the COMPLETE question set: an unanswered question comes
 * back as an explicit `"unknown"`, never as a missing key. A client must be
 * able to render three distinct states — yes, no, and nobody has said — and it
 * can only do that if `no` and `unknown` arrive as different values. Do not
 * render `unknown` as a negative and do not drop it: "we have not been told"
 * is information a member planning around a wheelchair actually uses.
 *
 * `note` is the owner's free-text caveat ("two steps at the door"), or `null`
 * when they wrote none.
 *
 * A listing answers ten questions: six about a place, four about an online
 * shop.
 */
export interface ListingAccessibilityView {
  answers: ListingFullAccessibilityAnswerMap;
  note: string | null;
}

/** Builds the shared accessibility view from a listing row, normalizing the
 * stored map up to the full vocabulary so a row written before a question
 * existed still answers it (as `unknown`). */
export function accessibilityView(listing: Listing): ListingAccessibilityView {
  return {
    answers: normalizeListingAccessibilityAnswers(listing.accessibilityAnswers),
    note: listing.accessibilityNote || null,
  };
}

/**
 * The listing's agreement to the LGBTQ+ affirming baseline, as every listing
 * response carries it.
 *
 * `isAccepted` is `true` on every listing in the directory, because agreeing
 * is the condition of appearing at all. It is here so a page can STATE the
 * commitment ("every business here has agreed to welcome and serve LGBTQ+
 * people"), not so a client can compare listings by it: it must not be
 * rendered as a per-listing badge that some places earn, and must not be
 * offered as a browse filter. Both would restate a baseline as an option,
 * which is the pattern the baseline replaced.
 *
 * The commitment is about the business's own conduct toward the people it
 * serves. It grants nobody permission to exclude anyone over who they are.
 */
export interface AffirmingBaselineView {
  isAccepted: boolean;
  acceptedAt: string | null;
}

export function affirmingBaselineView(listing: Listing): AffirmingBaselineView {
  return {
    isAccepted: listing.affirmingBaselineAcceptedAt !== null,
    acceptedAt: listing.affirmingBaselineAcceptedAt?.toISOString() ?? null,
  };
}

/**
 * Today as a `YYYY-MM-DD` string, for comparing against the `date`-typed
 * `queerOwnedExpiresAt` (which TypeORM hands back as a string, not a Date).
 * ISO date strings compare correctly with `<`, so no parsing is needed.
 */
function todayIsoDate(): string {
  return new Date().toISOString().slice(0, 10);
}

/**
 * The evidence behind the queer-owned badge, shaped to read as a sibling of
 * the safe-space verification block it sits beside.
 *
 * `isGranted` is the RAW stored grant and deliberately stays `true` after the
 * badge expires: the record of who confirmed what, and when, is not deleted by
 * time passing. The EFFECTIVE badge is the separate top-level
 * `queerOwnedVerified` field, which is `isGranted && !isExpired`, so an expired
 * badge stops reading as verified everywhere a client renders it while the
 * moderation surface can still see that a lapsed grant exists and needs
 * looking at again.
 */
export interface QueerOwnedVerificationView {
  isGranted: boolean;
  isExpired: boolean;
  verifier: string | null;
  /** `YYYY-MM-DD` the confirmation was last made. */
  reVerifiedAt: string | null;
  basis: string | null;
  /** `YYYY-MM-DD` the confirmation next needs re-making. */
  expiresAt: string | null;
}

/** True when a granted badge has passed its re-confirmation date. A badge
 * that was never granted is never "expired" — it is simply absent. */
export function isQueerOwnedVerificationExpired(listing: Listing): boolean {
  if (!listing.queerOwnedVerified) return false;
  const expiresAt = listing.queerOwnedExpiresAt;
  return (
    expiresAt !== null && expiresAt !== undefined && expiresAt < todayIsoDate()
  );
}

/** The badge as it currently reads: granted, and not yet lapsed. This is the
 * value every `queerOwnedVerified` field on every response carries. */
export function isQueerOwnedCurrentlyVerified(listing: Listing): boolean {
  return (
    Boolean(listing.queerOwnedVerified) &&
    !isQueerOwnedVerificationExpired(listing)
  );
}

export function queerOwnedVerificationView(
  listing: Listing,
): QueerOwnedVerificationView {
  return {
    isGranted: Boolean(listing.queerOwnedVerified),
    isExpired: isQueerOwnedVerificationExpired(listing),
    // Empty text columns read as "no value", the same `|| null` idiom the
    // safe-space fields use.
    verifier: listing.queerOwnedVerifier || null,
    reVerifiedAt: listing.queerOwnedReVerifiedAt ?? null,
    basis: listing.queerOwnedBasis || null,
    expiresAt: listing.queerOwnedExpiresAt ?? null,
  };
}

/**
 * Whether the owner is currently showing their listing in the directory.
 *
 * Owner-facing only: a hidden listing never reaches a public response at all,
 * so there is nothing for the public DTOs to carry. Kept strictly apart from
 * `OperatingStateView`, which answers the different question of whether the
 * BUSINESS is trading.
 */
export interface DirectoryVisibilityView {
  isHiddenByOwner: boolean;
  hiddenAt: string | null;
}

export function directoryVisibilityView(
  listing: Listing,
): DirectoryVisibilityView {
  const isHiddenByOwner = Boolean(listing.isHiddenByOwner);
  return {
    isHiddenByOwner,
    hiddenAt: isHiddenByOwner
      ? (listing.ownerHiddenAt?.toISOString() ?? null)
      : null,
  };
}

/**
 * The successor listing a `moved` business points at, resolved to the two
 * fields a link needs. `null` whenever there is no successor row, or the
 * successor is not publicly reachable (not live, or itself permanently
 * closed), so the banner never offers a link that 404s.
 */
export interface MovedToListingView {
  slug: string;
  name: string;
}

/**
 * `ListingDTO` — matches the frontend's `ListingDTO` in
 * `listings.api.ts` exactly: every `ListingDraft` field spread flat, plus
 * `ref`/`slug`/`status`/`submittedBy`/`createdAt`.
 */
export interface ListingDTO {
  ref: string;
  slug: string;
  status: ListingStatus;
  submittedBy: MemberRef | null;
  /** Who suggested the place, on admin queue rows only; null everywhere else. */
  suggestedBy: MemberRef | null;
  /** The staff member who authored the listing, on admin queue rows only; null everywhere else. */
  addedByStaff: MemberRef | null;
  createdAt: string;

  path: string;
  name: string;
  cats: string[];
  hood: string;
  /** The city as stored, trimmed: `Lisbon` for a place, the owner's "Based
   * in" (possibly `''`) for an online-only listing. The editor round-trips it. */
  city: string;
  badge: string;
  evidence: string;
  price: string;
  blurb: string;
  tagline: string;
  whatItIs: ListingWitLine[];
  /** Yes facts the owner ticked (slugs from `GET /directory/attributes`), in
   * the order sent, the sensitive ones included. Replaces `tags` and `goodFor`. */
  attributes: string[];
  /** Always `[]`, so an old cached owner editor still finds the field.
   * @deprecated Contract amendment 2: remove with the tags/good_for column drop. */
  tags: string[];
  /** Always `[]`, so an old cached owner editor still finds the field.
   * @deprecated Contract amendment 2: remove with the tags/good_for column drop. */
  goodFor: string[];
  /** Up to three of `attributes`, shown on the card. Never a sensitive slug. */
  highlights: string[];
  /** How people get in. `null` is "not said"; always `null` online. */
  entryMode: ListingEntryMode | null;
  /** The entry charge. Only ever set on a `nightlife` or `culture` listing. */
  coverPolicy: ListingCoverPolicy | null;
  /** `HH:MM` when `coverPolicy` is `freeBefore`, else `null`. */
  coverFreeBefore: string | null;
  /** Ways to pay in person, in vocabulary order. `[]` online. */
  payments: ListingPaymentMethod[];
  /** Issues invoices with the customer's NIF: yes, no, or `null` for not said. */
  issuesNifInvoices: boolean | null;
  /** Practices above the affirming baseline, in vocabulary order. */
  inclusionPractices: ListingInclusionPractice[];
  /** The published safer-space policy (`https://...`), set exactly when that practice is. */
  saferSpacePolicyUrl: string | null;
  /** The venue's structured accessibility answers plus its free-text note.
   * Every question is present, `unknown` included. */
  accessibility: ListingAccessibilityView;
  /** What the business sells and what it costs. Empty when it prices
   * nothing. The single `price` band above is unchanged. */
  services: ListingServiceOffering[];
  /** Which list the page shows: `services`, `menu` or `shop`. */
  pricingMode: ListingPricingMode;
  /** The menu, with `file.url` resolved to its served URL. */
  menu: ListingMenuView;
  /** Languages spoken, as codes (`LISTING_LANGUAGE_CODES`). */
  langs: string[];
  /** Any other language, as the owner wrote it. `''` when none. */
  langsOther: string;
  /** Online-only business (no physical location). */
  online: boolean;
  /** A place that also sells online. Always false for an online-only listing. */
  hasOnlineShop: boolean;
  /** The "Ordering & delivery" facts, complete, with the 18+ acceptance stamp
   * (owner wire only). The empty value for a listing that does not sell online. */
  onlineDetails: ListingOnlineDetails;
  /** "In the shop", photos resolved like `photoGallery`. `[]` when there are none. */
  shopItems: ListingShopItemView[];
  /** An "out and about" listing with no fixed premises. Always false for an online-only listing. */
  mobile: boolean;
  /** Where a mobile listing works, complete. The default for any other kind of listing. */
  mobileDetails: ListingMobileDetails;
  address: string;
  geocoded: boolean;
  latitude: number | null;
  longitude: number | null;
  hours: Record<string, ListingDayHours>;
  hoursNote: string;
  /** Per-date overrides of the weekly `hours` grid (holidays, early closes).
   * Same shape the owner PATCHes back. */
  hoursExceptions: ListingHoursException[];
  social: ListingSocial;
  /** The listing's photos, in the owner's chosen order. Index 0 is the card
   * cover when the owner has not picked a `coverPhoto`.
   * Each entry carries its own `alt` (accessibility description) and its own
   * `caption` (copy shown to everyone). See `ListingGalleryPhotoView`. */
  photoGallery: ListingGalleryPhotoView[];
  /** The owner's own cover photo, `null` when they have not picked one. See
   * `ListingCoverPhotoView`. */
  coverPhoto: ListingCoverPhotoView | null;
  /** LEGACY four-slot view, derived from the first four `photoGallery`
   * entries. Superseded by `photoGallery`; it cannot represent a fifth photo,
   * an owner-chosen order or a caption. */
  photos: ListingPhotoSetView;
  /** LEGACY per-slot crop rects for `photos`, see `ListingPhotoCropSetView`.
   * Superseded by each `photoGallery` entry's own `crop`. */
  photoCrops: ListingPhotoCropSetView;
  /** LEGACY per-slot alt text, derived from the first four `photoGallery`
   * entries. Superseded by each entry's own `alt`. */
  alt: ListingPhotoSet;
  rel: string;
  ownerName: string;
  ownerRole: string;
  ownerBio: string;
  visibility: string;
  linkToProfile: boolean;
  consentOuting: boolean;
  consentGuide: boolean;
  /** Who owns and runs the business, as the owner declared it (`women`,
   * `trans`, `nonbinary`, `bipoc`, `migrant`). OWNER-PERSONAL: omitted from a
   * co-manager's copy like the seven fields above. Always an array. */
  ownedBy: ListingOwnedBy[];
  /** Moderator-verified confirmation of the "queer-owned" badge as it
   * CURRENTLY reads — distinct from `linkToProfile` (the member's own
   * self-reported claim). `false` once the grant has passed its
   * re-confirmation date, even though the grant itself is still on record
   * (see `queerOwnedVerification`). Surfaced here too (alongside the public
   * directory card/detail DTOs) so the general admin listings queue — which
   * reads/writes this owner-facing shape, not the public directory one — can
   * render and toggle it. */
  queerOwnedVerified: boolean;
  /** Who confirmed the queer-owned badge, when, on what basis, and when it
   * next needs re-confirming. Carries `isGranted` (the raw record, which
   * outlives expiry) alongside `isExpired`, so the moderation queue can tell
   * a lapsed badge from one that was never granted. */
  queerOwnedVerification: QueerOwnedVerificationView;
  /** The listing's agreement to the LGBTQ+ affirming baseline. True on every
   * listing: agreeing is the condition of appearing. State the commitment;
   * never render it as a distinguishing per-listing badge or a filter. */
  affirmingBaseline: AffirmingBaselineView;
  /** The business's own trading state, owned by the owner rather than by
   * moderation. Never mirrors or affects `status` above. */
  operatingState: OperatingStateView;
  /** Whether the owner is currently showing this listing in the directory.
   * A separate question from `operatingState` (is the business trading) and
   * from `status` (what moderation thinks). Owner-facing only. */
  directoryVisibility: DirectoryVisibilityView;
  /** The successor listing's id when a `moved` business points at one, so the
   * owner form can round-trip what it set. `null` otherwise. The public
   * detail DTO resolves this to a slug/name instead. */
  movedToListingId: string | null;
  /** When the owner last asserted these details are still true, ISO-8601.
   * `null` only if they never have. */
  detailsConfirmedAt: string | null;
}

/**
 * The answer to `POST /listings/:ref/confirm-details`. Deliberately tiny: the
 * button is meant to be pressed often, so the route reads one row to check
 * ownership, writes one column, and returns just the new stamp rather than
 * rebuilding the whole listing payload (which costs a member lookup and a crop
 * lookup on top).
 */
export interface ConfirmedDetailsDTO {
  ref: string;
  detailsConfirmedAt: string;
}

/**
 * One near-duplicate the wizard's live dedupe check surfaces (item #5,
 * `GET /listings/similar`). Deliberately tiny — the frontend only needs to
 * show "we already have a listing like this" with a link, so this leaks no
 * owner/contact/moderation fields. `cat` is the listing's PRIMARY category
 * slug (`cats[0]`); `distanceM` is the metres between the query coordinates
 * and this listing's pin, or `null` when either side has no coordinates.
 */
export interface SimilarListingDTO {
  name: string;
  cat: string;
  hood: string;
  slug: string;
  distanceM: number | null;
}

export function toSimilarListing(
  listing: Listing,
  distanceM: number | null,
): SimilarListingDTO {
  return {
    name: listing.name,
    cat: listing.cats[0] ?? '',
    hood: listing.hood,
    slug: listing.slug,
    distanceM,
  };
}

/**
 * Compact card for the public host page's "Partner spaces" list
 * (`GET /directory/spaces`). Deliberately NOT the full `ListingDTO`: the host
 * sidebar renders only venue-identity + capacity primitives, and this is a
 * `@Public()` surface, so it must not leak owner/contact/moderation fields.
 * `capacity` stays a raw int — the frontend composes the localized
 * "up to N" string (presentation split: backend emits primitives).
 */
export interface PartnerSpaceDTO {
  slug: string;
  hood: string;
  name: string;
  spaceType: string;
  capacity: number | null;
  hostNote: string;
}

export function toPartnerSpace(listing: Listing): PartnerSpaceDTO {
  return {
    slug: listing.slug,
    hood: listing.hood,
    name: listing.name,
    spaceType: listing.spaceType,
    capacity: listing.capacity,
    hostNote: listing.hostNote,
  };
}

/** Card avatar tint — a presentation primitive the frontend maps to colours. */
export type DirectoryTint = 'coral' | 'jade' | 'plum';

const DIRECTORY_TINTS: DirectoryTint[] = ['coral', 'jade', 'plum'];

/** Stable per-listing tint so a card keeps the same colour across requests. */
export function tintForSlug(slug: string): DirectoryTint {
  let hash = 0;
  for (const char of slug) {
    hash = (hash + char.charCodeAt(0)) % DIRECTORY_TINTS.length;
  }
  // invariant: `hash` is kept in `[0, DIRECTORY_TINTS.length)` by the
  // `% DIRECTORY_TINTS.length` in the loop, so it is always a valid index of
  // the non-empty DIRECTORY_TINTS constant.
  return DIRECTORY_TINTS[hash]!;
}

/** Two-letter avatar initials from the business name (e.g. "Galeria Lume" → "GL"). */
export function initialsForName(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return '';
  const firstWord = words[0] ?? '';
  if (words.length === 1) return firstWord.slice(0, 2).toUpperCase();
  const secondWord = words[1] ?? '';
  return ((firstWord[0] ?? '') + (secondWord[0] ?? '')).toUpperCase();
}

/** First name of the owner, for the "run by <first>" card line. */
function ownerFirstName(ownerName: string): string {
  return (
    ownerName
      .trim()
      .split(/[\s&·]+/)
      .filter(Boolean)[0] ?? ''
  );
}

/**
 * The owner's public-facing identity, redacted to honour the visibility they
 * chose in the listing wizard (`create-listing.dto.ts`: `public | role | anon`).
 *
 * This MUST live here, in the response builder, because the public directory
 * DTOs (`DirectoryCardDTO`/`DirectoryDetailDTO`) carry no `visibility` field —
 * the client has nothing to redact on. The wizard's own preview honours the
 * choice, but that is cosmetic; `GET /directory[/:slug]` is the real boundary,
 * and before this it returned the owner's real name/first-name/profile-link
 * even when they picked "anonymous", outing a person who opted out.
 *
 * - `anon`: reveal nothing that identifies the owner.
 * - `role`: show the role, never the real name, first name, or a profile link
 *   (the "view profile"/"run by <first>" affordances each name the person).
 * - `public` (and any unset/legacy value): full identity, still gated by the
 *   separate `linkToProfile` consent for the profile link.
 */
interface OwnerIdentityView {
  name: string;
  role: string;
  bio: string;
  first: string;
  inQueerPulse: boolean;
}

/** The two owner-personal columns the naming decision below reads, and only
 *  those two, so a caller can ask the question with a partial row. */
export type ListingOwnerVisibilityFields = Pick<
  Listing,
  'visibility' | 'linkToProfile'
>;

/**
 * Whether the public listing page ties this business to the OWNER'S QUEERPULSE
 * PROFILE. The one condition under which anything on this platform may name
 * that person as the human behind the business.
 *
 * WHY IT IS EXPORTED, when everything else about `ownerIdentity` is file-local.
 * `ListingsService` has to answer the same question before it hands a
 * notification an actor: an actor is a `MemberRef`, so it puts the person's
 * name, face and a link to their profile in somebody else's bell. That is
 * exactly the tie `linkToProfile` consents to and exactly what `anon` and
 * `role` refuse, so the notification boundary and the page boundary have to
 * give the same answer. Written twice they will not: the copy that drifts is
 * the one that outs a queer business owner who asked this platform not to name
 * them. One predicate, both callers.
 *
 * WHY `inQueerPulse` AND NOT "does the page print any owner name at all".
 * A `public` listing whose owner withheld `linkToProfile` still prints
 * `ownerName` as free text ("run by Ana"), and that is deliberate: a first name
 * on a business page is not a route to a member's profile, their photo, their
 * other listings or their DMs. A notification actor is all of those. So the
 * gate is the profile-link consent, which is the same thing `ownerIdentity`
 * reports as `inQueerPulse`.
 *
 * A CO-MANAGER IS NEVER THE SUBJECT OF THIS QUESTION. This asks about the
 * listing's owner. A co-manager is invisible on the public page by design
 * (`listing-owner-personal-fields.ts`), so callers must confirm the person they
 * are about to name IS the owner before asking.
 */
export function isOwnerPubliclyNamed(
  listing: ListingOwnerVisibilityFields,
): boolean {
  if (listing.visibility === 'anon' || listing.visibility === 'role') {
    return false;
  }
  return listing.linkToProfile;
}

function ownerIdentity(listing: Listing): OwnerIdentityView {
  if (listing.visibility === 'anon') {
    return {
      name: '',
      role: '',
      bio: '',
      first: '',
      inQueerPulse: isOwnerPubliclyNamed(listing),
    };
  }
  if (listing.visibility === 'role') {
    return {
      name: listing.ownerRole,
      role: '',
      bio: listing.ownerBio,
      first: '',
      inQueerPulse: isOwnerPubliclyNamed(listing),
    };
  }
  return {
    name: listing.ownerName,
    role: listing.ownerRole,
    bio: listing.ownerBio,
    first: ownerFirstName(listing.ownerName),
    inQueerPulse: isOwnerPubliclyNamed(listing),
  };
}

/**
 * How many days ahead of "today" a directory CARD carries dated hours
 * exceptions for. The card only needs enough to answer "is it open right now,
 * and is it about to close"; the complete list (capped at
 * `MAX_HOURS_EXCEPTIONS`, which is 60) stays on the detail read.
 *
 * The window also reaches one day BACK, for two reasons: a venue that opens at
 * 22:00 and closes at 03:00 is still inside yesterday's interval at 01:00, and
 * the venue's own calendar day can sit up to fourteen hours either side of UTC.
 * Both cases need yesterday's entry to be present.
 */
export const DIRECTORY_CARD_HOURS_EXCEPTION_DAYS_AHEAD = 7;

/** `YYYY-MM-DD` for an instant, offset by whole days, in UTC. */
function utcCalendarDate(instant: Date, dayOffset: number): string {
  const shifted = new Date(instant.getTime() + dayOffset * 86_400_000);
  return shifted.toISOString().slice(0, 10);
}

/**
 * The near-term slice of a listing's dated hours exceptions, for the card.
 *
 * A listing may store up to `MAX_HOURS_EXCEPTIONS` (60) of these. Shipping all
 * sixty on every card of a paginated grid would put kilobytes per row on the
 * wire to answer a question that only ever consults today's date, so the card
 * carries the days around now and the detail carries the rest.
 *
 * Dates are `YYYY-MM-DD` strings, which sort lexicographically in calendar
 * order, so a plain string comparison is the right range test here.
 */
function nearTermHoursExceptions(
  listing: Listing,
  now: Date,
): ListingHoursException[] {
  const exceptions = listing.hoursExceptions ?? [];
  if (!exceptions.length) return [];
  const from = utcCalendarDate(now, -1);
  const to = utcCalendarDate(now, DIRECTORY_CARD_HOURS_EXCEPTION_DAYS_AHEAD);
  return exceptions.filter(
    (exception) => exception.date >= from && exception.date <= to,
  );
}

/**
 * Compact card for the public `/local/directory` grid (`GET /directory`).
 * `tint`/`av` are presentation primitives (colour + initials); the frontend
 * resolves the category label and badge copy. `memberFirst` is non-null only
 * when the listing is linked to its owner's QueerPulse profile — the grid uses
 * it to show the "run by a member" line.
 */
export interface DirectoryCardDTO {
  /** The listing's real DB uuid. It differs from `ref` (the human-readable
   * mutation-path id) and `slug` (the cosmetic public URL id). Exposed so a
   * cross-entity FK (e.g. a gathering's `Event.listingId`) can target a real
   * listing picked from this members' card grid. It mirrors
   * `UpcomingEventDTO.id`, already exposed on this same detail payload. */
  id: string;
  slug: string;
  name: string;
  cat: string;
  hood: string;
  blurb: string;
  /** The stored price band, `''` when unset. Replaces the band the old
   * `pills` led with. `DirectoryDetailDTO` inherits it. */
  price: string;
  /** `[price]` when a price band is set, else `[]`, for an old cached
   * frontend. `DirectoryDetailDTO` inherits it.
   * @deprecated Contract amendment 2: remove with the tags/good_for column drop. */
  pills: string[];
  /** The listing's attributes without the sensitive ones, which only the
   * detail page shows (`DirectoryDetailDTO` re-declares this with every
   * slug). The grid counts its "More filters" chips over these. */
  attributes: string[];
  /** Up to three attributes the owner picked for the card. Never sensitive. */
  highlights: string[];
  /** How people get in. `null` is "not said"; always `null` online. */
  entryMode: ListingEntryMode | null;
  /** Ways to pay in person, in vocabulary order. `[]` online. */
  payments: ListingPaymentMethod[];
  /** Languages spoken, as codes. `DirectoryDetailDTO` inherits it. */
  langs: string[];
  /** Practices above the affirming baseline, in vocabulary order. */
  inclusionPractices: ListingInclusionPractice[];
  /** True when, in the last 180 days or later, a published public gathering
   * was run by this listing or held here with the venue confirmed. Worked out
   * from the gatherings by `DirectoryService`, in one query per page. */
  hostsGatherings: boolean;
  /** Every category the listing carries, in stored order (`cat` stays the
   * first one). The card's "Open late" badge is hidden when any is
   * `nightlife`. Amendment 1 (2026-10-08). */
  cats: string[];
  tint: DirectoryTint;
  av: string;
  /** The submitter's OWN "queer-owned" claim (wizard step 1's `badge`), which
   * every card renders as a plain "Queer-owned" pill. Unconfirmed by anyone:
   * read `queerOwnedVerified` below for the moderator-checked version. */
  owned: boolean;
  /** Moderator-verified confirmation of the "queer-owned" badge as it
   * CURRENTLY reads — distinct from `owned` (the member's own self-reported
   * claim). `false` until a moderator explicitly confirms it
   * (`PATCH /admin/listings/:ref/queer-owned-verified`), and `false` again
   * once that confirmation passes its re-confirmation date: a badge granted
   * years ago must not go on speaking for a business that may have changed
   * hands. `DirectoryDetailDTO` inherits this via `extends DirectoryCardDTO`
   * — no separate detail mapping needed. */
  queerOwnedVerified: boolean;
  /** Who owns and runs the business, as the OWNER declared it: any of
   * `women`, `trans`, `nonbinary`, `bipoc`, `migrant`, in canonical order.
   * `[]` when they declared none, never undefined. Self-declared: nobody verifies it,
   * so a surface must not render it the way it renders `queerOwnedVerified`.
   * Public by the owner's own choice, and the directory's `owned=` filter
   * matches on it. `DirectoryDetailDTO` inherits it. */
  ownedBy: ListingOwnedBy[];
  memberFirst: string | null;
  /** The owner's real profile photo, so the card's "run by <first>" line shows
   * the member's face rather than initials over a tint. Resolved by
   * `DirectoryService` from `ownerId` in ONE batched query per page, and gated
   * exactly like `memberFirst`: `null` for an unlinked listing, for `anon`/
   * `role` visibility, and for a member who turned their photo off
   * (`photoVisible`). Mirrors `DirectoryDetailDTO`'s `owner.avatarUrl`. */
  memberAvatarUrl: string | null;
  /** Online-only business (no physical location) — the card shows an "Online"
   *  badge instead of a neighbourhood and never pins the map. */
  online: boolean;
  /** Where an online-only listing says it is based ("Based in"), verbatim and
   * possibly `''` (the card then reads "Online"). For a place, the city it sits
   * in, `Lisbon` when the row holds none. `DirectoryDetailDTO` inherits it. */
  city: string;
  /** A place that also sells online. Always `false` for an online-only
   * listing, which sells online by definition. */
  hasOnlineShop: boolean;
  /** Carries the 18+ category. Only a signed-in member ever receives such a
   * card (`GET /directory/adult`, or the detail page); every public grid
   * leaves these listings out. */
  isAdultsOnly: boolean;
  /** What the card's status slot and Visit action need, for a listing that
   * sells online (`online || hasOnlineShop`). `null` for every other listing. */
  onlineSummary: ListingOnlineSummary | null;
  /** An "out and about" listing with no fixed premises. With a meeting point
   * it carries a pin and a `hood`; without one both are blank and the map
   * lists it under "Across Lisbon". `DirectoryDetailDTO` inherits it. */
  mobile: boolean;
  /** Where a mobile listing works, complete. The default for any other kind of listing. */
  mobileDetails: ListingMobileDetails;
  /** Where an online-only business lives on the web, so the Online tab's card
   *  can print the site's own address in its browser bar. The same public
   *  `social` values the detail page already carries, trimmed; `''` when the
   *  owner left one out. `null` on a place, whose card shows its neighbourhood
   *  instead, so the place grid's payload does not grow. */
  onlineLinks: { website: string; instagram: string } | null;
  // Map pin, when the owner placed one while listing. null ⇒ list-only (no pin).
  latitude: number | null;
  longitude: number | null;
  // Safe-space badge primitives for the card. Deliberately lean — detail-only
  // fields (promises/vouches/removal/verifier/re-verified-at) are NOT surfaced
  // here; see `SafeSpaceDetailDTO`/`RemovedSpaceDetailDTO` for those.
  /**
   * The badge as it CURRENTLY speaks for the place, which is a wider set than
   * the `listings.safe_space_status` column holds.
   *
   * `suspended` is the fourth value and the reason this field is derived
   * rather than copied. Three member flags (or a moderator) pause a badge
   * immediately, and while that review is open the column still reads
   * `verified` on purpose: the grant happened and is not being rewritten (see
   * `SafeSpaceBadgeSuspension`). Serialising that column straight onto a card
   * would render "verified" for a space the platform has just stopped
   * vouching for, which is the exact failure the whole badge mechanism exists
   * to prevent. `DirectoryService` resolves the open suspensions for a whole
   * page in ONE query and passes the answer in.
   *
   * A reader that only knows the old three values fails safe: `suspended`
   * matches neither `verified` nor `removed`, so the badge simply does not
   * render rather than rendering a claim that is no longer true.
   */
  safeSpaceStatus: 'none' | 'verified' | 'suspended' | 'removed';
  safeSpaceTier: number | null;
  /**
   * True when a badge that is still speaking has been doing so for more than a
   * year and is due its annual re-review (`SAFE_SPACE_RE_REVIEW_INTERVAL_DAYS`).
   *
   * NOT a suspension: an overdue re-review does not take a badge down, so
   * `safeSpaceStatus` stays `verified` and the card still shows it. What this
   * carries is the age of the claim, so a surface can say when it was last
   * checked instead of implying it was checked this morning. Derived from the
   * row already in hand, so it costs no query. Always `false` for a badge that
   * is suspended, absent or removed.
   */
  isBadgeDueForReReview: boolean;
  /** The business's own trading state, so a card can badge "Temporarily
   * closed" or "Moved" without a second request. A `permanently_closed`
   * listing never reaches a card list at all (`DirectoryService` filters it
   * out); the value can still be seen here through `DirectoryDetailDTO`,
   * which inherits this shape and does still resolve for a closed business. */
  operatingState: OperatingStateView;
  /** The image the card shows: the owner's own `coverPhoto` when they picked
   * one (with that cover's own alt, possibly empty), else the first gallery
   * entry. `null` with neither, which is when the card falls back to its
   * `tint` + `av` initials. See `toCoverPhoto`. */
  coverPhoto: ListingGalleryPhotoView | null;
  /**
   * IANA timezone the venue's `hours` are expressed in. `null` ⇒ the client
   * defaults to `Europe/Lisbon`, the only city this directory covers.
   *
   * Present on the CARD (not only the detail) because "is it open?" is the
   * first question anyone asks a local directory, and answering it in the
   * VENUE's timezone rather than the reader's is the whole difference between
   * a correct answer and a plausible one.
   */
  timezone: string | null;
  /**
   * The weekly opening-hours grid, keyed by weekday id (`Mon`..`Sun`). `{}` for
   * a listing whose owner never filled hours in, which the client renders as
   * "hours unknown" rather than as closed.
   *
   * Deliberately the RAW grid rather than a server-computed `openState` string.
   * The client keeps this response and renders it for minutes after the fetch,
   * so a precomputed "open now" / "closing soon" would be stale the moment it
   * was stored: "closing soon" is true for a matter of minutes. The raw grid is
   * evaluated against the reader's live clock, so it cannot go stale in the
   * client's cache, and it is also what lets an "open now" chip filter the
   * loaded grid with no second request.
   */
  hours: Record<string, ListingDayHours>;
  /**
   * Dated overrides of `hours` (a public holiday, an early close), for the days
   * around now only — see `DIRECTORY_CARD_HOURS_EXCEPTION_DAYS_AHEAD`. An entry
   * whose `date` matches the venue's local today beats that weekday's grid
   * entry outright.
   *
   * `DirectoryDetailDTO` re-declares this field and fills it with the COMPLETE
   * list; the narrowing is a card-only payload measure.
   */
  hoursExceptions: ListingHoursException[];
  /**
   * The listing's answers to all ten accessibility questions
   * (`LISTING_ALL_ACCESSIBILITY_QUESTION_SLUGS`: six about a place, four about
   * an online shop), always a complete map.
   *
   * All three values reach the card. `unknown` means nobody has asked the venue
   * and it is a different fact from `no`: it must never be rendered as a met
   * need, and it never matches the `access=` filter. Someone planning an
   * evening around a wheelchair needs "we have no step-free entrance" and
   * "nobody has told us" to look different, on the card as much as on the page.
   *
   * The free-text `accessibilityNote` is deliberately NOT here: it runs to 500
   * characters and belongs on the detail page (`DirectoryDetailDTO.accessibility`).
   */
  accessibilityAnswers: ListingFullAccessibilityAnswerMap;
}

/**
 * The single place a `listings.safe_space_status` column value becomes the
 * badge state a directory card serialises.
 *
 * The whole rule is one line: a granted badge with an open suspension against
 * it reads `suspended`, never `verified`. It lives in a named function rather
 * than inline so every card mapper, list filter and count in this file quotes
 * the SAME rule, and so a future read path cannot accidentally re-introduce
 * the raw column.
 */
export function directorySafeSpaceStatus(
  listing: Pick<Listing, 'safeSpaceStatus'>,
  isBadgeSuspended: boolean,
): DirectoryCardDTO['safeSpaceStatus'] {
  if (
    isBadgeSuspended &&
    listing.safeSpaceStatus === SafeSpaceStatus.Verified
  ) {
    return 'suspended';
  }
  return listing.safeSpaceStatus;
}

/**
 * The city a card and a detail page print. An online-only listing shows
 * exactly what its owner gave as "Based in", which may be empty (the card then
 * reads "Online"). A place keeps the directory's one-city fallback.
 */
function directoryCity(listing: Pick<Listing, 'online' | 'city'>): string {
  return listing.online === true
    ? (listing.city ?? '').trim()
    : listingCityOrDefault(listing.city);
}

export function toDirectoryCard(
  listing: Listing,
  // Pre-loaded crop lookup (see `listingPhotoKeys`) so `coverPhoto` can carry
  // its saved crop rect. Defaulted, so a caller that does not render crops
  // stays a one-argument call. NOTE: never pass this mapper straight to
  // `Array.prototype.map` — the index would arrive here as the crop Map.
  crops: Map<string, CropRect> = new Map(),
  // "Now", only ever used to pick the near-term slice of `hoursExceptions`.
  // A parameter rather than a bare `new Date()` so a spec can pin the window.
  now: Date = new Date(),
  // The owner's public profile photo, already resolved (and `photoVisible`-
  // filtered) by the caller — `DirectoryService` batches ONE profile query per
  // page rather than one per card. Redaction still happens HERE, against the
  // owner's chosen visibility, so no caller can leak a face this DTO's own
  // `memberFirst` would have withheld.
  ownerAvatarUrl: string | null = null,
  // Whether an OPEN badge suspension stands against this listing, resolved by
  // the caller for the whole page in one query (see
  // `DirectoryService.suspendedBadgeListingIds`). A parameter rather than a
  // lookup here so this mapper stays synchronous and never fans out per card.
  // Defaulted to `false`, which is the honest default: no suspension known.
  isBadgeSuspended = false,
  // Whether the listing hosts gatherings, resolved by the caller for the
  // whole page in one query (`DirectoryService.hostedGatheringListingIds`).
  // Defaulted to `false`, the honest answer when nobody asked.
  hasHostedGatherings = false,
): DirectoryCardDTO {
  const owner = ownerIdentity(listing);
  const safeSpaceStatus = directorySafeSpaceStatus(listing, isBadgeSuspended);
  return {
    id: listing.id,
    slug: listing.slug,
    name: listing.name,
    cat: listing.cats[0] ?? '',
    hood: listing.hood,
    blurb: listing.blurb,
    price: listing.price ?? '',
    pills: listing.price ? [listing.price] : [],
    // The sensitive attributes are for the listing's own page alone: the card
    // feeds the grid's filter counts, which never name them.
    attributes: (listing.attributes ?? []).filter(
      (slug) => !isSensitiveListingAttribute(slug),
    ),
    highlights: (listing.highlights ?? []).filter(
      (slug) => !isSensitiveListingAttribute(slug),
    ),
    entryMode: listing.entryMode ?? null,
    payments: listing.payments ?? [],
    langs: listing.langs ?? [],
    inclusionPractices: listing.inclusionPractices ?? [],
    hostsGatherings: hasHostedGatherings,
    cats: [...listing.cats],
    tint: tintForSlug(listing.slug),
    av: initialsForName(listing.name),
    // The submitter's own answer to "how are you connected to this place?"
    // (wizard step 1), which is what `badge` holds. NOT `linkToProfile`: that
    // is a step-4 visibility toggle ("show this listing on my profile"), and
    // reading it here made a queer-owned business whose owner kept their own
    // profile out of it read as merely allied, and an allied venue whose
    // submitter linked their profile read as queer-owned. An empty `badge`
    // (suggested listings, older rows) claims nothing, so it stays false.
    owned: listing.badge === 'owned',
    queerOwnedVerified: isQueerOwnedCurrentlyVerified(listing),
    ownedBy: normalizeListingOwnedBy(listing.ownedBy),
    // The "run by <first>" line names the owner, so it follows their chosen
    // visibility — null for `anon`/`role` (where `owner.first` is blank).
    memberFirst: listing.linkToProfile ? owner.first || null : null,
    // The photo names the owner just as plainly as the first name does, so it
    // follows the same redaction: `inQueerPulse` is already false for `anon`
    // and `role`, and for a listing that was never linked to a profile.
    memberAvatarUrl: owner.inQueerPulse ? ownerAvatarUrl : null,
    online: listing.online ?? false,
    city: directoryCity(listing),
    hasOnlineShop: listing.online !== true && listing.hasOnlineShop === true,
    isAdultsOnly: isAdultListing(listing.cats),
    onlineSummary: toListingOnlineSummary(listing),
    mobile: listingKindOf(listing) === 'mobile',
    mobileDetails: toListingMobileDetailsView(listing),
    onlineLinks: listing.online
      ? {
          website: listing.social?.website?.trim() ?? '',
          instagram: listing.social?.instagram?.trim() ?? '',
        }
      : null,
    latitude: listing.latitude ?? null,
    longitude: listing.longitude ?? null,
    safeSpaceStatus,
    safeSpaceTier: listing.safeSpaceTier ?? null,
    isBadgeDueForReReview:
      safeSpaceStatus === 'verified' &&
      isDueForReReview(listing.safeSpaceReVerifiedAt ?? null, now),
    operatingState: operatingStateView(listing),
    // SEC-04: served to other members, so the cover is addressed by reference.
    coverPhoto: toCoverPhoto(listing, crops, 'opaque-reference'),
    // Empty column reads as "unset", same `|| null` idiom the detail uses; the
    // client then defaults to Europe/Lisbon.
    timezone: listing.timezone || null,
    hours: listing.hours ?? {},
    hoursExceptions: nearTermHoursExceptions(listing, now),
    // Normalized up to the full vocabulary, so a row written before a question
    // existed still answers it — as `unknown`, which is the honest answer.
    accessibilityAnswers: normalizeListingAccessibilityAnswers(
      listing.accessibilityAnswers,
    ),
  };
}

/**
 * One partner card in the public directory's top row: the grid card plus the
 * admin's one-line note. It carries no pick id, position or creator.
 */
export interface DirectoryPartnerCardDTO extends DirectoryCardDTO {
  partnerNote: string | null;
}

/** Opening-hours template the frontend renders (mirrors FE `HoursType`). */
export type DirectoryHoursType =
  | 'cafe'
  | 'restaurant'
  | 'bar'
  | 'clinic'
  | 'shop'
  | 'gym'
  | 'gallery'
  | 'appointment'
  | 'studio';

// The listing model stores per-day hours, but the directory detail page renders
// from a category-shaped weekly template (FE `hoursRows(hoursType)`). Map the
// primary category to the closest template; anything unmapped falls back to
// "appointment" (the neutral "message to arrange" template).
const CATEGORY_HOURS_TYPE: Record<string, DirectoryHoursType> = {
  food: 'restaurant',
  design: 'studio',
  culture: 'gallery',
  tech: 'studio',
  grooming: 'shop',
  fitness: 'gym',
  health: 'clinic',
  space: 'studio',
  nightlife: 'restaurant',
};

function hoursTypeForCategory(cat: string): DirectoryHoursType {
  return CATEGORY_HOURS_TYPE[cat] ?? 'appointment';
}

/** Who-runs-it card. Presentation primitives (`initials`, `tint`) come from the server. */
export interface DirectoryOwner {
  name: string;
  initials: string;
  tint: DirectoryTint;
  role: string;
  bio: string;
  inQueerPulse: boolean;
  first: string;
  /** The owner's public profile slug, for the "View profile" deep link —
   * present only when they linked their profile AND their chosen visibility
   * exposes their identity (`public`). `null` otherwise (anon/role/unlinked),
   * where the frontend hides the profile link. Resolved by the directory
   * service from `ownerId`; never derived from a display name. */
  slug: string | null;
  /** The owner's real profile photo, for the "Who runs it" card — same
   * gating as `slug` (public + profile-linked only). `null` otherwise, or
   * when the profile has no photo, and the frontend falls back to the
   * tinted `initials` avatar. */
  avatarUrl: string | null;
}

/**
 * An upcoming event at a listing's venue. `startAt` is an ISO timestamp — the
 * frontend composes the localized "Sat 21 Jun · 20:00" line (presentation
 * split), so the server never bakes in an English date string.
 */
export interface UpcomingEventDTO {
  id: string;
  slug: string;
  startAt: string;
  title: string;
  /**
   * Whether this venue's owner has agreed to carry this gathering (LOC-16).
   *
   * `true` once the owner confirmed the attachment, `false` while it is still
   * pending. The detail page is served to signed-in active members only, and
   * it carries pending attachments too, so this flag is what lets the card say
   * a member listed it and the venue has yet to confirm it. One member's claim
   * then reads as exactly that. See `DirectoryService.getDirectoryBySlug` for
   * why pending attachments are shown at all.
   */
  venueConfirmed: boolean;
  /**
   * How the gathering is tied to this listing: `venue` when it is held there,
   * `runBy` when the business runs it. A gathering tied both ways reads
   * `runBy` and appears once.
   */
  role: UpcomingEventRole;
}

/** How an Upcoming item is tied to the listing whose page shows it. */
export type UpcomingEventRole = 'venue' | 'runBy';

/** An Upcoming item before it knows which listing's page it sits on. */
export type UpcomingEventFields = Omit<UpcomingEventDTO, 'role'>;

/** An Upcoming item on the page of the listing `listingId`, with its role. */
export function toListingUpcomingEvent(
  event: Event,
  listingId: string,
): UpcomingEventDTO {
  return {
    ...toUpcomingEvent(event),
    role: event.runByListingId === listingId ? 'runBy' : 'venue',
  };
}

export function toUpcomingEvent(event: Event): UpcomingEventFields {
  return {
    id: event.id,
    slug: event.slug,
    startAt: event.startAt.toISOString(),
    title: event.title,
    venueConfirmed:
      event.venueConfirmation === EventVenueConfirmation.Confirmed,
  };
}

/** The listing owner's single public reply to a review, present only once
 * one has been posted (`PATCH /listings/:ref/reviews/:reviewId/reply`). */
export interface ReviewOwnerReplyDTO {
  text: string;
  at: string;
}

/** The reviewer's live profile identity, resolved from `review.reviewerId`.
 * Present only for member-authored reviews whose author still has a profile;
 * seeded/imported reviews (null `reviewerId`) and members without a profile
 * resolve to `null`, and the row then renders with initials only, unlinked. */
export interface ReviewAuthor {
  slug: string;
  avatarUrl: string | null;
}

/** One review row on the detail page. `initials`/`tint` are server-derived. */
export interface ReviewDTO {
  /** The review's uuid PK — targets `PATCH :ref/reviews/:reviewId/reply`
   * (owner), `PATCH /directory/:slug/reviews/:reviewId` (the reviewer), and
   * `POST/DELETE /directory/:slug/reviews/:reviewId/helpful` (any member). */
  id: string;
  initials: string;
  name: string;
  tint: DirectoryTint;
  byline: string;
  stars: number;
  text: string;
  /**
   * When the review was written, ISO-8601.
   *
   * The column has existed since the table did and was simply never exposed,
   * which left every review on the page undated. That reads as a fairness
   * problem before it reads as an information one: a complaint from two years
   * and one refurbishment ago sits at the top of a business's page looking
   * exactly as current as one from last week, and the business has no way to
   * say otherwise. A reader deciding where to go needs the same date.
   */
  createdAt: string;
  /** When the reviewer last changed it, ISO-8601, or `null` if never. */
  editedAt: string | null;
  /**
   * True when `editedAt` is later than `ownerRepliedAt` — the review was
   * changed AFTER the owner answered it, so the reply on screen may be
   * answering words that are no longer there. Precomputed here rather than
   * left as a timestamp comparison for each client to get right (or not).
   * Always `false` when there is no reply or no edit.
   */
  isEditedAfterOwnerReply: boolean;
  helpful: number;
  /** The reviewer's optional photo, resolved to a fetchable URL. */
  photoUrl: string | null;
  ownerReply: ReviewOwnerReplyDTO | null;
  /** Reviewer's profile photo, when they are a member with one. `null` → the
   * frontend falls back to the tinted `initials` avatar. */
  avatarUrl: string | null;
  /** Reviewer's profile slug, when they are a member. `null` → the frontend
   * renders the name as plain text (seeded/non-member review); when set it
   * links to `/members/:authorSlug`. */
  authorSlug: string | null;
}

/**
 * Was this review changed after its owner reply was written?
 *
 * The two timestamps are independent and either can move, so the comparison is
 * done once, here, and shipped as a boolean. A review with no reply, or a reply
 * with no subsequent edit, is `false`.
 */
function isEditedAfterOwnerReply(review: ListingReview): boolean {
  if (!review.ownerReplyText || !review.ownerRepliedAt || !review.editedAt) {
    return false;
  }
  return review.editedAt.getTime() > review.ownerRepliedAt.getTime();
}

export function toReviewDTO(
  review: ListingReview,
  author: ReviewAuthor | null = null,
): ReviewDTO {
  return {
    id: review.id,
    initials: initialsForName(review.reviewerName),
    name: review.reviewerName,
    tint: tintForSlug(review.reviewerName),
    byline: review.byline,
    stars: review.stars,
    text: review.text,
    createdAt: review.createdAt.toISOString(),
    editedAt: review.editedAt ? review.editedAt.toISOString() : null,
    isEditedAfterOwnerReply: isEditedAfterOwnerReply(review),
    helpful: review.helpful,
    // SEC-04: every active member reads every review, so a member's photo is
    // addressed by the review's opaque reference and its storage key stays
    // server-side. The reviewer's edit form re-sends it, and
    // `StorageKeyOwnershipInterceptor` resolves it back to the stored key.
    photoUrl: toPublicPhotoUrl(
      review.photo,
      listingReviewPhotoReference(review.id),
    ),
    ownerReply: review.ownerReplyText
      ? {
          text: review.ownerReplyText,
          at: review.ownerRepliedAt!.toISOString(),
        }
      : null,
    avatarUrl: author?.avatarUrl ?? null,
    authorSlug: author?.slug ?? null,
  };
}

/**
 * One review as the directory review reads serve it (`GET /directory/:slug`
 * and `GET /directory/:slug/reviews`): the shared `ReviewDTO` plus the reading
 * member's own vote state. The review write paths keep answering with the
 * plain `ReviewDTO`.
 */
export interface DirectoryReviewDTO extends ReviewDTO {
  /** True when the reading member has marked this review helpful (a row in
   * `listing_review_helpful_votes` with them as `voter_id`). Both reads are
   * members only and sent `private, no-store`, so this per-member answer never
   * reaches a shared cache. */
  hasVoted: boolean;
}

/**
 * What a helpful-vote write answers with: the review it was cast on, the
 * refreshed count, and whether THIS caller's vote now stands.
 *
 * The review reads carry the same `hasVoted` on each review for the reading
 * member (`DirectoryReviewDTO`), so a page load and a vote write agree on it.
 */
export interface ReviewHelpfulDTO {
  reviewId: string;
  helpful: number;
  hasVoted: boolean;
}

/** Aggregate star rating for a listing: mean to one decimal + review count. */
export function ratingFromReviews(reviews: ListingReview[]): {
  score: string;
  count: number;
} {
  if (reviews.length === 0) return { score: '0', count: 0 };
  const total = reviews.reduce((sum, review) => sum + review.stars, 0);
  return {
    score: (total / reviews.length).toFixed(1),
    count: reviews.length,
  };
}

/**
 * Full detail payload for `/local/directory/:slug` (`GET /directory/:slug`).
 * `rating`/`reviews` are aggregated from `listing_reviews`; `upcoming` is added
 * when events link to listings. The frontend presence-guards the upcoming
 * section, so this renders cleanly before that lands.
 */
export interface DirectoryDetailDTO extends DirectoryCardDTO {
  /** The listing's human-readable business reference (e.g. `QPL-2026-0007`) —
   * the same id the owner-facing mutation paths address (`GET/PATCH/DELETE
   * /listings/:ref`, `POST /listings/:ref/dispute`). Surfaced on the detail
   * (not the card/grid) so a non-owner viewing a listing can address the
   * report/dispute endpoint. Read-only, non-sensitive reference id. */
  ref: string;
  tagline: string;
  /** IANA timezone the hours run on; `null` ⇒ the frontend defaults to
   * Europe/Lisbon for its "Open now" computation. */
  timezone: string | null;
  /** LEGACY caption strip: one string per photo, its `caption` when it has one
   * and its `alt` otherwise. Kept as the fallback the prototype rendered for
   * listings/demo places without images. Superseded by `photoGallery`, where
   * caption and alt stay the separate things they are. */
  gallery: string[];
  /** The listing's photos, in the owner's chosen order. Index 0 is the page's
   * lead image, and the card cover when the owner has not picked a
   * `coverPhoto`.
   * Each entry carries its own image URL, alt text, optional caption and crop
   * rect. See `ListingGalleryPhotoView`. */
  photoGallery: ListingGalleryPhotoView[];
  /** LEGACY four-slot view, derived from the first four `photoGallery`
   * entries. `null` per empty slot. Superseded by `photoGallery`. */
  photos: ListingPhotoSetView;
  /** LEGACY per-slot crop rects for `photos`, see `ListingPhotoCropSetView`.
   * Superseded by each `photoGallery` entry's own `crop`. */
  photoCrops: ListingPhotoCropSetView;
  /** LEGACY per-slot alt text. Superseded by each entry's own `alt`. */
  alt: ListingPhotoSet;
  /** Real per-weekday opening hours, keyed by the FE `DAYS` id (`Mon`..`Sun`).
   * The FE computes an open/closed status from this; empty → status unknown. */
  hours: Record<string, ListingDayHours>;
  /** Per-date overrides of `hours` (holidays, early closes), newest date
   * last. The frontend does the "open now" arithmetic: an entry whose `date`
   * is today overrides that weekday's grid entry outright. */
  hoursExceptions: ListingHoursException[];
  whatItIs: string[];
  /** Every attribute, the sensitive ones included: this page is where they
   * show, grouped under their headings. Re-declares the card's field, which
   * leaves the sensitive ones out. */
  attributes: string[];
  /** Always `[]`, so an old cached frontend still finds the field.
   * @deprecated Contract amendment 2: remove with the tags/good_for column drop. */
  goodFor: [];
  /** The entry charge, for the "Getting in" block. `null` unless the listing
   * is in `nightlife` or `culture` and said. */
  coverPolicy: ListingCoverPolicy | null;
  /** `HH:MM` when `coverPolicy` is `freeBefore`, else `null`. */
  coverFreeBefore: string | null;
  /** Issues invoices with the customer's NIF: yes, no, or `null` for not said. */
  issuesNifInvoices: boolean | null;
  /** The published safer-space policy, linked from the inclusion practices. */
  saferSpacePolicyUrl: string | null;
  /** Any other language, as the owner wrote it. `''` when none. */
  langsOther: string;
  /** The venue's structured accessibility answers plus its free-text note.
   * All six questions are always present; `unknown` is a real answer and must
   * not be rendered as a negative or dropped. */
  accessibility: ListingAccessibilityView;
  /** What the business sells and what it costs, in the owner's own words
   * ("from 25 EUR", "sliding scale"). Empty when it prices nothing. The
   * inherited `price` is the at-a-glance band. */
  services: ListingServiceOffering[];
  /** Which list the page shows: `services`, `menu` or `shop`. */
  pricingMode: ListingPricingMode;
  /** The menu, with `file.url` resolved to its served URL. */
  menu: ListingMenuView;
  /** The "Ordering & delivery" block, for a listing that sells online. `null`
   * for every other listing. Carries no `adultTermsAcceptedAt`, which is the
   * owner's own record. */
  onlineDetails: ListingPublicOnlineDetails | null;
  /** "In the shop", photos resolved like the gallery's. `[]` when there are none. */
  shopItems: ListingShopItemView[];
  /** The listing's agreement to the LGBTQ+ affirming baseline, so the page can
   * state the commitment every business here has made. `isAccepted` is true on
   * every listing by definition; it is not a distinguishing badge and not a
   * filter. */
  affirmingBaseline: AffirmingBaselineView;
  /** Who confirmed the queer-owned badge, when, on what basis, and when it
   * lapses — the same kind of evidence the safe-space block beside it carries,
   * so two badges that look equally authoritative can be checked equally. */
  queerOwnedVerification: QueerOwnedVerificationView;
  hoursType: DirectoryHoursType;
  hoursNote: string;
  /**
   * True when this listing has no owner (`Listing.ownerId === null`): it is
   * house-authored and awaiting the real owner (`createdByStaffId` set), or
   * a former owner's account was erased. The page uses this to say the
   * listing is unclaimed and invite the real owner to claim it.
   *
   * A FACT ABOUT THE LISTING. It lives beside `owner`, kept as its own
   * field, because `owner` (via `ownerIdentity`) answers a different
   * question: what the OWNER chose to reveal. An owned listing with
   * `visibility: 'anon'` blanks `owner.name`/`owner.role`/`owner.bio`/
   * `owner.first` exactly as an unowned listing does. Deriving this flag
   * from those blank fields would make an owner who asked not to be named
   * read identically to a business nobody has claimed yet, and inviting a
   * claim on the former outs that owner. `isUnclaimed` is derived from
   * `ownerId` alone, so the two cases stay distinguishable no matter what
   * `visibility` the real owner picked.
   *
   * `createdByStaffId` itself never reaches this or any public response. It
   * is a staff-only column; this boolean is the only thing the public
   * learns from it.
   *
   * Detail-only: the grid card has no owner block and no claim entry point
   * (the claim flow lives in the detail page's aside, see
   * `DirectoryContestControl`/`DirectoryClaimModal` on the frontend), and
   * `DirectoryCardDTO` is reused by search results and member-profile
   * listing lists where this signal has no surface to render on. Adding it
   * there would ship a field with nowhere to go.
   */
  isUnclaimed: boolean;
  owner: DirectoryOwner;
  social: ListingSocial;
  address: string;
  rating: { score: string; count: number };
  reviews: DirectoryReviewDTO[];
  upcoming: UpcomingEventDTO[];
  /** Count of `saved_item` rows bookmarking this listing (`SavedKind.Listing`,
   * keyed by slug) — the public "N members saved this" trust signal. */
  savedCount: number;
  // Trust block, present alongside the inherited `safeSpaceStatus`/
  // `safeSpaceTier` so the merged directory detail page can render the full
  // safe-space narrative from the same record. Shapes mirror the raw
  // `Listing` columns exactly — the same source `toSafeSpaceDetail` (below)
  // reads for the safe-spaces hub — rather than the hub's own derived
  // `SafeSpaceDetailDTO` (which adds per-vouch `initials`/`tint`). `null`
  // whenever the listing has never been a verified/removed safe space.
  safeSpaceVerifier: string | null;
  safeSpaceReVerifiedAt: string | null;
  safeSpaceSub: string | null;
  safeSpacePromises: SafeSpacePromise[];
  safeSpaceVouches: SafeSpaceVouch[];
  safeSpaceRemoval: SafeSpaceRemoval | null;
  /** The successor listing of a `moved` business, resolved to a slug and name
   * so the banner can link to it. `null` unless the state is `moved`, the
   * owner pointed at a successor, and that successor is still publicly
   * reachable. The address itself lives on the inherited
   * `operatingState.movedToAddress`. */
  movedToListing: MovedToListingView | null;
  /** When the owner last confirmed these details are still true, ISO-8601, so
   * the page can print "Confirmed by the owner on 12 August". `null` only for
   * a listing whose owner has never confirmed and never edited it. */
  detailsConfirmedAt: string | null;
  /** "Meet the team": the accepted personas and members in the order the
   * business set, at most 40, always present (`[]` when empty). The page is
   * served to signed-in active members only, so it carries every eligible
   * persona and member, minus a linked persona whose owner has a block with the
   * viewer either way, a member with such a block, and a member who hid their
   * profile from the viewer. */
  team: ListingTeamMemberView[];
}

export function toDirectoryDetail(
  listing: Listing,
  reviews: ListingReview[],
  upcomingEvents: Event[],
  savedCount: number,
  /** The ids of the reviews the reading member marked helpful, resolved by
   * `DirectoryService` in one batched query. Each embedded review's
   * `hasVoted` reads it. Required, and placed ahead of the defaulted
   * parameters, so a caller that forgets it fails to compile and every
   * review's `hasVoted` comes from a real lookup. */
  votedReviewIds: ReadonlySet<string>,
  /** Reviewer identities keyed by `reviewerId`, so member-authored reviews can
   * carry a profile avatar + link. Missing keys (seeded/non-member reviews)
   * render with initials only — see `toReviewDTO`. */
  reviewAuthors: Map<string, ReviewAuthor> = new Map(),
  /** The owner's resolved public profile slug (directory service looks it up
   * from `ownerId`), or `null` when the owner isn't linked/public. */
  ownerSlug: string | null = null,
  /** The owner's resolved profile photo (directory service looks it up from
   * `ownerId` alongside `ownerSlug`), or `null` when unlinked/no photo. */
  ownerAvatarUrl: string | null = null,
  /** Normalized member-written safe-space vouches (from the
   * `safe_space_member_vouches` table), already resolved to the raw
   * `SafeSpaceVouch` shape by `DirectoryService`. Merged AFTER the curated
   * jsonb vouches so both surface on the detail page. */
  memberVouches: SafeSpaceVouch[] = [],
  // Pre-loaded crop lookup for the four `photos` slots — the caller batches
  // ONE `MediaCropService.getMany` (see `listingPhotoKeys`) and passes the
  // resulting Map straight through; this mapper stays synchronous.
  crops: Map<string, CropRect> = new Map(),
  /** The successor listing of a `moved` business, already resolved (and
   * visibility-checked) by `DirectoryService`. `null` for every other case. */
  movedToListing: MovedToListingView | null = null,
  /** Whether an open badge suspension stands against this listing. Flows
   * straight into the inherited card fields, so the detail page and the grid
   * card can never disagree about whether the badge currently speaks. */
  isBadgeSuspended = false,
  /** Whether the listing hosts gatherings, resolved by `DirectoryService`
   * with the same one-query lookup the grid uses. */
  hasHostedGatherings = false,
  /** The team, already filtered for the reading member and shaped by
   * `loadMemberViewTeam`. Defaulted to `[]` so callers that pass no team keep
   * rendering an empty block. */
  team: ListingTeamMemberView[] = [],
): DirectoryDetailDTO {
  const tint = tintForSlug(listing.slug);
  // SEC-04: served to other members, so every photo is addressed by reference.
  const galleryPhotos = toGalleryView(listing, crops, 'opaque-reference');
  const legacyPhotos = legacyPhotoSets(listing);
  return {
    // `undefined` for `now` keeps the mapper's own default (this read has no
    // pinned clock); the owner photo the detail resolved is the same one the
    // card field carries, so the two never disagree on one page.
    ...toDirectoryCard(
      listing,
      crops,
      undefined,
      ownerAvatarUrl,
      isBadgeSuspended,
      hasHostedGatherings,
    ),
    ref: listing.ref,
    tagline: listing.tagline,
    // An empty timezone reads as "unset" (the frontend then defaults to
    // Europe/Lisbon), the same `|| null` idiom the safe-space fields below use.
    // The city comes from the card spread above.
    timezone: listing.timezone || null,
    // LEGACY caption strip (the prototype rendered caption cells, no images).
    // A photo's own `caption` when it has one, its `alt` otherwise, in gallery
    // order, with nothing to say dropped.
    gallery: galleryPhotos
      .map((photo) => photo.caption || photo.alt)
      .filter((text) => text.length > 0),
    photoGallery: galleryPhotos,
    photos: legacyPhotoSetView(
      listing,
      legacyPhotos.photos,
      'opaque-reference',
    ),
    photoCrops: toPhotoCrops(legacyPhotos.photos, crops),
    alt: legacyPhotos.alt,
    hours: listing.hours,
    hoursExceptions: listing.hoursExceptions ?? [],
    whatItIs: listing.whatItIs.map((line) => line.text),
    // Every attribute, the sensitive ones included: the card spread above
    // leaves those out, and this page is where they show.
    attributes: listing.attributes ?? [],
    goodFor: [],
    coverPolicy: listing.coverPolicy ?? null,
    coverFreeBefore: listing.coverFreeBefore ?? null,
    issuesNifInvoices: listing.issuesNifInvoices ?? null,
    saferSpacePolicyUrl: listing.saferSpacePolicyUrl ?? null,
    langsOther: listing.langsOther ?? '',
    accessibility: accessibilityView(listing),
    services: listing.services ?? [],
    pricingMode: listing.pricingMode ?? 'services',
    // SEC-04: the menu file and shop item photos are member uploads too, so
    // this read, served to other members, addresses them by the listing's
    // references.
    menu: toListingMenuView(listing.menu, listing.id),
    onlineDetails: toListingPublicOnlineDetails(listing),
    shopItems: toListingShopItemViews(listing.shopItems, crops, listing.id),
    affirmingBaseline: affirmingBaselineView(listing),
    queerOwnedVerification: queerOwnedVerificationView(listing),
    hoursType: hoursTypeForCategory(listing.cats[0] ?? ''),
    hoursNote: listing.hoursNote,
    // See `isUnclaimed` on `DirectoryDetailDTO`: derived from ownership
    // alone.
    isUnclaimed: listing.ownerId === null,
    // Redacted per the owner's chosen `visibility` — `anon` reveals nothing,
    // `role` shows only the role. Initials derive from the already-redacted
    // name so they can't leak the real name's initials for an anon owner.
    owner: (() => {
      const identity = ownerIdentity(listing);
      return {
        name: identity.name,
        initials: initialsForName(identity.name),
        tint,
        role: identity.role,
        bio: identity.bio,
        inQueerPulse: identity.inQueerPulse,
        first: identity.first,
        // Only a public, profile-linked owner exposes a clickable profile — the
        // caller passes null for anon/role/unlinked, matching `inQueerPulse`.
        slug: identity.inQueerPulse ? ownerSlug : null,
        avatarUrl: identity.inQueerPulse ? ownerAvatarUrl : null,
      };
    })(),
    social: listing.social,
    address: listing.address,
    rating: ratingFromReviews(reviews),
    reviews: reviews.map((review) => ({
      ...toReviewDTO(
        review,
        review.reviewerId
          ? (reviewAuthors.get(review.reviewerId) ?? null)
          : null,
      ),
      hasVoted: votedReviewIds.has(review.id),
    })),
    upcoming: upcomingEvents.map((event) =>
      toListingUpcomingEvent(event, listing.id),
    ),
    savedCount,
    // Empty-string defaults (never-a-safe-space listings) read as "no value"
    // here, same as `safeSpaceTier` already does on the inherited card DTO.
    safeSpaceVerifier: listing.safeSpaceVerifier || null,
    safeSpaceReVerifiedAt: listing.safeSpaceReVerifiedAt ?? null,
    safeSpaceSub: listing.safeSpaceSub || null,
    safeSpacePromises: listing.safeSpacePromises,
    safeSpaceVouches: [...listing.safeSpaceVouches, ...memberVouches],
    safeSpaceRemoval: listing.safeSpaceRemoval,
    movedToListing:
      listing.operatingState === ListingOperatingState.Moved
        ? movedToListing
        : null,
    detailsConfirmedAt: listing.detailsConfirmedAt?.toISOString() ?? null,
    team,
  };
}

export function toListingDTO(
  listing: Listing,
  submittedBy: MemberRef | null,
  // Pre-loaded crop lookup for the four `photos` slots — the caller batches
  // ONE `MediaCropService.getMany` (see `listingPhotoKeys`) and passes the
  // resulting Map straight through; this mapper stays synchronous.
  crops: Map<string, CropRect> = new Map(),
  // The suggester's reference, passed only by the admin queue
  // (`ListingsService.listQueue`); every other caller leaves it null.
  suggestedBy: MemberRef | null = null,
  // The staff author's reference (`createdByStaffId`), passed only by the
  // admin queue (`ListingsService.listQueue`); every other caller leaves it null.
  addedByStaff: MemberRef | null = null,
): ListingDTO {
  const legacyPhotos = legacyPhotoSets(listing);
  return {
    ref: listing.ref,
    slug: listing.slug,
    status: listing.status,
    submittedBy,
    suggestedBy,
    addedByStaff,
    createdAt: listing.createdAt.toISOString(),

    path: listing.path,
    name: listing.name,
    cats: listing.cats,
    hood: listing.hood,
    city: (listing.city ?? '').trim(),
    badge: listing.badge,
    evidence: listing.evidence,
    price: listing.price,
    blurb: listing.blurb,
    tagline: listing.tagline,
    whatItIs: listing.whatItIs,
    attributes: listing.attributes ?? [],
    tags: [],
    goodFor: [],
    highlights: listing.highlights ?? [],
    entryMode: listing.entryMode ?? null,
    coverPolicy: listing.coverPolicy ?? null,
    coverFreeBefore: listing.coverFreeBefore ?? null,
    payments: listing.payments ?? [],
    issuesNifInvoices: listing.issuesNifInvoices ?? null,
    inclusionPractices: listing.inclusionPractices ?? [],
    saferSpacePolicyUrl: listing.saferSpacePolicyUrl ?? null,
    accessibility: accessibilityView(listing),
    services: listing.services ?? [],
    pricingMode: listing.pricingMode ?? 'services',
    menu: toListingMenuView(listing.menu),
    langs: listing.langs ?? [],
    langsOther: listing.langsOther ?? '',
    online: listing.online ?? false,
    hasOnlineShop: listing.online !== true && listing.hasOnlineShop === true,
    onlineDetails: normalizeListingOnlineDetails(listing.onlineDetails),
    shopItems: toListingShopItemViews(listing.shopItems, crops),
    mobile: listingKindOf(listing) === 'mobile',
    mobileDetails: toListingMobileDetailsView(listing),
    address: listing.address,
    geocoded: listing.geocoded,
    latitude: listing.latitude ?? null,
    longitude: listing.longitude ?? null,
    hours: listing.hours,
    hoursNote: listing.hoursNote,
    hoursExceptions: listing.hoursExceptions ?? [],
    social: listing.social,
    photoGallery: toGalleryView(listing, crops, 'storage-key'),
    coverPhoto: toOwnCoverPhotoView(listing, crops),
    photos: legacyPhotoSetView(listing, legacyPhotos.photos, 'storage-key'),
    photoCrops: toPhotoCrops(legacyPhotos.photos, crops),
    alt: legacyPhotos.alt,
    rel: listing.rel,
    ownerName: listing.ownerName,
    ownerRole: listing.ownerRole,
    ownerBio: listing.ownerBio,
    visibility: listing.visibility,
    linkToProfile: listing.linkToProfile,
    consentOuting: listing.consentOuting,
    consentGuide: listing.consentGuide,
    ownedBy: normalizeListingOwnedBy(listing.ownedBy),
    // The badge as it currently reads: an expired grant stops saying
    // "verified" here too, so the owner and the moderation queue see exactly
    // what a member sees. The grant itself is preserved on the block below.
    queerOwnedVerified: isQueerOwnedCurrentlyVerified(listing),
    queerOwnedVerification: queerOwnedVerificationView(listing),
    affirmingBaseline: affirmingBaselineView(listing),
    operatingState: operatingStateView(listing),
    directoryVisibility: directoryVisibilityView(listing),
    movedToListingId:
      listing.operatingState === ListingOperatingState.Moved
        ? (listing.movedToListingId ?? null)
        : null,
    detailsConfirmedAt: listing.detailsConfirmedAt?.toISOString() ?? null,
  };
}

/** Where a mobile listing meets people, for the gathering form to pre-fill. */
export interface ManagedListingMeetingPoint {
  address: string;
  hood: string;
  latitude: number;
  longitude: number;
}

/**
 * One row of `GET /listings/managed` ("Run by one of your businesses"): a
 * listing the member owns or co-manages, with its kind and, for a mobile
 * listing with a meeting point, that meeting point. A place's own address is
 * its venue, which the gathering's venue field already covers, so a place
 * carries none here.
 */
export interface ManagedListingItem {
  /** The listing uuid: the value a gathering's `runByListingId` takes. */
  id: string;
  ref: string;
  slug: string;
  name: string;
  kind: ListingKind;
  meetingPoint: ManagedListingMeetingPoint | null;
}

export function toManagedListingItem(
  listing: Pick<
    Listing,
    | 'id'
    | 'ref'
    | 'slug'
    | 'name'
    | 'online'
    | 'mobile'
    | 'address'
    | 'hood'
    | 'latitude'
    | 'longitude'
  >,
): ManagedListingItem {
  const { latitude, longitude } = listing;
  return {
    id: listing.id,
    ref: listing.ref,
    slug: listing.slug,
    name: listing.name,
    kind: listingKindOf(listing),
    meetingPoint:
      hasListingMeetingPoint(listing) && latitude !== null && longitude !== null
        ? {
            address: (listing.address ?? '').trim(),
            hood: (listing.hood ?? '').trim(),
            latitude,
            longitude,
          }
        : null,
  };
}

/**
 * One row of `GET /listings/:ref/moved-to-candidates` (ENG-742): a listing a
 * moved business may name as its new home. `id` is the value the
 * operating-state body's `movedToListingId` takes; `address` lets the owner
 * tell two branches of the same name apart, and is `null` for a listing with
 * no street address (online, or out and about).
 */
export interface MovedToCandidateItem {
  id: string;
  slug: string;
  name: string;
  address: string | null;
}

export function toMovedToCandidateItem(
  listing: Pick<Listing, 'id' | 'slug' | 'name' | 'address'>,
): MovedToCandidateItem {
  const address = (listing.address ?? '').trim();
  return {
    id: listing.id,
    slug: listing.slug,
    name: listing.name,
    address: address === '' ? null : address,
  };
}

export type SafeSpaceCategory =
  'Bar' | 'Club' | 'Cafe' | 'Health' | 'Services' | 'Arts';

/** The nightlife attributes that make a venue read as a Club on the safe-spaces hub. */
const SAFE_SPACE_CLUB_ATTRIBUTES: readonly string[] = [
  'dancefloor',
  'dj-nights',
];

/**
 * Map a listing's categories and attribute slugs to the coarse safe-space
 * facet. The primary category decides first; a `nightlife` listing is a Club
 * when it has a dancefloor or DJ nights and a Bar otherwise.
 */
export function mapSafeSpaceCategory(
  cats: string[],
  attributes: string[],
): SafeSpaceCategory {
  const primary = (cats[0] ?? '').toLowerCase();
  if (primary === 'culture') return 'Arts';
  if (primary === 'health') return 'Health';
  if (primary === 'grooming') return 'Services';
  if (cats.includes('nightlife')) {
    const isClub = SAFE_SPACE_CLUB_ATTRIBUTES.some((slug) =>
      attributes.includes(slug),
    );
    return isClub ? 'Club' : 'Bar';
  }
  if (cats.includes('food')) return 'Cafe';
  return 'Services';
}

export interface SafeSpaceCardDTO {
  /**
   * The discriminant of `AnySafeSpaceDetailDTO`, against
   * `RemovedSpaceCardDTO`'s `'removed'`. Deliberately NOT widened to carry
   * `'suspended'`: a client picks its layout off this field, and a third value
   * would drop a suspended space into the removed-space branch, which says
   * "the badge was taken away" when the platform means "we are looking into
   * it". Those are different acts with different consequences for a venue, and
   * confusing them is a worse error than the one being fixed.
   *
   * Read `isBadgeSuspended` below for whether the badge currently speaks. The
   * safe-spaces LIST never carries a suspended card at all
   * (`DirectoryService.listSafeSpaces` excludes them from `verified` and from
   * `stats.verified`), so the only shape that can arrive with
   * `isBadgeSuspended: true` is the DETAIL, where there is room to say why.
   */
  status: 'verified';
  slug: string;
  cat: SafeSpaceCategory;
  typeLabel: string;
  name: string;
  hood: string;
  desc: string;
  /** The retired `tags` column, served so a deployed hub bundle still renders its pills.
   * @deprecated For one release only: remove with the tags/good_for column drop. */
  tags: string[];
  /** Up to three attribute slugs the owner picked for the card. Never sensitive. */
  highlights: string[];
  /** Practices above the affirming baseline, in vocabulary order. */
  inclusionPractices: ListingInclusionPractice[];
  rating: string;
  reviews: number;
  tier: number | null;
  /**
   * True while an open review stands against this badge: three members flagged
   * the space, or a moderator paused it directly. The grant itself is
   * untouched and comes back when the review closes.
   *
   * A surface that renders a badge MUST read this field. A space carrying
   * `isBadgeSuspended: true` has to read as under review, never as verified.
   * Carries no flag count and names no flagger, for the reason
   * `SafeSpaceBadgeStateResponse` sets out: a public tally would turn a safety
   * mechanism into a pillory and make flagging unsafe for the person doing it.
   */
  isBadgeSuspended: boolean;
  /** The badge is still speaking, and has been for more than a year, so it is
   * due its annual re-review. Not a suspension: the badge still shows. */
  isBadgeDueForReReview: boolean;
  /** The business's own trading state, so a safe-space card can badge a venue
   * that is shut this month. `permanently_closed` never reaches this list. */
  operatingState: OperatingStateView;
}

export interface RemovedSpaceCardDTO {
  status: 'removed';
  slug: string;
  cat: SafeSpaceCategory;
  typeLabel: string;
  name: string;
  hood: string;
  reason: string;
  removedDate: string;
  listedSince: string;
  flags: number;
}

export interface SafeSpaceVouchDTO {
  initials: string;
  name: string;
  tint: DirectoryTint;
  byline: string;
  text: string;
  when: string;
}

export interface SafeSpaceDetailDTO extends SafeSpaceCardDTO {
  eyebrow: string;
  sub: string;
  verifier: string;
  reVerified: string;
  /** Every attribute slug, the sensitive ones included, the same way the
   * directory detail page serves them: this page is where they show. */
  attributes: string[];
  /** Pills built from the retired `tags` column, for a deployed hub bundle.
   * @deprecated For one release only: remove with the tags/good_for column drop. */
  metaPills: { label: string; accent?: boolean }[];
  promises: { title: string; desc: string }[];
  vouches: SafeSpaceVouchDTO[];
  glance: { label: string; value: string; accent?: boolean }[];
  address: string;
  /** The 18+ category, as `DirectoryCardDTO.isAdultsOnly` reads it: an 18+
   * space opens here like any listing, and the flag says which ones are. */
  isAdultsOnly: boolean;
}

export interface RemovedSpaceDetailDTO extends RemovedSpaceCardDTO {
  /** The 18+ category, as on `SafeSpaceDetailDTO`. */
  isAdultsOnly: boolean;
  reasonLong: string[];
  timeline: { date: string; event: string }[];
  whatNow: string;
}

export type AnySafeSpaceDetailDTO = SafeSpaceDetailDTO | RemovedSpaceDetailDTO;

export interface SafeSpaceListDTO {
  verified: SafeSpaceCardDTO[];
  removed: RemovedSpaceCardDTO[];
  stats: {
    verified: number;
    reviews: number;
    /**
     * Safe spaces standing in the REMOVED state right now, over the same
     * publicly listed rows the page renders. It is not a count of removals
     * "this year" and never was: there is no date filter anywhere in
     * `listSafeSpaces`. The hub's copy now labels it for what it is.
     */
    removed: number;
    /**
     * The most recent `safe_space_re_verified_at` across the VERIFIED spaces
     * on the page, as a `YYYY-MM-DD` string, or null when no badge on the
     * page carries a date. This is the honest answer to "when was this list
     * last checked?": the hub used to print a hardcoded "Last updated June
     * 2025" that nothing produced and nothing could keep true.
     */
    lastReVerifiedAt: string | null;
  };
}

function safeSpaceTypeLabel(cat: SafeSpaceCategory): string {
  return cat === 'Health' ? 'Healthcare' : cat;
}

export function toSafeSpaceCard(
  listing: Listing,
  reviews: ListingReview[],
  // Resolved by the caller for the whole page in ONE query (see
  // `DirectoryService.suspendedBadgeListingIds`), never looked up here.
  isBadgeSuspended = false,
  // "Now", only for the annual-re-review arithmetic. A parameter so a spec can
  // pin the clock.
  now: Date = new Date(),
): SafeSpaceCardDTO {
  const cat = mapSafeSpaceCategory(listing.cats, listing.attributes ?? []);
  const rating = ratingFromReviews(reviews);
  return {
    status: 'verified',
    slug: listing.slug,
    cat,
    typeLabel: safeSpaceTypeLabel(cat),
    name: listing.name,
    hood: listing.hood,
    desc: listing.blurb,
    tags: listing.tags,
    // Filtered the way `toDirectoryCard` filters them: the write path already
    // refuses a sensitive highlight, and a card never names one.
    highlights: (listing.highlights ?? []).filter(
      (slug) => !isSensitiveListingAttribute(slug),
    ),
    inclusionPractices: listing.inclusionPractices ?? [],
    rating: rating.score,
    reviews: rating.count,
    tier: listing.safeSpaceTier,
    isBadgeSuspended,
    isBadgeDueForReReview:
      !isBadgeSuspended &&
      isDueForReReview(listing.safeSpaceReVerifiedAt ?? null, now),
    operatingState: operatingStateView(listing),
  };
}

export function toRemovedSpaceCard(listing: Listing): RemovedSpaceCardDTO {
  const cat = mapSafeSpaceCategory(listing.cats, listing.attributes ?? []);
  const removal = listing.safeSpaceRemoval;
  return {
    status: 'removed',
    slug: listing.slug,
    cat,
    typeLabel: safeSpaceTypeLabel(cat),
    name: listing.name,
    hood: listing.hood,
    reason: removal?.reason ?? '',
    removedDate: removal?.removedDate ?? '',
    listedSince: removal?.listedSince ?? '',
    flags: removal?.flags ?? 0,
  };
}

export function toSafeSpaceDetail(
  listing: Listing,
  reviews: ListingReview[],
  /** Normalized member-written vouches (raw `SafeSpaceVouch` shape), merged
   * AFTER the curated jsonb vouches so both surface on the hub detail page. */
  memberVouches: SafeSpaceVouch[] = [],
  /** Whether an open badge suspension stands against this space, resolved by
   * `DirectoryService` in the same read. The detail is the ONE safe-space
   * shape that can carry `true`: the list excludes suspended spaces outright,
   * and this page is where there is room to say a review is open. */
  isBadgeSuspended = false,
): SafeSpaceDetailDTO {
  const card = toSafeSpaceCard(listing, reviews, isBadgeSuspended);
  const glance: { label: string; value: string; accent?: boolean }[] = [
    { label: 'Type', value: card.typeLabel },
    { label: 'Neighbourhood', value: listing.hood, accent: true },
    {
      label: 'Languages',
      value: listingLanguageLabels(listing.langs, listing.langsOther).join(
        ' · ',
      ),
    },
  ];
  if (listing.safeSpaceReVerifiedAt) {
    glance.push({
      label: 'Last verified',
      value: listing.safeSpaceReVerifiedAt,
    });
  }
  return {
    ...card,
    // No `|| 'Lisbon'` fallback here any more (LOC-15). It papered over an
    // empty `city` column that the write path now fills, so the fallback made
    // the rendered string look right while anything QUERYING the column saw
    // nothing. A legacy row written before that fix still resolves, via
    // `listingCityOrDefault`, which says so in one place instead of at each
    // render site.
    eyebrow: `${card.typeLabel} · ${listing.hood} · ${listingCityOrDefault(listing.city)}`,
    sub: listing.safeSpaceSub || listing.blurb,
    verifier: listing.safeSpaceVerifier,
    reVerified: listing.safeSpaceReVerifiedAt ?? '',
    // Every attribute, the sensitive ones included, as `toDirectoryDetail`
    // serves them: the detail page is where they show.
    attributes: listing.attributes ?? [],
    metaPills: listing.tags.map((label, index) => ({
      label,
      accent: index % 2 === 1,
    })),
    promises: listing.safeSpacePromises,
    vouches: [...listing.safeSpaceVouches, ...memberVouches].map((vouch) => ({
      initials: initialsForName(vouch.name),
      name: vouch.name,
      tint: tintForSlug(vouch.name),
      byline: vouch.byline,
      text: vouch.text,
      when: vouch.when,
    })),
    glance,
    address: listing.address,
    isAdultsOnly: isAdultListing(listing.cats),
  };
}

export function toRemovedSpaceDetail(listing: Listing): RemovedSpaceDetailDTO {
  const removal = listing.safeSpaceRemoval;
  return {
    ...toRemovedSpaceCard(listing),
    isAdultsOnly: isAdultListing(listing.cats),
    reasonLong: removal?.reasonLong ?? [],
    timeline: removal?.timeline ?? [],
    whatNow: removal?.whatNow ?? '',
  };
}

/**
 * Admin queue row for a member-submitted "suggest an edit" correction
 * (`GET /admin/listings/edit-suggestions`). Carries the target listing's
 * `ref`/`name` (not just its id) so the moderation UI can render/link the
 * row without a second lookup, mirroring `ListingDTO.submittedBy`'s
 * denormalized-for-display convention.
 */
export interface EditSuggestionDTO {
  id: string;
  listingRef: string;
  listingName: string;
  field: string;
  message: string;
  status: ListingEditSuggestionStatus;
  submittedBy: MemberRef | null;
  createdAt: string;
}

export function toEditSuggestionDTO(
  suggestion: ListingEditSuggestion,
  listing: Listing,
  submittedBy: MemberRef | null,
): EditSuggestionDTO {
  return {
    id: suggestion.id,
    listingRef: listing.ref,
    listingName: listing.name,
    field: suggestion.field,
    message: suggestion.message,
    status: suggestion.status,
    submittedBy,
    createdAt: suggestion.createdAt.toISOString(),
  };
}
